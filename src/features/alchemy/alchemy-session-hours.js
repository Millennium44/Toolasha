/**
 * Hours a recorded alchemy session took, for the history viewers' Profit/h figures.
 *
 * Derived at read time from fields the trackers already store (`startTime`, `lastActivityTime`,
 * `totalAttempts`); nothing here is saved. The span from the first to the last message misses the
 * last action itself, so one action's duration is added. A session recorded before
 * `lastActivityTime` existed has no span: its hours are attempts times the current action time for
 * that action type (divided by efficiency, since a recorded attempt counts efficiency repeats), and
 * the figure is flagged estimated because today's gear is not the gear it ran with.
 */
import { formatDateTime, formatKMB, isSameLocalDay } from '../../utils/formatters.js';
import { HISTORY_TYPE_SCALE } from './history-totals-table.js';
import { TODAYS_PRICE_MARK } from './alchemy-cost-record.js';

/** A session shorter than this shows its per-hour figure marked: a few actions' luck is in it many times over. */
export const MIN_PROFIT_PER_HOUR_SECONDS = 5 * 60;

/** What a Profit/h figure from under {@link MIN_PROFIT_PER_HOUR_SECONDS} carries. */
export const SHORT_SESSION_MARK = '?';

/** Footnote line for the marks only the Profit/h column carries. */
export const PROFIT_PER_HOUR_LEGEND =
    "≈ on Profit/h and Profit/d: priced at today's market, or hours estimated from attempts at today's action speed " +
    '(the session has no recorded end time). ? on Profit/h and Profit/d: under 5 minutes, so it can be far off';

/** Tooltip on a Profit/d header. */
export const PROFIT_PER_DAY_HEADER_TITLE =
    'The hourly profit (Profit/h) over 24 hours. It carries the same marks as Profit/h.';

/** Tooltip on a Profit/h header. */
export const PROFIT_PER_HOUR_HEADER_TITLE =
    "Profit divided by the session's hours: first to last action plus one action. Sessions without a recorded " +
    'end time use attempts × today\'s action time (marked ≈). Sessions under 5 minutes are marked "?".';

/**
 * Recorded length of a session: first to last activity.
 * @param {Object} session - A stored session
 * @returns {number|null} Milliseconds, or null for a session recorded before end times were saved
 */
export function recordedSpanMs(session) {
    const start = Number(session?.startTime);
    const last = Number(session?.lastActivityTime);
    if (session?.lastActivityTime == null || !Number.isFinite(start) || !Number.isFinite(last) || last < start) {
        return null;
    }
    return last - start;
}

/** The CSV headers `csvSessionTimes` fills. */
export const CSV_TIME_HEADERS = ['Session End', 'Duration (min)'];

/**
 * The CSV end time and length of a session; both empty when no end time was recorded.
 * @param {Object} session - A stored session
 * @returns {{values: Array<string>, note: string}} One value per `CSV_TIME_HEADERS`, and a Data Note
 */
export function csvSessionTimes(session) {
    const spanMs = recordedSpanMs(session);
    if (spanMs === null) return { values: ['', ''], note: 'no end time was recorded for this session' };
    return {
        values: [formatDateTime(new Date(Number(session.lastActivityTime))), (spanMs / 60000).toFixed(1)],
        note: '',
    };
}

/**
 * A span in the words of a history row: seconds under a minute, then "22m", then "3h 12m".
 * @param {number} ms
 * @returns {string}
 */
function formatSpan(ms) {
    if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
    const minutes = Math.floor(ms / 60_000);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * The line under a session's start time: when its recorded activity ended and how long that was, over
 * {@link recordedSpanMs} (first to last recorded activity; a joined row's pauses between parts are inside it).
 *
 * @param {Object} session
 * @param {Object|null} [active] - The tracker's session in progress
 * @returns {string|null} Null with no recorded end, or nothing recorded after the start, unless the run is going
 */
export function describeSessionSpan(session, active = null) {
    const span = recordedSpanMs(session);
    const running =
        Boolean(active?.id) && (active.id === session.id || Boolean(session.mergedFrom?.includes(active.id)));
    if (running) return span > 0 ? `running · ${formatSpan(span)}` : 'running';
    if (!(span > 0)) return null;
    const end = Number(session.lastActivityTime);
    const at = formatDateTime(new Date(end), {
        includeDate: !isSameLocalDay(Number(session.startTime), end),
        includeSeconds: false,
    });
    return `to ${at} · ${formatSpan(span)}`;
}

/**
 * Put {@link describeSessionSpan} under the start time in a row's first cell.
 * @param {HTMLTableCellElement} cell
 * @param {Object} session
 * @param {Object|null} [active]
 * @returns {void}
 */
export function appendSessionSpan(cell, session, active) {
    const text = describeSessionSpan(session, active);
    if (!text) return;
    const line = document.createElement('div');
    line.className = 'mwi-alchemy-session-span';
    line.textContent = text;
    line.title = 'From the first to the last recorded activity';
    line.style.cssText = `color: #aaa; font-size: ${HISTORY_TYPE_SCALE.note};`;
    cell.appendChild(line);
}

/**
 * Hours for one session.
 * @param {Object} session - A stored session
 * @param {{actionTime: number, efficiency: number}|null} timing - From `getAlchemyActionTiming`
 * @returns {{hours: number, estimated: boolean}|null} null when neither a span nor an estimate is possible
 */
export function getSessionHours(session, timing) {
    const spanMs = recordedSpanMs(session);
    const actionTime = timing && timing.actionTime > 0 ? timing.actionTime : 0;
    if (spanMs !== null) {
        return { hours: (spanMs / 1000 + actionTime) / 3600, estimated: false };
    }
    const attempts = Number(session?.totalAttempts);
    if (actionTime > 0 && attempts > 0) {
        const perAttempt = actionTime / (1 + (timing.efficiency || 0));
        return { hours: (attempts * perAttempt) / 3600, estimated: true };
    }
    return null;
}

/**
 * Whether a per-hour figure rests on too little time to be trusted, and the sentence that says so.
 * @param {number} hours
 * @returns {string|null} Null from five minutes on
 */
function shortSpanNote(hours) {
    if (hours * 3600 >= MIN_PROFIT_PER_HOUR_SECONDS) return null;
    return `${SHORT_SESSION_MARK} only ${formatSpan(hours * 3_600_000)} of activity, so it can be far off.`;
}

/**
 * Profit/h cell for one session row.
 * @param {Object} session
 * @param {Object} detail - The viewer's per-session profit detail
 * @param {{actionTime: number, efficiency: number}|null} timing
 * @returns {{text: string, title: string|undefined, perHour: number|null, estimated?: boolean, short?: boolean}}
 *   `short` for a figure from under five minutes
 */
export function sessionProfitPerHour(session, detail, timing, { shopMark = '' } = {}) {
    const hoursInfo = getSessionHours(session, timing);
    if (!hoursInfo) {
        return {
            text: '—',
            perHour: null,
            title: "No end time was recorded for this session and today's action time could not be read.",
        };
    }
    if (!(hoursInfo.hours > 0)) {
        return { text: '—', perHour: null, title: 'No time was recorded for this session.' };
    }
    if (!Number.isFinite(detail.profit)) return { text: '—', perHour: null, title: undefined };
    const perHour = detail.profit / hoursInfo.hours;
    const todays = detail.inputAtTodaysPrice || detail.catalystAtTodaysPrice;
    const short = shortSpanNote(hoursInfo.hours);
    // The same marks the Profit cell carries, in the same order
    const mark =
        (detail.inputUnpriced ? '*' : '') +
        (todays || hoursInfo.estimated ? TODAYS_PRICE_MARK : '') +
        (detail.catalystUnpriced ? '†' : '') +
        (detail.catalystUnrecorded ? '‡' : '') +
        (detail.catalystEstimated ? '◇' : '') +
        (detail.revenueUnpriced ? '¶' : '') +
        (detail.revenueShopValued ? shopMark : '') +
        (short ? SHORT_SESSION_MARK : '');
    const notes = short ? [short] : [];
    if (detail.inputUnpriced) notes.push('* an input is unpriced — profit is incomplete, not zero-cost.');
    if (detail.revenueUnpriced) notes.push('¶ an output is unpriced — incomplete, not zero.');
    if (detail.catalystUnpriced) notes.push('† a catalyst could not be priced — excluded, not zero.');
    if (detail.catalystUnrecorded) notes.push('‡ catalyst not recorded — excluded, not zero.');
    if (detail.catalystEstimated) notes.push('◇ catalyst estimated, not measured.');
    if (detail.revenueShopValued) notes.push(`${shopMark} includes a shop-derived value, not a market price.`);
    if (hoursInfo.estimated)
        notes.push("Hours estimated from attempts at today's action speed — no end time was recorded.");
    if (todays) notes.push("Profit uses today's market for some of its inputs.");
    return {
        text: formatKMB(perHour, 1) + mark,
        mark,
        perHour,
        estimated: hoursInfo.estimated,
        short: Boolean(short),
        title: `${short ? formatSpan(hoursInfo.hours * 3_600_000) : `${(hoursInfo.hours * 60).toFixed(0)} min`}${notes.length ? `\n${notes.join(' ')}` : ''}`,
    };
}

/**
 * Hours per input item over the sessions a totals table includes.
 * @param {Array<Object>} sessions - The sessions the totals sum (after every filter and the pre-fix box)
 * @param {(inputItemHrid: string) => {actionTime: number, efficiency: number}|null} getTiming - Timing per input item
 * @returns {Map<string, {hours: number, estimated: boolean, unknown: boolean, todays: boolean}>}
 */
export function hoursByInput(sessions, getTiming) {
    const map = new Map();
    for (const session of sessions) {
        let entry = map.get(session.inputItemHrid);
        if (!entry) {
            entry = { hours: 0, estimated: false, unknown: false };
            map.set(session.inputItemHrid, entry);
        }
        const info = getSessionHours(session, getTiming(session.inputItemHrid));
        if (!info) entry.unknown = true;
        else {
            entry.hours += info.hours;
            if (info.estimated) entry.estimated = true;
        }
    }
    return map;
}

/**
 * Add several hour entries (a pooled row's members, or every group).
 * @param {Array<{hours: number, estimated: boolean, unknown: boolean}|undefined>} entries
 * @returns {{hours: number, estimated: boolean, unknown: boolean}}
 */
export function sumHours(entries) {
    const total = { hours: 0, estimated: false, unknown: false };
    for (const e of entries) {
        if (!e) continue;
        total.hours += e.hours;
        if (e.estimated) total.estimated = true;
        if (e.unknown) total.unknown = true;
    }
    return total;
}

/**
 * Profit/h cell for a totals row.
 * @param {Object} group - Totals group: `net`, `revenueUnpriced`, `inputUnpriced`, `todaysPriceSessions`,
 *   `catalystTodaysPriceSessions`, `impossible`
 * @param {{hours: number, estimated: boolean, unknown: boolean}} hours - Summed session hours
 * @returns {{text: string, title: string|undefined, value?: number|null}} `value` is the figure behind the text,
 *   absent where there is none
 */
export function totalsProfitPerHour(group, hours, { shopMark = '' } = {}) {
    if (group.impossible) {
        return { text: '—', title: 'Counts in this group are flagged as impossible — no per-hour figure is given.' };
    }
    if (hours.unknown || !(hours.hours > 0)) {
        return { text: '—', title: "Some sessions have no end time and today's action time could not be read." };
    }
    const net = group.net;
    if (!Number.isFinite(net)) return { text: '—', title: undefined };
    const todays = (group.todaysPriceSessions || 0) > 0 || (group.catalystTodaysPriceSessions || 0) > 0;
    const short = shortSpanNote(hours.hours);
    // The marks the Net cell carries, plus ≈ and ?
    // Net also sums unpriced inputs and unpriced, unrecorded or estimated catalysts, so a figure built on
    // them carries the cells' marks for the same gaps even where the Net cell itself omits them
    const mark =
        (group.inputUnpriced ? '*' : '') +
        (todays || hours.estimated ? TODAYS_PRICE_MARK : '') +
        ((group.catalystUnpricedSessions || 0) > 0 ? '†' : '') +
        ((group.catalystUnrecordedSessions || 0) > 0 ? '‡' : '') +
        ((group.catalystEstimatedSessions || 0) > 0 ? '◇' : '') +
        (group.revenueUnpriced ? '¶' : '') +
        (group.revenueShopValued ? shopMark : '') +
        (short ? SHORT_SESSION_MARK : '');
    const notes = short
        ? [`Net over recorded session time: ${short}`]
        : [`Net over ${hours.hours.toFixed(1)} hours of recorded session time.`];
    if (hours.estimated) notes.push("Some sessions' hours are estimated from attempts at today's action speed.");
    if (todays) notes.push("Some inputs are priced at today's market.");
    if (group.inputUnpriced) notes.push('* An input is unpriced — this figure is incomplete, not fully costed.');
    if ((group.catalystUnpricedSessions || 0) > 0) notes.push('† A catalyst could not be priced — excluded, not zero.');
    if ((group.catalystUnrecordedSessions || 0) > 0) notes.push('‡ A catalyst was not recorded — excluded, not zero.');
    if ((group.catalystEstimatedSessions || 0) > 0) notes.push('◇ A catalyst was estimated, not measured.');
    if (group.revenueUnpriced) notes.push('Includes an unpriced output — this figure is incomplete, not confirmed.');
    if (group.revenueShopValued) notes.push('Includes an output valued at its best Labyrinth Shop conversion.');
    const missing =
        group.revenueUnpriced ||
        group.inputUnpriced ||
        group.catalystUnpricedSessions > 0 ||
        group.catalystUnrecordedSessions > 0;
    const value = net === 0 && missing ? null : net / hours.hours;
    return {
        text: formatKMB(net / hours.hours, 1) + mark,
        mark,
        perHour: net / hours.hours,
        title: notes.join(' '),
        value,
    };
}

/**
 * The Profit/d figure of a Profit/h one, from a session row ({@link sessionProfitPerHour}) or a totals row
 * ({@link totalsProfitPerHour}): the same figure times 24, with the same marks, tooltip and dash.
 * @param {{text: string, title?: string, mark?: string, perHour?: number|null, value?: number|null}} hourly
 * @returns {Object} The same shape
 */
export function asProfitPerDay(hourly) {
    if (hourly.mark === undefined) return hourly;
    const perDay = hourly.perHour * 24;
    const day = { ...hourly, text: formatKMB(perDay, 1) + hourly.mark, perHour: perDay };
    if (hourly.value !== undefined && hourly.value !== null) day.value = hourly.value * 24;
    return day;
}

/**
 * The Profit/h `<td>` of a session row.
 * @param {Object} session
 * @param {Object} detail - The viewer's per-session profit detail
 * @param {{actionTime: number, efficiency: number}|null} timing
 * @param {{profit: string, loss: string}} colors
 * @returns {HTMLTableCellElement}
 */
export function createProfitPerHourCell(session, detail, timing, colors, options = {}) {
    return createRateCell(sessionProfitPerHour(session, detail, timing, options), colors);
}

/**
 * The Profit/d `<td>` of a session row; same arguments as {@link createProfitPerHourCell}.
 * @returns {HTMLTableCellElement}
 */
export function createProfitPerDayCell(session, detail, timing, colors, options = {}) {
    return createRateCell(asProfitPerDay(sessionProfitPerHour(session, detail, timing, options)), colors);
}

function createRateCell({ text, title, perHour, short }, colors) {
    const td = document.createElement('td');
    td.textContent = text;
    const color = perHour === null ? '#888' : perHour >= 0 ? colors.profit : colors.loss;
    td.style.cssText = `padding: 6px 10px; font-weight: bold; color: ${color};${short ? ' opacity: 0.6;' : ''}`;
    if (title) td.title = title;
    return td;
}

/**
 * The CSV values for a session: the Profit/h and Profit/d values ('' for "—") and the note a spreadsheet reader needs
 * where the hours were estimated or the session was short.
 * @param {Object} session
 * @param {Object} detail
 * @param {{actionTime: number, efficiency: number}|null} timing
 * @returns {{value: number|string, dayValue: number|string, note: string}}
 */
export function csvProfitPerHour(session, detail, timing) {
    const result = sessionProfitPerHour(session, detail, timing);
    if (result.perHour === null) return { value: '', dayValue: '', note: '' };
    return {
        value: Math.round(result.perHour),
        dayValue: Math.round(result.perHour * 24),
        note: [
            result.estimated
                ? "Profit/h hours estimated from attempts at today's action speed (no end time recorded)"
                : '',
            result.short ? 'Profit/h from under 5 minutes, so it can be far off' : '',
        ]
            .filter(Boolean)
            .join('; '),
    };
}
