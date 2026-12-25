/**
 * The ability plan: what the guild *meant* to bring to the trial.
 *
 * `guild-trial-abilities.js` answers "what is equipped", one Battle Info popup
 * at a time. It cannot answer the question the trial lead actually asks —
 * "is everyone on the kit we agreed?" — because nothing in the game says what
 * was agreed. So the lead writes it down here, one player per line, and this
 * module compares the writing against the captures.
 *
 * ## The syntax
 *
 * ```text
 * # Tank
 * Alice: Fierce Aura 200, Vampirism@150, sweep
 * Bob - Aqua Aura, /abilities/fierce_aura
 * ```
 *
 * A player, a separator (`:`, `-`, `–`, `—`), then the abilities, separated by
 * commas. The full-width `：`, `，` and `、` a Chinese keyboard types work the same.
 * Blank lines and `#` comments are ignored. `Name 200` or `Name@200` after an ability is a
 * minimum level.
 *
 * A heading line — `== Trial Badger ==`, or `== /guild_combat/badger ==` — starts a
 * section for that trial (matched case-insensitively by boss name); the player
 * lines under it apply to that trial only. Lines before any heading, and every
 * line of a plan with no headings, apply to whichever trial is being checked.
 * A heading that names no trial (`== Tanks ==`, or a misspelled boss) hides its
 * lines from every trial, so the status line says so.
 *
 * ## Forgiving on purpose, silent never
 *
 * Names are typed by a human under time pressure, so an ability is matched
 * case-insensitively, ignoring spaces and punctuation, by its game name, its
 * hrid, its hrid tail (`fierce_aura`), or a prefix that only one ability
 * carries (`fierce` → Fierce Aura). What it is *not* is quietly dropped: a
 * token nothing matches is reported as unrecognised, and one that matches
 * several is reported as ambiguous with the candidates named. A plan that
 * silently loses a line is worse than no plan, because it reads as compliance.
 *
 * Pure but for the persistence at the bottom: the parse and the compare take
 * their game data and their roster as arguments, so both are testable without
 * a connection.
 */

import { createPersistedRecord } from '../../utils/persisted-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { COMBAT_ENCOUNTERS } from './guild-trials-math.js';
import { nameMap } from './name-key.js';

/** Object store the plan lives in — the session's store, so both travel together */
export const PLAN_STORE = 'guildHistory';

/** Key prefix; the guild name is appended, as the session's key is */
export const PLAN_KEY_PREFIX = 'guildTrialAbilityPlan';

/**
 * Storage key for a guild's plan.
 * @param {string|null} guildName - Guild name, or null before it is known
 * @returns {string} Storage key
 */
export function planStorageKey(guildName) {
    return `${PLAN_KEY_PREFIX}_${guildName || 'default'}`;
}

/**
 * Which of two devices' plans a sync pull should keep: the one saved later.
 *
 * **Not a per-player merge, deliberately.** The captures beside it are a
 * collection — two devices each clicked half the roster and the union is
 * everybody — but a plan is not a collection. It is one block of prose the
 * trial lead typed, and the lines in it are read together: "Alice: Fierce Aura"
 * only means anything against the rest of the party's assignments. Splicing one
 * device's Alice line into another device's plan would produce a plan nobody
 * wrote, and would silently resurrect a line the lead had just deleted. So the
 * whole plan wins or loses as one thing, which is the honest answer for
 * hand-authored text.
 *
 * `savedAt` is stamped on every save ({@link GuildTrialPlan#setText}), so a
 * newer plan on this device is no longer clobbered by an older one on the
 * gist — which is what a whole-key write did. A copy with no stamp predates
 * that field; it loses to a stamped copy (which is known to be a real save) and
 * otherwise falls back to last-write-wins, the incoming copy, which is exactly
 * the behaviour it had before this merge existed.
 *
 * @param {Object|null} local - This device's plan record
 * @param {Object|null} incoming - The downloaded plan record
 * @returns {Object|null} The plan to keep
 */
export function mergePlanRecords(local, incoming) {
    if (!incoming || typeof incoming !== 'object') return local ?? incoming ?? null;
    if (!local || typeof local !== 'object') return incoming;

    const mine = Number(local.savedAt);
    const theirs = Number(incoming.savedAt);
    if (Number.isFinite(mine) && !Number.isFinite(theirs)) return local;
    if (Number.isFinite(mine) && Number.isFinite(theirs)) return mine > theirs ? local : incoming;
    return incoming;
}

/*
 * Registered so a cross-device sync PULL keeps the newer plan rather than
 * whichever copy the payload carried. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: PLAN_STORE,
    // `guildTrialAbilityPlan_<guild>` and the `_default` bucket
    prefix: `${PLAN_KEY_PREFIX}_`,
    merge: mergePlanRecords,
    label: 'Guild trial ability plan',
});

/**
 * A token reduced to what a human could not get wrong: letters and digits.
 * @param {string} text - As typed
 * @returns {string} Lowercased, stripped of everything else
 */
export function normalizeToken(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

/**
 * What tells two typed tokens apart when they are reported rather than matched.
 *
 * {@link normalizeToken} keeps only ASCII, because that is what the game's ability
 * names are made of; it reduces every ability typed in Chinese to nothing, so
 * comparing reports by it would fold them all into the first one.
 * @param {string} text - As typed
 * @returns {string} Lowercased letters and digits of any script
 */
function tokenKey(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The game's abilities indexed by every spelling a plan may use them under.
 * @param {Object} abilityDetailMap - Game data
 * @returns {Array<{hrid: string, name: string, keys: string[]}>} One entry per ability
 */
export function buildAbilityIndex(abilityDetailMap = {}) {
    return Object.keys(abilityDetailMap).map((hrid) => {
        const name = abilityDetailMap[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
        const tail = hrid.split('/').pop();
        return { hrid, name, keys: [...new Set([normalizeToken(name), normalizeToken(tail), normalizeToken(hrid)])] };
    });
}

/**
 * Which ability a typed token names.
 *
 * Exact (by name, hrid or hrid tail) first, then a prefix only one ability
 * carries. Anything else is reported rather than dropped.
 *
 * @param {string} token - As typed, without any level suffix
 * @param {Array<Object>} index - From {@link buildAbilityIndex}
 * @returns {{hrid: string, name: string}|{error: 'unknown'|'ambiguous', matches: string[]}} The match or why not
 */
export function resolveAbility(token, index = []) {
    const wanted = normalizeToken(token);
    if (!wanted) return { error: 'unknown', matches: [] };

    const exact = index.filter((entry) => entry.keys.includes(wanted));
    if (exact.length === 1) return { hrid: exact[0].hrid, name: exact[0].name };
    if (exact.length > 1) return { error: 'ambiguous', matches: exact.map((entry) => entry.name).sort() };

    const prefixed = index.filter((entry) => entry.keys.some((key) => key.startsWith(wanted)));
    if (prefixed.length === 1) return { hrid: prefixed[0].hrid, name: prefixed[0].name };
    if (prefixed.length > 1) return { error: 'ambiguous', matches: prefixed.map((entry) => entry.name).sort() };
    return { error: 'unknown', matches: [] };
}

/**
 * An ability token split from its optional minimum level.
 *
 * The whole token is tried as an ability first, so an ability whose name ends
 * in a digit is not mutilated into a level requirement.
 *
 * @param {string} token - e.g. `Fierce Aura 200` or `Vampirism@150`
 * @param {Array<Object>} index - From {@link buildAbilityIndex}
 * @returns {{text: string, minLevel: number|null}} The ability part and the level
 */
export function splitMinLevel(token, index = []) {
    const text = String(token || '').trim();
    if (!resolveAbility(text, index).error) return { text, minLevel: null };
    const match = text.match(/^(.*?)\s*@?\s*(\d+)$/);
    if (!match || !match[1].trim()) return { text, minLevel: null };
    return { text: match[1].trim(), minLevel: Number(match[2]) };
}

/**
 * The trial key a plan heading (or a trial name or hrid) names: the boss, lowercased.
 *
 * `Trial Badger`, `badger` and `/guild_combat/badger` all answer `badger`.
 *
 * @param {string} text - A heading's text, a trial name, or a trial hrid
 * @returns {string|null} The key, or null when nothing letter-like is left
 */
export function trialKeyFromName(text) {
    const tail = String(text || '')
        .trim()
        .split('/')
        .filter(Boolean)
        .pop();
    const key = String(tail || '')
        .toLowerCase()
        .replace(/[^a-z]/g, '')
        .replace(/^trial(?=.)/, '');
    return key || null;
}

/**
 * The plan lines that apply to one trial.
 * @param {Object|null} plan - From {@link parsePlan}
 * @param {string|null} [trialKey] - From {@link trialKeyFromName}; null applies every line
 * @returns {Array<Object>} Lines with no heading, plus those under this trial's heading
 */
export function linesForTrial(plan, trialKey = null) {
    const lines = plan?.lines || [];
    if (!trialKey) return lines;
    return lines.filter((line) => !line.trial || line.trial === trialKey);
}

/**
 * Parse a plan, one player per line.
 *
 * @param {string} text - The plan as written
 * @param {Object} [abilityDetailMap] - Game data
 * @param {number} [parsedAt] - Clock
 * @returns {{text: string, parsedAt: number, lines: Array<Object>, unknownTokens: string[],
 *   trials: string[], unknownHeadings: Array<{key: string, text: string}>, ambiguousTokens: Array<{token: string, matches: string[]}>}} The parsed plan
 */
export function parsePlan(text, abilityDetailMap = {}, parsedAt = Date.now()) {
    const index = buildAbilityIndex(abilityDetailMap);
    const lines = [];
    const unknownTokens = [];
    const ambiguousTokens = [];
    const trials = [];
    const unknownHeadings = [];
    let section = null;

    for (const raw of String(text || '').split('\n')) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const heading = trimmed.match(/^=+\s*(.*?)\s*=*$/);
        if (heading) {
            // A heading in another script has no Latin key; its own text keeps
            // its lines from being applied to every trial
            section = trialKeyFromName(heading[1]) || tokenKey(heading[1]) || null;
            if (section && !trials.includes(section)) {
                trials.push(section);
                if (!COMBAT_ENCOUNTERS.includes(section)) unknownHeadings.push({ key: section, text: heading[1] });
            }
            continue;
        }

        // Colon needs no surrounding space ("Alice:"), but a bare hyphen or dash
        // does — otherwise a name that itself contains one ("Az-0r") is cut at
        // the first hyphen instead of at the intended separator.
        const split = trimmed.match(/^([^:：]+)[:：](.*)$/) || trimmed.match(/^(.+?)\s[-–—]\s(.*)$/);
        const player = (split ? split[1] : trimmed).trim();
        if (!player) continue;

        const line = { player, raw: trimmed, trial: section, abilities: [], unknown: [], ambiguous: [] };
        for (const piece of String(split ? split[2] : '').split(/[,，、]/)) {
            const token = piece.trim();
            if (!token) continue;
            const { text: abilityText, minLevel } = splitMinLevel(token, index);
            const resolved = resolveAbility(abilityText, index);
            if (resolved.error === 'ambiguous') {
                line.ambiguous.push({ token, matches: resolved.matches });
                // Deduped the same way the token was matched: two players who
                // both wrote "s" and "S" named the same ambiguous prefix, and a
                // status line counting it twice would overstate how much of the
                // plan is broken
                if (!ambiguousTokens.some((entry) => tokenKey(entry.token) === tokenKey(token))) {
                    ambiguousTokens.push({ token, matches: resolved.matches });
                }
                continue;
            }
            if (resolved.error) {
                line.unknown.push(token);
                if (!unknownTokens.some((seen) => tokenKey(seen) === tokenKey(token))) {
                    unknownTokens.push(token);
                }
                continue;
            }
            line.abilities.push({ hrid: resolved.hrid, name: resolved.name, minLevel });
        }
        lines.push(line);
    }

    return { text: String(text || ''), parsedAt, lines, trials, unknownHeadings, unknownTokens, ambiguousTokens };
}

/**
 * Which roster name a plan line names, if any.
 *
 * Case-insensitive first. A roster name scraped off a unit box may be
 * text-truncated ("SarinTe…"), so a truncated roster name matches a plan name
 * it uniquely prefixes — and a plan written from a truncated screen matches
 * the same way round.
 *
 * @param {string} planName - As written in the plan
 * @param {Array<{name: string}>} rows - Roster rows
 * @returns {Object|null} The row
 */
export function matchPlanName(planName, rows = []) {
    const wanted = String(planName || '')
        .trim()
        .toLowerCase();
    if (!wanted) return null;

    const exact = rows.find((row) => String(row?.name || '').toLowerCase() === wanted);
    if (exact) return exact;

    const stem = wanted.match(/^(.{2,}?)(?:…|\.{3})$/);
    if (stem) {
        const matches = rows.filter((row) =>
            String(row?.name || '')
                .toLowerCase()
                .startsWith(stem[1])
        );
        return matches.length === 1 ? matches[0] : null;
    }

    const truncated = rows.filter((row) => {
        const shown = String(row?.name || '')
            .toLowerCase()
            .match(/^(.{2,}?)(?:…|\.{3})$/);
        return shown ? wanted.startsWith(shown[1]) : false;
    });
    return truncated.length === 1 ? truncated[0] : null;
}

/**
 * One player's kit as the plan sees it.
 *
 * `missing` is what was planned and is not equipped, `underLevel` what is
 * equipped below the level the plan asked for, and `extra` what is equipped
 * and was not planned — informational only, since a plan lists what must be
 * brought, not everything that may be.
 *
 * @param {Object} line - A parsed plan line
 * @param {Array<{hrid: string, level: number|null}>} abilities - The captured kit
 * @param {Object} [abilityDetailMap] - Game data, for naming the extras
 * @returns {{status: string, missing: string[], underLevel: Array<Object>, extra: string[]}} The verdict
 */
export function verdictFor(line, abilities, abilityDetailMap = {}) {
    const equipped = new Map();
    for (const ability of abilities || []) {
        const level = Number(ability?.level);
        const held = equipped.get(ability?.hrid);
        const next = Number.isFinite(level) ? level : null;
        if (held === undefined || (next !== null && (held === null || next > held))) equipped.set(ability?.hrid, next);
    }

    const missing = [];
    const underLevel = [];
    for (const planned of line?.abilities || []) {
        if (!equipped.has(planned.hrid)) {
            missing.push(planned.minLevel ? `${planned.name} ${planned.minLevel}` : planned.name);
            continue;
        }
        const level = equipped.get(planned.hrid);
        if (planned.minLevel !== null && planned.minLevel !== undefined && !(level >= planned.minLevel)) {
            underLevel.push({ name: planned.name, level, required: planned.minLevel });
        }
    }

    const plannedHrids = new Set((line?.abilities || []).map((ability) => ability.hrid));
    const extra = [...equipped.keys()]
        .filter((hrid) => !plannedHrids.has(hrid))
        .map((hrid) => abilityDetailMap?.[hrid]?.name || String(hrid).split('/').pop().replace(/_/g, ' '));

    let status = 'ok';
    if (missing.length) status = 'missing';
    else if (underLevel.length) status = 'underLevel';
    return { status, missing, underLevel, extra };
}

/**
 * The unrecognised and ambiguous tokens a comparison should report.
 *
 * For a single trial these come from the selected lines only — a typo under
 * another trial's heading is not a problem with this trial's check — and from
 * each player's effective line, after a later line has replaced an earlier one.
 *
 * @param {Object|null} plan - From {@link parsePlan}
 * @param {Array<Object>} lines - The lines being compared
 * @param {string|null} trialKey - The trial, or null for the whole plan
 * @param {Array<Object>} [rows] - The roster, for resolving plan names to players
 * @returns {{unknownTokens: string[], ambiguousTokens: Array<{token: string, matches: string[]}>}}
 */
function tokenDiagnostics(plan, lines, trialKey, rows = []) {
    if (!trialKey) {
        return { unknownTokens: [...(plan?.unknownTokens || [])], ambiguousTokens: [...(plan?.ambiguousTokens || [])] };
    }
    // Only each player's effective line: a later line for the same player replaces
    // the earlier one, as it does for the verdicts, so an overridden typo is not reported
    const effective = new Map();
    // Keyed by the roster player the line resolves to, so two spellings the
    // name matcher accepts for one member (a truncated one, say) are one player
    lines.forEach((line, n) => {
        const row = matchPlanName(line.player, rows);
        // An absent member resolves against the names already seen, as the
        // roster would resolve them, so another spelling of them replaces too
        const seen = row ? null : [...effective.keys()].find((name) => matchPlanName(line.player, [{ name }]));
        effective.set(seen || String(row?.name || line.player || `#${n}`).toLowerCase(), line);
    });
    const unknownTokens = [];
    const ambiguousTokens = [];
    for (const line of effective.values()) {
        for (const token of line.unknown || []) {
            if (!unknownTokens.some((seen) => tokenKey(seen) === tokenKey(token))) unknownTokens.push(token);
        }
        for (const entry of line.ambiguous || []) {
            if (!ambiguousTokens.some((seen) => tokenKey(seen.token) === tokenKey(entry.token))) {
                ambiguousTokens.push({ token: entry.token, matches: entry.matches });
            }
        }
    }
    return { unknownTokens, ambiguousTokens };
}

/**
 * The plan compared against what was captured.
 *
 * @param {Object} plan - From {@link parsePlan}
 * @param {Array<Object>} participants - From `guildTrialAbilities.state().participants`
 * @param {Object} [abilityDetailMap] - Game data
 * @param {string|null} [trialKey] - Compare only this trial's section (see {@link linesForTrial});
 *   null compares every line
 * @returns {Object} `{verdicts, byName, notInTrial, noPlan, summary}`
 */
export function comparePlan(plan, participants = [], abilityDetailMap = {}, trialKey = null) {
    const rows = participants || [];
    const verdicts = [];
    const indexByKey = new Map();
    const byName = nameMap();
    const notInTrial = [];
    const planned = new Set();

    const lines = linesForTrial(plan, trialKey);
    for (const line of lines) {
        const row = matchPlanName(line.player, rows);
        if (!row) {
            // A later line for the same absent player replaces the earlier one, as it
            // does for a matched player, so one person is reported once
            // Matched as the roster matches names, so a truncated and a full
            // spelling of one absent member are one person
            const held = notInTrial.findIndex((name) => matchPlanName(line.player, [{ name }]));
            if (held >= 0) notInTrial[held] = line.player;
            else notInTrial.push(line.player);
            continue;
        }
        const key = String(row.name || '').toLowerCase();

        const verdict = row.captured
            ? { name: row.name, planName: line.player, ...verdictFor(line, row.capture?.abilities, abilityDetailMap) }
            : { name: row.name, planName: line.player, status: 'uncaptured', missing: [], underLevel: [], extra: [] };
        verdict.unknown = [...(line.unknown || [])];

        // A second line for the same player is a correction, not noise — the
        // lead rewrote it rather than deleting the old one — so it replaces
        // the earlier verdict instead of being silently skipped.
        if (indexByKey.has(key)) {
            verdicts[indexByKey.get(key)] = verdict;
        } else {
            indexByKey.set(key, verdicts.length);
            verdicts.push(verdict);
            planned.add(key);
        }
        byName[key] = verdict;
    }

    const noPlan = rows.map((row) => row.name).filter((name) => !planned.has(String(name || '').toLowerCase()));
    const onPlan = verdicts.filter((verdict) => verdict.status === 'ok').length;
    const compared = verdicts.filter((verdict) => verdict.status !== 'uncaptured').length;

    return {
        verdicts,
        byName,
        notInTrial,
        noPlan,
        summary: {
            planLines: lines.length,
            // Lines another section keeps out of this comparison, and the headings
            // among them that no trial answers to. A new boss's own is not one
            otherLines: (plan?.lines?.length || 0) - lines.length,
            unknownHeadings: trialKey
                ? (plan?.unknownHeadings || []).filter((entry) => entry.key !== trialKey).map((entry) => entry.text)
                : [],
            plannedPlayers: verdicts.length,
            comparedPlayers: compared,
            onPlan,
            noPlanCount: noPlan.length,
            notInTrialCount: notInTrial.length,
            ...tokenDiagnostics(plan, lines, trialKey, rows),
        },
    };
}

/**
 * The one-line status the panel's Plan section wears.
 * @param {Object} compare - From {@link comparePlan}
 * @returns {string} e.g. `5/7 on plan · 2 with no plan · 1 unrecognised ability: Flurry`
 */
export function planStatusLine(compare) {
    const summary = compare?.summary;
    if (!summary || (!summary.planLines && !summary.otherLines)) return 'No plan saved.';

    const parts = [];
    if (summary.planLines) parts.push(`${summary.onPlan}/${summary.plannedPlayers} on plan`);
    else parts.push('No plan lines for this trial');
    if (summary.unknownHeadings?.length) {
        const count = summary.unknownHeadings.length;
        parts.push(`${count} heading${count === 1 ? '' : 's'} not a trial: ${summary.unknownHeadings.join(', ')}`);
    }
    if (!summary.planLines) return parts.join(' · ');
    if (summary.noPlanCount) parts.push(`${summary.noPlanCount} with no plan`);
    if (summary.notInTrialCount) parts.push(`${summary.notInTrialCount} not in trial`);
    if (summary.unknownTokens.length) {
        const count = summary.unknownTokens.length;
        parts.push(`${count} unrecognised abilit${count === 1 ? 'y' : 'ies'}: ${summary.unknownTokens.join(', ')}`);
    }
    if (summary.ambiguousTokens.length) {
        const names = summary.ambiguousTokens.map((entry) => entry.token).join(', ');
        parts.push(`${summary.ambiguousTokens.length} ambiguous: ${names}`);
    }
    return parts.join(' · ');
}

/**
 * The plan's players keyed the way `comparePlan` keys them.
 *
 * Lowercased, and a second line for the same player replaces the first —
 * a rewritten line is a correction, not a second assignment, and the diff has
 * to read it the same way the comparison does or the two disagree about what
 * the plan says.
 *
 * @param {Object|null} plan - From {@link parsePlan}
 * @returns {Map<string, Object>} Key to line
 */
function planLinesByPlayer(plan) {
    const byPlayer = new Map();
    for (const line of plan?.lines || []) {
        const player = String(line?.player || '')
            .trim()
            .toLowerCase();
        // Sectioned per trial: the same player named under two headings is two assignments
        if (player) byPlayer.set(`${line.trial || ''}|${player}`, line);
    }
    return byPlayer;
}

/**
 * One line's assignment as `key -> {label, minLevel}`.
 *
 * Keyed by hrid, so the order abilities were typed in carries no meaning.
 * Tokens the parse could not resolve are kept under their normalized spelling
 * rather than dropped: a plan written before the game data loaded is still a
 * plan the lead changed, and reporting nothing would be a lie about it.
 *
 * @param {Object|null} line - A parsed plan line
 * @returns {Map<string, {label: string, minLevel: number|null}>} The assignment
 */
function assignmentOf(line) {
    const abilities = new Map();
    for (const ability of line?.abilities || []) {
        abilities.set(ability.hrid, { label: ability.name, minLevel: ability.minLevel ?? null });
    }
    for (const token of line?.unknown || []) {
        const key = `?${tokenKey(token)}`;
        if (!abilities.has(key)) abilities.set(key, { label: token, minLevel: null });
    }
    return abilities;
}

/**
 * What changed between two saves of a plan.
 *
 * By hrid and minimum level, case-insensitive on player names, order-insensitive
 * on abilities — the same semantics {@link comparePlan} reads the plan under, so
 * "changed" here always means a change the comparison would also see. Retyping
 * the same kit in a different order, or capitalising a name differently, is not
 * a change and is not reported as one.
 *
 * The first save of all has no previous plan; that is `hasPrevious: false` and
 * an empty diff, not a plan in which everyone was added.
 *
 * @param {Object|null} previous - The previously saved parsed plan
 * @param {Object|null} next - The newly parsed plan
 * @returns {{hasPrevious: boolean, added: string[], removed: string[],
 *   changed: Array<{player: string, added: string[], removed: string[],
 *   levels: Array<{name: string, from: number|null, to: number|null}>}>}} The diff
 */
export function planDiff(previous, next) {
    const empty = { hasPrevious: false, added: [], removed: [], changed: [] };
    if (!previous || !Array.isArray(previous.lines)) return empty;

    const before = planLinesByPlayer(previous);
    const after = planLinesByPlayer(next);

    const added = [];
    const removed = [];
    const changed = [];

    for (const [key, line] of after) {
        if (!before.has(key)) {
            added.push(line.player);
            continue;
        }
        const was = assignmentOf(before.get(key));
        const now = assignmentOf(line);

        const gained = [];
        const lost = [];
        const levels = [];
        for (const [hrid, entry] of now) {
            const held = was.get(hrid);
            if (!held) gained.push(entry.label);
            else if ((held.minLevel ?? null) !== (entry.minLevel ?? null)) {
                levels.push({ name: entry.label, from: held.minLevel ?? null, to: entry.minLevel ?? null });
            }
        }
        for (const [hrid, entry] of was) {
            if (!now.has(hrid)) lost.push(entry.label);
        }

        if (gained.length || lost.length || levels.length) {
            changed.push({ player: line.player, added: gained, removed: lost, levels });
        }
    }

    for (const [key, line] of before) {
        if (!after.has(key)) removed.push(line.player);
    }

    return { hasPrevious: true, added, removed, changed };
}

/**
 * One player's change, spelled out.
 * @param {Object} entry - A `changed` entry from {@link planDiff}
 * @returns {string} e.g. `Ana: +Fierce Aura −Insanity Vampirism 150→200`
 */
export function describePlanChange(entry) {
    const parts = [
        ...(entry?.added || []).map((name) => `+${name}`),
        ...(entry?.removed || []).map((name) => `−${name}`),
        ...(entry?.levels || []).map((level) => `${level.name} ${level.from ?? 'any'}→${level.to ?? 'any'}`),
    ];
    return `${entry?.player}: ${parts.join(' ')}`;
}

/**
 * The one-line summary of a save's diff, or null when there is nothing to say.
 *
 * Null rather than "no changes" because the line is only drawn when the plan
 * moved; a permanent "0 changed" would be noise on every draw.
 *
 * @param {Object|null} diff - From {@link planDiff}
 * @param {number} [namedPlayers] - How many changed players are named inline
 * @returns {string|null} e.g. `3 changed (Ana: +Fierce Aura −Insanity; …), 2 added, 1 removed`
 */
export function planDiffSummary(diff, namedPlayers = 2) {
    if (!diff?.hasPrevious) return null;
    const { added = [], removed = [], changed = [] } = diff;
    if (!added.length && !removed.length && !changed.length) return null;

    const parts = [];
    if (changed.length) {
        const named = changed.slice(0, Math.max(1, namedPlayers)).map(describePlanChange);
        if (changed.length > named.length) named.push('…');
        parts.push(`${changed.length} changed (${named.join('; ')})`);
    }
    if (added.length) parts.push(`${added.length} added`);
    if (removed.length) parts.push(`${removed.length} removed`);
    return parts.join(', ');
}

/**
 * One guild's plan in this tab: its record, and a save that has not reached storage yet.
 *
 * Kept per storage key for as long as the page lives, so a guild change or a re-init in the middle of a save
 * loses neither the typed text nor the word about what became of it.
 *
 * The record is atomic: each save folds inside one `storage.update` transaction, and a write that does not
 * commit is retried with back-off, and by `flushPersistedRecords()` and the page close.
 */
class PlanSlot {
    /**
     * @param {string} key - Storage key
     * @param {() => void} onSettled - Called when a write has committed
     */
    constructor(key, onSettled) {
        /** The stored plan's text as this tab last read or wrote it */
        this.seen = '';
        /** The text this tab last committed */
        this.written = null;
        /** Records stamped here, which tells a commit of a typed plan from one putting another's back */
        this.stamped = new Set();
        /** `{text, base, map}` of a save still to be written, or null */
        this.pending = null;
        /** Typed text that is not stored: still being written, failing, or refused */
        this.typed = null;
        /** The stored plan the last save was refused over, or null */
        this.conflict = null;
        /** Whether the last write did not commit and is waiting to be tried again */
        this.failed = false;
        this.record = createPersistedRecord({
            base: key,
            store: PLAN_STORE,
            scoped: false,
            empty: () => ({}),
            merge: (stored, memory) => this._fold(stored, memory),
            atomic: true,
            immediate: true,
            label: 'GuildTrialPlan',
            onCommitted: (value) => {
                const text = value?.text ?? '';
                if (this.stamped.has(`${value?.savedAt} ${text}`)) {
                    this.seen = this.written = text;
                    if (this.pending?.text === text) this.pending = null;
                    if (this.typed === text) this.typed = null;
                    this.failed = false;
                } else if (!this.conflict) {
                    // A stored plan put back as it was: read, but not this tab's
                    this.seen = text;
                }
                onSettled();
            },
        });
    }

    /**
     * The pending save over a stored plan. A stored plan that is neither the one the edit started from nor one
     * this tab wrote was saved elsewhere unseen: it stays, and the typed text is left for a second save.
     * @param {Object} stored - The stored record, or an empty one
     * @param {Object} memory - The record held
     * @returns {Object} The record to keep
     */
    _fold(stored, memory) {
        const pending = this.pending;
        if (!pending) return stored ?? memory;
        const there = stored?.text;
        // The same text is stamped again, so re-saving a plan makes it the newest
        const known = [undefined, pending.text, pending.base, this.written];
        if (!known.includes(there)) {
            this.conflict = stored;
            this.seen = there;
            this.pending = null;
            this.failed = false;
            return stored;
        }
        return this.stamp(stored);
    }

    /**
     * The record the pending save writes over `stored`.
     * @param {Object} [stored] - What it replaces
     * @returns {{text: string, savedAt: number, diff: Object}} The record, in the shape every build reads
     */
    stamp(stored) {
        const { text, map } = this.pending;
        // Against the plan as it stood: once the text is written, what this save changed cannot be asked
        const previous = stored?.text ? parsePlan(stored.text, map) : null;
        // Past the stored stamp when a fast-clock device wrote it: this edit was made after seeing that
        // one, and a smaller stamp would let the next pull put the old plan back
        const savedAt = Math.max(Date.now(), (Number(stored?.savedAt) || 0) + 1);
        this.stamped.add(`${savedAt} ${text}`);
        return { text, savedAt, diff: planDiff(previous, parsePlan(text, map)) };
    }
}

class GuildTrialPlan {
    constructor() {
        this.guildName = null;
        /** @type {Map<string, PlanSlot>} */
        this.slots = new Map();
        /** @type {PlanSlot|null} The current guild's */
        this.slot = null;
        /** `{text, map, parsed}` — a parse is only redone when one of them moves */
        this.cache = null;
        /** Called when a write has committed, a retried one included, so a panel can redraw */
        this.onSettled = null;
    }

    /** @returns {Object|null} The current guild's record */
    get record() {
        return this.slot?.record ?? null;
    }

    /** @returns {Object|null} The stored plan the last save was refused over */
    get conflict() {
        return this.slot?.conflict ?? null;
    }

    /** @returns {boolean} Whether the last save has not reached storage and is waiting to be tried again */
    get failed() {
        return Boolean(this.slot?.failed);
    }

    /** @returns {string|null} Typed text that is not stored yet, or null */
    unsaved() {
        return this.slot?.typed ?? null;
    }

    /** @returns {string} The stored plan an edit starting now is made over */
    seenText() {
        return this.slot?.seen ?? '';
    }

    /**
     * Adopt a guild and read its plan back.
     * @param {string|null} [guildName] - The key the plan is stored under
     * @returns {Promise<void>}
     */
    async initialize(guildName = null) {
        this._adopt(guildName);
        await this._load();
    }

    cleanup() {
        this.cache = null;
    }

    /**
     * The guild changed, or became known — re-read under the new key.
     *
     * A plan is the *guild's*, so nothing carries over: each key has its own
     * record, and until it is read the plan reads empty rather than as the
     * previous guild's.
     *
     * @param {string|null} name - The guild's name, or null to forget
     * @returns {Promise<void>|undefined} Resolves once the re-read has settled
     */
    setGuildName(name) {
        if ((name || null) === this.guildName && this.slot) return undefined;
        this._adopt(name);
        return this._load();
    }

    /**
     * Point at a guild's slot, making it the first time.
     * @param {string|null} name - The guild's name
     */
    _adopt(name) {
        this.guildName = name || null;
        this.cache = null;
        const key = planStorageKey(this.guildName);
        if (!this.slots.has(key)) {
            this.slots.set(
                key,
                new PlanSlot(key, () => {
                    this.cache = null;
                    this.onSettled?.();
                })
            );
        }
        this.slot = this.slots.get(key);
    }

    /** Read the record and note which stored plan that showed this tab */
    async _load() {
        const slot = this.slot;
        const read = await slot.record.load();
        if (!read || slot.pending) return;
        slot.seen = slot.record.get()?.text ?? '';
        // Stored by now, by whoever: nothing is left unsaved
        if (slot.typed === slot.seen) slot.typed = slot.conflict = null;
        // The note shows the plan that a second save would replace, not an earlier one
        if (slot.conflict) slot.conflict = slot.record.get();
    }

    /** @returns {string} The plan as written */
    text() {
        return this.record?.get()?.text || '';
    }

    /** @returns {number|null} When it was last saved */
    savedAt() {
        return this.record?.get()?.savedAt ?? null;
    }

    /**
     * Save a plan. User-authored text, so clearing the box clears the plan.
     *
     * The stored copy is read and written in one transaction. A plan there that
     * the edit was not made over (another tab's save, a sync pull) is not
     * written over: {@link GuildTrialPlan#conflict} holds it. A write that does
     * not commit stays pending and is retried. Either way {@link GuildTrialPlan#unsaved}
     * keeps the typed text.
     * @param {string} text - The plan as written
     * @param {Object} [abilityDetailMap] - Game data
     * @param {string} [base] - The stored text the edit started from
     * @returns {Promise<boolean>} Whether the text is stored
     */
    async setText(text, abilityDetailMap = this.cache?.map || {}, base = this.seenText()) {
        if (!this.slot) this._adopt(this.guildName);
        const slot = this.slot;
        const typed = String(text ?? '');
        const pending = { text: typed, base, map: abilityDetailMap };
        slot.pending = pending;
        slot.typed = typed;
        slot.conflict = null;
        slot.failed = false;
        this.cache = null;
        slot.record.set(slot.stamp(slot.record.get()));
        const written = await slot.record.save();
        if (!written && slot.pending === pending) slot.failed = true;
        this.cache = null;
        return written && !slot.conflict;
    }

    /** @returns {Object|null} What the last save changed, from {@link planDiff} */
    lastDiff() {
        const diff = this.record?.get()?.diff;
        return diff?.hasPrevious ? diff : null;
    }

    /**
     * The parsed plan, reparsed only when the text or the game data moves.
     * @param {Object} [abilityDetailMap] - Game data
     * @returns {Object} From {@link parsePlan}
     */
    parsed(abilityDetailMap = {}) {
        const text = this.text();
        if (this.cache && this.cache.text === text && this.cache.map === abilityDetailMap) return this.cache.parsed;
        const parsed = parsePlan(text, abilityDetailMap);
        this.cache = { text, map: abilityDetailMap, parsed };
        return parsed;
    }

    /**
     * The plan compared against a captured roster.
     * @param {Array<Object>} participants - From `guildTrialAbilities.state().participants`
     * @param {Object} [abilityDetailMap] - Game data
     * @param {string|null} [trialKey] - Only this trial's section; see {@link comparePlan}
     * @returns {Object} From {@link comparePlan}
     */
    compare(participants, abilityDetailMap = {}, trialKey = null) {
        return comparePlan(this.parsed(abilityDetailMap), participants, abilityDetailMap, trialKey);
    }
}

const guildTrialPlan = new GuildTrialPlan();

export default guildTrialPlan;
export { guildTrialPlan, GuildTrialPlan };
