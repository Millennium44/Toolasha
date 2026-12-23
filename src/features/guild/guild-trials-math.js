/**
 * Guild trial arithmetic.
 *
 * Everything here is pure: tiers, points, token payouts, participant scaling,
 * measured rates and the pace projection built on them. The panel that draws it
 * and the scraper that feeds it are elsewhere, so this file can be tested
 * against hand-computed numbers without a DOM, a socket or a clock.
 *
 * ## The rules this encodes
 *
 * From the in-game guide, quoted here because the numbers below are meaningless
 * without them and the guide is not in the repository:
 *
 * - The trial week resets **Friday 00:00 UTC**. Each week draws 4 random
 *   skilling trials and 2 random combat trials. A member may sign up for at
 *   most one skilling and one combat trial; slots are limited, and raised by the
 *   Skilling and Combat Encampment buildings. Only members who joined *before*
 *   the week started are eligible. Skilling trials run first, then combat, and
 *   each trial runs for up to **one hour** of active time. Trials do not
 *   interrupt normal actions.
 * - **Tiers** start at level 100 and step +10 per tier to a maximum of level
 *   300 — 21 tiers. A trial climbs until a tier fails, the hour runs out, or the
 *   top tier is cleared.
 * - **Skilling trials** pool every participant's actions into one shared bar; a
 *   tier clears when the pool fills, higher tiers need more work, and each
 *   signed-up participant raises the required work by 1%. Participants use a
 *   snapshot of their chosen loadout, without consumables.
 * - **Combat trials** put the party against one of five encounters (Badger,
 *   Chameleon, Jellyfish, Hedgehog, Swarm) scaled to the tier's level. Each
 *   participant adds 1% to monster HP. A win advances a tier; a defeat ends the
 *   trial for the week. No XP or loot; food and drinks are replaced by a flat
 *   +3% HP/MP regeneration, and each incoming attack allows at most 5 parry
 *   attempts.
 * - **Points and tokens.** Skilling base points are 200 for the first tier plus
 *   100 for each additional tier; combat base points are 400 plus 200 each.
 *   Guild Points = Base × (1 + Builders Hall bonus). Every eligible member is
 *   paid 0.5 × TotalBasePoints × (1 + Treasury bonus) in tokens once all trials
 *   have finished — every trial's points, whoever ran it — and a member who took
 *   part in at least one trial that week is paid a further 50% of that on top.
 *
 * ## What is derived rather than known
 *
 * The guide gives the *shape* of tier scaling ("higher tiers need more work")
 * but not the curve, and the curve is not in any client data this script can
 * read. It has since been pinned down for both trial kinds, exactly, from
 * observations the rules reproduce to the unit: a skilling tier's pool is the
 * first tier's work plus a tenth of it per tier ({@link SKILLING_TIER_STEP}),
 * and a combat tier's boss health scales with `10 + level` (see
 * `guild-trial-forecast.js`). Both are *ratios* between tiers, so a single
 * observed tier anchors the whole ladder — {@link exactTierTotal} — and the
 * fitted growth factor ({@link estimateGrowthPerTier}) survives only as the
 * fallback for a trial whose kind somehow escapes both rules. With no anchor
 * and no fit the helpers return null, and the panel says it does not know
 * rather than inventing a curve.
 *
 * The 1%-per-participant part *is* exact, and is applied separately
 * ({@link participantScale}) so a caller can show the next tier's cost with the
 * party's own penalty folded in even when the growth fit is still missing.
 */

// ─── Tiers ──────────────────────────────────────────────────────────────────

/** Level of the first trial tier */
export const TRIAL_START_LEVEL = 100;

/** Levels added per tier */
export const TRIAL_LEVEL_STEP = 10;

/** Level of the highest trial tier */
export const TRIAL_MAX_LEVEL = 300;

/** Number of tiers between {@link TRIAL_START_LEVEL} and {@link TRIAL_MAX_LEVEL} */
export const TRIAL_MAX_TIER = (TRIAL_MAX_LEVEL - TRIAL_START_LEVEL) / TRIAL_LEVEL_STEP + 1;

/** How long one trial runs, in milliseconds of active time */
export const TRIAL_ACTIVE_MS = 60 * 60 * 1000;

/** Day of the week the trial week resets on, as `Date#getUTCDay` numbers it */
export const WEEKLY_RESET_UTC_DAY = 5;

/** The five combat trial encounters, lowercased for matching */
export const COMBAT_ENCOUNTERS = ['badger', 'chameleon', 'jellyfish', 'hedgehog', 'swarm'];

/**
 * The skills a skilling trial can be run in, lowercased.
 *
 * A closed list, and that is what makes it useful: the guild panel's cards are
 * found by *shape* rather than by class name, so something has to say that a
 * card reading "Guild Experience 4,120 / 20,000" is not a trial. A name is the
 * only part of a card that is not a number, and every trial's name is either one
 * of these or one of {@link COMBAT_ENCOUNTERS}.
 */
export const TRIAL_SKILLS = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
    'alchemy',
    'enhancing',
];

/**
 * The longest a card's name may be before it is prose.
 *
 * The longest real one is "Trial Chameleon" with a level and a tier badge beside
 * it — "Trial Chameleon Lv.140 T6", twenty-five characters — so forty is
 * generous for every name the game has been seen to write and refuses anything
 * that is a sentence.
 */
export const MAX_TRIAL_NAME_CHARS = 40;

/**
 * Whether a card's name is a trial's name.
 *
 * A trial card's name is *only* the trial's name — "Milking", "Alchemy", "Trial
 * Chameleon" — optionally with the level or tier badge the card carries beside
 * it, which is stripped before this is asked. So this matches the whole string
 * rather than looking for the word inside it.
 *
 * It used to be a substring test, and that is what put the trial panel on the
 * guild's **Overview** tab: the notice board is prose, prose mentions skills,
 * and "we're milking at Level 90 if anyone wants to join" contains "milking".
 * Paired with the guild XP bar — which reads `4,120 / 20,000` and so looks
 * exactly like a progress reading — that was enough to build a card out of a
 * paragraph and draw a payout block over somebody's notice board.
 *
 * The permitted decorations are the ones the game has actually been seen to
 * write: a leading "Trial", a trailing level (`Lv.130`), a tier badge (`T6`) and
 * ordinary punctuation. Anything else is prose.
 *
 * @param {string} name - A card's name
 * @returns {boolean} True when it names a trial
 */
export function isTrialName(name) {
    const raw = String(name || '');
    // A precondition, not a match: a trial's name is one short line, and asking
    // the matcher about anything else is asking the wrong question. A guild's
    // **notice board** — braille art, "Welcome to Creamland!", three Discord
    // links and the kick rules, 987 characters over twenty lines — reached this
    // as a card name, and the two Discord channel ids in it read as a progress
    // bar. The matcher happened to reject that particular paragraph; it is not
    // the sort of thing that should depend on happening to.
    if (!raw || raw.length > MAX_TRIAL_NAME_CHARS || /[\r\n]/.test(raw)) return false;

    const lowered = raw
        .toLowerCase()
        .replace(/\b(?:lv\.?\s*\d+|tier\s*\d+|t\d+)\b/g, ' ')
        .replace(/^\s*trial\s+/, ' ')
        .replace(/[^a-z]+/g, ' ')
        .trim();
    if (!lowered) return false;

    return [...COMBAT_ENCOUNTERS, ...TRIAL_SKILLS].includes(lowered);
}

/**
 * The trial a `trialHrid` names.
 *
 * The socket identifies a trial by hrid — `/guild_combat/badger`,
 * `/guild_skilling/crafting` — where every other source this feature has names
 * it in prose off a card. One function, so the join is made in one place and the
 * two halves of the feature agree about what a trial is called.
 *
 * The last segment is the whole of it, and it is checked against the same closed
 * lists a card's name is: an hrid this does not recognise returns null rather
 * than a trial nobody has heard of.
 *
 * @param {string} hrid - e.g. `/guild_combat/badger`
 * @returns {{kind: 'combat'|'skilling', key: string, name: string}|null} The trial
 */
export function trialFromHrid(hrid) {
    const key = String(hrid || '')
        .toLowerCase()
        .split('/')
        .filter(Boolean)
        .pop();
    if (!key) return null;

    const kind = COMBAT_ENCOUNTERS.includes(key) ? 'combat' : TRIAL_SKILLS.includes(key) ? 'skilling' : null;
    if (!kind) return null;

    // The name as a card writes it, which is what the record is keyed by
    const titled = key[0].toUpperCase() + key.slice(1);
    return { kind, key, name: kind === 'combat' ? `Trial ${titled}` : titled };
}

/**
 * The trial budget the game counts down from: one hour, to the millisecond.
 *
 * `budgetRemainingMs` on the guild payload starts at exactly this and falls;
 * anything above it is a payload this code does not understand, and is refused
 * rather than displayed as a deadline further away than a trial can be.
 */
export const TRIAL_BUDGET_MS = 3_600_000;

/**
 * What the guild says about its trials, out of `guild_updated`.
 *
 * `currentTrialsData` is a **JSON string** on the guild object, not an object —
 * which is presumably why nothing here had ever read it. Inside is a per-kind
 * record: a `status` that goes `'' → 'in_progress' → something else`, a map of
 * parties each carrying a `done` flag, and `budgetRemainingMs` counting down
 * from {@link TRIAL_BUDGET_MS}.
 *
 * Its value is that it arrives **whether or not the guild panel is open**. Every
 * lifecycle signal this feature has otherwise depends on somebody looking at the
 * Trials tab, so a trial that starts and ends while the player is fishing is
 * invisible. This is not; it is therefore used as an *additional* signal and
 * never as an overriding one — a phase read off the page is a phase somebody can
 * see, and beats a parse of a payload that may be describing the moment before.
 *
 * Everything is optional and everything is guarded: a malformed string, a
 * renamed field or a shape this has never seen answers null rather than throwing
 * inside a socket handler.
 *
 * That this field exists at all, and what is inside it, is KikiMeter v3.32.1's
 * finding (ZhuLiMoon, MIT) — see `third-party/kikimeter/`.
 *
 * ## Each party carries its own clock
 *
 * Read off the test server (2026-09-29, a skilling hour): `parties` is keyed by
 * trial hrid, and the countdown lives **on each party**, beside the tier it has
 * banked — not on the kind:
 *
 * ```
 * "/guild_skilling/alchemy": {"highestTier":6, "budgetRemainingMs":3467059,
 *   "tierStartedAtMs":1790715749189, "highestTierReachedAtMs":1790715749189, "done":false}
 * ```
 *
 * Every party is on it, the ones this character did not join included. Each is
 * returned under `trials`, keyed by the party's key as sent; the kind-level
 * `budgetRemainingMs` is kept for a payload that states one there.
 *
 * @param {string|Object} raw - `guild.currentTrialsData`, as it arrives
 * @returns {{combat: Object|null, skilling: Object|null}|null} Per kind:
 *   `{status, inProgress, allDone, parties, done, budgetRemainingMs, trials}`, where `trials` maps a
 *   party key to `{highestTier, budgetRemainingMs, tierStartedAtMs, highestTierReachedAtMs, done, points}` (the
 *   stamps on the server's clock); null when nothing usable could be read
 */
export function parseCurrentTrialsData(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) return null;
        try {
            parsed = JSON.parse(text);
        } catch {
            // A socket handler is the wrong place to throw, and a payload this
            // does not understand is exactly the case it must survive
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object') return null;

    // Refused rather than clamped when it is not a countdown from the hour: a
    // deadline that is wrong is worse than a deadline that is absent, because a
    // guild plans around it
    const countdown = (value) => {
        const budget = Number(value);
        return value !== null && Number.isFinite(budget) && budget >= 0 && budget <= TRIAL_BUDGET_MS ? budget : null;
    };
    const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

    // The guild's own Guild Points per trial, keyed by trial hrid like `parties`.
    // The sum of them is the figure the guild's completion announcement states
    // (23,544 on the test server, 2026-11-02), so they are exact where the ladder
    // and a card are not: a part-cleared tier is paid for in them, and a card
    // read before the last clear is behind them
    const pointsMap = parsed.points && typeof parsed.points === 'object' ? parsed.points : {};

    const read = (entry) => {
        if (!entry || typeof entry !== 'object') return null;

        const status = typeof entry.status === 'string' ? entry.status : null;
        const parties = entry.parties && typeof entry.parties === 'object' ? entry.parties : null;
        const values = parties ? Object.values(parties) : [];

        const trials = {};
        for (const [key, party] of Object.entries(parties || {})) {
            if (!party || typeof party !== 'object') continue;
            trials[key] = {
                highestTier: finite(party.highestTier),
                budgetRemainingMs: countdown(party.budgetRemainingMs),
                tierStartedAtMs: finite(party.tierStartedAtMs),
                highestTierReachedAtMs: finite(party.highestTierReachedAtMs),
                done: party.done === true,
                // How far into the next tier the party got, a fraction 0-1 (0.6471 is the card's "+64%"). The
                // last tier's parties carry none
                nextTierProgress:
                    finite(party.nextTierProgress) !== null && party.nextTierProgress >= 0 && party.nextTierProgress < 1
                        ? party.nextTierProgress
                        : null,
                points: finite(pointsMap[key]) !== null && pointsMap[key] > 0 ? pointsMap[key] : null,
            };
        }

        return {
            status,
            inProgress: status === 'in_progress',
            parties: values.length,
            // Every party finished. Empty is not "all done" — it is a record
            // that has not been filled in yet, and reading it as completion
            // would end a trial the moment it was announced
            allDone: values.length > 0 && values.every((party) => party?.done === true),
            done: values.filter((party) => party?.done === true).length,
            budgetRemainingMs: countdown(entry.budgetRemainingMs),
            trials,
        };
    };

    const combat = read(parsed.combat);
    const skilling = read(parsed.skilling);
    if (!combat && !skilling) return null;
    return { combat, skilling };
}

/** One hour, in ms */
const HOUR_MS = 3_600_000;

/**
 * How far a fight span may run past the budget before it is refused: the end is
 * this client's clock and the starts are the server's, and the two are not one
 * clock.
 */
export const TRIAL_SPAN_SLACK_MS = 2 * 60_000;

/**
 * How long a guild combat trial's fight ran, from what this client saw of it.
 *
 * The game's own end-of-trial totals carry no duration — `guildTrialStatList`
 * entries are ids and figures only — so a rate for them has to be divided by the
 * whole fight's length, never by the stretch this client happened to watch,
 * which would inflate every rate of a trial watched from partway through. The
 * sources, most trusted first:
 *
 * 1. **`first-tier`**: the end, less tier 1's own `combatStartTime`, when tier 1
 *    was seen (the earliest start is then tier 1's).
 * 2. **`budget`**: the combat trial's hour, less what `guild_updated` said was
 *    left of it, carried forward from when it said so to the end.
 * 3. **`hour`**, approximate: the end, less the top of the hour at or before the
 *    earliest tier start seen. A combat trial opens on the hour — tier 1 began
 *    5.9 s past it in a recorded trial — and the combat fight's own start picks
 *    the hour, never the skilling trial's that runs before it in the same slot.
 *
 * Every source is refused past the hour's budget and {@link TRIAL_SPAN_SLACK_MS};
 * null when none is usable, or the game has not said the trial ended.
 *
 * @param {Object} breakdown - `{endedAt, endedByGame, fightStartMs, tierStarts, combatBudget}`
 * @returns {{seconds: number, source: 'first-tier'|'budget'|'hour', approximate: boolean}|null}
 */
export function trialFightSpan(breakdown) {
    if (breakdown?.endedByGame !== true || !Number.isFinite(breakdown?.endedAt)) return null;
    const end = breakdown.endedAt;
    const plausible = (ms) => Number.isFinite(ms) && ms > 0 && ms <= TRIAL_BUDGET_MS + TRIAL_SPAN_SLACK_MS;
    const span = (ms, source) => ({ seconds: ms / 1000, source, approximate: source === 'hour' });

    const start = Number.isFinite(breakdown.fightStartMs) && breakdown.fightStartMs > 0 ? breakdown.fightStartMs : null;
    if (start !== null && Number.isFinite(Number(breakdown.tierStarts?.[1])) && plausible(end - start)) {
        return span(end - start, 'first-tier');
    }

    // A reading from within this trial's hour: one older than that is another trial's
    const budget = breakdown.combatBudget;
    if (
        Number.isFinite(budget?.remainingMs) &&
        Number.isFinite(budget?.at) &&
        end - budget.at <= TRIAL_BUDGET_MS &&
        budget.at - end <= TRIAL_SPAN_SLACK_MS
    ) {
        const leftAtEnd = Math.max(0, budget.remainingMs - Math.max(0, end - budget.at));
        if (plausible(TRIAL_BUDGET_MS - leftAtEnd)) return span(TRIAL_BUDGET_MS - leftAtEnd, 'budget');
    }

    if (start !== null) {
        const hour = Math.floor(start / HOUR_MS) * HOUR_MS;
        if (start - hour < TRIAL_BUDGET_MS && plausible(end - hour)) return span(end - hour, 'hour');
    }
    return null;
}

/**
 * A fight span as a board or report states it: `58m`, `~58m` when approximate.
 * @param {{seconds: number, approximate: boolean}|null} span - From {@link trialFightSpan}
 * @returns {string|null}
 */
export function fightSpanLabel(span) {
    if (!span || !Number.isFinite(span.seconds) || span.seconds <= 0) return null;
    const minutes = Math.round(span.seconds / 60);
    const text =
        minutes >= 60
            ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
            : minutes >= 1
              ? `${minutes}m`
              : `${Math.round(span.seconds)}s`;
    return `${span.approximate ? '~' : ''}${text}`;
}

/**
 * Which tier a trial level belongs to.
 * @param {number} level - Trial level, e.g. 140
 * @returns {number|null} 1-based tier, or null below the first tier
 */
export function tierFromLevel(level) {
    if (!Number.isFinite(level) || level < TRIAL_START_LEVEL) return null;
    const tier = Math.floor((level - TRIAL_START_LEVEL) / TRIAL_LEVEL_STEP) + 1;
    return Math.min(TRIAL_MAX_TIER, tier);
}

/**
 * The level a tier is fought at.
 * @param {number} tier - 1-based tier
 * @returns {number|null} Trial level, or null for a tier outside the ladder
 */
export function levelFromTier(tier) {
    if (!Number.isFinite(tier) || tier < 1 || tier > TRIAL_MAX_TIER) return null;
    return TRIAL_START_LEVEL + (tier - 1) * TRIAL_LEVEL_STEP;
}

// ─── Points and tokens ──────────────────────────────────────────────────────

/** Base points for the first tier cleared, by trial type */
export const FIRST_TIER_POINTS = { skilling: 200, combat: 400 };

/** Base points for each tier after the first, by trial type */
export const EXTRA_TIER_POINTS = { skilling: 100, combat: 200 };

/**
 * What one level of a payout building is worth, as a fraction.
 *
 * Confirmed from the in-game upgrade popups, both of them, on a guild whose
 * levels are known: the Builder's Hall at Lv.10 reads "Level 10 → Level 11,
 * Guild Points: +20% → +22%", and the Treasury at Lv.5 reads "Level 5 → Level 6,
 * Guild Token Rewards: +10% → +12%". Two percent per level, on both, and the
 * bonus is `level × 0.02` rather than a step on top of a base.
 *
 * That closes the payout arithmetic end to end. Against four days of the guild's
 * own chat announcements, `(stated points / (1 + 0.02 × hall)) / 2 × (1 + 0.02 ×
 * treasury)` reproduces 990, 880, 1,375 and 1,320 tokens per eligible member
 * exactly — the "extra ×1.1" that the numbers alone could not explain is the
 * Treasury at Lv.5.
 */
export const BUILDING_BONUS_PER_LEVEL = 0.02;

/**
 * Highest level a guild building can reach, from the in-game "Lv. 10 / 20".
 *
 * A different ladder from the 21 trial tiers {@link TRIAL_MAX_TIER} counts, and
 * the two must never be conflated.
 */
export const GUILD_BUILDING_MAX_LEVEL = 20;

/** The largest bonus either payout building can grant */
export const MAX_BUILDING_BONUS = GUILD_BUILDING_MAX_LEVEL * BUILDING_BONUS_PER_LEVEL;

/** Share of total base points paid as tokens to every eligible member */
export const ELIGIBLE_TOKEN_SHARE = 0.5;

/** Extra share of the eligible payout a participant receives on top of it */
export const PARTICIPANT_BONUS_SHARE = 0.5;

/**
 * Base points a single trial is worth for the tiers it cleared.
 *
 * Zero tiers is zero points — a trial that failed its first tier pays nothing.
 *
 * @param {'skilling'|'combat'} type - Trial type
 * @param {number} tiersCleared - Tiers cleared by this trial
 * @returns {number} Base points, before any building bonus
 */
export function trialBasePoints(type, tiersCleared) {
    const first = FIRST_TIER_POINTS[type];
    const extra = EXTRA_TIER_POINTS[type];
    if (first === undefined) return 0;

    const tiers = Math.floor(Number(tiersCleared) || 0);
    if (tiers <= 0) return 0;
    return first + extra * (tiers - 1);
}

/**
 * Base points across a week's trials.
 * @param {Array<{type: string, tiersCleared: number}>} trials - The week's trials
 * @returns {number} Summed base points
 */
export function totalBasePoints(trials) {
    return (trials || []).reduce((sum, trial) => sum + trialBasePoints(trial?.type, trial?.tiersCleared), 0);
}

/**
 * What clearing one particular tier is worth on its own.
 * @param {'skilling'|'combat'} type - Trial type
 * @param {number} tier - 1-based tier
 * @returns {number|null} Base points for that tier alone, or null for an unusable tier
 */
export function tierMarginalPoints(type, tier) {
    const first = FIRST_TIER_POINTS[type];
    const extra = EXTRA_TIER_POINTS[type];
    if (first === undefined || !Number.isFinite(tier) || tier < 1) return null;
    return tier === 1 ? first : extra;
}

/**
 * The fraction of a tier's points an *incomplete* tier is worth, under the
 * August 13, 2026 rule: 0.5% credit per 1% of progress, capped at 50%.
 * A fully cleared tier is worth its whole self and is not
 * this — this is only the leftover progress a trial carries when it ends.
 *
 * Returns a multiplier in [0, 0.5] to apply to {@link tierMarginalPoints}. The
 * caller decides whether the rule is in force for the recorded game version;
 * this is only the arithmetic.
 *
 * @param {number} progressFraction - Progress into the tier, 0..1 (current/max)
 * @returns {number} Credit as a fraction of the tier's points, 0..0.5
 */
export function partialTierCredit(progressFraction) {
    const fraction = Number(progressFraction);
    if (!Number.isFinite(fraction) || fraction <= 0) return 0;
    return Math.min(0.5, 0.5 * fraction);
}

/**
 * How close two points figures have to be to be the same claim.
 *
 * Recovering a base figure from a bonused one is a division, and a bonus of
 * 0.2 recovered from 840 gives 699.9999999999999 often enough to matter. A
 * tenth of a point is far tighter than the hundred-point steps of the ladder.
 */
const POINTS_EPSILON = 0.1;

/**
 * What the game's own "840 pts" on a trial card is counting.
 *
 * Two questions, not one, and the second was missed for long enough to put a
 * wrong warning on the screen.
 *
 * **Is it bonused?** Yes. Confirmed from a live panel: the cards read "840 pts"
 * at skilling T6, "1,080 pts" at T8 and "480 pts" at combat T1, and the ladder
 * derives 700, 900 and 400 — every one of them the ladder figure × 1.2, against
 * a guild whose Builders Hall was granting +20%. The card states **Guild
 * Points**, which the guide defines as `Base × (1 + Builders Hall bonus)`. So a
 * card figure is divided back down to base before it is compared to anything,
 * and everything downstream stays in base points, which is the one unit the
 * payout arithmetic uses.
 *
 * Without a known Builders Hall bonus that division cannot be done, and guessing
 * the 1.2 that happened to be true of one guild would silently corrupt every
 * other guild's payout. The reading then comes back `interpretation: 'unbonused'`
 * with `basePoints: null`, and the caller is expected to say the level is needed
 * rather than to use the figure.
 *
 * **Which total is it?** Once in base points:
 *
 * - **Cumulative**: what the trial has been worth in total by the time this tier
 *   is cleared. Matches `trialBasePoints(type, tier)`.
 * - **Marginal**: what this one tier adds. Matches {@link tierMarginalPoints}.
 *
 * At tier 1 the two are the same number, so the reading is reported as
 * `ambiguous` rather than pretending one of them was confirmed. A card that
 * matches neither *after* the bonus is accounted for is `disagrees` — which is
 * now a real finding rather than the everyday state it used to be.
 *
 * @param {Object} input - Inputs
 * @param {'skilling'|'combat'} input.type - Trial type
 * @param {number} input.tier - The tier the card is showing
 * @param {number} input.statedPoints - The card's own figure, as Guild Points
 * @param {number|null} [input.buildersHallBonus] - Builders Hall bonus as a fraction, null when unknown
 * @returns {{interpretation: string, ambiguous: boolean, statedPoints: number, basePoints: number|null,
 *   bonusKnown: boolean, ladderCumulative: number, ladderMarginal: number|null}|null} The reading,
 *   or null on unusable input
 */
export function interpretCardPoints({
    type,
    tier,
    statedPoints,
    buildersHallBonus = null,
    allowPartialTier = false,
} = {}) {
    if (!Number.isFinite(statedPoints) || !Number.isFinite(tier) || tier < 1) return null;
    if (FIRST_TIER_POINTS[type] === undefined) return null;

    const ladderCumulative = trialBasePoints(type, tier);
    const ladderMarginal = tierMarginalPoints(type, tier);
    const ambiguous = ladderCumulative === ladderMarginal;
    const bonusKnown = Number.isFinite(buildersHallBonus) && buildersHallBonus > -1;

    if (!bonusKnown) {
        return {
            interpretation: 'unbonused',
            ambiguous,
            statedPoints,
            basePoints: null,
            bonusKnown: false,
            ladderCumulative,
            ladderMarginal,
        };
    }

    const basePoints = statedPoints / (1 + buildersHallBonus);
    const same = (candidate) => Number.isFinite(candidate) && Math.abs(basePoints - candidate) <= POINTS_EPSILON;

    let interpretation = 'disagrees';
    if (same(ladderCumulative)) interpretation = 'cumulative';
    else if (same(ladderMarginal)) interpretation = 'marginal';
    else if (withinMidTrialUpgrade(statedPoints, ladderCumulative, buildersHallBonus)) {
        // Not a near-miss: a total banked across a Builder's Hall upgrade, which
        // is a mixture of two bonuses by construction — see
        // {@link MAX_MID_TRIAL_UPGRADE_LEVELS}
        interpretation = 'mid-trial-upgrade';
    } else if (allowPartialTier && withinPartialTier(basePoints, type, tier)) {
        // Test server: a trial that ends part-way into the next tier banks that
        // fraction of it (0.5% per 1% of progress, capped at 50%), so the card
        // sits just *above* the whole-tier total by up to half the next tier's
        // marginal points. Not a disagreement — the ladder plus a partial tier.
        interpretation = 'partial-tier';
    }

    return {
        interpretation,
        ambiguous,
        statedPoints,
        basePoints,
        bonusKnown: true,
        ladderCumulative,
        ladderMarginal,
    };
}

/**
 * Whether a base figure is the whole-tier total plus a partial next tier.
 *
 * The test-server partial rule pays at most half of the next tier's marginal
 * points ({@link partialTierCredit} caps at 0.5), so a legitimate partial-tier
 * card lands in `(cumulative, cumulative + 0.5 × nextMarginal]`. Below that band
 * is a genuine disagreement; above it is more than one unfinished tier can add.
 *
 * @param {number} basePoints - The card's figure divided back down to base
 * @param {'skilling'|'combat'} type - Trial type
 * @param {number} tier - The whole tier the card is stated at
 * @returns {boolean} True when a partial next tier explains the excess
 */
export function withinPartialTier(basePoints, type, tier) {
    const cumulative = trialBasePoints(type, tier);
    const nextMarginal = tierMarginalPoints(type, tier + 1);
    if (!Number.isFinite(basePoints) || !Number.isFinite(nextMarginal)) return false;
    const ceiling = cumulative + partialTierCredit(1) * nextMarginal;
    return basePoints > cumulative + POINTS_EPSILON && basePoints <= ceiling + POINTS_EPSILON;
}

/**
 * Whether a stated total is the ladder banked across a building upgrade.
 *
 * The window is closed at the top — a total that matches today's bonus exactly
 * is already `cumulative` and never reaches here — and open at the bottom by as
 * many levels as {@link MAX_MID_TRIAL_UPGRADE_LEVELS} allows. Anything under
 * that is a figure no arrangement of this guild's buildings produces, and stays
 * a genuine disagreement.
 *
 * @param {number} statedPoints - The card's own figure
 * @param {number} ladderCumulative - The ladder's base total for that tier
 * @param {number} bonus - The Builder's Hall bonus in force now, as a fraction
 * @returns {boolean} True when a mid-trial upgrade explains it
 */
export function withinMidTrialUpgrade(statedPoints, ladderCumulative, bonus) {
    if (!Number.isFinite(statedPoints) || !Number.isFinite(ladderCumulative) || ladderCumulative <= 0) return false;
    if (!Number.isFinite(bonus)) return false;

    const atNow = ladderCumulative * (1 + bonus);
    const older = Math.max(-1, bonus - BUILDING_BONUS_PER_LEVEL * MAX_MID_TRIAL_UPGRADE_LEVELS);
    const atThen = ladderCumulative * (1 + older);

    return statedPoints < atNow - POINTS_EPSILON && statedPoints >= atThen - POINTS_EPSILON;
}

/**
 * How many Builder's Hall levels a guild may gain during one trial.
 *
 * A trial banks its points **live**, tier by tier, at the bonus in force when
 * each tier clears — so a guild that levels its Builder's Hall partway through
 * an hour pays the early tiers at the old bonus and the late ones at the new. A
 * card's total is then a *mixture*, and dividing it by today's bonus does not
 * give a whole number of base points. That is not a wrong figure and it is not a
 * wrinkle in the ladder; it is the ladder plus a clock.
 *
 * Confirmed by the guild it happened to, whose Hall went 5 → 6 (+10% → +12%)
 * during the skilling hour. The three cards decompose exactly, with nothing
 * rounded:
 *
 * ```
 * Milking  T10  base 1,100 =  500 × 1.10 +  600 × 1.12 =  550 + 672 = 1,222
 * Foraging T11  base 1,200 =  600 × 1.10 +  600 × 1.12 =  660 + 672 = 1,332
 * Crafting T12  base 1,300 =  600 × 1.10 +  700 × 1.12 =  660 + 784 = 1,444
 * ```
 *
 * The upgrade lands between each trial's fourth and fifth clear, and the combat
 * hour ran afterwards — entirely at +12% — which is why those cards divided
 * cleanly and these did not. **The ladder is uniform at every tier**: cumulative
 * base is 100 × (tier + 1) for skilling and 200 × (tier + 1) for combat, exact
 * across three guilds and five bonuses.
 *
 * So the envelope is a statement about buildings rather than a tolerance. Two
 * levels is generous — a guild banking two Hall levels inside one hour is
 * remarkable — and at 2% a level it is a four-percent window that no genuinely
 * wrong figure has ever landed in.
 */
export const MAX_MID_TRIAL_UPGRADE_LEVELS = 2;

/**
 * What a trial has banked, in Guild Points and in base points.
 *
 * ## The card is the answer, and it was being second-guessed
 *
 * Calibrated against four days of the guild's own chat announcements, which are
 * the only ground truth this feature has ever had. On the day the trials were
 * watched, the three cards read 840 (Milking), 1,080 (Alchemy) and 960 (Trial
 * Chameleon), and the announcement read *"2880 Guild Points earned"* — the sum,
 * exactly, and the same figure as the panel's own "Weekly Guild Points" header.
 * The same identity holds on the other three days.
 *
 * Two things follow, and the second is what was wrong here:
 *
 * 1. A card's figure is **Guild Points, bonused**, not base points. 840 is
 *    700 × 1.2 against a Builders Hall granting +20%, and 960 is 800 × 1.2. So
 *    the base figure the token arithmetic needs is the card's divided by
 *    `(1 + buildersHallBonus)`, and multiplying it *again* — which is what the
 *    payout block did — inflates every downstream number by the bonus twice.
 * 2. The figure covers the tier the card itself names, and is not to be looked
 *    up under this script's own inference about how many tiers are banked. That
 *    lookup missed by one tier on every trial, fell through to the ladder, and
 *    is why the panel reported 2.4K against an announced 2,880.
 *
 * So the card's figure is taken as the trial's banked Guild Points whenever
 * there is one. Where there is none the ladder is used, and where the Builders
 * Hall bonus is unknown the base figure cannot be recovered at all — reported as
 * `needsBuildersHall` rather than guessed at, because the 1.2 that is true of
 * this guild is not true of any other.
 *
 * @param {Object} input - Inputs
 * @param {'skilling'|'combat'} input.type - Trial type
 * @param {number} input.bankedTiers - Tiers this trial has cleared, for the ladder fallback
 * @param {Object<string|number, number>} [input.pointsByTier] - Tier → the card's stated Guild Points
 * @param {number|null} [input.buildersHallBonus] - Builders Hall bonus as a fraction, null when unknown
 * @returns {{basePoints: number, guildPoints: number|null, source: 'ladder'|'game'|'mixed',
 *   interpretation: string|null, bonusKnown: boolean, needsBuildersHall: boolean, cardTier: number|null,
 *   ladder: number, quoted: {tier: number, statedPoints: number}|null}} What was banked and where it came from
 */
export function trialBankedBasePoints({
    type,
    bankedTiers,
    pointsByTier = {},
    buildersHallBonus = null,
    allowPartialTier = false,
} = {}) {
    const banked = Math.max(0, Math.floor(Number(bankedTiers) || 0));
    const ladder = trialBasePoints(type, banked);
    const bonusKnown = Number.isFinite(buildersHallBonus) && buildersHallBonus > -1;
    const scale = bonusKnown ? 1 + buildersHallBonus : null;
    const stated = (tier) => {
        const value = Number(pointsByTier?.[tier]);
        return Number.isFinite(value) ? value : null;
    };

    // The reading is taken from the highest tier the game has quoted, because
    // that is the one most likely to be unambiguous — tier 1 cannot tell the two
    // interpretations apart at all
    // Zero is not a figure the card is stating; it is a card with nothing to
    // state yet. A combat trial that has not started reads "0 pts", and letting
    // that into the comparison put "Trial Chameleon T1 states 0 pts, which is
    // neither the running total nor the per-tier step" on the screen of every
    // guild whose combat hour had not begun.
    const quoted = Object.keys(pointsByTier || {})
        .map(Number)
        .filter((tier) => Number.isFinite(tier) && stated(tier) > 0)
        .sort((a, b) => b - a);

    const reading = quoted.length
        ? interpretCardPoints({
              type,
              tier: quoted[0],
              statedPoints: stated(quoted[0]),
              buildersHallBonus,
              allowPartialTier,
          })
        : null;
    const interpretation = reading?.interpretation ?? null;
    const quotedAt = reading ? { tier: quoted[0], statedPoints: reading.statedPoints } : null;

    const fromLadder = {
        basePoints: ladder,
        guildPoints: bonusKnown ? ladder * scale : null,
        source: 'ladder',
        interpretation,
        bonusKnown,
        needsBuildersHall: Boolean(reading) && !bonusKnown,
        cardTier: quotedAt?.tier ?? null,
        ladder,
        quoted: quotedAt,
    };

    if (!reading) return fromLadder;
    // A card figure that cannot be divided back down to base is still worth
    // showing, but it cannot feed the token arithmetic
    if (!bonusKnown) return { ...fromLadder, guildPoints: reading.statedPoints };

    if (interpretation === 'marginal') {
        // Each tier's own step, added up to the tier the cards have reached,
        // with the ladder filling any tier whose card was never on screen
        const top = Math.max(quotedAt.tier, banked);
        let total = 0;
        let sawGame = false;
        let sawLadder = false;
        for (let tier = 1; tier <= top; tier += 1) {
            const value = stated(tier);
            if (value === null) {
                total += (tierMarginalPoints(type, tier) ?? 0) * scale;
                sawLadder = true;
            } else {
                total += value;
                sawGame = true;
            }
        }

        return {
            basePoints: total / scale,
            guildPoints: total,
            source: sawGame && sawLadder ? 'mixed' : sawGame ? 'game' : 'ladder',
            interpretation,
            bonusKnown,
            needsBuildersHall: false,
            cardTier: quotedAt.tier,
            ladder,
            quoted: quotedAt,
        };
    }

    // Cumulative, or a figure the ladder cannot explain: either way it is the
    // game stating what this trial has earned, and the announcements say the sum
    // of exactly these figures is what the guild is paid
    //
    // The base half is the one exception. Dividing a card by *today's* bonus
    // recovers the base exactly when one bonus applied throughout — which is
    // what `cumulative` means, so those are unchanged by definition — but a
    // total banked across a Builder's Hall upgrade is a mixture of two, and the
    // division then lands under the truth: 1,222 ÷ 1.12 is 1,091 where the tier
    // actually banked 1,100. That 9-point shortfall is real money, because
    // tokens are paid on base. The ladder is exact at every tier and is used
    // instead; the card still supplies the Guild Points, which are what the
    // guild's own announcement will state.
    //
    // A card figure is also a statement *about the tier it was read at*, and
    // the trial may have banked further since: a card quoted at T8 while
    // fourteen tiers stand banked is six tiers out of date, not the trial's
    // total. Observed live — "Guild Points banked 1,080" against a Trials tab
    // stating 1,800 — once the tier could advance without the card being
    // re-read. The ladder's own per-tier steps top the quoted figure up to the
    // banked count, which reproduces the refreshed card exactly: 1,080 + 6 ×
    // 100 × 1.2 = 1,800.
    const midTrialUpgrade = interpretation === 'mid-trial-upgrade';
    let topUp = 0;
    for (let tier = quotedAt.tier + 1; tier <= banked; tier += 1) {
        topUp += tierMarginalPoints(type, tier) ?? 0;
    }

    return {
        basePoints: (midTrialUpgrade ? reading.ladderCumulative : reading.basePoints) + topUp,
        guildPoints: reading.statedPoints + topUp * scale,
        // The base came from the ladder in the upgrade and top-up cases, and a
        // caption that says "from the cards" would be overstating it
        source: midTrialUpgrade || topUp > 0 ? 'mixed' : 'game',
        interpretation,
        bonusKnown,
        needsBuildersHall: false,
        cardTier: quotedAt.tier,
        ladder,
        quoted: quotedAt,
    };
}

/**
 * How much of the first tier's work each later tier adds.
 *
 * Derived, and exact on every observation there is. A live skilling trial was
 * watched through three tiers with two members signed up, and its pools read
 * 40,800 / 44,880 / 48,960 — which is 40,000 / 44,000 / 48,000 with the same
 * 1%-per-participant multiplier the combat side uses, and those are the first
 * tier's work plus a tenth of it per tier. Linear, not geometric, which is why
 * fitting a growth *factor* to two tiers was always going to drift.
 */
export const SKILLING_TIER_STEP = 0.1;

/**
 * The work one tier of a skilling trial needs.
 *
 * The counterpart of {@link module:./guild-trial-forecast.tierMonsterHp} for the
 * other half of a trial week, and derived the same way — from observations that
 * it reproduces exactly rather than from a curve fitted through them. A tier
 * actually read off the panel still wins; this is what fills in the tiers nobody
 * has seen yet, which before now was every tier past the second.
 *
 * @param {Object} input - Inputs
 * @param {number} input.baseWork - The first tier's work, before participants
 * @param {number} input.tier - The tier wanted
 * @param {number} [input.participants] - Members signed up
 * @returns {number|null} Work, or null on unusable input
 */
export function tierPoolWork({ baseWork, tier, participants = 0 } = {}) {
    if (!Number.isFinite(baseWork) || baseWork <= 0) return null;
    if (!Number.isFinite(tier) || tier < 1 || tier > TRIAL_MAX_TIER) return null;

    const byTier = 1 + SKILLING_TIER_STEP * (tier - 1);
    const byParty = 1 + PARTICIPANT_SCALE_STEP * Math.max(0, Number(participants) || 0);
    return baseWork * byTier * byParty;
}

/**
 * How much of a tier's total each kind's ladder puts on tier `t`, relative to
 * the first tier.
 *
 * `shape(1)` is 1 for both kinds, so a "base" is always *the first tier's
 * total before participants* whichever ladder it came from:
 *
 * - **Skilling**: `1 + 0.1 × (t − 1)` — the pool rule.
 * - **Combat**: `(100 + 10t) / 110` — the boss-health rule, `(10 + level)/110`
 *   with `level = 100 + 10 × (t − 1)`, confirmed to the unit on a recorded run
 *   (618,000 → 669,500 is exactly 120 → 130).
 *
 * @param {'skilling'|'combat'} kind - Which ladder
 * @returns {Function|null} `(tier) => factor`, or null for a kind with no ladder
 */
function ladderShape(kind) {
    if (kind === 'skilling') return (tier) => 1 + SKILLING_TIER_STEP * (tier - 1);
    if (kind === 'combat') {
        const atFirstTier = TRIAL_START_LEVEL + TRIAL_LEVEL_STEP;
        return (tier) => (TRIAL_START_LEVEL + TRIAL_LEVEL_STEP * tier) / atFirstTier;
    }
    return null;
}

/**
 * A tier's share of the first tier's total, on its kind's ladder.
 *
 * The exported face of {@link ladderShape}, and the whole reason a projection
 * can be walked for a trial whose work base is unknown: every pool on the
 * ladder is `base × party × shape(tier)`, so a ratio of two pools is a ratio of
 * two shapes and the base and the party size cancel out of it.
 *
 * Not clamped at {@link TRIAL_MAX_TIER}: the pools keep their arithmetic past
 * the top of the ladder even though the tier *level* stops rising there, and a
 * caller that wants the ladder's ceiling enforces it itself.
 *
 * @param {'skilling'|'combat'} kind - Which ladder
 * @param {number} tier - The tier wanted
 * @returns {number|null} The share, 1 at the first tier, or null on unusable input
 */
export function tierWorkShape(kind, tier) {
    const shape = ladderShape(kind);
    if (!shape || !Number.isFinite(tier) || tier < 1) return null;
    return shape(tier);
}

/**
 * The first tier's total, backed out of any tier that has been observed.
 *
 * A trial joined at tier three still knows what tier one needed, because the
 * step between tiers is known — so one reading anywhere on the ladder gives the
 * whole of it. Works for both kinds: a skilling pool backs out the skill's base
 * work, a combat health bar the encounter's first-tier health (572,000 at T1
 * with 4 signed up backs out Trial Chameleon's 550,000 exactly).
 *
 * @param {Array<{tier: number, total: number}>} observations - Pool or health totals seen
 * @param {number} [participants] - Members signed up
 * @param {'skilling'|'combat'} [kind] - Which ladder the totals sit on
 * @returns {number|null} The first tier's total, or null with nothing to derive from
 */
export function baseWorkFromObservations(observations, participants = 0, kind = 'skilling') {
    const byParty = 1 + PARTICIPANT_SCALE_STEP * Math.max(0, Number(participants) || 0);
    const shape = ladderShape(kind);
    if (!shape) return null;

    for (const observation of observations || []) {
        const tier = Number(observation?.tier);
        const total = Number(observation?.total);
        if (!Number.isFinite(tier) || tier < 1 || !Number.isFinite(total) || total <= 0) continue;
        return total / byParty / shape(tier);
    }
    return null;
}

/**
 * A tier's total from any known tier's total, by the exact ladder.
 *
 * Both trial kinds scale along a curve this codebase has already pinned down
 * exactly, and both curves are *ratios* between tiers — so one observed
 * `{tier, total}` anchor is enough to state every other tier, with no fitting:
 *
 * - **Skilling**: a pool is `base × (1 + 0.1 × (tier − 1)) × (1 + 0.01 ×
 *   participants)` (see {@link tierPoolWork}). The participant factor is common
 *   to every tier, so it cancels in the ratio and never needs to be known here.
 * - **Combat**: boss health scales with `10 + level` — the `(10 + level)/110`
 *   rule `guild-trial-forecast.js` derived and confirmed on two live tiers to
 *   the unit (618,000 → 669,500 is exactly 120 → 130). With `level = 100 +
 *   10 × (tier − 1)` that factor is `100 + 10 × tier`, and the `/110` cancels.
 *
 * The *nearest* anchor is used, as {@link projectTierTotal} does, so an anchor
 * actually observed at the asked-for tier is returned unchanged. This is what
 * the pace walk and the next-tier row now run on: the geometric fit it replaces
 * needed two observed tiers before it would say anything, and overshot even
 * then — a linear ladder read through a geometric fit drifts on every step.
 *
 * @param {Object} input - Inputs
 * @param {'skilling'|'combat'} input.kind - Which ladder
 * @param {Array<{tier: number, total: number}>} input.anchors - Tier totals known, any order
 * @param {number} input.tier - The tier wanted
 * @returns {number|null} The tier's total, or null without a usable anchor or ladder
 */
export function exactTierTotal({ kind, anchors = [], tier } = {}) {
    if (!Number.isFinite(tier) || tier < 1 || tier > TRIAL_MAX_TIER) return null;

    // Each kind's scaling factor; any common constant cancels in the ratio
    const shape = ladderShape(kind);
    if (!shape) return null;

    const usable = (anchors || []).filter(
        (anchor) =>
            Number.isFinite(anchor?.tier) &&
            anchor.tier >= 1 &&
            anchor.tier <= TRIAL_MAX_TIER &&
            Number(anchor?.total) > 0
    );
    if (!usable.length) return null;

    const anchor = usable.reduce((best, candidate) =>
        Math.abs(candidate.tier - tier) < Math.abs(best.tier - tier) ? candidate : best
    );
    return (Number(anchor.total) * shape(tier)) / shape(anchor.tier);
}

/**
 * How close to a whole tier a work-target reading has to land to be believed.
 *
 * Tight on purpose. The inputs to {@link tierFromWorkTarget} are a learned base
 * and a participant count, and a participant count that is off by one moves the
 * derived tier by roughly 0.1 — so a tolerance below half of that rejects a
 * miscounted party instead of stating a wrong tier with confidence.
 */
export const WORK_LADDER_TIER_TOLERANCE = 0.05;

/**
 * Which tier a trial is on, from nothing but its bar's target.
 *
 * The In Progress tab's card carries the bar and no tier, and the bar's
 * *target* identifies the tier uniquely once the first tier's total is known —
 * on either ladder:
 *
 * - **Skilling**: `target = base × (1 + 0.1 × (tier − 1)) × (1 + 0.01 × p)`,
 *   so `tier = 1 + (target / (base × (1 + 0.01 × p)) − 1) / 0.1`. The crafting
 *   base of 40,000 is confirmed across two guilds — 49,920 with 4 participants
 *   at T3 and 88,920 with 17 at T10 both back out to it exactly.
 * - **Combat**: the health bar's maximum is `base × ((100 + 10 × tier) / 110)
 *   × (1 + 0.01 × p)`, so `tier = 11 × ratio − 10`. Trial Chameleon's 572,000
 *   with 4 signed up is exactly the 550,000 base at T1.
 *
 * Accepted only when the arithmetic lands within
 * {@link WORK_LADDER_TIER_TOLERANCE} of a whole tier on the ladder. A skilling
 * target that fails gets one more chance with the party size treated as the
 * unknown it often is — the In Progress tab states no sign-up count — via the
 * joint search in {@link solveWorkLadder}; anything else returns null and the
 * tier stays honestly unknown.
 *
 * @param {Object} input - Inputs
 * @param {number} input.target - The bar's target (`targetWorkValue`, or the boss health maximum)
 * @param {number} input.baseWork - The first tier's total, before participants
 * @param {number|null} [input.participants] - Members signed up. Null when `baseWork` is one person's and the
 *   count is not known; 0 when `baseWork` or `target` needs no count
 * @param {number} [input.tolerance] - How far from a whole tier is still that tier
 * @param {'skilling'|'combat'} [input.kind] - Which ladder the target sits on
 * @returns {number|null} The tier, or null when the target fits no tier
 */
export function tierFromWorkTarget({
    target,
    baseWork,
    participants = 0,
    tolerance = WORK_LADDER_TIER_TOLERANCE,
    kind = 'skilling',
} = {}) {
    if (!Number.isFinite(target) || target <= 0) return null;
    if (!Number.isFinite(baseWork) || baseWork <= 0) return null;

    const byParty = 1 + PARTICIPANT_SCALE_STEP * Math.max(0, Number(participants) || 0);
    const ratio = target / (baseWork * byParty);
    // The closed-form inverse of `ladderShape`, per kind
    const exactTier =
        kind === 'combat'
            ? ((TRIAL_START_LEVEL + TRIAL_LEVEL_STEP) * ratio - TRIAL_START_LEVEL) / TRIAL_LEVEL_STEP
            : 1 + (ratio - 1) / SKILLING_TIER_STEP;
    const tier = Math.round(exactTier);

    // With the count unknown a whole tier is a coincidence of the party's own scale: T1 with ten signed
    // up is 1.1 of the base, exactly T2's step. Only the bare base itself can be read without a count
    const readable = participants !== null || tier === 1;
    if (readable && Math.abs(exactTier - tier) <= tolerance && tier >= 1 && tier <= TRIAL_MAX_TIER) return tier;

    // The participant count may be the thing that is wrong — unknown on the In
    // Progress tab, or stale off an old sign-up reading — and for a skilling
    // trial the target still factors: see {@link solveWorkLadder}
    if (kind !== 'skilling') return null;
    return solveWorkLadder({ target, baseWork })?.tier ?? null;
}

/**
 * The most participants a skilling trial is searched against.
 *
 * The game's own largest party: `partyCapForKind` is 20 slots plus the Skilling
 * Encampment's 2 a level over 20 levels. It may be generous and must never be
 * low: an extra candidate fit turns a unique answer into an honest unknown,
 * while a party past the bound loses its true fit and leaves a wrong one alone.
 */
export const MAX_TRIAL_PARTICIPANTS = 60;

/**
 * The tier **and** the party size, from nothing but a skilling bar's target.
 *
 * The In Progress tab carries no sign-up count, so a mid-trial join there had
 * a base and a target and still could not use them — `target = base ×
 * (1 + 0.1 × (t − 1)) × (1 + 0.01 × p)` has two unknowns. But both are small
 * integers, and the product usually factors uniquely: the live case, 51,360 on
 * a 40,000 base, is 1.284 = 1.2 × 1.07 — tier 3 with 7 signed up — and no
 * other `(t, p)` on either ladder produces it. Every candidate tier's implied
 * party size is rounded and verified against the target exactly (±1 for the
 * game's rounding); one surviving pair is an identification, and two or more
 * is an honest null — 52,800 is 1.1 × 1.2 and 1.2 × 1.1 alike, and nothing
 * may pick between them.
 *
 * The true `(t, p)` always reproduces its own target exactly, so for any party
 * up to `maxParticipants` it is among the fits: a unique fit is therefore the right one, never a guess that
 * happened to land.
 *
 * @param {Object} input - Inputs
 * @param {number} input.target - The bar's target
 * @param {number} input.baseWork - The skill's first-tier work
 * @param {number} [input.maxParticipants] - Largest party size searched
 * @param {number} [input.toleranceHp] - How far off the exact product a target may round
 * @returns {{tier: number, participants: number}|null} The unique solution, or null
 */
export function solveWorkLadder({ target, baseWork, maxParticipants = MAX_TRIAL_PARTICIPANTS, toleranceHp = 1 } = {}) {
    if (!Number.isFinite(target) || target <= 0) return null;
    if (!Number.isFinite(baseWork) || baseWork <= 0) return null;

    const fits = [];
    for (let tier = 1; tier <= TRIAL_MAX_TIER; tier += 1) {
        const byTier = 1 + SKILLING_TIER_STEP * (tier - 1);
        const participants = Math.round((target / (baseWork * byTier) - 1) / PARTICIPANT_SCALE_STEP);
        if (participants < 1 || participants > maxParticipants) continue;

        const predicted = baseWork * byTier * (1 + PARTICIPANT_SCALE_STEP * participants);
        if (Math.abs(predicted - target) <= toleranceHp) fits.push({ tier, participants });
    }

    return fits.length === 1 ? fits[0] : null;
}

/**
 * The Builders Hall bonus, read back out of the cards themselves.
 *
 * A last resort, and a surprisingly good one. A card states Guild Points and the
 * ladder states base points for the same tier, so their ratio *is* `1 + bonus` —
 * and the three cards seen on one day give 840/700, 1,080/900 and 960/800, which
 * are all exactly 1.2 across two trial types and three different tiers. That is
 * the guild's own Builder's Hall at Lv.10, recovered without the Buildings tab
 * ever being opened.
 *
 * It is deliberately hard to satisfy, because a wrong bonus here would corrupt
 * every token figure downstream. Every card must agree, the ratio must be a
 * whole number of 2% steps, and it must lie within the twenty levels a building
 * has. Anything else returns null and the caller reports the level as unknown.
 *
 * The step and the ceiling are the building's own, so a rebalance that changes
 * either does not turn this into a wrong answer: `guild-trials-store.js` reads
 * both off the game's `guildBuildingDetailMap` and passes them in, and the
 * confirmed constants stand in when there is no client data to read.
 *
 * @param {Array<{type: string, pointsByTier: Object}>} tiles - Trials with their stated points
 * @param {Object} [rules] - The building's own rules
 * @param {number} [rules.bonusPerLevel] - Bonus one level grants
 * @param {number} [rules.maxLevel] - Levels the building has
 * @returns {{bonus: number, level: number, ratio: number, cards: number}|null} The bonus, or null
 */
export function inferBuildersHallBonus(
    tiles,
    { bonusPerLevel = BUILDING_BONUS_PER_LEVEL, maxLevel = GUILD_BUILDING_MAX_LEVEL } = {}
) {
    const step = Number.isFinite(bonusPerLevel) && bonusPerLevel > 0 ? bonusPerLevel : BUILDING_BONUS_PER_LEVEL;
    const ceiling = (Number.isFinite(maxLevel) && maxLevel > 0 ? maxLevel : GUILD_BUILDING_MAX_LEVEL) * step;
    const ratios = [];
    for (const tile of tiles || []) {
        for (const [tier, points] of Object.entries(tile?.pointsByTier || {})) {
            const ladder = trialBasePoints(tile?.type, Number(tier));
            const stated = Number(points);
            if (!(ladder > 0) || !Number.isFinite(stated) || stated <= 0) continue;
            ratios.push(stated / ladder);
        }
    }
    if (!ratios.length) return null;

    const ratio = ratios[0];
    if (ratios.some((candidate) => Math.abs(candidate - ratio) > 0.005)) return null;

    const bonus = ratio - 1;
    if (bonus < 0 || bonus > ceiling + 1e-9) return null;

    const level = Math.round(bonus / step);
    if (Math.abs(level * step - bonus) > 0.001) return null;

    return { bonus: level * step, level, ratio, cards: ratios.length };
}

/**
 * Guild Points from base points.
 * @param {number} basePoints - Base points
 * @param {number} [buildersHallBonus] - Builders Hall bonus as a fraction (0.15 for +15%)
 * @returns {number} Guild Points
 */
export function guildPoints(basePoints, buildersHallBonus = 0) {
    const base = Number(basePoints) || 0;
    const bonus = Number.isFinite(buildersHallBonus) ? buildersHallBonus : 0;
    return base * (1 + bonus);
}

/**
 * Tokens paid to every eligible member once all trials have finished.
 * @param {number} basePoints - Total base points across the week's trials
 * @param {number} [treasuryBonus] - Treasury bonus as a fraction
 * @returns {number} Tokens per eligible member
 */
export function eligibleMemberTokens(basePoints, treasuryBonus = 0) {
    const base = Number(basePoints) || 0;
    const bonus = Number.isFinite(treasuryBonus) ? treasuryBonus : 0;
    return ELIGIBLE_TOKEN_SHARE * base * (1 + bonus);
}

/**
 * The whole payout picture for a set of trials.
 *
 * `bonusesKnown` is false when either building bonus was passed as null, which
 * is the state a player is in until they have opened the guild Buildings tab
 * once. The figures are still returned — they are simply the un-bonused ones,
 * and the caller is expected to say so.
 *
 * `basePointsOverride` on a trial is the game's own figure for what it has
 * banked, divided back down to base by {@link trialBankedBasePoints}. It wins
 * where it is present, because the card is the game talking about this trial and
 * the ladder is a rule reconstructed from the guide's prose.
 *
 * `guildPointsOverride` is the card's figure *as the card stated it*, and it is
 * the one number here that is known to be exactly right: four days of the
 * guild's chat announcements say the sum of the cards is the Guild Points
 * earned. Carrying it through rather than recomputing `base × (1 + hall)` keeps
 * the panel's total equal to the game's own to the digit, whatever rounding the
 * game does.
 *
 * The token half of the arithmetic is unchanged and now has its own check:
 * against those same four days, `0.5 × base × (1 + treasury)` reproduces the
 * announced 990, 880, 1,375 and 1,320 tokens per eligible member exactly, with
 * this guild's +20% Builders Hall and +10% Treasury. The apparent "×1.1 on top
 * of half the base" is the Treasury bonus — it is already in the model, and
 * nothing needed inventing to fit it.
 *
 * ## Why the Treasury needs no mixture handling, and the one way that could be
 * wrong
 *
 * The Builder's Hall does need it: Guild Points bank **live**, tier by tier, so a
 * Hall levelled mid-trial pays the early tiers at the old bonus and the late ones
 * at the new, and a card's total is a mixture of two (see
 * {@link MAX_MID_TRIAL_UPGRADE_LEVELS}). Tokens are not like that. They are paid
 * **once, at the end of the round**, against the summed base of the whole week —
 * so there is one moment at which the Treasury bonus applies and one level to
 * apply, which is the level now. A single multiplication is the whole of it.
 *
 * That rests on the game reading the Treasury at *payout* rather than
 * snapshotting it when the round begins. If it snapshots at the start instead, a
 * guild that levelled its Treasury mid-round would see this figure come out
 * slightly high — by 2% a level — against the payout the game actually
 * announces. Only a live payout following a mid-round Treasury upgrade can
 * settle it, and none has been observed. It is written down here rather than
 * guarded against, because guarding against it would mean picking one of the two
 * behaviours on no evidence.
 *
 * @param {Object} input - Inputs
 * @param {Array<{type: string, tiersCleared: number, name?: string, basePointsOverride?: number,
 *   guildPointsOverride?: number}>} input.trials - The week's trials
 * @param {number|null} [input.buildersHallBonus] - Builders Hall bonus fraction, null when unknown
 * @param {number|null} [input.treasuryBonus] - Treasury bonus fraction, null when unknown
 * @returns {{basePoints: number, guildPoints: number, eligibleTokens: number, participantBonusTokens: number,
 *   participantTokens: number, bonusesKnown: boolean, perTrial: Array<Object>}} Payout breakdown
 */
export function payoutProjection({ trials = [], buildersHallBonus = null, treasuryBonus = null } = {}) {
    const hallKnown = Number.isFinite(buildersHallBonus);
    const treasuryKnown = Number.isFinite(treasuryBonus);
    const hall = hallKnown ? buildersHallBonus : 0;
    const treasury = treasuryKnown ? treasuryBonus : 0;

    const perTrial = trials.map((trial) => {
        const override = Number(trial?.basePointsOverride);
        const statedGuildPoints = Number(trial?.guildPointsOverride);
        const rawBase = Number.isFinite(override) ? override : trialBasePoints(trial?.type, trial?.tiersCleared);
        // Test-server partial-tier credit: base points the caller has already
        // sized (via partialTierCredit × the tier's marginal points) for the
        // incomplete tier a trial ends on. Zero everywhere the rule is off, so
        // the whole-tier ladder is unchanged on the live server.
        const partial = Math.max(0, Number(trial?.partialBasePoints) || 0);
        const base = rawBase + partial;
        const bonusedBase = Number.isFinite(statedGuildPoints) ? statedGuildPoints : guildPoints(rawBase, hall);
        return {
            name: trial?.name ?? null,
            type: trial?.type ?? null,
            tiersCleared: Math.max(0, Math.floor(Number(trial?.tiersCleared) || 0)),
            basePoints: base,
            basePointsSource: Number.isFinite(override) ? 'game' : 'ladder',
            guildPoints: bonusedBase + guildPoints(partial, hall),
        };
    });

    const basePoints = perTrial.reduce((sum, trial) => sum + trial.basePoints, 0);
    const eligibleTokens = eligibleMemberTokens(basePoints, treasury);
    const participantBonusTokens = eligibleTokens * PARTICIPANT_BONUS_SHARE;

    return {
        basePoints,
        guildPoints: perTrial.reduce((sum, trial) => sum + trial.guildPoints, 0),
        eligibleTokens,
        participantBonusTokens,
        participantTokens: eligibleTokens + participantBonusTokens,
        bonusesKnown: hallKnown && treasuryKnown,
        perTrial,
    };
}

// ─── Participant scaling ────────────────────────────────────────────────────

/** How much one extra participant adds to monster HP or to required work */
export const PARTICIPANT_SCALE_STEP = 0.01;

/**
 * The multiplier a party of this size puts on monster HP or required work.
 * @param {number} participants - Signed-up participants
 * @returns {number} Multiplier, 1 for an empty or unknown party
 */
export function participantScale(participants) {
    const count = Number(participants);
    if (!Number.isFinite(count) || count <= 0) return 1;
    return 1 + PARTICIPANT_SCALE_STEP * count;
}

/**
 * Re-scale a total measured with one party size to a different one.
 *
 * Party size does not change within a week, so this exists mostly for the
 * "what if two more people signed up" question and for tests.
 *
 * @param {number} total - Observed total (HP or work)
 * @param {number} fromParticipants - Participants it was measured with
 * @param {number} toParticipants - Participants to re-scale to
 * @returns {number|null} Re-scaled total, or null on unusable input
 */
export function rescaleForParticipants(total, fromParticipants, toParticipants) {
    if (!Number.isFinite(total)) return null;
    const from = participantScale(fromParticipants);
    if (from <= 0) return null;
    return (total * participantScale(toParticipants)) / from;
}

// ─── Tier growth, measured ──────────────────────────────────────────────────

/**
 * Fit a per-tier growth factor to observed tier totals.
 *
 * Geometric rather than arithmetic because the observations span different tier
 * gaps — a jump from tier 3 to tier 6 carries three steps of growth, and
 * averaging raw ratios would weight it as one. Each consecutive pair
 * contributes `(b/a)^(1/gap)` and the result is the geometric mean of those.
 *
 * @param {Array<{tier: number, total: number}>} observations - Tier totals seen this trial
 * @returns {number|null} Growth factor per tier, or null with fewer than two distinct tiers
 */
export function estimateGrowthPerTier(observations) {
    const points = new Map();
    for (const observation of observations || []) {
        const tier = Number(observation?.tier);
        const total = Number(observation?.total);
        if (!Number.isFinite(tier) || !Number.isFinite(total) || total <= 0) continue;
        // Last writer wins: a later reading of the same tier is the better one
        points.set(tier, total);
    }

    const sorted = [...points.entries()].sort((a, b) => a[0] - b[0]);
    if (sorted.length < 2) return null;

    let logSum = 0;
    let steps = 0;
    for (let index = 1; index < sorted.length; index += 1) {
        const [tierA, totalA] = sorted[index - 1];
        const [tierB, totalB] = sorted[index];
        const gap = tierB - tierA;
        if (gap <= 0) continue;
        logSum += Math.log(totalB / totalA);
        steps += gap;
    }

    if (steps <= 0) return null;
    return Math.exp(logSum / steps);
}

/**
 * What a tier's total should be, extrapolated from what has been seen.
 *
 * Anchored on the *nearest* observation rather than the first, so a projection
 * one tier ahead compounds the fitted growth once rather than five times.
 *
 * @param {Object} input - Inputs
 * @param {Array<{tier: number, total: number}>} input.observations - Tier totals seen
 * @param {number} input.tier - Tier to project
 * @param {number} [input.growthPerTier] - Growth factor; fitted from the observations when omitted
 * @returns {number|null} Projected total, or null without an anchor and a growth factor
 */
export function projectTierTotal({ observations = [], tier, growthPerTier } = {}) {
    if (!Number.isFinite(tier)) return null;

    const usable = (observations || []).filter(
        (observation) => Number.isFinite(observation?.tier) && Number(observation?.total) > 0
    );
    if (!usable.length) return null;

    const exact = usable.filter((observation) => observation.tier === tier).pop();
    if (exact) return Number(exact.total);

    const growth = Number.isFinite(growthPerTier) ? growthPerTier : estimateGrowthPerTier(usable);
    if (!Number.isFinite(growth) || growth <= 0) return null;

    const anchor = usable.reduce((best, observation) =>
        Math.abs(observation.tier - tier) < Math.abs(best.tier - tier) ? observation : best
    );
    return Number(anchor.total) * Math.pow(growth, tier - anchor.tier);
}

/**
 * The next tier's total, with the party's own 1%-per-head penalty already in it.
 *
 * The observed totals already include that penalty — they are what the party is
 * fighting — so this does not re-apply it. `participants` is carried through
 * only so a caller can show "and 21 people put +21% on that" beside the figure.
 *
 * @param {Object} input - Inputs
 * @param {Array<{tier: number, total: number}>} input.observations - Tier totals seen
 * @param {number} input.currentTier - Tier now in progress
 * @param {number} [input.participants] - Signed-up participants, for the returned penalty
 * @returns {{tier: number, level: number|null, total: number, participantPenalty: number,
 *   growthPerTier: number}|null} The next tier, or null at the top of the ladder or without a fit
 */
export function nextTierPreview({ observations = [], currentTier, participants = 0 } = {}) {
    if (!Number.isFinite(currentTier)) return null;
    const tier = currentTier + 1;
    if (tier > TRIAL_MAX_TIER) return null;

    const growthPerTier = estimateGrowthPerTier(observations);
    const total = projectTierTotal({ observations, tier, growthPerTier });
    if (!Number.isFinite(total) || !Number.isFinite(growthPerTier)) return null;

    return {
        tier,
        level: levelFromTier(tier),
        total,
        participantPenalty: participantScale(participants) - 1,
        growthPerTier,
    };
}

// ─── Rates from samples ─────────────────────────────────────────────────────

/**
 * The trailing run of samples that moves one way.
 *
 * A pool bar resets to zero and a boss bar jumps back to full when a tier is
 * cleared, and a rate fitted across that jump is meaningless. Walking back from
 * the newest sample and stopping at the first move against `direction` leaves
 * exactly the current tier's readings.
 *
 * @param {Array<{t: number, value: number}>} samples - Samples, oldest first
 * @param {1|-1} direction - +1 for a value that rises (a pool), -1 for one that falls (boss HP)
 * @returns {Array<{t: number, value: number}>} The trailing monotonic run, newest last
 */
export function trailingRun(samples, direction) {
    const list = (samples || []).filter((sample) => Number.isFinite(sample?.t) && Number.isFinite(sample?.value));
    if (list.length < 2) return list;

    let start = list.length - 1;
    for (let index = list.length - 1; index > 0; index -= 1) {
        const step = (list[index].value - list[index - 1].value) * direction;
        if (step < 0) break;
        start = index - 1;
    }
    return list.slice(start);
}

/**
 * How fast a value is moving, per millisecond, over its current run.
 *
 * Returned unsigned and in the direction asked for: a pool that gained 1,000 in
 * ten seconds and a boss that lost 1,000 in ten seconds both read 0.1.
 *
 * @param {Array<{t: number, value: number}>} samples - Samples, oldest first
 * @param {1|-1} direction - +1 for a rising value, -1 for a falling one
 * @returns {number|null} Units per millisecond, or null without two samples spanning real time
 */
export function ratePerMs(samples, direction) {
    const run = trailingRun(samples, direction);
    if (run.length < 2) return null;

    const first = run[0];
    const last = run[run.length - 1];
    const spanMs = last.t - first.t;
    if (spanMs <= 0) return null;

    const moved = (last.value - first.value) * direction;
    if (moved <= 0) return null;
    return moved / spanMs;
}

/**
 * Time to cover a remaining amount at a measured rate.
 * @param {number} remaining - Units left
 * @param {number|null} rate - Units per millisecond
 * @returns {number|null} Milliseconds, or null without a usable rate
 */
export function etaMs(remaining, rate) {
    if (!Number.isFinite(remaining) || remaining < 0) return null;
    if (!Number.isFinite(rate) || rate <= 0) return null;
    return remaining / rate;
}

/**
 * How far apart two boss readings may be and still count as watched between.
 * Samples land every five seconds while a bar is on screen; a minute bridges a
 * redraw or a tier's gap between bars, and nothing longer is a watched fight.
 */
const UNWATCHED_GAP_MS = 60_000;

/**
 * The most one combat tier can grow its boss over the last: the first step,
 * Lv.110 → Lv.120. Every later step is smaller, so a rise past this (with the
 * same slack the fitted check allows) is not one tier.
 */
const COMBAT_LARGEST_STEP = (TRIAL_START_LEVEL + 2 * TRIAL_LEVEL_STEP) / (TRIAL_START_LEVEL + TRIAL_LEVEL_STEP);

/**
 * How much of a boss's health the party has taken off, per millisecond.
 *
 * Separate from {@link ratePerMs} because a combat trial's bar does not behave
 * like a pool's. Confirmed from a live client: the In Progress combat card
 * carries **two** bars, the boss's health and the boss's mana, and it is the
 * first of them that damage is measured on — the second moves for reasons that
 * have nothing to do with the party's DPS.
 *
 * The harder half is that a combat trial is a *ladder of bosses*, not one bar
 * running down. The observed pair of readings straddles a tier clear:
 *
 * ```
 * 23,031 / 618,000   ← tier 2's boss, nearly dead
 * 506,273 / 669,500  ← tier 3's boss, already damaged (and 669,500 is the ladder step up from 618,000)
 * ```
 *
 * Reading that as "health rose, so the party dealt no damage" is what a
 * monotonic run does with it, and it is why a combat card could never produce a
 * rate: the classifier looked for a bar that *falls*, and across a tier boundary
 * neither of them does. Damage is therefore accumulated pair by pair:
 *
 * - **Within a tier** — same maximum: count health lost and skip health gained
 *   from a boss heal.
 * - **Across a boundary** — the maximum changed: what was left
 *   of the old boss (`before.current`) plus what has already come off the new
 *   one (`after.max - after.current`).
 *
 * A boundary the readings straddle may have been *more than one* tier, and
 * nothing in a pair of readings can say so on its own. Where a growth factor has
 * been fitted the jump is checked against it; where it has not, or where the
 * jump is too large for one step, `multiTier` is returned true and the caller is
 * expected to caption the figure as a lower bound rather than quietly under-report
 * a party's damage.
 *
 * The exception is a pair more than `gapMs` apart: that is a stretch nobody was
 * reading (the fight view shut, the tab left), and a boundary across it that the
 * fitted growth shows to be several tiers hides whole bosses. Its damage is
 * unknown rather than small, so the pair is left out of both the damage and the
 * time — counting it would spread the watched minutes' damage over the
 * unwatched ones — and counted in `unwatched`.
 *
 * ## A changed maximum is not always a clear
 *
 * A multi-monster wave (two Trial Badgers) is read two ways under one card:
 * one Badger's own bar on the In Progress tab, and the spectator stream's sum
 * of the wave grafted onto the Trials tab. Paired across a switch, 485,760 →
 * 971,520 read as a boss cleared and added a whole wave of damage that nobody
 * dealt, and the switch back added another; "Party DPS 1.8K" beside a split
 * of 281. So:
 *
 * - A sample may carry a `scale` (the reading's source), and is only ever
 *   paired with the previous sample **of the same scale**. Untagged samples
 *   are all one scale, as before.
 * - A **falling** maximum is never a clear, whatever the gap: tiers only
 *   grow. The pair is left out and counted in `rescaled`.
 * - With no fitted growth, an **untagged** pair rising more than the ladder's
 *   largest single step (Lv.110 → Lv.120, with the fitted check's slack) is a
 *   change of scale rather than a watched clear, and is left out the same way.
 *   A pair on one stated scale cannot be a change of scale, so a large rise
 *   there is several tiers cleared and is counted as a lower bound.
 *
 * @param {Array<{t: number, current: number, max: number, scale?: string}>} samples - Boss health readings, any order
 * @param {Object} [options] - Options
 * @param {number|null} [options.growthPerTier] - Fitted per-tier growth, for the single-step check
 * @param {number} [options.windowMs] - Ignore readings older than this before the newest
 * @param {number} [options.gapMs] - A pair further apart than this was not watched in between
 * @returns {{rate: number|null, damage: number, spanMs: number, boundaries: number, multiTier: boolean,
 *   unwatched: number, rescaled: number, samples: number}} The measurement
 */
export function combatDamageRate(
    samples,
    { growthPerTier = null, windowMs = TRIAL_ACTIVE_MS, gapMs = UNWATCHED_GAP_MS } = {}
) {
    const usable = (samples || [])
        .filter((sample) => Number.isFinite(sample?.t) && Number.isFinite(sample?.current) && Number(sample?.max) > 0)
        .sort((a, b) => a.t - b.t);

    // A trial runs an hour, so a reading older than that belongs to a different
    // trial and folding it in would average two events together
    const newest = usable.length ? usable[usable.length - 1].t : 0;
    const window = Number.isFinite(windowMs) ? usable.filter((sample) => newest - sample.t <= windowMs) : usable;

    const nothing = {
        rate: null,
        damage: 0,
        spanMs: 0,
        boundaries: 0,
        multiTier: false,
        unwatched: 0,
        rescaled: 0,
        samples: window.length,
    };
    if (window.length < 2) return nothing;

    let damage = 0;
    let spanMs = 0;
    let boundaries = 0;
    let multiTier = false;
    let unwatched = 0;
    let rescaled = 0;
    // The previous reading of each scale: a sample is only paired with one of
    // its own kind, never with the other source's reading in between
    const lastByScale = new Map();

    for (const after of window) {
        const scale = after.scale ?? null;
        const before = lastByScale.get(scale);
        lastByScale.set(scale, after);
        if (!before) continue;
        const pairMs = after.t - before.t;
        // Each trial tier increases the boss's maximum HP. A rising current HP
        // with the same maximum is a heal, not a new tier; treating it as a
        // boundary adds almost an entire boss bar to the measured damage.
        const cleared = after.max !== before.max;

        if (!cleared) {
            damage += Math.max(0, before.current - after.current);
            spanMs += pairMs;
            continue;
        }

        // One step up the ladder, or several? Only a fitted growth factor can
        // answer that, and a boss *smaller* than the last one is not a step at
        // all — tiers only grow, so a falling maximum is a reading of something
        // else (one monster of a wave after the wave's sum), at any gap
        const ratio = after.max / before.max;
        const step = Number.isFinite(growthPerTier) && growthPerTier > 1 ? growthPerTier : null;
        if (ratio < 1 || (!step && scale === null && ratio > Math.pow(COMBAT_LARGEST_STEP, 1.5))) {
            rescaled += 1;
            continue;
        }
        const pairMultiTier = !step || ratio > Math.pow(step, 1.5);
        // Only a jump *shown* to be more than one step is dropped: with no fitted
        // growth a single tier cleared across the gap is as likely, and that pair
        // is exact — the recorded 414 s pair across T2 → T3 is one
        const shownMultiTier = step !== null && ratio > Math.pow(step, 1.5);

        if (shownMultiTier && Number.isFinite(gapMs) && pairMs > gapMs) {
            unwatched += 1;
            continue;
        }

        boundaries += 1;
        damage += before.current + (after.max - after.current);
        spanMs += pairMs;
        if (pairMultiTier) multiTier = true;
    }

    if (spanMs <= 0 || damage <= 0) {
        return { ...nothing, damage, spanMs, boundaries, multiTier, unwatched, rescaled };
    }

    return {
        rate: damage / spanMs,
        damage,
        spanMs,
        boundaries,
        multiTier,
        unwatched,
        rescaled,
        samples: window.length,
    };
}

// ─── Pace ───────────────────────────────────────────────────────────────────

/**
 * How far up the ladder this trial gets before its hour runs out.
 *
 * Walks the ladder at the measured rate, spending the current tier's *remaining*
 * work first and each later tier's projected total after it, and stops at the
 * first tier that does not fit in the time left. A tier only counts as cleared
 * when it fits whole — the partial progress into the tier that did not is
 * reported separately as `partialFraction` for the partial-tier payout estimate.
 *
 * @param {Object} input - Inputs
 * @param {number} input.currentTier - Tier now in progress
 * @param {number} input.remainingInTier - Work or HP left in it
 * @param {number|null} input.rate - Units per millisecond
 * @param {number} input.timeLeftMs - Active time left in the trial
 * @param {Function} input.totalForTier - `(tier) => number|null`, the work a tier needs
 * @param {number} [input.tiersAlreadyCleared] - Tiers this trial has already banked
 * @returns {{finalTier: number|null, tiersCleared: number, clears: Array<{tier: number, atMs: number}>,
 *   partialFraction: number, limitedBy: string}|null} Projection, or null without a rate
 */
export function projectPace({
    currentTier,
    remainingInTier,
    rate,
    timeLeftMs,
    totalForTier,
    tiersAlreadyCleared = 0,
} = {}) {
    if (!Number.isFinite(currentTier) || !Number.isFinite(remainingInTier)) return null;
    if (!Number.isFinite(rate) || rate <= 0) return null;
    if (!Number.isFinite(timeLeftMs) || timeLeftMs < 0) return null;

    const clears = [];
    let spentMs = 0;
    let tier = currentTier;
    let need = Math.max(0, remainingInTier);
    let partialFraction = 0;
    let limitedBy = 'time';

    while (tier <= TRIAL_MAX_TIER) {
        const takesMs = need / rate;
        if (spentMs + takesMs > timeLeftMs) {
            const affordable = (timeLeftMs - spentMs) * rate;
            const total = tier === currentTier && typeof totalForTier === 'function' ? totalForTier(tier) : need;
            if (Number.isFinite(total) && total > 0) {
                const alreadyDone = Math.max(0, total - need);
                partialFraction = Math.min(1, Math.max(0, (alreadyDone + affordable) / total));
            } else {
                // Without the tier's total, only the share of its remaining
                // work that fits is knowable.
                partialFraction = need > 0 ? Math.min(1, Math.max(0, affordable / need)) : 0;
            }
            break;
        }

        spentMs += takesMs;
        clears.push({ tier, atMs: spentMs });

        if (tier === TRIAL_MAX_TIER) {
            limitedBy = 'ladder';
            break;
        }

        const nextTotal = totalForTier ? totalForTier(tier + 1) : null;
        if (!Number.isFinite(nextTotal) || nextTotal <= 0) {
            limitedBy = 'unknown-next-tier';
            break;
        }

        tier += 1;
        need = nextTotal;
    }

    const finalTier = clears.length ? clears[clears.length - 1].tier : null;
    return {
        finalTier,
        tiersCleared: tiersAlreadyCleared + clears.length,
        clears,
        partialFraction,
        limitedBy,
    };
}

// ─── The trial week ─────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Which of two saved measurements of one trial to keep, for the same encounter in the same cycle.
 *
 * Two alts or two devices can each have watched it, one of them only part of it: the
 * one that saw more damage is the fuller. On equal totals, the later (a name settled, a
 * fight ended a second time).
 *
 * @param {Object|null|undefined} a - `{measured: {name: {damage}}, endedAt}`
 * @param {Object|null|undefined} b - The same
 * @returns {Object|null|undefined} One of the two, whichever is there when only one is
 */
export function fullerSavedFight(a, b) {
    if (!a) return b;
    if (!b) return a;
    const total = (fight) =>
        Object.values(fight.measured || {}).reduce((sum, row) => sum + (Number(row?.damage) || 0), 0);
    const difference = total(b) - total(a);
    if (difference) return difference > 0 ? b : a;
    return (Number(b.endedAt) || 0) >= (Number(a.endedAt) || 0) ? b : a;
}

/**
 * The most recent Friday 00:00 UTC at or before `now`.
 * @param {number} [now] - Clock, in ms
 * @returns {number} Week start, in ms
 */
export function trialWeekStart(now = Date.now()) {
    const date = new Date(now);
    const midnightUTC = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const daysSinceReset = (date.getUTCDay() - WEEKLY_RESET_UTC_DAY + 7) % 7;
    return midnightUTC - daysSinceReset * DAY_MS;
}

/**
 * When the current trial week ends.
 * @param {number} [now] - Clock, in ms
 * @returns {number} Week end, in ms
 */
export function trialWeekEnd(now = Date.now()) {
    return trialWeekStart(now) + WEEK_MS;
}

/**
 * Time left before the weekly reset.
 * @param {number} [now] - Clock, in ms
 * @returns {number} Milliseconds until Friday 00:00 UTC
 */
export function msUntilWeekReset(now = Date.now()) {
    return trialWeekEnd(now) - now;
}

/**
 * Active time left in a trial that started at a known moment.
 * @param {number} startedAtMs - When the trial started
 * @param {number} [now] - Clock, in ms
 * @returns {number|null} Milliseconds left, clamped at zero; null without a start time
 */
export function trialTimeLeftMs(startedAtMs, now = Date.now()) {
    if (!Number.isFinite(startedAtMs)) return null;
    return Math.max(0, TRIAL_ACTIVE_MS - (now - startedAtMs));
}
