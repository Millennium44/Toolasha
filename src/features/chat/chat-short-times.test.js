/**
 * @vitest-environment happy-dom
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { _resetDateFieldOrder } from '../../utils/locale-date-order.js';

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (id, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    allGeometry: async () => ({}),
    saveGeometry: () => {},
    clearSize: () => {},
}));

const chatLeftColumn = (await import('./chat-left-column.js')).default;

const TIME = 'data-toolasha-chat-time';
const DAY = 'data-toolasha-chat-day';
const label = (month, day) =>
    new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(2026, month - 1, day));

const line = (stamp) => {
    const el = document.createElement('div');
    el.className = 'ChatMessage_chatMessage__a';
    el.innerHTML = '<span class="ChatMessage_timestamp__b"></span><span>Spice: fast</span>';
    el.firstChild.textContent = stamp;
    return el;
};
const stampOf = (el) => el.firstChild;
const list = () => document.querySelector('[class*="ChatHistory_chatHistory"]');
const dayLines = () => Array.from(list().querySelectorAll(`[${DAY}]`), (el) => el.getAttribute(DAY));
/** MutationObserver callbacks are delivered before the next task */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const open = async (...lines) => {
    list().append(...lines);
    await chatLeftColumn.initialize();
    await settle();
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 29, 13, 0, 0));
    _resetDateFieldOrder(false, false);
    document.body.innerHTML = `<div class="GamePage_chatPanel__a"><div class="ChatHistory_chatHistory__b"></div></div>`;
});

afterEach(() => {
    chatLeftColumn.disable();
    _resetDateFieldOrder();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('stamp shapes', () => {
    test.each([
        ['native with date', '[12/28 12:29:03 PM] ', '12:29 PM', '12/28 12:29:03 PM', [12, 28]],
        ['native without date', '[9:05:03 AM] ', '9:05 AM', '9:05:03 AM', null],
        ['24-hour', '[12/28 15:57:35] ', '15:57', '12/28 15:57:35', [12, 28]],
        ['rewritten by 24hr timestamps', '[12-28 15:57:35] ', '15:57', '12-28 15:57:35', [12, 28]],
        ['CJK period', '[12/28 下午3:57:35] ', '下午3:57', '12/28 下午3:57:35', [12, 28]],
        ['unparseable', '[yesterday] ', null, null, null],
    ])('%s', async (name, text, short, title, day) => {
        const el = line(text);
        await open(el);
        expect(stampOf(el).textContent).toBe(text);
        expect(stampOf(el).getAttribute(TIME)).toBe(short);
        expect(stampOf(el).getAttribute('title')).toBe(title);
        expect(el.getAttribute(DAY)).toBe(day && label(...day));
    });

    test('a stamp the other script shortened keeps its title, and its list gets no day lines', async () => {
        const theirs = line('[12/28 12:29:03 PM] ');
        const other = line('[12/27 1:00:00 PM] ');
        await open(theirs, other);
        stampOf(theirs).setAttribute('data-tm-time', '12:29');
        stampOf(theirs).setAttribute('title', '12/28 12:29:03 PM');
        await settle();

        expect(stampOf(theirs).hasAttribute(TIME)).toBe(false);
        expect(stampOf(theirs).getAttribute('title')).toBe('12/28 12:29:03 PM');
        expect(stampOf(other).getAttribute(TIME)).toBe('1:00 PM');
        expect(dayLines()).toEqual([]);
    });
});

test('day lines follow older lines prepended above, and a rewritten or removed line', async () => {
    const today = line('[12/29 12:00:00 PM] ');
    await open(today);
    // The list's first line is today's, so it needs no day line
    expect(dayLines()).toEqual([]);

    const older = document.createElement('div');
    older.className = 'mwi-history-buffer';
    older.append(line('[12/27 8:00:00 AM] '), line('[12/27 9:00:00 AM] '), line('[10:00:00 AM] '));
    list().prepend(older);
    await settle();
    expect(dayLines()).toEqual([label(12, 27), label(12, 29)]);
    expect(today.getAttribute(DAY)).toBe(label(12, 29));

    stampOf(today).textContent = '[12-29 12:00:00] ';
    await settle();
    expect(stampOf(today).getAttribute(TIME)).toBe('12:00');

    older.remove();
    await settle();
    expect(dayLines()).toEqual([]);
});

test('switched off, every mark and our titles go, and new lines are left alone', async () => {
    const ours = line('[12/27 8:00:00 AM] ');
    const titled = line('[12/27 9:00:00 AM] ');
    stampOf(titled).setAttribute('title', 'someone else');
    await open(ours, titled);
    chatLeftColumn.disable();
    const later = line('[12/28 9:00:00 AM] ');
    list().append(later);
    await settle();

    expect(list().innerHTML).not.toContain('data-toolasha');
    expect(stampOf(ours).hasAttribute('title')).toBe(false);
    expect(stampOf(titled).getAttribute('title')).toBe('someone else');
    expect(document.documentElement.style.getPropertyValue('--toolasha-chat-stamp-size')).toBe('');
});
