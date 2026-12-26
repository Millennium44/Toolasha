/**
 * The attendance and contribution ledger: who actually turned up, over months.
 *
 * `guild-trials-store.js` archives four cycles and then forgets. That is the
 * right budget for a panel that draws last week's tiers beside this week's, and
 * it is the wrong one for the question a guild leader actually asks — "who has
 * been showing up, and who has been carrying it?" — because four cycles is a
 * month and a month is not long enough to tell a bad week from a member who
 * stopped coming.
 *
 * So the figures a finished trial produced are folded, once, into a *separate*
 * and much longer-lived tally the moment the recorder closes a session. The
 * archive keeps whole cycles and expires them; this keeps one small row per
 * member per cycle and keeps {@link MAX_LEDGER_CYCLES} of them.
 *
 * ## One record per cycle, which is what makes the write small
 *
 * A ledger in a single key would rewrite every cycle ever recorded each time a
 * trial ended — the write amplification `utils/chunked-history.js` exists to
 * end, in a store whose key budget is measured in hundreds. A cycle is the
 * natural chunk: a finished trial only ever touches the cycle it happened in,
 * so the write is one record holding a couple of dozen member rows, and the key
 * count grows with calendar weeks rather than with trials.
 *
 * Keyed per guild with a per-character fallback, exactly as
 * `guildTrialsStorageKey` is and for the same reported reason: two characters in
 * one tab must never read each other's guilds back.
 *
 * ## What a contribution is, and what it is not
 *
 * The recorder's snapshots are *cumulative for the session*, so the last one is
 * the session's totals and a reader diffs consecutive snapshots rather than
 * summing them. A trial's contribution is therefore read off the final snapshot
 * alone — damage, healing, damage taken, deaths, and the mana figures
 * `guild-trial-support.js` measures.
 *
 * Shares are never stored. A stored percentage cannot be re-windowed: a member
 * who did 30% of one trial and 10% of another did not do 20% of the two unless
 * the two were the same size. Raw totals are kept per member and per cycle, and
 * every share on screen is computed from the sums of whichever window is being
 * looked at.
 *
 * ## Participation, and why "absent" is a claim this can rarely make
 *
 * A cycle runs *many* trials — four skilling ones and several combat ones — and
 * a character signs up for one of each. This client spectates at most one fight,
 * so the members of every other trial are invisible to the recorder. Counting
 * "seen in a trial I watched" over "trials I watched" therefore reported every
 * member of the *other* boss fight as a no-show at 0%, which is the bug this
 * module was reported for.
 *
 * Signing up *is* taking part: the game auto-places a signed-up character into
 * their trial's fight, so there is no showing-up step to miss. Participation is
 * consequently a fact about the sign-up sheet, and the sign-up sheet is on the
 * socket for the whole guild — `signedUpSkillingTrialHrid` and
 * `signedUpCombatTrialHrid` on every guild character, kept current by
 * `guild-xp-tracker.js` whether or not any trial tab is open. {@link
 * signupParticipation} turns that into a per-trial roster, and
 * {@link accrueTrial} writes it into the cycle beside the watched fight.
 *
 * So a cycle carries two kinds of evidence, and {@link foldLedgerCycles} keeps
 * them apart:
 *
 * - **A participation roster** for a trial (sign-ups, or the server's own
 *   end-of-trial stats for an encounter) settles every member at once: on the
 *   list is participation, off it is genuine absence.
 * - **A watched fight** with no roster beside it only ever proves *presence*.
 *   A member it did not name may have been in another trial entirely, so their
 *   participation in that one is **unknown** — never absence.
 *
 * Every row therefore carries `participated` over `observable` rather than
 * `trials` over `trialsRun`, `unknownTrials` counts what no evidence covers, and
 * `absent` is set only where a roster actually proves it. An archived cycle from
 * before any of this was recorded carries no roster, so it can only ever say
 * "seen in the ones it saw" — it is read that way rather than retro-judged.
 */

import storage from '../../core/storage.js';
import { TRIAL_ACTIVE_MS, trialFromHrid, trialWeekStart } from './guild-trials-math.js';
import { isUnnamedRowName } from './guild-trial-units.js';
import { getScheduleHourOffset } from './guild-trial-schedule.js';
import { isTestServer } from '../../utils/game-server.js';
import { registerSyncMerge, registerSyncRetention } from '../../utils/sync-merge-registry.js';
import { nameKey } from './name-key.js';

/** Object store the ledger lives in — shared with the rest of the guild history */
export const LEDGER_STORE = 'guildHistory';

/** Key prefix; the scope and the cycle are appended */
export const LEDGER_KEY_PREFIX = 'guildTrialLedger';

/** The separator between the scope and the cycle stamp in a key */
const CYCLE_SEPARATOR = '__';

/**
 * How many cycles the ledger keeps.
 *
 * Half a year. Long enough that "has not turned up since spring" is a thing the
 * table can say, short enough that a guild's whole ledger is a few dozen small
 * records rather than an unbounded pile.
 */
export const MAX_LEDGER_CYCLES = 26;

/**
 * A ledger cycle key's scope and week start, or null for anything else.
 * @param {string} key - Storage key
 * @returns {{group: string, order: number}|null} The scope's window and the week start
 */
function parseLedgerKey(key) {
    const match = /^guildTrialLedger_(.+)__(\d+)$/.exec(key);
    return match ? { group: match[1], order: Number(match[2]) } : null;
}

/*
 * The cap, told to sync. A week pruned past the cap stayed in the gist (the upload merge keeps every key only
 * the gist holds), came back on every pull and was pruned again by the next record.
 */
registerSyncRetention({
    store: 'guildHistory',
    prefix: 'guildTrialLedger_',
    parse: parseLedgerKey,
    keep: MAX_LEDGER_CYCLES,
});

/**
 * How far apart two readings of one trial's start can lie.
 *
 * A trial's cycle is anchored on its fight start (see {@link trialCycleAnchor}),
 * which is the game's `combatStartTime` where one was seen and this client's
 * first sight of the fight otherwise — up to the trial's hour later. The quarter
 * hour covers transitions and clock skew between the two.
 */
export const TRIAL_CYCLE_SPAN_MS = TRIAL_ACTIVE_MS + 15 * 60_000;

/**
 * When a watched fight started, as a cycle identity.
 *
 * The game's own `combatStartTime` (`fightStartMs`) where a tier opening was
 * seen; otherwise when this client first saw the fight (`fightSeenAt`), which
 * the damage module restamps for each new fight and carries through a reload.
 *
 * @param {Object|null} breakdown - `guildTrialDamage.breakdown()`
 * @returns {number|null} Epoch ms, or null when no fight is held
 */
export function trialCycleAnchor(breakdown) {
    if (Number.isFinite(breakdown?.fightStartMs) && breakdown.fightStartMs > 0) return breakdown.fightStartMs;
    if (Number.isFinite(breakdown?.fightSeenAt) && breakdown.fightSeenAt > 0) return breakdown.fightSeenAt;
    return null;
}

/**
 * Whether two cycle anchors can be the same trial.
 *
 * An anchor missing on either side cannot tell two cycles apart, so it answers
 * yes: the one-trial-per-encounter-per-week rule then applies as it always did.
 *
 * @param {number|null|undefined} a - A {@link trialCycleAnchor}
 * @param {number|null|undefined} b - Another
 * @returns {boolean}
 */
export function sameTrialCycle(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
    return Math.abs(a - b) <= TRIAL_CYCLE_SPAN_MS;
}

/** The windows the table offers, in cycles. `null` is everything kept. */
export const LEDGER_WINDOWS = [
    { key: '4', label: 'Last 4 cycles', cycles: 4 },
    { key: '12', label: 'Last 12 cycles', cycles: 12 },
    { key: 'all', label: 'All cycles', cycles: null },
];

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * The UTC hour the test server's skilling trial starts when the game has not stated a schedule offset.
 *
 * The game states it as `trialScheduleHourOffset` (see guild-trial-schedule.js): whole hours after the cycle's
 * midnight UTC at which the skilling hour begins, the combat hour following it. This is the value that was
 * assumed before anything read the field — 21 — and every anchored fight in the stored ledger starts at
 * 22:00:17, which agrees. It applies only when no offset is held.
 */
export const ASSUMED_TEST_SKILLING_HOUR_UTC = 21;

/** The UTC hour a daily combat trial starts under the assumed offset */
export const TEST_SERVER_COMBAT_HOUR_UTC = ASSUMED_TEST_SKILLING_HOUR_UTC + 1;

/** Most cycles a window enumerates, so a corrupt stamp far in the past cannot spin it */
const MAX_WINDOW_SLOTS = 1000;

/**
 * The scheduled cycle a moment belongs to.
 *
 * Live runs one cycle a trial week and `from` is that week's start, the stamp a live record is stored under, so
 * it never moves with the schedule offset; the cycle opens `hourOffset` hours after it. The test server runs
 * one a day: a moment belongs to the cycle whose combat start lies within half a day of it, so a fight anchor,
 * or an `at` from late in the combat hour, lands on its own day. The combat hour is the skilling hour
 * (`hourOffset`) plus one, and the cycle opens at the skilling hour. `from` there is a derived boundary, not a
 * stored key: records are filed by week and told apart by their own fight anchors.
 *
 * @param {number} at - Epoch ms
 * @param {boolean} daily - Whether cycles are daily (the test server)
 * @param {number|null} [hourOffset] - The guild's schedule hour offset (0 is a real value); defaults to the
 *   one the game stated, and to the previous assumption when it has not stated one
 * @returns {{from: number, opens: number, end: number, assumed: boolean}} The cycle's assignment boundary,
 *   when it begins, when it has run, and whether the start came from the assumption rather than the game
 */
export function scheduledCycle(at, daily, hourOffset = getScheduleHourOffset()) {
    const stated = Number.isFinite(hourOffset);
    if (!daily) {
        const from = trialWeekStart(at);
        // Unstated, a live cycle opens at its start, as it was always taken to
        return { from, opens: from + (stated ? hourOffset * 3_600_000 : 0), end: from + WEEK_MS, assumed: !stated };
    }
    const skilling = stated ? hourOffset : ASSUMED_TEST_SKILLING_HOUR_UTC;
    const offset = (skilling + 1) * 3_600_000;
    const combat = Math.floor((at - offset + DAY_MS / 2) / DAY_MS) * DAY_MS + offset;
    return {
        from: combat - DAY_MS / 2,
        opens: combat - TRIAL_ACTIVE_MS,
        end: combat + TRIAL_ACTIVE_MS,
        assumed: !stated,
    };
}

/**
 * The scheduled cycles a window covers, whether or not anything recorded them.
 *
 * "Last N cycles" is the N most recent cycles that have run, plus the one
 * running now where there is one, so the coverage it reads is out of N. With no
 * count, the window runs from the cycle holding `since` (the oldest record in
 * view) to now.
 *
 * @param {number|null} count - Cycles run in the window; null for everything since `since`
 * @param {Object} [options] - Context
 * @param {number} [options.now] - Clock
 * @param {boolean} [options.daily] - Whether cycles are daily; the test server, by default
 * @param {number|null} [options.since] - Start of an open window
 * @returns {Array<{from: number, opens: number, end: number}>} Cycles, oldest first
 */
export function ledgerWindowCycles(count, { now = Date.now(), daily = isTestServer(), since = null } = {}) {
    const step = daily ? DAY_MS : WEEK_MS;
    let newest = scheduledCycle(now, daily);
    if (now < newest.opens) newest = scheduledCycle(newest.from - step / 2, daily);

    const windowed = Number.isFinite(count) && count > 0;
    if (!windowed && !Number.isFinite(since)) return [];
    const oldestFrom = windowed ? null : scheduledCycle(Math.min(since, now), daily).from;

    const slots = [];
    let ran = 0;
    for (let slot = newest; slots.length < MAX_WINDOW_SLOTS; slot = scheduledCycle(slot.from - step / 2, daily)) {
        if (!windowed && slot.from < oldestFrom) break;
        slots.push(slot);
        if (now >= slot.end) ran += 1;
        if (windowed && ran >= count) break;
    }
    return slots.reverse();
}

/**
 * Where a ledger cycle's trials sit in time, for matching it to a scheduled cycle.
 * @param {Object} cycle - A cycle record
 * @returns {number[]} Each trial's fight anchor or recorded time, or the cycle's own anchor
 */
function cyclePlaces(cycle) {
    const places = (Array.isArray(cycle?.trials) ? cycle.trials : [])
        .map((trial) =>
            Number.isFinite(trial?.cycleAt) ? trial.cycleAt : Number.isFinite(trial?.at) ? trial.at : null
        )
        .filter((place) => place !== null);
    if (!places.length && Number.isFinite(cycle?.cycleAt)) places.push(cycle.cycleAt);
    return places;
}

/**
 * The scope a ledger record belongs to.
 *
 * The guild's name where it is known, because the ledger is a fact about the
 * guild and not about whichever alt had the panel open. Before the name has
 * arrived it falls back to the *character*, never to one shared bucket — the
 * data leak `guildTrialsStorageKey` documents at length.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback
 * @returns {string} A scope token
 */
export function ledgerScope(guildName, characterId = null) {
    if (guildName) return String(guildName);
    if (characterId === null || characterId === undefined) return 'default';
    return `char_${characterId}`;
}

/**
 * The key one cycle's ledger record lives under.
 *
 * @param {string} scope - From {@link ledgerScope}
 * @param {number} weekStart - The cycle's week start, in ms
 * @returns {string} Storage key
 */
export function ledgerCycleKey(scope, weekStart) {
    return `${LEDGER_KEY_PREFIX}_${scope}${CYCLE_SEPARATOR}${weekStart}`;
}

/**
 * The cycle stamps a set of store keys holds for one scope.
 *
 * The stamp is what follows the last `__`, so a guild whose name contains an
 * underscore still parses. A key whose tail is not a number is not one of ours
 * and is skipped rather than guessed at.
 *
 * @param {Array<string>} keys - Keys from the store
 * @param {string} scope - From {@link ledgerScope}
 * @returns {number[]} Week starts, oldest first
 */
export function ledgerCyclesInKeys(keys, scope) {
    const wanted = `${LEDGER_KEY_PREFIX}_${scope}${CYCLE_SEPARATOR}`;
    const stamps = [];
    for (const key of keys || []) {
        if (typeof key !== 'string' || !key.startsWith(wanted)) continue;
        const stamp = Number(key.slice(wanted.length));
        if (Number.isFinite(stamp)) stamps.push(stamp);
    }
    return stamps.sort((a, b) => a - b);
}

/**
 * An empty cycle record.
 * @param {number} weekStart - Week start, in ms
 * @param {string} scope - From {@link ledgerScope}
 * @returns {Object} A fresh record
 */
export function emptyLedgerCycle(weekStart, scope = 'default') {
    return { weekStart, scope, trials: [], members: {}, participation: {} };
}

/**
 * The per-trial rosters the guild's own sign-up sheet states.
 *
 * Every guild character carries the two trials it signed up for, and the game
 * auto-places a signed-up character into the fight — so this is the whole
 * guild's participation for the cycle, for trials nothing here could watch as
 * much as for the one it did. Only the current week's sign-ups count: a stale
 * hrid is last week's answer, exactly as `participantCounts` treats it.
 *
 * Trials are keyed as {@link trialFromHrid} keys (`badger`, `milking`) rather
 * than by hrid, so a roster and a watched fight's `encounter` are the same
 * handle.
 *
 * @param {Array<Object>} members - Guild member metas, from the XP tracker
 * @param {Object} [options] - Context
 * @param {string|null} [options.currentWeek] - The week sign-ups must belong to
 * @param {number} [options.at] - When this was read
 * @returns {Object<string, {names: Array<string>, source: string, at: number}>} Trial key → roster
 */
export function signupParticipation(members, { currentWeek = null, at = Date.now() } = {}) {
    const participation = {};

    for (const member of members || []) {
        if (currentWeek && member?.signupWeekStartAt !== currentWeek) continue;
        const name = String(member?.name || '').trim();
        if (!name) continue;

        for (const hrid of [member?.signedUpSkillingTrialHrid, member?.signedUpCombatTrialHrid]) {
            const trial = trialFromHrid(hrid);
            if (!trial) continue;
            const entry = participation[trial.key] || (participation[trial.key] = { names: [], source: 'signup', at });
            if (!entry.names.includes(name)) entry.names.push(name);
        }
    }

    return participation;
}

/** A fresh per-member tally, with every figure at its "nothing recorded" value */
function emptyTally(name) {
    return {
        name,
        trials: 0,
        damage: 0,
        healing: 0,
        damageTaken: 0,
        deaths: 0,
        manaSpent: 0,
        starvedMs: 0,
        lowManaMs: 0,
        seconds: 0,
        firstSeen: null,
        lastSeen: null,
    };
}

/**
 * The key a member is tallied under.
 *
 * Names as the stream spells them, lowercased: a trial roster has no character
 * ids on it, and the display name is the only handle the whole feature has.
 *
 * @param {string} name - As seen
 * @returns {string} Tally key
 */
export function memberKey(name) {
    return nameKey(name);
}

/**
 * What one finished session contributed, per member.
 *
 * Read off the *last* snapshot only. The recorder's snapshots each hold the
 * session's running totals rather than an interval's, so summing them would
 * count the first minute sixty times.
 *
 * A member the roster named but no snapshot row covers still gets an entry, at
 * zero: they were in the trial, and "joined and was never attributed a hit" is a
 * different claim from "did not join" — the whole point of
 * `attributionCoverage` in `guild-trial-damage.js` is that a spectated stream
 * routinely cannot split every player out.
 *
 * @param {Object} session - A finished session from `guild-trial-recorder.js`
 * @param {Object} [context] - What the damage module knew about the trial
 * @param {string|null} [context.encounter] - Which trial it was
 * @param {number|null} [context.tier] - Highest tier the stream stated
 * @param {Array<string>} [context.roster] - Names the game stated for the party
 * @param {number|null} [context.participants] - Party size the game stated
 * @param {number|null} [context.cycleAt] - The fight's {@link trialCycleAnchor}
 * @param {number|null} [context.weekStart] - The week to file under, where the fight ran in a later week than
 *   the session opened in; the session's own week otherwise
 * @returns {{trialId: string, weekStart: number, at: number, encounter: string|null,
 *   tier: number|null, seconds: number, totals: Object, members: Array<Object>}|null}
 *   The contribution, or null when the session recorded nothing to fold
 */
export function sessionContribution(
    session,
    {
        encounter = null,
        tier = null,
        roster = [],
        participants = null,
        cycleAt = null,
        weekStart: filedWeek = null,
    } = {}
) {
    const snapshots = Array.isArray(session?.snapshots) ? session.snapshots : [];
    const last = snapshots[snapshots.length - 1] || null;
    const rosterNames = (roster || []).map((name) => String(name || '').trim()).filter(Boolean);
    if (!last && rosterNames.length === 0) return null;

    const at = Number.isFinite(session?.endedAt) ? session.endedAt : Number.isFinite(last?.t) ? last.t : null;
    if (!Number.isFinite(at)) return null;

    const weekStart = Number.isFinite(filedWeek)
        ? filedWeek
        : Number.isFinite(session?.weekStart)
          ? session.weekStart
          : trialWeekStart(at);
    const seconds = Number(last?.seconds) || 0;

    const members = [];
    const seen = new Set();
    for (const player of last?.players || []) {
        const name = String(player?.name || '').trim();
        // The unnamed row is slots nobody could name, not a member to count attendance for
        if (!name || isUnnamedRowName(name)) continue;
        const key = memberKey(name);
        if (seen.has(key)) continue;
        seen.add(key);
        members.push({
            name,
            damage: Number(player.damage) || 0,
            healing: Number(player.healingDone) || 0,
            damageTaken: Number(player.damageTaken) || 0,
            deaths: Number(player.deaths) || 0,
            manaSpent: Number(player.manaSpent) || 0,
            starvedMs: Number(player.starvedMs) || 0,
            lowManaMs: Number(player.lowManaMs) || 0,
        });
    }

    // Named by the game, never attributed anything: present at zero rather than
    // absent, so the attendance count is attendance and not attribution
    for (const name of rosterNames) {
        const key = memberKey(name);
        if (seen.has(key)) continue;
        seen.add(key);
        members.push({
            name,
            damage: 0,
            healing: 0,
            damageTaken: 0,
            deaths: 0,
            manaSpent: 0,
            starvedMs: 0,
            lowManaMs: 0,
        });
    }

    if (members.length === 0) return null;

    const sum = (field) => members.reduce((total, member) => total + (member[field] || 0), 0);

    return {
        // The session's own start identifies the recording: re-folding the same
        // one is a no-op. The trial itself is identified by its encounter as
        // well — see `accrueTrial`
        trialId: `${weekStart}:${session?.startedAt ?? at}`,
        weekStart,
        at,
        // Whose figures damage, healing and damage taken are: the game's own
        // end-of-trial totals once the recorder has reconciled the snapshot
        // against them, the stream's estimate until then
        basis: last?.basis === 'game' ? 'game' : 'stream',
        automatic: session?.startedBy !== 'button',
        encounter: encounter || null,
        cycleAt: Number.isFinite(cycleAt) ? cycleAt : null,
        tier: Number.isFinite(tier) ? tier : null,
        seconds,
        participants: Number.isFinite(participants) ? participants : null,
        totals: {
            damage: sum('damage'),
            healing: sum('healing'),
            damageTaken: sum('damageTaken'),
            deaths: sum('deaths'),
            members: members.length,
        },
        members,
    };
}

/** The per-member figures a trial entry keeps, so a later fold can take them back out */
const MEMBER_FIGURES = ['damage', 'healing', 'damageTaken', 'deaths', 'manaSpent', 'starvedMs', 'lowManaMs'];

/** How much a basis is trusted: the game's own totals over the stream's estimate */
const BASIS_RANK = { stream: 0, game: 1 };

/** How far two clients' clocks may put one fight's start and end apart */
export const SAME_FIGHT_CLOCK_MS = 2 * 60_000;

/**
 * Whether two entries are one fight read twice, for a pair where at least one side never learned its
 * encounter: their parties overlap, and so do their times or they share a fight start.
 *
 * Neither alone is enough. A cycle's combat trials share the hour, and only their members tell them apart;
 * the same members fight again another day. A member is in one combat fight at a time, so readings that
 * overlap and name at least half of the smaller party in common are one fight. Two known encounters are
 * matched by name only.
 *
 * @param {Object} held - A cycle's trial entry
 * @param {Object} contribution - A contribution, or another entry
 * @returns {number|null} How long the two readings overlap, or null when they are not one fight
 */
function unnamedOverlap(held, contribution) {
    if (held?.encounter && contribution.encounter) return null;
    const names = (entry) =>
        entry?.memberKeys || (entry?.members || []).map((member) => memberKey(member.name)).filter(Boolean);
    const theirs = new Set(names(held));
    const ours = names(contribution);
    const shared = ours.filter((key) => theirs.has(key)).length;
    const smaller = Math.min(theirs.size, ours.length);
    // Half of the smaller party, and two names where both parties have two: one shared name is not one fight
    if (!smaller || shared * 2 < smaller || shared < Math.min(2, smaller)) return null;
    const from = (entry) => entry.at - (Number(entry.seconds) || 0) * 1000;
    const overlap = Math.min(held.at, contribution.at) - Math.max(from(held), from(contribution));
    if (overlap >= -SAME_FIGHT_CLOCK_MS) return overlap;
    // A short watch closed long after the fight ends nowhere near a full one, but both heard it start
    return Math.abs(held.cycleAt - contribution.cycleAt) <= SAME_FIGHT_CLOCK_MS ? 0 : null;
}

/**
 * The trial a contribution restates, if the cycle already holds it.
 *
 * The same recording (`trialId`), or the same encounter in the same cycle. A
 * guild fights each combat encounter once a week and `storedStats` is keyed
 * the same way, so two folds naming one encounter in one cycle are one trial
 * read twice — a session restarted over a breakdown that still holds the
 * finished fight's cumulative totals. Folding both would count every member's
 * whole trial again.
 *
 * On the test server a guild runs several cycles a week, so there the same
 * encounter is one trial only within one cycle ({@link sameTrialCycle}); a
 * later cycle of it is a trial of its own. Where either reading has no fight start, their end times stand
 * in for it, so an unanchored day is never taken for another day's fight.
 *
 * A fight one side could not put an encounter to is matched by {@link unnamedOverlap}, the longest
 * overlap winning.
 *
 * @param {Array<Object>} trials - The cycle's trial entries
 * @param {Object} contribution - From {@link sessionContribution}
 * @param {boolean} perCycle - Whether a week can hold the encounter more than once
 * @returns {number} The held entry's position, or -1
 */
function heldTrialIndex(trials, contribution, perCycle) {
    const byId = trials.findIndex((trial) => trial?.trialId === contribution.trialId);
    if (byId !== -1) return byId;
    if (contribution.encounter) {
        const inCycle = (trial) =>
            Number.isFinite(trial.cycleAt) && Number.isFinite(contribution.cycleAt)
                ? sameTrialCycle(trial.cycleAt, contribution.cycleAt)
                : !(Math.abs(trial.at - contribution.at) > TRIAL_CYCLE_SPAN_MS);
        const named = trials.findIndex(
            (trial) => trial?.encounter === contribution.encounter && (!perCycle || inCycle(trial))
        );
        if (named !== -1) return named;
    }
    let longest = -1;
    let longestOverlap = -Infinity;
    trials.forEach((trial, index) => {
        const overlap = unnamedOverlap(trial, contribution);
        if (overlap !== null && overlap > longestOverlap) [longest, longestOverlap] = [index, overlap];
    });
    return longest;
}

/**
 * Whether a contribution should replace the held entry for the same trial.
 *
 * The game's totals replace the stream's; the stream never replaces the
 * game's. Between two stream readings of one trial the larger cumulative total
 * is the later, fuller one. The same recording at the same basis is the
 * idempotent re-fold and changes nothing. An archived entry without per-member
 * figures cannot be taken back out, so it is never replaced.
 *
 * @param {Object} held - The cycle's entry
 * @param {Object} contribution - From {@link sessionContribution}
 * @returns {boolean} Whether to replace it
 */
function supersedes(held, contribution) {
    if (!Array.isArray(held?.memberFigures)) return false;
    const heldRank = BASIS_RANK[held.basis] ?? 0;
    const rank = BASIS_RANK[contribution.basis] ?? 0;
    if (rank !== heldRank) return rank > heldRank;
    if (held.trialId === contribution.trialId) return false;
    return (Number(contribution.totals?.damage) || 0) > (Number(held.totals?.damage) || 0);
}

/**
 * A trial entry with whatever another reading of it knew and it does not: the encounter and the fight's start.
 * @param {Object} entry - The reading kept
 * @param {Object|null} other - The reading it replaces, or the one not kept
 * @returns {Object} The entry itself when there is nothing to add
 */
function withName(entry, other) {
    const encounter = !entry.encounter && other?.encounter;
    const cycleAt = !Number.isFinite(entry.cycleAt) && Number.isFinite(other?.cycleAt);
    if (!encounter && !cycleAt) return entry;
    return {
        ...entry,
        ...(encounter ? { encounter: other.encounter } : {}),
        ...(cycleAt ? { cycleAt: other.cycleAt } : {}),
    };
}

/**
 * Add one trial's per-member figures to a cycle's tallies, in place.
 * @param {Object} members - Tallies by member key
 * @param {Array<Object>|null} figures - What each member did
 * @param {number} seconds - The trial's length
 * @param {number} at - When it ended
 */
function addToTallies(members, figures, seconds, at) {
    for (const member of figures || []) {
        const key = memberKey(member.name);
        if (!key) continue;
        const tally = members[key] || emptyTally(member.name);
        // The freshest spelling wins: a name is re-scraped every trial and the
        // latest reading is the one the player is using
        tally.name = member.name;
        tally.trials += 1;
        for (const field of MEMBER_FIGURES) tally[field] += member[field] || 0;
        tally.seconds += seconds || 0;
        tally.firstSeen = Number.isFinite(tally.firstSeen) ? Math.min(tally.firstSeen, at) : at;
        tally.lastSeen = Number.isFinite(tally.lastSeen) ? Math.max(tally.lastSeen, at) : at;
        members[key] = tally;
    }
}

/**
 * Fold one trial's contribution into a cycle record.
 *
 * Idempotent on the trial: the same recording folded twice, or a second
 * recording of an encounter the cycle already holds, changes nothing — a
 * member's attendance must never exceed the trials that happened. The one
 * exception is a better reading of the same trial (see {@link supersedes}),
 * which takes the held entry's per-member figures back out before adding its
 * own, so the game's totals arriving after the stream's estimate was folded
 * correct the ledger rather than doubling it.
 *
 * @param {Object} cycle - The cycle record (not mutated)
 * @param {Object} contribution - From {@link sessionContribution}
 * @param {Object} [evidence] - What else was known about the cycle at this moment
 * @param {Object} [evidence.participation] - Trial key → roster, from {@link signupParticipation}
 *   or the server's own per-encounter stats. Merged into the cycle, freshest
 *   roster per trial winning — a sign-up sheet read at the end of the cycle
 *   knows about members who joined after the first trial was folded.
 * @param {boolean} [evidence.perCycle] - Whether one week can hold an encounter more than once;
 *   the test server's several cycles a week, by default
 * @returns {Object} The updated cycle
 */
export function accrueTrial(cycle, contribution, { participation = null, perCycle = isTestServer() } = {}) {
    if (!contribution?.trialId) return cycle;

    const trials = Array.isArray(cycle?.trials) ? cycle.trials : [];
    const heldAt = heldTrialIndex(trials, contribution, perCycle);
    const held = heldAt === -1 ? null : trials[heldAt];
    if (held && !supersedes(held, contribution)) {
        // The reading not kept may still be the one that knew which trial this was
        const named = withName(held, contribution);
        if (named === held) return cycle;
        return { ...cycle, trials: trials.map((trial, index) => (index === heldAt ? named : trial)) };
    }

    const members = {};
    for (const [key, tally] of Object.entries(cycle?.members || {})) members[key] = { ...tally };

    if (held) {
        for (const figures of held.memberFigures) {
            const key = memberKey(figures?.name);
            const tally = members[key];
            if (!tally) continue;
            tally.trials = Math.max(0, tally.trials - 1);
            for (const field of MEMBER_FIGURES) tally[field] = (tally[field] || 0) - (Number(figures[field]) || 0);
            tally.seconds = Math.max(0, (tally.seconds || 0) - (Number(held.seconds) || 0));
            if (tally.trials === 0) delete members[key];
        }
    }

    addToTallies(members, contribution.members, contribution.seconds, contribution.at);

    const entry = {
        trialId: contribution.trialId,
        at: contribution.at,
        basis: contribution.basis || 'stream',
        automatic: contribution.automatic !== false,
        encounter: contribution.encounter,
        // Which cycle of the encounter, where a fight start was known. Additive
        ...(Number.isFinite(contribution.cycleAt) ? { cycleAt: contribution.cycleAt } : {}),
        tier: contribution.tier,
        seconds: contribution.seconds,
        participants: contribution.participants,
        totals: { ...contribution.totals },
        // Who this particular fight named, so a cycle holding several
        // trials can say which of them a member was in rather than only
        // how many. Additive: an archived trial entry has no such list
        // and is read as "the whole cycle's tally" instead.
        memberKeys: (contribution.members || []).map((member) => memberKey(member.name)).filter(Boolean),
        // What this trial added per member, so a better reading of the same
        // trial can take it back out. Additive, like `memberKeys`
        memberFigures: (contribution.members || [])
            .filter((member) => memberKey(member.name))
            .map((member) => {
                const figures = { name: member.name };
                for (const field of MEMBER_FIGURES) figures[field] = member[field] || 0;
                return figures;
            }),
    };

    const nextTrials = [...trials];
    if (held) nextTrials[heldAt] = withName(entry, held);
    else nextTrials.push(entry);

    return {
        ...cycle,
        weekStart: cycle?.weekStart ?? contribution.weekStart,
        scope: cycle?.scope ?? 'default',
        members,
        participation: mergeParticipation(cycle?.participation, participation),
        trials: nextTrials,
    };
}

/**
 * Fold a fresh set of per-trial rosters into the ones a cycle already holds.
 *
 * Per trial, the freshest roster wins outright rather than being unioned: a
 * sign-up sheet is a *statement of the whole list*, so a member who withdrew
 * has to be able to leave it. A trial the new reading says nothing about keeps
 * whatever was recorded for it.
 *
 * @param {Object|null} held - The cycle's rosters
 * @param {Object|null} fresh - Trial key → roster
 * @returns {Object} The merged rosters
 */
function mergeParticipation(held, fresh) {
    const merged = { ...(held && typeof held === 'object' ? held : {}) };
    for (const [key, entry] of Object.entries(fresh || {})) {
        if (!key || !Array.isArray(entry?.names)) continue;
        const existing = merged[key];
        if (existing && Number(existing.at) > Number(entry.at)) continue;
        merged[key] = { names: [...entry.names], source: entry.source || 'signup', at: Number(entry.at) || 0 };
    }
    return merged;
}

/**
 * A cycle record with its trials and keys in one order, so two copies holding the same things compare equal.
 * @param {Object} cycle - A cycle record
 * @returns {Object} A copy
 */
function canonicalCycle(cycle) {
    const byKey = (object) =>
        Object.fromEntries(Object.entries(object || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const trials = [...(cycle?.trials || [])].sort(
        (a, b) => (a?.at ?? 0) - (b?.at ?? 0) || String(a?.trialId).localeCompare(String(b?.trialId))
    );
    return { ...cycle, members: byKey(cycle?.members), participation: byKey(cycle?.participation), trials };
}

/** What a tally adds up, and so what can be taken apart again */
const TALLY_SUMS = ['trials', 'seconds', ...MEMBER_FIGURES];

/** A sum or difference of figures, rid of what floating point leaves behind */
const settled = (value) => Math.round(value * 1000) / 1000;

/** JSON with every object's keys in one order */
const stable = (value) =>
    JSON.stringify(value, (key, held) =>
        held && typeof held === 'object' && !Array.isArray(held)
            ? Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
            : held
    );

/**
 * What of a cycle's tallies the trials saved before they kept per-member figures account for: the tallies
 * less every trial that has them.
 *
 * @param {Object} cycle - A cycle record
 * @returns {{trials: Array<Object>, members: Object}} Those trials, and their members' share
 */
function oldShare(cycle) {
    const trials = (cycle.trials || []).filter((trial) => trial?.trialId && !Array.isArray(trial.memberFigures));
    const members = {};
    for (const [key, tally] of Object.entries(cycle.members || {})) members[key] = { ...tally };
    for (const trial of cycle.trials || []) {
        for (const figures of trial?.memberFigures || []) {
            const tally = members[memberKey(figures?.name)];
            if (!tally) continue;
            tally.trials -= 1;
            tally.seconds -= Number(trial.seconds) || 0;
            for (const field of MEMBER_FIGURES) tally[field] -= Number(figures[field]) || 0;
        }
    }
    for (const [key, tally] of Object.entries(members)) {
        if (!(tally.trials > 0)) delete members[key];
        else for (const field of TALLY_SUMS) tally[field] = settled(tally[field] || 0);
    }
    return { trials, members };
}

/** The order two old shares that cannot be added are chosen between: more trials, then more damage, then a fixed tie-break */
function compareShares(a, b) {
    const damage = (share) => Object.values(share.members).reduce((sum, tally) => sum + tally.damage, 0);
    const text = (share) => stable([share.trials.map(stable).sort(), share.members]);
    return a.trials.length - b.trials.length || damage(a) - damage(b) || text(a).localeCompare(text(b));
}

/**
 * The old shares of two copies as one.
 *
 * Where no old trial of one is a trial of the other, the two shares cover different fights and add up. Where
 * one copy's old trials are all among the other's, the larger share already holds them. Otherwise, or where an
 * old trial says neither its encounter nor who was in it, the mixtures cannot be taken apart and one is kept:
 * the local copy's for a pull, which must not drop a trial this device holds, and the larger otherwise. An
 * upload has to choose alike on every device, or each puts its own share in the gist and none ever settles.
 *
 * @param {{trials: Array<Object>, members: Object}} local - From {@link oldShare}
 * @param {{trials: Array<Object>, members: Object}} incoming - The other copy's
 * @param {boolean} perCycle - Whether a week can hold an encounter more than once
 * @param {boolean} keepLocal - Whether shares that cannot be added give the local one, not the larger
 * @returns {{trials: Array<Object>, members: Object}} The share to add newer trials to
 */
function joinShares(local, incoming, perCycle, keepLocal) {
    const [larger, smaller] = compareShares(local, incoming) >= 0 ? [local, incoming] : [incoming, local];
    if (!smaller.trials.length) return larger;
    const comparable = [local, incoming].every((share) =>
        share.trials.every((trial) => trial.encounter || trial.memberKeys?.length)
    );
    const kept = keepLocal ? local : larger;
    if (!comparable) return kept;
    // One for one: two trials matching the same held trial are not both held
    const unmatched = [...larger.trials];
    let shared = 0;
    for (const trial of smaller.trials) {
        const at = heldTrialIndex(unmatched, trial, perCycle);
        if (at === -1) continue;
        unmatched.splice(at, 1);
        shared += 1;
    }
    if (shared === smaller.trials.length) return larger;
    if (shared) return kept;

    const members = {};
    for (const share of [larger, smaller]) {
        for (const [key, tally] of Object.entries(share.members)) {
            const held = members[key];
            if (!held) {
                members[key] = { ...tally };
                continue;
            }
            for (const field of TALLY_SUMS) held[field] = settled(held[field] + tally[field]);
        }
    }
    return { trials: [...larger.trials, ...smaller.trials], members };
}

/**
 * The order two readings of one trial are preferred in: the game's totals over the stream's, then the fuller
 * damage, the longer watch, the higher tier and the larger party, then a fixed tie-break.
 */
function compareReadings(a, b) {
    return (
        (BASIS_RANK[a.basis] ?? 0) - (BASIS_RANK[b.basis] ?? 0) ||
        (Number(a.totals?.damage) || 0) - (Number(b.totals?.damage) || 0) ||
        (Number(a.seconds) || 0) - (Number(b.seconds) || 0) ||
        (a.tier ?? -1) - (b.tier ?? -1) ||
        a.memberFigures.length - b.memberFigures.length ||
        stable(a).localeCompare(stable(b))
    );
}

/**
 * Two copies of one cycle record as one, for a sync. The answer is the same whichever copy is which, except
 * where their old trials cross on a pull ({@link joinShares}).
 *
 * Each device only records the fights it watched, so one copy written over the other loses trials. Every
 * trial that kept its per-member figures is gathered from both, one reading of each fight stands
 * ({@link compareReadings}), and the tallies are added up afresh from those.
 *
 * A trial saved before that kept no figures: what it added is only in its copy's tallies, mixed with every
 * other such trial's. Those shares are added where they cover different fights ({@link joinShares}); where
 * the two copies' old trials cross, one share is kept and the other copy's own old trial is left out.
 *
 * @param {Object|null} local - This device's record
 * @param {Object|null} incoming - The other copy
 * @param {boolean} [keepLocal] - For a pull: keep this device's share where old trials cross
 * @returns {Object|null} The merged record
 */
export function mergeLedgerCycles(local, incoming, keepLocal = false) {
    if (!incoming || typeof incoming !== 'object') return local;
    if (!local || typeof local !== 'object') return incoming;

    const perCycle = isTestServer();
    const share = joinShares(oldShare(local), oldShare(incoming), perCycle, keepLocal);

    const readings = [local, incoming]
        .flatMap((cycle) => cycle.trials || [])
        .filter((trial) => trial?.trialId && Array.isArray(trial.memberFigures))
        .sort((a, b) => compareReadings(b, a));
    // Whichever share stands, its trials take the name the other copy has for them, or a later merge would drop it
    const known = [local, incoming].flatMap((cycle) => cycle.trials || []);
    const trials = share.trials.map((trial) =>
        known.filter((other) => other?.trialId === trial.trialId).reduce(withName, trial)
    );
    for (const reading of readings) {
        const at = heldTrialIndex(trials, reading, perCycle);
        if (at === -1) trials.push(reading);
        // An old trial keeps its tallies, but takes the name: unnamed, its fight would count again beside its roster
        else trials[at] = withName(trials[at], reading);
    }

    const members = {};
    for (const [key, tally] of Object.entries(share.members)) members[key] = { ...tally };
    const merged = canonicalCycle({ ...incoming, ...local, trials });
    for (const trial of merged.trials) addToTallies(members, trial.memberFigures, trial.seconds, trial.at);

    // A reading not kept leaves its times in the tallies of the device that held it, so both take the span of both
    for (const [key, tally] of Object.entries(members)) {
        const span = [local.members?.[key], incoming.members?.[key], tally];
        const first = span.map((t) => t?.firstSeen).filter(Number.isFinite);
        const last = span.map((t) => t?.lastSeen).filter(Number.isFinite);
        for (const field of TALLY_SUMS) tally[field] = settled(tally[field]);
        if (first.length) tally.firstSeen = Math.min(...first);
        if (last.length) tally.lastSeen = Math.max(...last);
    }

    // Rosters are not tied to a trial: the freshest reading of each, a fixed tie-break between equal times
    const participation = { ...(local.participation || {}) };
    for (const [key, entry] of Object.entries(incoming.participation || {})) {
        const held = participation[key];
        const by = held ? (Number(entry?.at) || 0) - (Number(held.at) || 0) : 1;
        if (by > 0 || (by === 0 && stable(entry).localeCompare(stable(held)) > 0)) participation[key] = entry;
    }

    return canonicalCycle({ ...merged, members, participation });
}

registerSyncMerge({
    store: 'guildHistory',
    prefix: 'guildTrialLedger_',
    // Two arguments only: an upload is never the pull
    merge: (local, incoming) => mergeLedgerCycles(local, incoming),
    // This device first on every pull, also when the sync counts it the newer side and would swap the two:
    // where old trials cross, a pull keeps this device's
    pull: (local, incoming) => mergeLedgerCycles(local, incoming, true),
    label: 'Guild trial ledger',
    // Every write re-reads the stored cycle and folds onto it, and every reader reads it from storage
    liveSafe: true,
    sameAs: (local, folded) => JSON.stringify(canonicalCycle(local)) === JSON.stringify(canonicalCycle(folded)),
});

/**
 * What one cycle can and cannot say about one member's participation.
 *
 * Three numbers, and the third is the whole point. `known` is how many trials
 * the cycle is aware the guild ran — every trial with a roster, plus every
 * watched fight that has no roster to fold into. `participated` is how many of
 * those the member is evidenced in. `observable` is how many of them the cycle
 * could have answered *for this member either way*:
 *
 * - A trial with a roster is observable for everybody. The roster names the
 *   whole participating set, so off it is absence rather than ignorance.
 * - A watched fight with no roster is observable only for the members it named.
 *   A member it did not name was very likely in one of the other trials running
 *   at the same time, and this client watched none of those.
 *
 * `known - observable` is therefore the count of trials this member's
 * participation is simply unknown for, which is what the old code was silently
 * scoring as absence.
 *
 * An archived cycle with no rosters and no per-trial member lists falls back to
 * the per-cycle tally, which yields the same honest reading: seen in the ones it
 * saw, unknown for the rest.
 *
 * @param {Object} cycle - A cycle record
 * @param {string} key - From {@link memberKey}
 * @param {Object|null} tally - The member's row in this cycle, if any
 * @returns {{known: number, participated: number, observable: number}} The counts
 */
export function cycleParticipation(cycle, key, tally = null) {
    return participationReader(cycle)(key, tally);
}

/**
 * {@link cycleParticipation} for one cycle and any number of members.
 *
 * The rosters' names are keyed once here, not once per member asked about: the overlay tile folds the whole
 * window every second, and a full guild over half a year was re-reading every roster name for every member.
 *
 * @param {Object} cycle - A cycle record
 * @returns {function(string, Object|null=): {known: number, participated: number, observable: number}}
 *   Reads one member, by {@link memberKey} and their row in this cycle
 */
function participationReader(cycle) {
    const trials = Array.isArray(cycle?.trials) ? cycle.trials : [];
    const rosters = cycle?.participation && typeof cycle.participation === 'object' ? cycle.participation : {};
    const rosterKeys = Object.keys(rosters);
    const rosterMembers = new Map(
        rosterKeys.map((rosterKey) => [rosterKey, new Set((rosters[rosterKey]?.names || []).map(memberKey))])
    );
    return (key, tally = null) => readParticipation({ trials, rosters, rosterKeys, rosterMembers }, key, tally);
}

/**
 * One member's counts in one cycle; see {@link cycleParticipation} for what they mean.
 * @param {Object} evidence - The cycle's trials and rosters, from {@link participationReader}
 * @param {string} key - From {@link memberKey}
 * @param {Object|null} tally - The member's row in this cycle, if any
 * @returns {{known: number, participated: number, observable: number}} The counts
 */
function readParticipation({ trials, rosters, rosterKeys, rosterMembers }, key, tally) {
    const seenTrials = Number(tally?.trials) || 0;

    // Nothing states who ran what: the watched fights are all this cycle knows
    // about, and only the ones that named this member can speak for them
    if (!rosterKeys.length) {
        return { known: trials.length, participated: seenTrials, observable: seenTrials };
    }

    let participated = 0;
    for (const rosterKey of rosterKeys) if (rosterMembers.get(rosterKey).has(key)) participated += 1;

    // A watched fight whose trial a roster covers is that trial, already counted
    // above — but the fight is the stronger evidence of the two, so a member the
    // fight named and the sheet missed still counts as having taken part
    let known = rosterKeys.length;
    let observable = rosterKeys.length;
    // Anchors of the covered fights seen so far, per encounter: a roster is one
    // trial, and only a test-server week holds a later cycle of it beside it
    const coveredCycles = {};
    for (const trial of trials) {
        const inFight = Array.isArray(trial?.memberKeys)
            ? trial.memberKeys.includes(key)
            : // An archived entry from before per-trial lists: the cycle's tally
              // is the only handle, and it cannot be split across fights
              seenTrials > 0;
        const covered = trial?.encounter && rosters[trial.encounter];
        if (covered) {
            const inRoster = Boolean(rosterMembers.get(trial.encounter)?.has(key));
            const seen = (coveredCycles[trial.encounter] ||= []);
            const another =
                seen.length > 0 &&
                Number.isFinite(trial.cycleAt) &&
                seen.every((anchor) => !sameTrialCycle(anchor, trial.cycleAt));
            seen.push(trial.cycleAt);
            if (another) {
                // A later cycle of a roster-covered encounter: a trial of its
                // own, which the same week's sign-up sheet speaks for as well
                known += 1;
                observable += 1;
                if (inFight || inRoster) participated += 1;
                continue;
            }
            if (inFight && !inRoster) participated += 1;
            continue;
        }
        known += 1;
        if (inFight) {
            participated += 1;
            observable += 1;
        }
    }

    return { known, participated, observable };
}

/**
 * Whether a member who joined at a given time could have taken part in a cycle at all.
 *
 * Live, the game lets only members who joined before the guild week started take part (its
 * `canMemberParticipate`: `joinTime < weekStart`). The test server lets anybody in, so there it is only
 * whether they had joined by the cycle's last recorded fight.
 *
 * @param {Object} cycle - A cycle record
 * @param {number|undefined} joinedAt - Epoch ms; not finite when unknown
 * @param {boolean} perCycle - Whether a week holds several cycles (the test server)
 * @returns {boolean} True when they could have, or when it cannot be told
 */
function couldTakePart(cycle, joinedAt, perCycle) {
    if (!Number.isFinite(joinedAt) || !Number.isFinite(cycle?.weekStart)) return true;
    if (!perCycle) return joinedAt < cycle.weekStart;
    const places = cyclePlaces(cycle);
    return joinedAt < (places.length ? Math.max(...places) : cycle.weekStart + WEEK_MS);
}

/**
 * Every cycle's tallies folded into one row per member.
 *
 * The window is applied by the caller — this folds whatever it is handed — and
 * the shares are computed here rather than stored, because a share is only
 * meaningful against the window it was taken over.
 *
 * `rosterNames` is how a no-show ever gets a row at all: a member who joined
 * nothing in the window contributed no tally to fold, so the only way to say
 * "they were on the roster and did not come" is to be told who the roster is.
 * Without one, the table is honestly a table of people who turned up.
 *
 * @param {Array<Object>} cycles - Cycle records, any order
 * @param {Object} [options] - Context
 * @param {Array<string>} [options.rosterNames] - The guild's members, for no-show rows
 * @param {Map<string, number>} [options.joinedAt] - {@link memberKey} → when they joined the guild, in ms. A
 *   cycle they could not take part in ({@link couldTakePart}) is no part of their count, unless they did (somebody
 *   who left and came back carries the later join time)
 * @param {boolean} [options.perCycle] - Whether a week can hold more than one cycle; the test server, by default
 * @returns {{rows: Array<Object>, trialsRun: number, trialsKnown: number, cycles: number,
 *   totals: Object}} The table
 */
export function foldLedgerCycles(cycles, { rosterNames = [], joinedAt = new Map(), perCycle = isTestServer() } = {}) {
    const list = (cycles || []).filter(Boolean);
    const byMember = new Map();
    let trialsRun = 0;

    for (const cycle of list) {
        trialsRun += (cycle.trials || []).length;
        for (const [key, tally] of Object.entries(cycle.members || {})) {
            const held = byMember.get(key) || emptyTally(tally?.name || key);
            held.name = tally?.name || held.name;
            for (const field of [
                'trials',
                'damage',
                'healing',
                'damageTaken',
                'deaths',
                'manaSpent',
                'starvedMs',
                'lowManaMs',
                'seconds',
            ]) {
                held[field] += Number(tally?.[field]) || 0;
            }
            if (Number.isFinite(tally?.firstSeen)) {
                held.firstSeen = Number.isFinite(held.firstSeen)
                    ? Math.min(held.firstSeen, tally.firstSeen)
                    : tally.firstSeen;
            }
            if (Number.isFinite(tally?.lastSeen)) {
                held.lastSeen = Number.isFinite(held.lastSeen)
                    ? Math.max(held.lastSeen, tally.lastSeen)
                    : tally.lastSeen;
            }
            byMember.set(key, held);
        }
    }

    // A member a sign-up sheet names but no watched fight ever did took part in
    // a trial this client could not see — the row the whole fix exists for
    for (const cycle of list) {
        for (const entry of Object.values(cycle.participation || {})) {
            for (const name of entry?.names || []) {
                const key = memberKey(name);
                if (!key || byMember.has(key)) continue;
                byMember.set(key, emptyTally(String(name).trim()));
            }
        }
    }

    // A member on the guild roster and in nothing else still gets a row: whether
    // that reads as absence or as "nothing here could see" is settled per member
    // below, from the evidence each cycle actually holds
    for (const name of rosterNames || []) {
        const key = memberKey(name);
        if (!key || byMember.has(key)) continue;
        byMember.set(key, emptyTally(String(name).trim()));
    }

    // Per member, what each cycle could and could not say about them
    const evidence = new Map();
    let trialsKnown = 0;
    for (const key of byMember.keys()) evidence.set(key, { known: 0, participated: 0, observable: 0 });
    for (const cycle of list) {
        // `known` is a fact about the cycle rather than about anybody in it, so
        // it is read once off a key nobody can have
        const participationOf = participationReader(cycle);
        trialsKnown += participationOf('').known;
        for (const [key, counts] of evidence) {
            const cycleCounts = participationOf(key, cycle.members?.[key] || null);
            if (!cycleCounts.participated && !couldTakePart(cycle, joinedAt.get(key), perCycle)) continue;
            counts.known += cycleCounts.known;
            counts.participated += cycleCounts.participated;
            counts.observable += cycleCounts.observable;
        }
    }

    const rows = [...byMember.values()];
    const totals = {
        damage: rows.reduce((sum, row) => sum + row.damage, 0),
        healing: rows.reduce((sum, row) => sum + row.healing, 0),
        damageTaken: rows.reduce((sum, row) => sum + row.damageTaken, 0),
        deaths: rows.reduce((sum, row) => sum + row.deaths, 0),
    };

    const share = (value, total) => (total > 0 ? value / total : null);
    for (const row of rows) {
        row.damageShare = share(row.damage, totals.damage);
        row.healingShare = share(row.healing, totals.healing);
        row.tankShare = share(row.damageTaken, totals.damageTaken);

        const counts = evidence.get(memberKey(row.name)) || { known: 0, participated: 0, observable: 0 };
        row.participated = counts.participated;
        row.observable = counts.observable;
        // Trials that ran, that this member's participation in nothing here can
        // settle — the count that stops a silent 0% from being an accusation
        row.unknownTrials = Math.max(0, counts.known - counts.observable);
        // Only ever a claim where a roster covered the trial and left them off
        row.absent = counts.observable > 0 && counts.participated === 0;
        row.noShow = row.absent;
        row.attendance = counts.observable > 0 ? counts.participated / counts.observable : null;
        row.missed = Math.max(0, counts.observable - counts.participated);
    }

    return { rows, trialsRun, trialsKnown, cycles: list.length, totals };
}

/**
 * One synthetic row summing every member row, for a totals line under the table.
 *
 * Shares are recomputed from the summed figures rather than averaged from the
 * per-row shares, for the reason {@link foldLedgerCycles} recomputes them in
 * the first place: a share only means something against the total it was a
 * fraction of. Summed over every row that total is the whole of it, so damage
 * share, healing share and tank share are always 100% here — the row exists to
 * carry the raw sums a reader would otherwise have to add up by hand, not to
 * say anything the per-member shares did not already say.
 *
 * Attendance stays a dash: "trials attended" summed across members is a count
 * of seats filled, not a fraction of anything a single number could represent
 * as a percentage.
 *
 * @param {Array<Object>} rows - From {@link foldLedgerCycles}
 * @param {number} [trialsRun] - Trials in the window, for the caption
 * @returns {Object|null} A row shaped like the others, or null with nothing to sum
 */
export function ledgerTotalsRow(rows, trialsRun = 0) {
    const list = (rows || []).filter(Boolean);
    if (!list.length) return null;

    const sum = (field) => list.reduce((total, row) => total + (Number(row[field]) || 0), 0);
    const damage = sum('damage');
    const healing = sum('healing');
    const damageTaken = sum('damageTaken');

    return {
        name: 'Total',
        trials: sum('trials'),
        attendance: null,
        damage,
        damageShare: damage > 0 ? 1 : null,
        healing,
        healingShare: healing > 0 ? 1 : null,
        damageTaken,
        tankShare: damageTaken > 0 ? 1 : null,
        deaths: sum('deaths'),
        manaSpent: sum('manaSpent'),
        starvedMs: sum('starvedMs'),
        lowManaMs: sum('lowManaMs'),
        noShow: false,
        isTotal: true,
        trialsRun,
    };
}

/** The sortable columns the table offers, and how each row's value is read */
export const LEDGER_COLUMNS = [
    { key: 'name', label: 'Member', numeric: false, value: (row) => row.name },
    { key: 'trials', label: 'Trials', numeric: true, value: (row) => row.trials },
    // Labelled for what it can actually measure. It was "Attendance", read over
    // the trials this client watched, which called every member of the other
    // boss fight a no-show
    { key: 'attendance', label: 'Took part', numeric: true, value: (row) => row.attendance },
    { key: 'damageShare', label: 'Damage', numeric: true, value: (row) => row.damageShare },
    { key: 'healingShare', label: 'Healing', numeric: true, value: (row) => row.healingShare },
    { key: 'tankShare', label: 'Tanked', numeric: true, value: (row) => row.tankShare },
    { key: 'deaths', label: 'Deaths', numeric: true, value: (row) => row.deaths },
    { key: 'starvedMs', label: 'Starved', numeric: true, value: (row) => row.starvedMs },
];

/**
 * The table, sorted.
 *
 * Nulls sort last whichever way the column is pointed: "not measured" is not a
 * small number, and floating a column of blanks to the top of a descending sort
 * would bury every member who was actually measured.
 *
 * @param {Array<Object>} rows - From {@link foldLedgerCycles}
 * @param {string} [sortKey] - A {@link LEDGER_COLUMNS} key
 * @param {'asc'|'desc'} [direction] - Which way
 * @returns {Array<Object>} A new sorted array
 */
export function sortLedgerRows(rows, sortKey = 'damageShare', direction = 'desc') {
    const column = LEDGER_COLUMNS.find((entry) => entry.key === sortKey) || LEDGER_COLUMNS[0];
    const sign = direction === 'asc' ? 1 : -1;

    return [...(rows || [])].sort((a, b) => {
        const left = column.value(a);
        const right = column.value(b);

        if (!column.numeric) return String(left || '').localeCompare(String(right || '')) * sign;

        const leftBlank = !Number.isFinite(left);
        const rightBlank = !Number.isFinite(right);
        if (leftBlank && rightBlank) return String(a.name || '').localeCompare(String(b.name || ''));
        if (leftBlank) return 1;
        if (rightBlank) return -1;
        if (left === right) return String(a.name || '').localeCompare(String(b.name || ''));
        return (left - right) * sign;
    });
}

/**
 * A week record's trials grouped into cycles by their {@link trialCycleAnchor}.
 *
 * A group is every trial within {@link TRIAL_CYCLE_SPAN_MS} of its earliest
 * anchor. A trial recorded before anchors existed is placed by its `at` (when
 * its session closed, inside the fight's hour), which the same span covers; a
 * group with no anchored trial takes its earliest `at` as its `cycleAt`. Only a
 * trial with neither cannot be placed: it joins the earliest group, or forms
 * the week's one group when nothing else is placed.
 *
 * @param {Array<Object>} trials - A record's trial entries
 * @returns {Array<{cycleAt: number|null, trials: Array<Object>}>} Groups, oldest first
 */
function trialCycleGroups(trials) {
    const placeOf = (trial) =>
        Number.isFinite(trial?.cycleAt) ? trial.cycleAt : Number.isFinite(trial?.at) ? trial.at : null;
    const groups = [];
    const placed = trials.filter((trial) => placeOf(trial) !== null);
    for (const trial of [...placed].sort((a, b) => placeOf(a) - placeOf(b))) {
        const last = groups[groups.length - 1];
        if (last && sameTrialCycle(last.at, placeOf(trial))) {
            last.trials.add(trial);
            // A fight start is the cycle's identity; an `at` only stands in for one
            if (last.cycleAt === null && Number.isFinite(trial.cycleAt)) last.cycleAt = trial.cycleAt;
        } else {
            groups.push({
                at: placeOf(trial),
                cycleAt: Number.isFinite(trial.cycleAt) ? trial.cycleAt : null,
                trials: new Set([trial]),
            });
        }
    }
    for (const group of groups) if (group.cycleAt === null) group.cycleAt = group.at;
    const loose = trials.filter((trial) => placeOf(trial) === null);
    if (loose.length && !groups.length) groups.push({ cycleAt: null, trials: new Set() });
    for (const trial of loose) groups[0].trials.add(trial);
    // Each group keeps the record's own order
    return groups.map((group) => ({ cycleAt: group.cycleAt, trials: trials.filter((t) => group.trials.has(t)) }));
}

/**
 * Member tallies rebuilt from trial entries' per-member figures, as
 * {@link accrueTrial} would have summed them.
 * @param {Array<Object>} trials - Trial entries, each with `memberFigures`
 * @returns {Object<string, Object>} Member key → tally
 */
function talliesFromTrials(trials) {
    const members = {};
    for (const trial of trials) {
        for (const figures of trial.memberFigures) {
            const key = memberKey(figures?.name);
            if (!key) continue;
            const tally = members[key] || emptyTally(figures.name);
            tally.name = figures.name;
            tally.trials += 1;
            for (const field of MEMBER_FIGURES) tally[field] += Number(figures[field]) || 0;
            tally.seconds += Number(trial.seconds) || 0;
            if (Number.isFinite(trial.at)) {
                tally.firstSeen = Number.isFinite(tally.firstSeen) ? Math.min(tally.firstSeen, trial.at) : trial.at;
                tally.lastSeen = Number.isFinite(tally.lastSeen) ? Math.max(tally.lastSeen, trial.at) : trial.at;
            }
            members[key] = tally;
        }
    }
    return members;
}

/**
 * Week records as cycles, for windowing, counting and coverage.
 *
 * Live runs one cycle a week and the records are returned as they are. The
 * test server runs several, which one week's record holds side by side
 * ({@link heldTrialIndex}); each is split into one record per cycle
 * ({@link trialCycleGroups}), carrying that cycle's `cycleAt`, its trials, and
 * its members' tallies rebuilt from those trials. The week's sign-up rosters
 * go with every one of them: a sign-up is for the week, and so for each of its
 * cycles. A cycle holding an entry with no per-member figures (a legacy
 * record) cannot have its tallies divided: it is still split by its trials' times, but carries no member
 * tallies rather than the whole week's.
 *
 * @param {Array<Object>} records - Week records, oldest first
 * @param {Object} [options] - Context
 * @param {boolean} [options.perCycle] - Whether a week can hold more than one cycle; the test server, by default
 * @returns {Array<Object>} Cycle records, oldest first
 */
export function ledgerCyclesByAnchor(records, { perCycle = isTestServer() } = {}) {
    if (!perCycle) return records;
    const cycles = [];
    for (const record of records || []) {
        const trials = Array.isArray(record?.trials) ? record.trials : [];
        const groups = trialCycleGroups(trials);
        if (groups.length <= 1) {
            cycles.push(record);
            continue;
        }
        for (const group of groups) {
            // A legacy entry without per-member figures cannot have the week's tallies divided. Its cycle is
            // still its own (windowing, counting and coverage read it by its trials' times) but carries no
            // member tallies: counting the whole week's totals under each cycle would put trials outside
            // a window into the table, so the members are unknown for it, as for any unobserved trial
            const splittable = group.trials.every((trial) => Array.isArray(trial?.memberFigures));
            cycles.push({
                ...record,
                cycleAt: group.cycleAt,
                trials: group.trials,
                members: splittable ? talliesFromTrials(group.trials) : {},
            });
        }
    }
    return cycles;
}

/**
 * How many of the cycles that ran this ledger watched.
 *
 * The denominator is the schedule, not the records: a cycle nobody watched
 * leaves no record, so counting only what is stored could never report a miss.
 * The window's cycles come from {@link ledgerWindowCycles}: weeks on live, days
 * on the test server. A cycle is watched when at least one recorded trial falls
 * in it; the ledger records the combat fight the client saw, so a watched cycle
 * holds one trial in practice, never the two it runs.
 *
 * The cycle still running is left out and said to be (`inProgress`): charging
 * the ledger for a fight that has not happened reports a miss, and crediting it
 * for one already seen would make the running cycle a free pass.
 *
 * @param {Array<Object>} cycles - The cycle records in the window
 * @param {Object} [options] - Context
 * @param {number|null} [options.window] - Cycles in the window, as {@link LEDGER_WINDOWS} offers; null for all
 * @param {number} [options.now] - Clock, for deciding which cycles have run
 * @param {boolean} [options.daily] - Whether cycles are daily; the test server, by default
 * @param {number|null} [options.first] - When the ledger first recorded anything for this scope; null when it holds
 *     nothing (no cycle is charged as missed), omitted to leave the window unclamped
 *   ({@link loadLedgerFirstRecord}). Cycles before the one holding it are not counted, neither
 *   as expected nor as missed: the ledger cannot have missed what ran before it existed
 * @param {Array<number>} [options.unreadWeeks] - Week stamps whose record could not be read
 *   ({@link loadLedgerCyclesDetailed}). Their cycles are `unknown`: not watched, not missed, and left out of
 *   `expected` and `fraction`, so an unreadable record never counts as a cycle nobody watched
 * @returns {{watched: number, expected: number, unknown: number, missed: number, inProgress: boolean,
 *   daily: boolean, fraction: number|null}} The coverage, over the cycles that have run
 */
export function observedCoverage(
    cycles,
    { window = null, now = Date.now(), daily = isTestServer(), first = undefined, unreadWeeks = [] } = {}
) {
    const unread = (unreadWeeks || []).filter(Number.isFinite);
    const list = (cycles || []).filter(Boolean);

    const watchedFrom = new Set();
    let since = null;
    for (const stamp of unread) since = since === null ? stamp : Math.min(since, stamp);
    for (const cycle of list) {
        const places = daily ? cyclePlaces(cycle) : Number.isFinite(cycle.weekStart) ? [cycle.weekStart] : [];
        for (const place of places) since = since === null ? place : Math.min(since, place);
        if (!(cycle.trials || []).length) continue;
        // A test-server trial with no time at all cannot be put on a day, and is not guessed onto one
        for (const place of places) watchedFrom.add(scheduledCycle(place, daily).from);
    }

    // A slot whose week's record could not be read: unknown, neither watched nor missed. Live a week is
    // one slot; on the test server a week holds several daily slots, so any slot overlapping it is unknown
    const unreadSlot = (slot) =>
        unread.some((stamp) =>
            daily ? slot.end > stamp && slot.from < stamp + WEEK_MS : scheduledCycle(stamp, false).from === slot.from
        );

    let watched = 0;
    let expected = 0;
    let unknown = 0;
    let inProgress = false;
    // `first` null means the ledger was checked and holds nothing, so no cycle is charged as missed;
    // omitted (undefined) leaves the window unclamped
    const firstFrom = Number.isFinite(first)
        ? scheduledCycle(first, daily).from
        : first === null
          ? Infinity
          : -Infinity;
    for (const slot of ledgerWindowCycles(window, { now, daily, since })) {
        if (slot.from < firstFrom) continue;
        if (now < slot.end) {
            inProgress = true;
            continue;
        }
        if (unreadSlot(slot)) {
            unknown += 1;
            continue;
        }
        expected += 1;
        if (watchedFrom.has(slot.from)) watched += 1;
    }

    return {
        watched,
        expected,
        unknown,
        missed: expected - watched,
        inProgress,
        daily,
        fraction: expected > 0 ? watched / expected : null,
    };
}

/** The CSV's columns: raw numbers, so a spreadsheet can sort and chart them */
export const LEDGER_CSV_COLUMNS = [
    { key: 'name', label: 'Member' },
    { key: 'trials', label: 'Trials joined' },
    { key: 'trialsRun', label: 'Trials watched' },
    { key: 'participated', label: 'Trials participated' },
    { key: 'observable', label: 'Trials observable' },
    { key: 'unknownTrials', label: 'Trials unknown' },
    { key: 'missed', label: 'Trials missed' },
    { key: 'attendance', label: 'Participation fraction' },
    { key: 'damage', label: 'Damage' },
    { key: 'damageShare', label: 'Damage share' },
    { key: 'healing', label: 'Healing' },
    { key: 'healingShare', label: 'Healing share' },
    { key: 'damageTaken', label: 'Damage taken' },
    { key: 'tankShare', label: 'Tank share' },
    { key: 'deaths', label: 'Deaths' },
    { key: 'manaSpent', label: 'Mana spent' },
    { key: 'starvedSeconds', label: 'Mana-starved seconds' },
    { key: 'lowManaSeconds', label: 'Low-mana seconds' },
    { key: 'noShow', label: 'No-show' },
    { key: 'unreadCycles', label: 'Cycles unreadable' },
];

/**
 * The table as CSV rows.
 *
 * Milliseconds become seconds and nothing is pre-formatted, per the note at the
 * top of `utils/csv-export.js`: a CSV of display strings is a screenshot with
 * extra steps.
 *
 * @param {Array<Object>} rows - From {@link foldLedgerCycles}
 * @param {number} trialsRun - Trials in the window
 * @param {number} [unreadCycles] - Cycles whose records could not be read; every figure leaves them out,
 *   so a nonzero count says the totals are incomplete
 * @returns {Array<Object>} Rows for `toCsv`
 */
export function ledgerCsvRows(rows, trialsRun, unreadCycles = 0) {
    return (rows || []).map((row) => ({
        name: row.name,
        trials: row.trials,
        trialsRun,
        participated: row.participated,
        observable: row.observable,
        unknownTrials: row.unknownTrials,
        missed: row.missed,
        attendance: Number.isFinite(row.attendance) ? row.attendance : null,
        damage: Math.round(row.damage),
        damageShare: Number.isFinite(row.damageShare) ? row.damageShare : null,
        healing: Math.round(row.healing),
        healingShare: Number.isFinite(row.healingShare) ? row.healingShare : null,
        damageTaken: Math.round(row.damageTaken),
        tankShare: Number.isFinite(row.tankShare) ? row.tankShare : null,
        deaths: row.deaths,
        manaSpent: Math.round(row.manaSpent),
        starvedSeconds: Math.round(row.starvedMs / 1000),
        lowManaSeconds: Math.round(row.lowManaMs / 1000),
        noShow: row.absent,
        unreadCycles: Number.isFinite(unreadCycles) ? unreadCycles : 0,
    }));
}

// ─── Storage ────────────────────────────────────────────────────────────────

/**
 * Read the ledger's cycles back, newest last.
 *
 * One key at a time rather than a whole-store read, for the reason
 * `chunked-history.js` gives: this store holds several other features' keys and
 * pulling all of them into memory to draw one table is the cost this chunking
 * exists to avoid.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback scope
 * A window is the scheduled cycles {@link ledgerWindowCycles} names, so a cycle
 * nothing recorded still takes its place in it and an older record falls out.
 *
 * @param {Object} [options] - Windowing
 * @param {number|null} [options.cycles] - How many of the most recent scheduled cycles; null for all
 * @param {number} [options.now] - Clock, for placing the window
 * @returns {Promise<Array<Object>>} Cycle records, oldest first: one per week on live, one per
 *   cycle on the test server ({@link ledgerCyclesByAnchor})
 */
export async function loadLedgerCycles(guildName, characterId = null, options = {}) {
    return (await loadLedgerCyclesDetailed(guildName, characterId, options)).cycles;
}

/**
 * One week's record, told apart from a week whose record could not be read.
 *
 * `storage.get(..., null)` answers null for both, so an aborted read looked like a week nobody
 * recorded. `tryGet` answers null only for a failed read.
 *
 * @param {string} scope - From {@link ledgerScope}
 * @param {number} stamp - The week's stamp
 * @returns {Promise<{record: Object|null, unreadable: boolean}>} The record, or why there is none
 */
async function readLedgerWeek(scope, stamp) {
    let read = null;
    try {
        read = await storage.tryGet(ledgerCycleKey(scope, stamp), LEDGER_STORE);
    } catch (error) {
        console.error('[GuildTrialLedger] Reading a ledger week failed:', error);
    }
    if (!read) return { record: null, unreadable: true };
    const record = read.found && read.value && typeof read.value === 'object' ? read.value : null;
    return { record, unreadable: false };
}

/**
 * {@link loadLedgerCycles}, also naming the weeks whose record could not be read.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback scope
 * @param {Object} [options] - As {@link loadLedgerCycles}
 * @returns {Promise<{cycles: Array<Object>, unreadWeeks: Array<number>, listingFailed: boolean}>} The cycles
 *   read, and the stamps of the weeks that failed to read: absent from `cycles`, but not the same as a week
 *   nothing recorded. `listingFailed` says the ledger's keys could not be listed at all, so an empty `cycles`
 *   says nothing about what is recorded
 */
export async function loadLedgerCyclesDetailed(
    guildName,
    characterId = null,
    { cycles = null, now = Date.now() } = {}
) {
    const scope = ledgerScope(guildName, characterId);
    const unreadWeeks = [];
    try {
        // `getAllKeys` answers [] for a listing that failed, which read as an empty ledger
        const keys = await storage.tryGetAllKeys(LEDGER_STORE);
        if (keys === null) return { cycles: [], unreadWeeks, listingFailed: true };
        const windowed = Number.isFinite(cycles) && cycles > 0;
        const perCycle = isTestServer();
        let stamps = ledgerCyclesInKeys(keys, scope);
        const windowFrom = windowed ? ledgerWindowCycles(cycles, { now, daily: perCycle })[0].from : -Infinity;
        if (!perCycle) stamps = stamps.filter((stamp) => stamp >= windowFrom);

        const readWeek = async (stamp) => {
            const { record, unreadable } = await readLedgerWeek(scope, stamp);
            if (unreadable) unreadWeeks.push(stamp);
            return record;
        };
        if (!perCycle) {
            const records = [];
            for (const stamp of stamps) {
                const record = await readWeek(stamp);
                if (record) records.push(record);
            }
            return { cycles: records, unreadWeeks, listingFailed: false };
        }

        // A test-server week holds several cycles, so the window and the
        // documented cap are applied to the split cycles, not to weeks. Weeks
        // are read newest first and reading stops at the window's start or once
        // the cap is in hand; splitting is per record, so this equals splitting
        // them all. A cycle with no time on it is kept while its week overlaps
        const inWindow = (cycle) => {
            const places = cyclePlaces(cycle);
            return places.length ? places.some((place) => place >= windowFrom) : cycle.weekStart + WEEK_MS > windowFrom;
        };
        let split = [];
        for (let i = stamps.length - 1; i >= 0 && split.length < MAX_LEDGER_CYCLES; i--) {
            if (stamps[i] + WEEK_MS <= windowFrom) break;
            const record = await readWeek(stamps[i]);
            if (record) split = [...ledgerCyclesByAnchor([record], { perCycle }).filter(inWindow), ...split];
        }
        return { cycles: split.slice(-MAX_LEDGER_CYCLES), unreadWeeks, listingFailed: false };
    } catch (error) {
        console.error('[GuildTrialLedger] Reading the ledger failed:', error);
        return { cycles: [], unreadWeeks, listingFailed: true };
    }
}

/**
 * When the ledger first recorded anything for a scope.
 *
 * Coverage counts cycles watched out of the cycles that ran, and a cycle that
 * ran before the first record cannot have been missed: the ledger was not
 * there. The keys name the oldest week without reading every record. Live that
 * week's start is the answer (the first cycle counts whole). The test server's
 * week holds several daily cycles, so the oldest record is read for its
 * earliest trial and the first cycle counts from there.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback scope
 * @returns {Promise<number|null>} Epoch ms, or null when nothing is recorded or it cannot be read
 */
export async function loadLedgerFirstRecord(guildName, characterId = null) {
    return (await loadLedgerFirstRecordDetailed(guildName, characterId)).first;
}

/**
 * {@link loadLedgerFirstRecord}, also naming the week it could not read.
 *
 * When the test server's oldest week fails to read, its earliest trial is not known; the week's start is
 * answered instead and the week is named in `unreadWeeks`, so its cycles show as unknown rather than
 * being charged as missed from a start the ledger never had.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback scope
 * @returns {Promise<{first: number|null, unreadWeeks: Array<number>, listingFailed: boolean}>} The start, and
 *   any unread week. `listingFailed` says the keys could not be listed, so a null `first` is not an empty ledger
 */
export async function loadLedgerFirstRecordDetailed(guildName, characterId = null) {
    const scope = ledgerScope(guildName, characterId);
    try {
        const keys = await storage.tryGetAllKeys(LEDGER_STORE);
        if (keys === null) return { first: null, unreadWeeks: [], listingFailed: true };
        const [oldest] = ledgerCyclesInKeys(keys, scope);
        if (oldest === undefined) return { first: null, unreadWeeks: [], listingFailed: false };
        if (!isTestServer()) return { first: oldest, unreadWeeks: [], listingFailed: false };
        const { record, unreadable } = await readLedgerWeek(scope, oldest);
        if (unreadable) return { first: oldest, unreadWeeks: [oldest], listingFailed: false };
        const places = record ? ledgerCyclesByAnchor([record], { perCycle: true }) : [];
        const placed = places.flatMap((cycle) => cyclePlaces(cycle));
        return { first: placed.length ? Math.min(...placed) : oldest, unreadWeeks: [], listingFailed: false };
    } catch (error) {
        console.error('[GuildTrialLedger] Reading the ledger start failed:', error);
        return { first: null, unreadWeeks: [], listingFailed: true };
    }
}

/**
 * Drop the oldest cycles past the cap.
 *
 * @param {string} scope - From {@link ledgerScope}
 * @param {Array<number>} stamps - Every cycle stamp held, oldest first
 * @returns {Promise<number>} How many were removed
 */
async function pruneLedger(scope, stamps) {
    const doomed = stamps.slice(0, Math.max(0, stamps.length - MAX_LEDGER_CYCLES));
    let removed = 0;
    for (const stamp of doomed) {
        try {
            await storage.delete(ledgerCycleKey(scope, stamp), LEDGER_STORE);
            removed += 1;
        } catch (error) {
            console.error('[GuildTrialLedger] Pruning an old cycle failed:', error);
        }
    }
    return removed;
}

/**
 * One write at a time per ledger cycle key.
 *
 * `recordFinishedTrial` is a read-accrue-write, and `_accrue` in
 * `guild-trial-recorder.js` calls it without awaiting it — deliberately, so a
 * slow ledger write cannot delay the recorder closing a session. Two of these
 * for the *same* cycle can therefore genuinely overlap in one tab: the idle
 * watcher and a manual stop racing each other, or a session ending just as
 * another one (a different trial, or a different character's own recorder in
 * the same tab session) starts and finishes its own. Without serializing,
 * the second call's read lands before the first call's write, both compute a
 * `next` that only carries their own contribution, and the second `set`
 * silently erases the first trial's attendance row.
 *
 * `accrueTrial`'s own trialId dedup is what makes serializing the whole read
 * step (rather than only the write) safe: replaying a fold that already
 * landed is a no-op, so a queued call that reads a cycle another call just
 * wrote to still gets the right, combined answer.
 *
 * @type {Map<string, Promise<*>>}
 */
const ledgerWriteChains = new Map();

/** How long to wait before each further read of a cycle that could not be read, when a fold asks to retry */
export const LEDGER_READ_RETRY_MS = [5_000, 30_000, 120_000];

/**
 * Fold a finished trial into the ledger and write the one record it touched.
 *
 * Called by the recorder as a session closes. Deliberately tolerant: a ledger
 * that could not be written is a table with a hole in it, and it must never be
 * the reason a recording fails to be saved.
 *
 * @param {Object} options - What happened
 * @param {Object} options.session - The finished session
 * @param {string|null} [options.guildName] - Whose ledger
 * @param {string|number|null} [options.characterId] - The viewing character, for the fallback scope
 * @param {string|null} [options.encounter] - Which trial it was
 * @param {number|null} [options.tier] - Highest tier the stream stated
 * @param {Array<string>} [options.roster] - Names the game stated for the party
 * @param {number|null} [options.participants] - Party size the game stated
 * @param {number|null} [options.cycleAt] - The fight's {@link trialCycleAnchor}
 * @param {number|null} [options.weekStart] - The week to file under when the fight ran in a later week than the
 *   session opened in (see {@link sessionContribution})
 * @param {Object|null} [options.participation] - Trial key → roster, from
 *   {@link signupParticipation} and the server's own per-encounter stats. This
 *   is the only evidence the ledger ever gets about trials it did not watch,
 *   and without it a cycle can only say who it saw.
 * @param {boolean} [options.retry=false] - Read the cycle again after {@link LEDGER_READ_RETRY_MS} when it
 *   cannot be read, rather than dropping the trial. In this page only: a reload ends the wait
 * @param {function(): boolean} [options.stillWanted] - Asked when the fold's turn comes, before each retry and
 *   before the write; false gives the trial up
 * @returns {Promise<Object|null>} The contribution folded, or null when there was nothing to fold
 */
export async function recordFinishedTrial({
    session,
    guildName = null,
    characterId = null,
    encounter = null,
    tier = null,
    roster = [],
    participants = null,
    cycleAt = null,
    weekStart = null,
    participation = null,
    retry = false,
    stillWanted = () => true,
} = {}) {
    const contribution = sessionContribution(session, {
        encounter,
        tier,
        roster,
        participants,
        cycleAt,
        weekStart,
    });
    if (!contribution) return null;

    const scope = ledgerScope(guildName, characterId);
    const key = ledgerCycleKey(scope, contribution.weekStart);

    const run = async () => {
        try {
            // This fold may have queued behind another's retries, for minutes
            if (!stillWanted()) return null;
            // An unreadable record is not an empty one: a fresh cycle written over it would erase the week.
            // A read that fails is usually a moment's trouble, and a trial happens once a cycle
            let read = await storage.tryGet(key, LEDGER_STORE);
            for (const delayMs of retry ? LEDGER_READ_RETRY_MS : []) {
                if (read) break;
                console.warn(`[GuildTrialLedger] Could not read the cycle; trying again in ${delayMs} ms:`, key);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
                // Turned off in the meantime: the player asked for no record
                if (!stillWanted()) return null;
                read = await storage.tryGet(key, LEDGER_STORE);
            }
            if (!read) {
                console.error('[GuildTrialLedger] Could not read the cycle, so the trial was not recorded:', key);
                return null;
            }
            const stored = read.found ? read.value : null;
            const cycle =
                stored && typeof stored === 'object' ? stored : emptyLedgerCycle(contribution.weekStart, scope);
            const next = accrueTrial(cycle, contribution, { participation });
            // Unchanged means this trial was already folded — an idempotent stop,
            // which is the normal case when a manual stop races the watcher
            if (next === cycle) return null;

            // Turned off while the read was out
            if (!stillWanted()) return null;
            // The chain above is this tab's alone. Another tab of the guild (an alt in the other combat trial, both
            // ending on the hour) folds its own trial into this same cycle, and a plain write here would put back
            // the cycle as it was read, without that trial. So the fold runs again on what is stored as the write
            // lands; `accrueTrial` is idempotent on the trial, so a cycle that already holds it is kept as it is
            await storage.set(key, next, LEDGER_STORE, true, {
                fold: (current) =>
                    current && typeof current === 'object'
                        ? accrueTrial(current, contribution, { participation })
                        : next,
            });

            const keys = await storage.getAllKeys(LEDGER_STORE);
            await pruneLedger(scope, ledgerCyclesInKeys(keys, scope));
            return contribution;
        } catch (error) {
            console.error('[GuildTrialLedger] Recording the finished trial failed:', error);
            return null;
        }
    };

    const chain = (ledgerWriteChains.get(key) || Promise.resolve()).then(run, run);
    ledgerWriteChains.set(key, chain);
    return chain;
}

/**
 * Forget one scope's ledger entirely.
 * @param {string|null} guildName - Whose ledger
 * @param {string|number|null} [characterId] - The viewing character, for the fallback scope
 * @returns {Promise<number>} How many cycle records were removed
 */
export async function clearLedger(guildName, characterId = null) {
    const scope = ledgerScope(guildName, characterId);
    let removed = 0;
    try {
        const keys = await storage.getAllKeys(LEDGER_STORE);
        for (const stamp of ledgerCyclesInKeys(keys, scope)) {
            await storage.delete(ledgerCycleKey(scope, stamp), LEDGER_STORE);
            removed += 1;
        }
    } catch (error) {
        console.error('[GuildTrialLedger] Clearing the ledger failed:', error);
    }
    return removed;
}
