/**
 * Which of month and day the runtime's locale prints first, and the date a chat
 * stamp means.
 *
 * Chat stamps carry two bare numbers ("[02/03 …]"), no clue which is which and
 * no year. Guessing the order from the digits alone only ever works for days
 * 13-31; on a dd/mm client every day of 12 or less reads as a month, which is
 * twelve days in every month misread. The runtime locale is the missing clue:
 * the game renders the stamp through the same locale this reports on.
 *
 * The runtime locale, specifically, and not the game's own language setting:
 * the client builds the stamp with `toLocaleDateString(undefined, …)`, and its
 * bundle passes a locale to no date formatter at all. Only its *numbers* follow
 * the game's language (see `number-parser.js`); its dates follow the browser.
 * Changing the game's language leaves the stamp format alone — confirmed both in
 * the client bundle and by changing it in the game's own settings.
 */
import config from '../core/config.js';

/** A date whose month and day cannot be confused for one another. */
const PROBE_DATE = new Date(2020, 10, 22); // 22 November 2020

/** A stamp this far ahead of now is last year's, not the future. See {@link chatStampToDate}. */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

/** Resolved once per page: the locale cannot change without a reload. */
let dayFirstCache = null;

/** Whether the runtime's locale joins day and month with a dash; resolved once, like the order. */
let dashDatesCache = null;

/**
 * A stamp's clock and its AM/PM mark, wherever the locale puts the mark and however it writes it: "PM" (en-US),
 * "pm" (en-AU, en-NZ, en-IN), "p.m." (en-CA, es-MX), and "下午3:04:05" before the time (zh-TW).
 */
// Not String.raw: terser keeps raw template text as written, so the build could not write these as ASCII
const PERIOD_SOURCE = '[ap]\\.?\\s?m\\.?|上午|下午|午前|午後|오전|오후';
const STAMP_PERIOD_RE = new RegExp(
    String.raw`(\[(?:[\d./-]+\s+)?)(?:(${PERIOD_SOURCE})\s*)?(\d{1,2}:\d{2}:\d{2})(?:\s*(${PERIOD_SOURCE}))?\]`,
    'i'
);
const PM_RE = /^(?:p|下午|午後|오후)/i;

/**
 * A chat line with its first stamp's AM/PM mark written the en-US way ("[3/2 3:04:05 pm]" reads
 * "[3/2 3:04:05 PM]"), so one stamp pattern reads every locale. For reading a stamp only: the text changes.
 *
 * @param {string} text - A chat line's text
 * @returns {string} The text, unchanged when its stamp carries no mark
 */
export function foldStampPeriod(text) {
    return text.replace(STAMP_PERIOD_RE, (whole, before, lead, clock, trail) => {
        const period = lead || trail;
        return period ? `${before}${clock} ${PM_RE.test(period) ? 'PM' : 'AM'}]` : whole;
    });
}

/**
 * Whether a locale prints the day before the month in a numeric date.
 *
 * @param {string|undefined} [locale] - A locale tag, or undefined for the runtime default
 * @returns {boolean} True when the day comes first (dd/mm), false for mm/dd
 */
export function detectDayFirst(locale) {
    try {
        const parts = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).formatToParts(PROBE_DATE);
        const dayAt = parts.findIndex((p) => p.type === 'day');
        const monthAt = parts.findIndex((p) => p.type === 'month');
        // A locale that names neither field is no evidence either way; en-US
        // order is the safer default because it is what this code assumed
        // before the locale was consulted at all.
        if (dayAt === -1 || monthAt === -1) return false;
        return dayAt < monthAt;
    } catch {
        return false;
    }
}

/**
 * Whether the runtime's locale prints the day before the month, resolved once.
 *
 * @returns {boolean} True when the client renders dates as dd/mm
 */
export function isDayFirstLocale() {
    if (dayFirstCache === null) dayFirstCache = detectDayFirst(undefined);
    return dayFirstCache;
}

/**
 * Whether a locale writes a numeric day and month with a dash between them: nl "3-2", en-CA "02-03".
 *
 * @param {string|undefined} [locale] - A locale tag, or undefined for the runtime default
 * @returns {boolean}
 */
export function detectDashDates(locale) {
    try {
        const parts = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).formatToParts(PROBE_DATE);
        return parts.some((p) => p.type === 'literal' && p.value.trim() === '-');
    } catch {
        return false;
    }
}

/**
 * The date a chat stamp's fields mean, in local time.
 *
 * The field order comes from the locale, but the digits overrule it whenever
 * they can: a field over 12 is a day whatever the locale claims, and what the
 * page actually rendered is stronger evidence than what the locale API predicts
 * it would. A stamp whose fields are both over 12 is no date under any reading
 * and is dropped rather than guessed at.
 *
 * A stamp carries no year, and chat is always the recent past: the current year
 * unless that would put the message in the future, which only a log spanning
 * New Year can do. A day of slack absorbs a clock that is a little behind the
 * game's, so a stamp from moments ago is never thrown back a year.
 *
 * @param {object} fields - The stamp's numbers, already parsed out of its regex
 * @param {number} fields.first - The first date field
 * @param {number} fields.second - The second date field
 * @param {boolean} fields.ambiguousOrder - True for the slash format, whose field order
 *   only the locale can settle; false for the dash and dot formats
 * @param {boolean} [fields.dayFirst] - The order of a dash or dot stamp ({@link dashStampDayFirst});
 *   day-first when absent
 * @param {number} fields.hour - Hour, 12-hour when `period` is given
 * @param {number} fields.minute - Minute
 * @param {number} fields.sec - Second
 * @param {string} [fields.period] - 'AM' or 'PM' when the stamp carries one
 * @param {Date} [now] - The instant the stamp is read against; defaults to the clock
 * @returns {Date|null} The stamp's date, or null when no reading of it is one
 */
export function chatStampToDate(
    { first, second, ambiguousOrder, dayFirst, hour, minute, sec, period },
    now = new Date()
) {
    let month, day;
    if (!ambiguousOrder && first > 12 && second <= 12) {
        // A field over 12 is the day whatever order the stamp claims: a stamp written in
        // another date format before the setting changed must not roll into a 13th+ month
        day = first;
        month = second;
    } else if (!ambiguousOrder && second > 12 && first <= 12) {
        month = first;
        day = second;
    } else if (!ambiguousOrder && dayFirst === false) {
        month = first;
        day = second;
    } else if (!ambiguousOrder) {
        day = first;
        month = second;
    } else if (first > 12 && second > 12) {
        return null; // no reading of this is a date
    } else if (first > 12) {
        day = first;
        month = second;
    } else if (second > 12) {
        month = first;
        day = second;
    } else if (isDayFirstLocale()) {
        day = first;
        month = second;
    } else {
        month = first;
        day = second;
    }

    let hours = hour;
    if (period === 'PM' && hours < 12) hours += 12;
    if (period === 'AM' && hours === 12) hours = 0;

    let dateObj = new Date(now.getFullYear(), month - 1, day, hours, minute, sec, 0);
    if (dateObj.getTime() - now.getTime() > FUTURE_SLACK_MS) {
        dateObj = new Date(now.getFullYear() - 1, month - 1, day, hours, minute, sec, 0);
    } else {
        // The same slack across New Year: a slow clock still on 31 December reading a 1 January stamp
        const nextYear = new Date(now.getFullYear() + 1, month - 1, day, hours, minute, sec, 0);
        if (nextYear.getTime() - now.getTime() <= FUTURE_SLACK_MS) dateObj = nextYear;
    }
    return dateObj;
}

/**
 * Drop the resolved order so the next read re-detects it, or force one. Tests only.
 *
 * The order comes from the runtime locale, which a test cannot change, so a
 * test that needs the other order seeds it here rather than mocking `Intl`.
 *
 * @param {boolean} [dayFirst] - Force this order; omit to re-detect
 * @param {boolean} [dashDates] - Force whether the locale writes dates with a dash; omit to re-detect
 */
export function _resetDateFieldOrder(dayFirst, dashDates) {
    dayFirstCache = dayFirst === undefined ? null : dayFirst;
    dashDatesCache = dashDates === undefined ? null : dashDates;
}

/**
 * Whether a dash stamp (`[a-b HH:MM:SS]`) is day-first. In a browser whose locale writes dates
 * with a dash the stamp is the game's own, in that locale's order: day-first in Dutch, month-first
 * in Canadian English and French. Toolasha's own chat timestamps leave those alone and rewrite slash
 * stamps as dash stamps in the order the player picked (`market_listingDateFormat`, MM-DD by
 * default), so in any other locale that setting decides while the feature is on.
 * @returns {boolean} True for day-first, false for month-first
 */
export function dashStampDayFirst() {
    if (dashDatesCache === null) dashDatesCache = detectDashDates(undefined);
    if (dashDatesCache) return isDayFirstLocale();
    try {
        if (config.getSetting('chat_24hrTimestamps')) {
            return config.getSettingValue('market_listingDateFormat', 'MM-DD') === 'DD-MM';
        }
    } catch {
        // No settings yet: the game's own layout
    }
    return true;
}

/**
 * The three stamp layouts the game renders, anchored at the start of a line's
 * text: slash (`[M/D h:mm:ss AM]`, or D/M by locale), dash (`[DD-M HH:MM:SS]`)
 * and dot (`[D.M. HH:MM:SS]`). The same layouts the dungeon tracker reads.
 */
const LEADING_STAMP_RES = [
    { re: /^\s*\[(\d{1,2})\/(\d{1,2})\s*(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/, ambiguousOrder: true },
    { re: /^\s*\[(\d{1,2})-(\d{1,2})\s*(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/, ambiguousOrder: false, dash: true },
    { re: /^\s*\[(\d{1,2})\.(\d{1,2})\.?\s*(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?\]/, ambiguousOrder: false },
];

/**
 * The fields of the stamp a chat line opens with, ready for {@link chatStampToDate}.
 *
 * Only a stamp at the very start counts: a stamp quoted inside a message body
 * says nothing about when the line was sent.
 *
 * @param {string} text - A chat line's text, stamp first
 * @returns {{first: number, second: number, ambiguousOrder: boolean, hour: number, minute: number,
 *   sec: number, period: string|undefined}|null} The fields, or null when the line opens with no stamp
 */
export function leadingChatStampFields(text) {
    if (typeof text !== 'string') return null;
    const line = foldStampPeriod(text);
    for (const { re, ambiguousOrder, dash } of LEADING_STAMP_RES) {
        const match = line.match(re);
        if (!match) continue;
        const [, first, second, hour, minute, sec, period] = match;
        return {
            first: parseInt(first, 10),
            second: parseInt(second, 10),
            ambiguousOrder,
            dayFirst: dash ? dashStampDayFirst() : true,
            hour: parseInt(hour, 10),
            minute: parseInt(minute, 10),
            sec: parseInt(sec, 10),
            period,
        };
    }
    return null;
}

/**
 * How far the clock goes back when it shows this local time twice (the night summer time ends), else 0.
 *
 * A stamp in that hour names two instants, and `new Date(...)` always answers the first.
 *
 * @param {Date} date - A stamp's date, as {@link chatStampToDate} reads it
 * @returns {number} Milliseconds between the two instants, or 0 when the time is shown once
 */
function repeatedTimeMs(date) {
    const later = new Date(date.getTime() + 3 * 60 * 60 * 1000);
    const shift = (later.getTimezoneOffset() - date.getTimezoneOffset()) * 60 * 1000;
    if (!(shift > 0)) return 0;
    const second = new Date(date.getTime() + shift);
    return second.getHours() === date.getHours() && second.getMinutes() === date.getMinutes() ? shift : 0;
}

/**
 * Milliseconds between two chat stamps, the first line before the second.
 *
 * A stamp in the hour a clock change repeats can mean either pass, so a run across it read an hour long, or
 * negative. The shortest reading that runs forward is taken: the readings differ by an hour, and no dungeon
 * run comes near one. A gap that is still negative is taken as a midnight rollover.
 *
 * @param {Date} start - The earlier line's stamp
 * @param {Date} end - The later line's stamp
 * @returns {number} Milliseconds, never negative for stamps less than a day out of order
 */
export function chatStampGapMs(start, end) {
    const gap = end - start;
    const startShift = repeatedTimeMs(start);
    const endShift = repeatedTimeMs(end);
    const readings = [gap];
    if (endShift) readings.push(gap + endShift);
    else if (startShift && gap > startShift) readings.push(gap - startShift);
    const forward = readings.filter((ms) => ms >= 0);
    return forward.length ? Math.min(...forward) : gap + 24 * 60 * 60 * 1000;
}

/**
 * Put stamps read in the order chat printed them on the right side of a clock change: one in the repeated hour that
 * steps back from the line above it is the second pass. Without this the two passes interleave when sorted.
 *
 * @param {Array<{timestamp: Date}>} events - In chat order; only the affected `timestamp`s are replaced
 */
export function resolveRepeatedHour(events) {
    let previous = null;
    for (const event of events) {
        const shift = previous && event.timestamp < previous ? repeatedTimeMs(event.timestamp) : 0;
        if (shift && previous - event.timestamp <= shift) {
            event.timestamp = new Date(event.timestamp.getTime() + shift);
        }
        previous = event.timestamp;
    }
}
