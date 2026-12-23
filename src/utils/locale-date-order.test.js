/**
 * Which way round the client writes a numeric date, and the date a chat stamp
 * therefore means.
 *
 * The chat stamps this exists for carry no year and no clue which number is the
 * month, so the answer has to come from the locale itself rather than from the
 * digits.
 */

import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';

const chatSettings = vi.hoisted(() => ({ enabled: false, dateFormat: 'MM-DD' }));
vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'chat_24hrTimestamps' ? chatSettings.enabled : false),
        getSettingValue: (key, fallback) => (key === 'market_listingDateFormat' ? chatSettings.dateFormat : fallback),
    },
}));

import {
    detectDayFirst,
    isDayFirstLocale,
    chatStampToDate,
    leadingChatStampFields,
    _resetDateFieldOrder,
    detectDashDates,
    foldStampPeriod,
} from './locale-date-order.js';

afterEach(() => {
    _resetDateFieldOrder();
    chatSettings.enabled = false;
    chatSettings.dateFormat = 'MM-DD';
});

/** Pretend the client renders dates in this order, whatever the runtime's locale is. */
const clientOrder = (dayFirst) => _resetDateFieldOrder(dayFirst);

describe('detecting the date field order', () => {
    test('day-first locales report day first', () => {
        expect(detectDayFirst('en-GB')).toBe(true);
        expect(detectDayFirst('de-DE')).toBe(true);
        expect(detectDayFirst('nl-NL')).toBe(true);
        expect(detectDayFirst('fr-FR')).toBe(true);
    });

    test('month-first locales report month first', () => {
        expect(detectDayFirst('en-US')).toBe(false);
        expect(detectDayFirst('ja-JP')).toBe(false);
    });

    test('a locale that cannot be resolved falls back to month first', () => {
        expect(detectDayFirst('not a locale')).toBe(false);
    });

    test('the runtime default is resolved once and reused', () => {
        const first = isDayFirstLocale();
        expect(typeof first).toBe('boolean');
        expect(isDayFirstLocale()).toBe(first);
        expect(first).toBe(detectDayFirst(undefined));
    });
});

describe('reading a chat stamp as a date', () => {
    const NOW = new Date(2028, 11, 15, 12, 0, 0);
    const stamp = (fields, now = NOW) =>
        chatStampToDate({ ambiguousOrder: true, hour: 10, minute: 0, sec: 0, ...fields }, now);

    beforeEach(() => clientOrder(true));

    test('both fields under thirteen follow the locale', () => {
        expect(stamp({ first: 4, second: 3 })).toEqual(new Date(2028, 2, 4, 10, 0, 0, 0));
        clientOrder(false);
        expect(stamp({ first: 4, second: 3 })).toEqual(new Date(2028, 3, 3, 10, 0, 0, 0));
    });

    test('a field over twelve overrules the locale, either way round', () => {
        expect(stamp({ first: 16, second: 7 })).toEqual(new Date(2028, 6, 16, 10, 0, 0, 0));
        expect(stamp({ first: 7, second: 16 })).toEqual(new Date(2028, 6, 16, 10, 0, 0, 0));
    });

    test('a stamp no reading can make a date is dropped', () => {
        expect(stamp({ first: 16, second: 16 })).toBeNull();
    });

    test('the unambiguous separators are day-first whatever the locale says', () => {
        clientOrder(false);
        expect(stamp({ first: 4, second: 8, ambiguousOrder: false })).toEqual(new Date(2028, 7, 4, 10, 0, 0, 0));
    });

    test('AM/PM is applied around noon and midnight', () => {
        expect(stamp({ first: 4, second: 3, hour: 1, period: 'PM' })).toEqual(new Date(2028, 2, 4, 13, 0, 0, 0));
        expect(stamp({ first: 4, second: 3, hour: 12, period: 'AM' })).toEqual(new Date(2028, 2, 4, 0, 0, 0, 0));
        expect(stamp({ first: 4, second: 3, hour: 12, period: 'PM' })).toEqual(new Date(2028, 2, 4, 12, 0, 0, 0));
    });

    test('a stamp the current year would put in the future is last year', () => {
        const newYear = new Date(2028, 0, 1, 0, 30, 0);
        expect(stamp({ first: 31, second: 12, hour: 23, minute: 58 }, newYear)).toEqual(
            new Date(2027, 11, 31, 23, 58, 0, 0)
        );
        expect(stamp({ first: 1, second: 1, hour: 0, minute: 2 }, newYear)).toEqual(new Date(2028, 0, 1, 0, 2, 0, 0));
    });

    test('a slow clock still on 31 December reads a 1 January stamp as the coming year', () => {
        const slow = new Date(2028, 11, 31, 23, 59, 30);
        expect(stamp({ first: 1, second: 1, hour: 0, minute: 0, sec: 5 }, slow)).toEqual(
            new Date(2029, 0, 1, 0, 0, 5, 0)
        );
    });

    test('a stamp a little ahead of a slow clock stays in this year', () => {
        const slow = new Date(2028, 5, 10, 12, 0, 0);
        expect(stamp({ first: 10, second: 6, hour: 12, minute: 5 }, slow)).toEqual(new Date(2028, 5, 10, 12, 5, 0, 0));
    });
});

describe('the stamp a chat line opens with', () => {
    test('reads the slash, dash and dot layouts', () => {
        expect(leadingChatStampFields('[10/1 7:42:44 AM] Gil: hi')).toEqual({
            first: 10,
            second: 1,
            ambiguousOrder: true,
            dayFirst: true,
            hour: 7,
            minute: 42,
            sec: 44,
            period: 'AM',
        });
        expect(leadingChatStampFields('[01-10 19:42:44] Gil: hi')).toMatchObject({ first: 1, second: 10 });
        expect(leadingChatStampFields('[1.10. 19:42:44] Gil: hi')).toMatchObject({ ambiguousOrder: false });
    });

    test('reads a period on the dash and dot layouts', () => {
        expect(leadingChatStampFields('[01-10 7:42:44 PM] Gil: hi')).toMatchObject({
            first: 1,
            second: 10,
            hour: 7,
            period: 'PM',
        });
        expect(leadingChatStampFields('[1.10. 12:42:44 AM] Gil: hi')).toMatchObject({ hour: 12, period: 'AM' });
        expect(leadingChatStampFields('[01-10 19:42:44] Gil: hi').period).toBeUndefined();
    });

    test('a dash stamp written by Toolasha follows the chosen date format, not the game day-first one', () => {
        const now = new Date(2026, 9, 12);
        chatSettings.enabled = true;
        chatSettings.dateFormat = 'MM-DD';
        const mmdd = chatStampToDate(leadingChatStampFields('[08-04 10:15:30 PM] Gil: hi'), now);
        expect([mmdd.getMonth() + 1, mmdd.getDate(), mmdd.getHours()]).toEqual([8, 4, 22]);
        chatSettings.dateFormat = 'DD-MM';
        const ddmm = chatStampToDate(leadingChatStampFields('[04-08 10:15:30 PM] Gil: hi'), now);
        expect([ddmm.getMonth() + 1, ddmm.getDate()]).toEqual([8, 4]);
        // Feature off: the dash stamp is the game's own, day-first
        chatSettings.enabled = false;
        const game = chatStampToDate(leadingChatStampFields('[04-8 22:15:30] Gil: hi'), now);
        expect([game.getMonth() + 1, game.getDate()]).toEqual([8, 4]);
    });

    test('a dash stamp with a field over 12 reads that field as the day, whatever the setting says', () => {
        const now = new Date(2026, 9, 12);
        // Written as MM-DD before the player switched to DD-MM: 08-25 is August 25, not month 25
        chatSettings.enabled = true;
        chatSettings.dateFormat = 'DD-MM';
        const stamp = chatStampToDate(leadingChatStampFields('[08-25 10:15:30] Gil: hi'), now);
        expect([stamp.getMonth() + 1, stamp.getDate()]).toEqual([8, 25]);
    });

    // What toLocaleDateString + toLocaleTimeString give for February 3, 15:04:05 in each locale
    test.each([
        ['en-AU', '[3/2 3:04:05 pm] ', true, false],
        ['en-CA', '[02-03 3:04:05 p.m.] ', false, true],
        ['es-MX', '[3/2 3:04:05\u00a0p.\u00a0m.] ', true, false],
        ['zh-TW', '[2/3 下午3:04:05] ', false, false],
        ['en-US', '[2/3 3:04:05\u202fPM] ', false, false],
        ['nl', '[3-2 15:04:05] ', true, true],
        ['fr-CA order, 24-hour', '[02-03 15:04:05] ', false, true],
    ])('%s: the stamp as that browser writes it', (_locale, stampText, dayFirst, dashDates) => {
        _resetDateFieldOrder(dayFirst, dashDates);
        const date = chatStampToDate(leadingChatStampFields(`${stampText}Gil: hi`), new Date(2026, 1, 4));
        expect(date).toEqual(new Date(2026, 1, 3, 15, 4, 5, 0));
    });

    test('a morning mark in any spelling is not an afternoon', () => {
        for (const mark of ['am', 'a.m.', 'AM']) {
            expect(leadingChatStampFields(`[3/2 12:04:05 ${mark}] Gil: hi`).period).toBe('AM');
        }
        expect(leadingChatStampFields('[2/3 上午9:04:05] Gil: hi').period).toBe('AM');
    });

    test("a dash locale's own stamps ignore the timestamp setting, which never rewrites them", () => {
        chatSettings.enabled = true;
        chatSettings.dateFormat = 'MM-DD';
        _resetDateFieldOrder(true, true);
        const date = chatStampToDate(leadingChatStampFields('[3-2 15:04:05] Gil: hi'), new Date(2026, 1, 4));
        expect([date.getMonth() + 1, date.getDate()]).toEqual([2, 3]);
        chatSettings.enabled = false;
    });

    test('which locales write a date with a dash', () => {
        expect(['nl', 'en-CA', 'fr-CA'].map(detectDashDates)).toEqual([true, true, true]);
        expect(['en-US', 'en-AU', 'de', 'zh-TW'].map(detectDashDates)).toEqual([false, false, false, false]);
    });

    test('only the first stamp is folded, and a line with no mark is untouched', () => {
        expect(foldStampPeriod('[3/2 3:04:05 pm] Gil: from [3/2 1:00:00 pm]')).toBe(
            '[3/2 3:04:05 PM] Gil: from [3/2 1:00:00 pm]'
        );
        expect(foldStampPeriod('[3/2 15:04:05] Gil: 5 pm')).toBe('[3/2 15:04:05] Gil: 5 pm');
    });

    test('ignores a stamp that is not at the start, and a line with none', () => {
        expect(leadingChatStampFields('Gil: see [10/1 7:42:44 AM]')).toBeNull();
        expect(leadingChatStampFields('no stamp')).toBeNull();
        expect(leadingChatStampFields(null)).toBeNull();
    });
});
