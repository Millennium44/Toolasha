/**
 * The trial, written down for the guild to read.
 *
 * The per-player panel already copies a summary; this is the other thing people
 * do with it, which is paste it where the guild can see. That is a different
 * medium with different rules:
 *
 * - **No fixed-width font.** Discord renders plain messages proportionally, so
 *   columns padded with spaces do not line up and only look worse for having
 *   tried. Fields are separated by a consistent ` · ` instead, which reads as a
 *   column whatever the font does with it.
 * - **Short lines.** A line that wraps in a chat window has lost its shape
 *   anyway, so each player is one compact line and nothing is padded out to a
 *   width.
 * - **No markup.** Nothing here is HTML, and nothing assumes a code block —
 *   somebody will paste it without one.
 *
 * ## What it says that the panel does not
 *
 * How close the party came. A trial that ends is either "we cleared T5" or "we
 * cleared T5 and were four fifths of the way through T6 when the hour went",
 * and those are very different pieces of news for a guild deciding whether to
 * sign one more person up. The panel has never said it because it is only
 * interesting once the trial is over; the report is written at exactly that
 * moment.
 *
 * Everything here is pure — it takes a breakdown and some numbers and returns a
 * string — so what the guild is shown can be tested without a socket, a clock or
 * a panel.
 */

import { attributionCoverage } from './guild-trial-damage.js';
import { pastWeekLine } from './guild-trial-history.js';
import { fightSpanLabel, trialFightSpan } from './guild-trials-math.js';
import { formatWithSeparator } from '../../utils/formatters.js';

/** Longest player list a report will print before it summarises the tail */
export const MAX_REPORT_PLAYERS = 12;

/**
 * A duration as a person would say it.
 * @param {number} ms - Milliseconds
 * @returns {string} e.g. `4m`, `35s`
 */
function shortTime(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0s';
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
}

/** @param {number} value - A number @returns {string} With separators, rounded */
const whole = (value) => formatWithSeparator(Math.round(Number(value) || 0));

/**
 * How far into the next tier the party got before the hour ended.
 *
 * The interesting half of a trial result and the one nothing has reported. Given
 * the tier that was in progress, what was left on it and what it needed, this is
 * the fraction actually done — and it is stated as both, because "83%" and
 * "112,000 of 669,500 left" answer different questions and a guild asks both.
 *
 * @param {Object} input - Inputs
 * @param {number|null} input.tier - The tier that was in progress when it stopped
 * @param {number|null} input.remaining - What was left of it
 * @param {number|null} input.total - What it needed in full
 * @param {string} [input.unit] - `HP` or `work`
 * @returns {string|null} One line, or null when it cannot be said
 */
export function describeShortfall({ tier, remaining, total, unit = 'HP' } = {}) {
    if (!Number.isFinite(tier) || !Number.isFinite(total) || total <= 0) return null;
    if (!Number.isFinite(remaining) || remaining < 0) return null;

    if (remaining === 0) return `T${tier} finished exactly as the hour ended.`;

    // Something was left, so never the 100% a finished tier would read
    const done = Math.max(0, Math.min(99, Math.round((1 - remaining / total) * 100)));
    return `Stopped ${done}% into T${tier} — ${whole(remaining)} of ${whole(total)} ${unit} left.`;
}

/**
 * One player's line.
 *
 * Damage first because that is what the list is ranked by, then the things that
 * are only mentioned when they happened: a player who healed nothing has no
 * healing on their line, and one who never died has no deaths. A line of zeroes
 * for every field reads as a report full of failures rather than a report of
 * what people did.
 *
 * @param {Object} player - A row from the breakdown
 * @param {Object} [support] - Their support row
 * @param {number} rank - Their position
 * @returns {string} The line
 */
export function playerLine(player, support, rank) {
    const parts = [`${rank}. ${player.name}`, `${whole(player.damage)} dmg`];

    if (Number.isFinite(player.share)) parts.push(`${player.share.toFixed(0)}%`);
    if (Number.isFinite(player.dps)) parts.push(`${whole(player.dps)}/s`);

    const kills = Number(player.kills) || 0;
    if (kills > 0) parts.push(`${kills} kill${kills === 1 ? '' : 's'}`);

    const healed = support?.healingDone || 0;
    if (healed > 0) parts.push(`healed ${whole(healed)}`);

    const taken = support?.damageTaken || 0;
    if (taken > 0) parts.push(`took ${whole(taken)}`);

    // Both of these are only ever mentioned because they happened
    if (player.deaths > 0) parts.push(`died ${player.deaths}×`);

    const outs = support?.manaOuts || 0;
    if (outs > 0) {
        const empty = support?.emptyManaMs || 0;
        parts.push(`ran dry ${outs}×${empty > 0 ? ` (~${shortTime(empty)})` : ''}`);
    }
    const starved = support?.starvedOuts || 0;
    if (starved > 0) {
        const ms = support?.starvedMs || 0;
        parts.push(`couldn’t afford a cast ${starved}×${ms > 0 ? ` (~${shortTime(ms)})` : ''}`);
    } else {
        const low = support?.lowManaOuts || 0;
        if (low > 0) parts.push(`ran low on mana ${low}×`);
    }

    return parts.join(' · ');
}

/** Says what "took" means on a report drawn from the game's own totals */
export const TAKEN_BASIS_GAME = '(“took” is the game’s own damage taken, before mitigation.)';

/** Says what "took" means on a report drawn from the stream */
export const TAKEN_BASIS_STREAM =
    '(“took” is health actually lost, after mitigation — the game’s own damage taken runs higher.)';

/**
 * Report rows from the game's end-of-trial totals, joined to the stream by name.
 *
 * Damage, healing and damage taken are the game's; deaths and the mana
 * figures exist only on the stream and are carried over where a stream row
 * has the same name. A rate is over the whole fight's span (`trialFightSpan`),
 * never the stream's clock, which covers only the stretch that was watched —
 * and there is none when that span is not known.
 *
 * @param {Array<Object>|null} gameStats - From `modalStatsForBreakdown`
 * @param {Object} breakdown - From `guildTrialDamage.breakdown()`
 * @returns {Array<{player: Object, support: Object}>|null} Ranked rows, or null without totals
 */
export function gameReportRows(gameStats, breakdown) {
    const list = (Array.isArray(gameStats) ? gameStats : []).filter((member) => String(member?.name || '').trim());
    if (!list.length) return null;

    const keyOf = (name) =>
        String(name || '')
            .trim()
            .toLowerCase();
    const streamPlayers = new Map((breakdown?.players || []).map((row) => [keyOf(row?.name), row]));
    const streamSupport = new Map((breakdown?.support?.players || []).map((row) => [keyOf(row?.name), row]));
    const total = list.reduce((sum, member) => sum + (Number(member.damage) || 0), 0);
    // Over the whole fight's span, never the watched stretch — see `trialFightSpan`
    const span = trialFightSpan(breakdown);

    return list
        .map((member) => {
            const key = keyOf(member.name);
            const damage = Number(member.damage) || 0;
            return {
                player: {
                    name: member.name,
                    damage,
                    share: total > 0 ? (damage / total) * 100 : null,
                    dps: span ? damage / span.seconds : null,
                    // The post-trial stats state a total, never a kill count —
                    // kills exist only on the stream's own attribution
                    kills: streamPlayers.get(key)?.kills ?? 0,
                    deaths: streamPlayers.get(key)?.deaths ?? streamSupport.get(key)?.deaths ?? 0,
                },
                support: {
                    ...(streamSupport.get(key) || {}),
                    healingDone: Number(member.healing) || 0,
                    damageTaken: Number(member.damageTaken) || 0,
                },
            };
        })
        .sort((a, b) => b.player.damage - a.player.damage);
}

/** Casters named before the report summarises the tail, in the "Healing by caster" line */
const MAX_REPORT_CASTERS = 5;

/**
 * "Healing by caster": every heal credited to whoever could have cast it — the
 * scoreboard's own generous attribution (its By caster tab), not a second
 * measurement. The post-trial stats state one healing total per member and
 * never who cast it, so this always reads the stream's support rows, even in
 * a report that otherwise prefers the game's own totals for damage and
 * healing done.
 *
 * @param {Object} breakdown - From `guildTrialDamage.breakdown()`
 * @returns {string[]} Lines, or an empty array when nothing was credited
 */
export function casterReportLines(breakdown) {
    const rows = (breakdown?.support?.players || [])
        .filter((row) => (row?.healingByCaster || 0) > 0)
        .sort((a, b) => (b.healingByCaster || 0) - (a.healingByCaster || 0));
    const unplaced = breakdown?.support?.unplacedCasterHealing || 0;
    if (!rows.length && !(unplaced > 0)) return [];

    const lines = [];
    if (rows.length) {
        const top = rows.slice(0, MAX_REPORT_CASTERS);
        const names = top.map((row) => `${row.name} ${whole(row.healingByCaster)}`).join(', ');
        const rest = rows.length - top.length;
        lines.push(`Healing by caster · ${names}${rest > 0 ? `, +${rest} more` : ''}`);
    }
    if (unplaced > 0) lines.push(`No caster in sight · ${whole(unplaced)}`);
    return lines;
}

/**
 * The whole report, ready to paste.
 *
 * @param {Object} input - Inputs
 * @param {string} [input.trialName] - What was fought
 * @param {number|null} [input.tiersCleared] - Tiers banked
 * @param {number|null} [input.tier] - The tier in progress when it ended
 * @param {Object} input.breakdown - From `guildTrialDamage.breakdown()`
 * @param {Object} [input.shortfall] - `{remaining, total, unit}` for the tier in progress
 * @param {Object} [input.estimate] - From `estimateDamageSplit`, used when nothing was measured
 * @param {Array<Object>} [input.pastWeeks] - Archived-cycle summaries from
 *   `summariseArchivedCycle`, newest first; appended as a short tail when present
 * @param {Array<string>} [input.trialHistory] - One line per trial, its tier each finished
 *   cycle and its best (`trialHistoryCells` in guild-trial-results.js); a tail after the past weeks
 * @param {Array<Object>|null} [input.gameStats] - From `modalStatsForBreakdown`: the game's
 *   own end-of-trial totals, preferred over the stream whenever present
 * @returns {string} The report
 */
export function buildGuildReport({
    trialName = 'Guild trial',
    tiersCleared = null,
    tier = null,
    breakdown,
    shortfall,
    estimate = null,
    pastWeeks = [],
    trialHistory = [],
    gameStats = null,
} = {}) {
    const players = breakdown?.players || [];
    const support = breakdown?.support?.players || [];
    const supportFor = (index) => support.find((row) => row.index === index) || null;

    const headline = Number.isFinite(tiersCleared)
        ? `${trialName} — cleared ${tiersCleared} tier${tiersCleared === 1 ? '' : 's'}`
        : trialName;

    // The archived cycles, one line each, at the very bottom of whichever shape
    // the report takes — a guild judging this week's result wants last week's
    // beside it, and this is the only place those figures can still be read
    const history = [
        ...((pastWeeks || []).length ? ['Past weeks:', ...pastWeeks.map((week) => pastWeekLine(week))] : []),
        ...((trialHistory || []).length ? ['Trial history:', ...trialHistory] : []),
    ];

    // The game's own totals are what the table beside the Copy button shows,
    // and a pasted report must not disagree with it
    const gameRows = gameReportRows(gameStats, breakdown);
    if (gameRows) {
        const total = gameRows.reduce((sum, row) => sum + row.player.damage, 0);
        const span = trialFightSpan(breakdown);
        const lines = [
            headline,
            `Party · ${whole(total)} dmg` +
                (span ? ` in ${fightSpanLabel(span)} · ${whole(total / span.seconds)}/s` : ''),
        ];
        gameRows
            .slice(0, MAX_REPORT_PLAYERS)
            .forEach((row, index) => lines.push(playerLine(row.player, row.support, index + 1)));
        if (gameRows.length > MAX_REPORT_PLAYERS) lines.push(`…and ${gameRows.length - MAX_REPORT_PLAYERS} more`);

        const healed = gameRows.reduce((sum, row) => sum + row.support.healingDone, 0);
        if (healed > 0) lines.push(`Healing · ${whole(healed)}`);
        lines.push(...casterReportLines(breakdown));
        if (gameRows.some((row) => row.support.damageTaken > 0)) lines.push(TAKEN_BASIS_GAME);

        const close = describeShortfall({ tier, ...(shortfall || {}) });
        if (close) lines.push(close);
        lines.push(
            players.length || support.length
                ? '(the game’s own end-of-trial totals; deaths and mana are from the trial fight stream)'
                : '(the game’s own end-of-trial totals)'
        );
        lines.push(...history);
        return lines.join('\n');
    }

    if (!players.length) {
        const close = describeShortfall({ tier, ...(shortfall || {}) });
        // Nothing was watched, so there is no measurement to paste — but there is
        // an estimate, and a guild arguing about who to sign up wants it.
        // Labelled at the top, where somebody skimming a chat message reads it
        if (estimate?.players?.length) {
            const lines = [
                headline,
                'Per-player figures below are ESTIMATED FROM BUILDS — nobody had the In Progress fight view ' +
                    'open, which is what streams the real ones.',
                `Est. party · ~${whole(estimate.total)}/s from ${estimate.covered} of ${estimate.of} builds`,
            ];

            estimate.players
                .slice(0, MAX_REPORT_PLAYERS)
                .forEach((player, index) =>
                    lines.push(
                        `${index + 1}. ${player.name} · ~${whole(player.dps)}/s` +
                            (Number.isFinite(player.share) ? ` · ${player.share.toFixed(0)}%` : '')
                    )
                );
            if (estimate.players.length > MAX_REPORT_PLAYERS) {
                lines.push(`…and ${estimate.players.length - MAX_REPORT_PLAYERS} more`);
            }
            if (estimate.unestimated.length) {
                lines.push(`No build captured, so not estimated · ${estimate.unestimated.join(', ')}`);
            }
            if (close) lines.push(close);
            lines.push(...history);
            return lines.join('\n');
        }

        // Not "no trial fight seen", which reads as a fight that was missed: the
        // fight is real and streams to whoever has the fight view open
        const why =
            breakdown?.reason ||
            'nobody had the In Progress fight view open, which is what streams a trial’s own battle ticks';
        return [headline, `Nothing was measured here — ${why}.`, ...(close ? [close] : []), ...history].join('\n');
    }

    const lines = [headline];

    const seconds = breakdown.seconds || 0;
    const total = breakdown.totalDamage || 0;
    lines.push(
        `Party · ${whole(total)} dmg` +
            (seconds > 0 ? ` in ${shortTime(seconds * 1000)} · ${whole(total / seconds)}/s` : '')
    );

    const ranked = players.slice(0, MAX_REPORT_PLAYERS);
    ranked.forEach((player, index) => lines.push(playerLine(player, supportFor(player.index), index + 1)));
    if (players.length > ranked.length) {
        lines.push(`…and ${players.length - ranked.length} more`);
    }

    // A spectated split names its attacker by presence, so a member who never
    // had a tick of their own earns no line — three names summing to 100% under
    // a party of seven is honest but partial, and a guild reading it should
    // know the other four are not people who did nothing
    const coverage = attributionCoverage(breakdown);
    if (coverage.partial) {
        lines.push(
            `(Only ${coverage.attributed} of ${coverage.party} attributed — shares are of that damage; ` +
                'the total is a lower bound.)'
        );
    }

    const healed = breakdown?.support?.totals?.healingDone || 0;
    const unattributed = breakdown?.support?.unattributedHealing || 0;
    if (healed > 0 || unattributed > 0) {
        lines.push(
            `Healing · ${whole(healed)} attributed` +
                (unattributed > 0 ? ` · ${whole(unattributed)} unattributed (regen, or two healers at once)` : '')
        );
    }
    lines.push(...casterReportLines(breakdown));
    if (ranked.some((player) => (supportFor(player.index)?.damageTaken || 0) > 0)) lines.push(TAKEN_BASIS_STREAM);

    const close = describeShortfall({ tier, ...(shortfall || {}) });
    if (close) lines.push(close);

    // Said once, at the bottom, because a guild reading a table of numbers
    // should know where they came from
    lines.push(
        breakdown?.source === 'spectated'
            ? `(measured from the trial fight itself, over the ${shortTime((breakdown.seconds || 0) * 1000)} ` +
                  'somebody had the In Progress fight view open)'
            : '(attributed from this client’s own battle feed)'
    );

    lines.push(...history);

    return lines.join('\n');
}
