/**
 * Account panel
 *
 * The whole account on one page: what it is worth, and who is still working.
 *
 * Everything drawn here is a *last known* figure — see `account-data.js` for
 * why there cannot be a live one — so every section carries the age of what it
 * is showing rather than presenting stored numbers as current. A networth from
 * three weeks ago is still worth having; a networth from three weeks ago
 * labelled as today's is not.
 *
 * Drawing is all this file does. The reading and the arithmetic are next door.
 */

import { collectFacts, OPENERS } from '../briefing/session-briefing.js';
import { formatRelativeTime, networthFormatter } from '../../utils/formatters.js';
import { row, blank, ROW_COLORS, shortDuration } from '../../utils/overlay-format.js';
import { longestLeftText } from '../queue-monitor/queue-projection.js';
import { createPanel, panelCard, panelLine, panelNote } from '../../utils/simple-panel.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { accountBriefings, nextAttentionText, rankAttention } from './account-briefing.js';
import { accountReadFailure, cachedAccount, refreshAccount } from './account-data.js';
import { MODE_IRONCOW, MODE_STANDARD, MODE_UNKNOWN } from './account-modes.js';
import { hideCharacter, showAllCharacters } from '../../utils/hidden-characters.js';

const ACCENT = '#c9a0ff';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The character whose ✕ was pressed and is waiting for its "Yes" (not kept across a close) */
let confirmingId = null;

/**
 * Read the account again and redraw: what a hide or a Show changed is in the stored record, and the panel
 * only ever draws what was read.
 */
async function reread() {
    await refreshAccount(0);
    accountPanel.render?.();
}

/**
 * The small control that hides a character: a press asks, "Yes" hides. Nothing is deleted; the character
 * is listed again when it is played. The character being played has none. A write that fails changes nothing.
 * @param {HTMLElement} host - What it is added to
 * @param {Object} character - From the account
 */
function appendHideControl(host, character) {
    if (character.isCurrent) return;
    const control = document.createElement('span');
    Object.assign(control.style, { fontSize: '11px', whiteSpace: 'nowrap', marginLeft: '8px' });
    const link = (text, color, handler, title = '') => {
        const node = document.createElement('a');
        node.textContent = text;
        node.title = title;
        Object.assign(node.style, { color, cursor: 'pointer' });
        node.addEventListener('click', handler);
        return node;
    };
    if (confirmingId === character.id) {
        control.append(
            'Hide it? Its history is kept; it returns when played. ',
            link('Yes', ROW_COLORS.bad, async () => {
                confirmingId = null;
                const done = await hideCharacter(character.id);
                if (done) await reread();
                else accountPanel.render?.();
            }),
            ' / ',
            link('No', ROW_COLORS.dim, () => {
                confirmingId = null;
                accountPanel.render?.();
            })
        );
    } else {
        control.append(
            link(
                '✕',
                ROW_COLORS.dim,
                () => {
                    confirmingId = character.id;
                    accountPanel.render?.();
                },
                'Hide this character from the account (its history is kept)'
            )
        );
    }
    host.appendChild(control);
}

/**
 * "N hidden · Show": the way back for characters hidden by hand.
 * @param {HTMLElement} body - Where it goes
 * @param {Object} data - The account
 */
function drawHiddenLine(body, data) {
    if (!(data.hiddenCount > 0)) return;
    const line = document.createElement('div');
    Object.assign(line.style, { fontSize: '11px', color: ROW_COLORS.dim, margin: '4px 0' });
    const show = document.createElement('a');
    show.textContent = 'Show';
    show.dataset.accountShowHidden = '1';
    Object.assign(show.style, { color: ROW_COLORS.accent, cursor: 'pointer' });
    show.addEventListener('click', async () => {
        if (await showAllCharacters()) await reread();
    });
    line.append(`${data.hiddenCount} hidden · `, show);
    body.appendChild(line);
}

/**
 * The account, asking for a fresh read whenever what we have has gone off.
 *
 * Fire and forget on purpose: the panel redraws on its own timer and the read
 * will have landed by then. Awaiting IndexedDB inside a draw is what leaves a
 * panel blank on its first frame.
 * @returns {Object|null} The account, or null until the first read lands
 */
function account() {
    refreshAccount();
    return cachedAccount();
}

/**
 * A coin figure, or a dash when there is not one.
 * @param {number|null} value - Coins
 * @returns {string}
 */
function coins(value) {
    return Number.isFinite(value) ? networthFormatter(value) : '—';
}

/**
 * A change, colored by direction.
 * @param {{delta: number, percent: number|null}|null} change - From `windowChange`
 * @returns {{text: string, color: string}}
 */
function changeText(change) {
    if (!change) return { text: '—', color: ROW_COLORS.dim };
    const sign = change.delta > 0 ? '+' : '';
    const percent = change.percent === null ? '' : ` (${sign}${change.percent.toFixed(1)}%)`;
    const color = change.delta > 0 ? ROW_COLORS.good : change.delta < 0 ? ROW_COLORS.bad : ROW_COLORS.dim;
    return { text: `${sign}${coins(change.delta)}${percent}`, color };
}

/**
 * A change's label, saying so when the comparable history is shorter than the window.
 * @param {string} label - e.g. `Last 24h`
 * @param {{spanMs: number}|null} change - From `windowChange`
 * @param {number} windowMs - The window the label names
 * @returns {string}
 */
function changeLabel(label, change, windowMs) {
    if (!change || change.spanMs >= windowMs * 0.9) return label;
    return `${label} (over ${formatRelativeTime(change.spanMs)})`;
}

/**
 * How a character's queue reads, given how long ago the snapshot was taken.
 * @param {Object} queue - From `queueState`
 * @returns {{text: string, color: string, title?: string}}
 */
function queueText(queue) {
    if (queue.state === 'unknown') return { text: 'No queue snapshot', color: ROW_COLORS.dim };
    if (queue.stale) return { text: `Queue snapshot ${formatRelativeTime(queue.ageMs)} old`, color: ROW_COLORS.dim };
    if (queue.state === 'busy')
        return {
            text: `Busy ${queue.atLeast ? '≥' : '~'} ${shortDuration(queue.remainingSeconds)}`,
            color: ROW_COLORS.good,
        };
    if (queue.state === 'endless') return { text: 'Endless action', color: ROW_COLORS.good };
    if (queue.state === 'overdue') {
        return {
            text: 'Past estimate',
            color: ROW_COLORS.dim,
            title: `Enhancing can take more attempts than average (${longestLeftText(queue.longestLeft)})`,
        };
    }
    if (queue.state === 'untimed') return { text: 'Queue length unknown', color: ROW_COLORS.dim };
    if (queue.offlineCap) return { text: 'Offline limit', color: ROW_COLORS.bad };
    return { text: queue.probably ? 'Probably done' : 'Idle', color: ROW_COLORS.bad };
}

/**
 * A trend as bars, because the shape is the point rather than any one value.
 *
 * Deliberately not the networth history chart: that draws one character's
 * series with axes and tooltips, and what belongs beside a total is whether the
 * line has been going up.
 *
 * @param {Array<{total: number}>} points - Combined series, oldest first
 * @returns {HTMLElement|null} The sparkline, or null when there is no shape yet
 */
function sparkline(points) {
    if (!Array.isArray(points) || points.length < 3) return null;

    const recent = points.slice(-60);
    const values = recent.map((point) => point.total);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const span = high - low;

    const strip = document.createElement('div');
    Object.assign(strip.style, {
        display: 'flex',
        alignItems: 'flex-end',
        gap: '1px',
        height: '28px',
        marginTop: '4px',
    });

    for (const value of values) {
        const bar = document.createElement('div');
        // A flat line is drawn flat rather than as noise magnified to full height
        const height = span > 0 ? 12 + ((value - low) / span) * 88 : 50;
        Object.assign(bar.style, {
            flex: '1 1 0',
            minWidth: '1px',
            height: `${height}%`,
            background: ACCENT,
            opacity: '0.7',
            borderRadius: '1px',
        });
        strip.appendChild(bar);
    }

    return strip;
}

/**
 * One game mode's total, its trend, and who makes it up.
 * @param {HTMLElement} card - Where it goes
 * @param {Object} group - From `groupByMode`
 * @param {Array<Object>} members - The group's characters
 * @param {number} at - When the account was read
 */
function drawModeGroup(card, group, members, at) {
    const counted = members.filter((character) => Number.isFinite(character.networth));
    const heading = panelLine(
        `${group.label} (${counted.length} of ${members.length} character${members.length === 1 ? '' : 's'})`,
        coins(group.total),
        ROW_COLORS.gold,
        'The sum of the last recorded networth of this mode’s characters. A character with no networth history ' +
            'is not counted, and no total adds two game modes together.'
    );
    heading.dataset.accountModeGroup = group.group;
    card.appendChild(heading);

    const day = changeText(group.changes?.day ?? null);
    const week = changeText(group.changes?.week ?? null);
    card.appendChild(panelLine(changeLabel('Last 24h', group.changes?.day ?? null, DAY_MS), day.text, day.color));
    card.appendChild(panelLine(changeLabel('Last 7d', group.changes?.week ?? null, 7 * DAY_MS), week.text, week.color));

    const trend = sparkline(group.trend);
    if (trend) card.appendChild(trend);
    else card.appendChild(panelNote('Not enough history for a trend yet.'));

    for (const character of counted) {
        const share = group.total > 0 ? ` · ${((character.networth / group.total) * 100).toFixed(0)}%` : '';
        card.appendChild(
            panelLine(
                character.isCurrent ? `${character.name} (here)` : character.name,
                `${coins(character.networth)}${share}`,
                character.isCurrent ? ROW_COLORS.accent : ROW_COLORS.neutral,
                character.networthAt ? `Recorded ${formatRelativeTime(at - character.networthAt)} ago` : ''
            )
        );
    }
}

/**
 * Characters whose game mode is not recorded yet: listed one by one, never summed, since they could be either.
 * @param {HTMLElement} card - Where it goes
 * @param {Array<Object>} members - The characters
 */
function drawUnknownMode(card, members) {
    const heading = panelLine(
        `Mode unknown (${members.length} character${members.length === 1 ? '' : 's'})`,
        'not added',
        ROW_COLORS.dim,
        'Their game mode has not been recorded yet, so they are left out of every total. Log in on each once.'
    );
    heading.dataset.accountModeGroup = MODE_UNKNOWN;
    card.appendChild(heading);
    for (const character of members) {
        card.appendChild(panelLine(character.name, coins(character.networth), ROW_COLORS.dim));
    }
    card.appendChild(panelNote('Play each of these once to record its game mode.'));
}

/**
 * The account's networth, one total per game mode.
 * @param {HTMLElement} body - Where it goes
 * @param {Object} data - The account
 */
function drawNetworth(body, data) {
    const card = panelCard(body, 'Networth by game mode');
    if (data.hiddenCount > 0) card.appendChild(panelNote(`${data.hiddenCount} hidden, not counted.`));

    const byId = new Map(data.characters.map((character) => [character.id, character]));
    for (const group of data.modeGroups || []) {
        const members = group.ids.map((id) => byId.get(id)).filter(Boolean);
        if (!members.length) continue;
        if (group.group === MODE_UNKNOWN) drawUnknownMode(card, members);
        else drawModeGroup(card, group, members, data.at);
    }
}

/**
 * One line per character: what it was worth, when it was last played, and
 * whether it is still doing anything.
 * @param {HTMLElement} body - Where it goes
 * @param {Object} data - The account
 */
function drawCharacters(body, data) {
    const card = panelCard(body, 'Characters');

    for (const character of data.characters) {
        const headline = panelLine(
            character.isCurrent ? `${character.name} (here)` : character.name,
            coins(character.networth),
            character.isCurrent ? ROW_COLORS.accent : ROW_COLORS.neutral,
            character.named ? '' : 'This character has not been played since names started being recorded.'
        );
        card.appendChild(headline);

        const queue = queueText(character.queue);
        const seen = character.lastSeen ? formatRelativeTime(data.at - character.lastSeen) : 'never';
        const detail = document.createElement('div');
        detail.style.marginLeft = '10px';
        row(detail, [
            { text: `Last seen ${seen}`, color: ROW_COLORS.dim, ellipsis: true },
            { text: queue.text, color: queue.color, push: true, title: queue.title },
        ]);
        // The ✕ sits beside the name; the question it asks is a sentence, so it takes the line below
        appendHideControl(confirmingId === character.id ? detail : headline.firstElementChild, character);
        card.appendChild(detail);
    }
}

/**
 * The live facts for whoever is logged in, or nothing.
 *
 * Failing here is not failing the section: the current character then falls
 * back to its own last snapshot like everybody else, which is worse but is
 * still true.
 * @returns {Object|null} From `collectFacts`
 */
function liveFacts() {
    try {
        return collectFacts();
    } catch (error) {
        console.error('[AccountPanel] Could not read the live briefing facts:', error);
        return null;
    }
}

/**
 * One character's lines, under its name.
 * @param {HTMLElement} card - Where it goes
 * @param {Object} entry - From `accountBriefings`
 * @param {number} at - When the account was read
 */
function drawAttentionFor(card, entry, at) {
    card.appendChild(
        panelLine(
            entry.isCurrent ? `${entry.name} (here)` : entry.name,
            entry.isCurrent ? 'now' : formatRelativeTime(Math.max(0, at - entry.at)),
            entry.isCurrent ? ROW_COLORS.accent : ROW_COLORS.dim,
            entry.isCurrent
                ? 'Read from the game, so these are current.'
                : 'Recorded when you last switched away from this character.'
        )
    );

    for (const line of entry.lines) {
        const detail = document.createElement('div');
        detail.style.marginLeft = '10px';
        // Dimmed past a day: still worth having, no longer worth reading first
        if (line.dim) detail.style.opacity = '0.55';
        row(detail, [
            { text: line.label, color: ROW_COLORS.dim, ellipsis: true },
            { text: line.value, color: ROW_COLORS[line.tone] || ROW_COLORS.neutral, push: true },
        ]);

        // Only the character you are actually logged into can be navigated to —
        // clicking through to a task board belonging to somebody else would open
        // yours and say it was theirs
        const open = entry.isCurrent && line.target ? OPENERS[line.target] : null;
        if (open) {
            detail.style.cursor = 'pointer';
            detail.title = 'Open';
            detail.addEventListener('click', () => {
                try {
                    open();
                } catch (error) {
                    console.error('[AccountPanel] Could not open what a line points at:', error);
                }
            });
        }

        card.appendChild(detail);
    }
}

/**
 * "Needs attention": the briefing, for every character rather than for one.
 *
 * A character with nothing left to say is collapsed into a single row with the
 * others rather than given an empty heading each — the panel is already three
 * cards long, and five "all clear" headings is how a section stops being read.
 * A character nobody has a snapshot for gets a row of its own saying exactly
 * that, because "we have never looked" is not "nothing is wrong".
 *
 * The blocks are ordered worst first, and the header names the one character
 * worth going to. Both come from `account-briefing.js`'s severity list; nothing
 * here decides how bad anything is.
 *
 * @param {HTMLElement} body - Where it goes
 * @param {Object} data - The account
 */
function drawNeedsAttention(body, data) {
    const entries = accountBriefings({
        characters: data.characters,
        snapshots: data.briefings,
        liveFacts: liveFacts(),
        now: data.at,
    });

    const card = panelCard(body, 'Needs attention');

    const { busy, quiet, unknown, next } = rankAttention(entries, data.at);

    const header = nextAttentionText(next);
    if (header) {
        const nextLine = document.createElement('div');
        nextLine.textContent = header;
        nextLine.title = 'The worst line on any character you are not already logged into.';
        Object.assign(nextLine.style, { color: ROW_COLORS.gold, fontWeight: 'bold', marginBottom: '3px' });
        card.appendChild(nextLine);
    }

    for (const entry of busy) drawAttentionFor(card, entry, data.at);

    if (busy.length === 0) card.appendChild(panelNote('Nothing needs any of your characters.'));
    else if (quiet.length > 0) {
        card.appendChild(panelNote(`Nothing needs ${quiet.map((entry) => entry.name).join(', ')}.`));
    }

    if (unknown.length > 0) {
        card.appendChild(panelNote(`No briefing recorded yet for ${unknown.map((entry) => entry.name).join(', ')}.`));
    }

    // The one limit worth stating outright rather than leaving to be discovered:
    // a character played in another tab, another browser or on a phone leaves
    // nothing here, and its absence from the list above means nothing at all
    card.appendChild(
        panelNote('These are recorded when you switch characters here — playing elsewhere does not update them.')
    );
}

export const accountPanel = createPanel({
    id: 'accountView',
    title: 'Account',
    size: { width: 420, height: 520 },
    draw: (body) => {
        const data = account();
        if (!data) {
            // A panel that says "Reading…" forever is how a broken database
            // looks from here, and it is indistinguishable from a slow one
            const failure = accountReadFailure();
            body.appendChild(
                panelNote(
                    failure
                        ? `Could not read the account from storage: ${failure}. Reload the page; ` +
                              'Toolasha.debug.storage() in the console says more.'
                        : 'Reading the account…'
                )
            );
            return;
        }

        if (!data.characters.length) {
            body.appendChild(panelNote('No characters found in storage yet.'));
            drawHiddenLine(body, data);
            return;
        }

        drawNetworth(body, data);
        drawNeedsAttention(body, data);
        drawCharacters(body, data);
        drawHiddenLine(body, data);
        body.appendChild(panelNote(`Read ${formatRelativeTime(Date.now() - data.at)} ago from stored history.`));
        // Stale figures with no sign that the refresh behind them is failing is
        // the one thing worse than no figures
        if (accountReadFailure()) {
            body.appendChild(panelNote(`The last refresh failed (${accountReadFailure()}) — these figures are older.`));
        }
    },
});

/**
 * A game mode's name, short enough for the overlay tile.
 * @param {Object} group - From `groupByMode`
 * @returns {string}
 */
function shortModeLabel(group) {
    if (group.group === MODE_STANDARD) return 'Std';
    if (group.group === MODE_IRONCOW) return 'IC';
    return group.label;
}

/**
 * The overlay tile: the account total, and whoever has stopped.
 *
 * Registered from the feature's `initialize` rather than at module scope so a
 * switched-off feature leaves no tile and no command palette entry behind.
 */
export function registerAccountRow() {
    registerRow({
        key: 'accountView',
        name: 'Account',
        empty: 'No account history yet',
        defaultVisible: false,
        defaultSize: { width: 240, height: 30 },
        render: (container) => {
            const data = account();
            if (!data?.characters.length) return blank(container);

            // One figure per game mode: Standard and Iron Cow are never added together
            const priced = (data.modeGroups || []).filter(
                (group) => group.group !== MODE_UNKNOWN && Number.isFinite(group.total)
            );
            const unknown = (data.modeGroups || []).find((group) => group.group === MODE_UNKNOWN);
            // Nothing with a networth anywhere is blank, as before modes, rather than a row of counts
            if (!priced.length && !(unknown && unknown.total !== null)) return blank(container);

            const idle = data.characters.filter(
                (character) => !character.isCurrent && character.queue.state === 'idle' && !character.queue.stale
            );

            row(container, [
                { text: `${data.characters.length}×`, color: ROW_COLORS.dim },
                ...priced.map((group) => ({
                    text: `${shortModeLabel(group)} ${coins(group.total)}`,
                    color: ROW_COLORS.gold,
                    bold: true,
                })),
                ...(unknown ? [{ text: `${unknown.ids.length}?`, color: ROW_COLORS.dim }] : []),
                {
                    text: idle.length ? `${idle.length} idle` : 'all busy',
                    color: idle.length ? ROW_COLORS.bad : ROW_COLORS.good,
                    push: true,
                },
            ]);

            container.title =
                priced.map((group) => `${group.label}: ${coins(group.total)} (${group.counted} counted)`).join('\n') +
                (unknown ? `\nMode unknown, not added: ${unknown.ids.length} character(s)` : '') +
                (data.hiddenCount > 0 ? `\n${data.hiddenCount} hidden` : '') +
                (idle.length ? `\nIdle: ${idle.map((character) => character.name).join(', ')}` : '') +
                '\nDouble-click for the whole account.';
        },
        onOpen: () => accountPanel.toggle(),
    });
}
