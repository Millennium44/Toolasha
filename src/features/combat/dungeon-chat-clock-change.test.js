/* global process */
/**
 * Dungeon runs timed from chat stamps across the night the clock goes back, where 1:00 to 2:00 is shown twice.
 * In its own file because it changes process.env.TZ (see vitest.forks-files.js).
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

import { _resetDateFieldOrder, chatStampGapMs, chatStampToDate } from '../../utils/locale-date-order.js';
import dungeonTracker from './dungeon-tracker.js';
import annotations from './dungeon-tracker-chat-annotations.js';
import dungeonTrackerStorage from './dungeon-tracker-storage.js';

const MIN = 60_000;
const originalTZ = process.env.TZ;
let saved;

beforeEach(() => {
    process.env.TZ = 'America/New_York';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-02T17:00:00Z'));
    _resetDateFieldOrder(false);
    saved = [];
    vi.spyOn(dungeonTrackerStorage, 'saveTeamRun').mockImplementation(async (teamKey, run) => saved.push(run));
    document.body.innerHTML = '';
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    _resetDateFieldOrder();
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
});

/** Chat lines in the order the game printed them: [time, body] */
function chatLog(lines) {
    for (const [time, body] of lines) {
        const node = document.createElement('div');
        node.className = 'ChatMessage_chatMessage__abc';
        node.textContent = `[${time}] ${body}`;
        document.body.appendChild(node);
    }
}

/** November 1, the night the clock goes back in New York; a bare local time, as chat shows it */
const stamp = (hour, minute, day = 1) =>
    chatStampToDate({ first: 11, second: day, ambiguousOrder: true, hour, minute, sec: 0 });
const minutesBetween = (start, end) => chatStampGapMs(start, end) / MIN;

describe('the time between two chat stamps', () => {
    test('a run from the first pass of the hour into the second is not negative', () => {
        expect(minutesBetween(stamp(1, 50), stamp(1, 10))).toBe(20);
    });

    test('a run from the second pass to after the change is not an hour long', () => {
        expect(minutesBetween(stamp(1, 50), stamp(2, 5))).toBe(15);
    });

    test('runs that need no correction keep their length', () => {
        expect(minutesBetween(stamp(0, 50), stamp(1, 10))).toBe(20);
        expect(minutesBetween(stamp(1, 10), stamp(1, 30))).toBe(20);
        expect(minutesBetween(stamp(2, 5), stamp(2, 25))).toBe(20);
        expect(minutesBetween(stamp(10, 0), stamp(11, 30))).toBe(90);
        expect(minutesBetween(stamp(23, 59), stamp(0, 1, 2))).toBe(2);
        // The spring change is told by the dates alone: 1:50 to 3:10 is twenty minutes
        expect(minutesBetween(new Date(2026, 2, 8, 1, 50), new Date(2026, 2, 8, 3, 10))).toBe(20);
    });

    test('a zone with no clock change is left alone', () => {
        process.env.TZ = 'Asia/Shanghai';
        expect(minutesBetween(stamp(1, 50), stamp(2, 5))).toBe(15);
        expect(minutesBetween(stamp(1, 10), stamp(2, 40))).toBe(90);
    });
});

test('Backfill saves each run at its real time and length across the change', async () => {
    chatLog([
        ['11/01 1:20:00 AM', 'Battle started: Chimerical Den'],
        ['11/01 1:20:00 AM', 'Key counts: [Alice - 12]'],
        ['11/01 1:45:00 AM', 'Key counts: [Alice - 11]'],
        // The clock went back
        ['11/01 1:10:00 AM', 'Key counts: [Alice - 10]'],
        ['11/01 1:40:00 AM', 'Key counts: [Alice - 9]'],
        ['11/01 2:05:00 AM', 'Key counts: [Alice - 8]'],
    ]);

    await dungeonTracker.backfillFromChatHistory();

    expect(saved.map((run) => [run.timestamp, run.duration / MIN])).toEqual([
        ['2026-11-01T05:20:00.000Z', 25],
        ['2026-11-01T05:45:00.000Z', 25],
        ['2026-11-01T06:10:00.000Z', 30],
        ['2026-11-01T06:40:00.000Z', 25],
    ]);
});

test('the averages read from chat use the same length, and leave out a gap no run takes', () => {
    const key = (timestamp) => ({ type: 'key', timestamp, team: ['Alice'] });
    const start = { type: 'battle_start', dungeonName: 'Chimerical Den', timestamp: stamp(1, 30) };
    const stats = annotations.calculateStatsFromEvents([
        start,
        key(stamp(1, 50)),
        key(stamp(1, 10)),
        key(stamp(1, 40)),
        key(stamp(2, 0)),
        key(stamp(9, 0)),
    ]);
    expect(Object.values(stats)).toEqual([
        { totalRuns: 3, avgTime: (70 / 3) * MIN, fastestTime: 20 * MIN, slowestTime: 30 * MIN },
    ]);
});
