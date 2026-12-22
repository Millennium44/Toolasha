import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    observeMessage,
    clockOffsetMs,
    serverNow,
    localTimeOf,
    resetServerClock,
    noteServerStamp,
    learnServerClock,
    serverTimeOf,
    CORRECTION_THRESHOLD_MS,
    WINDOW_MS,
} from './server-clock.js';

const SERVER = Date.parse('2026-12-03T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

/** The shape the game sends: ISO strings of the server's now, in endCharacterAction / endCharacterSkills */
const actionCompleted = (serverMs) => ({
    endCharacterAction: { id: 1, actionHrid: '/actions/milking/cow', updatedAt: new Date(serverMs).toISOString() },
    endCharacterSkills: [{ skillHrid: '/skills/milking', updatedAt: new Date(serverMs).toISOString() }],
});

describe('server clock', () => {
    beforeEach(() => {
        resetServerClock();
        vi.useFakeTimers();
        vi.setSystemTime(SERVER);
    });
    afterEach(() => vi.useRealTimers());

    test('knows nothing before a stamp arrives, and serverNow is Date.now', () => {
        expect(clockOffsetMs()).toBeNull();
        expect(serverNow()).toBe(Date.now());
    });

    test('a normal device keeps exact Date.now despite a trip of 119 ms', () => {
        observeMessage('action_completed', actionCompleted(SERVER - 119), SERVER);
        expect(clockOffsetMs()).toBe(119);
        expect(serverNow()).toBe(Date.now());
    });

    test('a device 2 hours fast learns the skew from action_completed and corrects', () => {
        vi.setSystemTime(SERVER + 2 * HOUR);
        observeMessage('action_completed', actionCompleted(SERVER - 80), Date.now());
        vi.advanceTimersByTime(30_000);
        observeMessage('action_completed', actionCompleted(SERVER + 30_000 - 80), Date.now());
        expect(clockOffsetMs()).toBe(2 * HOUR + 80);
        expect(Math.abs(serverNow() - SERVER - 30_000)).toBeLessThanOrEqual(80);
    });

    test('the shortest trip wins', () => {
        vi.setSystemTime(SERVER + 2 * HOUR);
        const at = Date.now();
        observeMessage('action_completed', actionCompleted(at - 2 * HOUR - 119), at);
        observeMessage('action_completed', actionCompleted(at - 2 * HOUR - 3), at);
        observeMessage('action_completed', actionCompleted(at + 30_000 - 2 * HOUR - 3), at + 30_000);
        expect(clockOffsetMs()).toBe(2 * HOUR + 3);
    });

    test('a new_battle spawnTime does not move the offset: a replayed wave carries an old one', () => {
        const stale = { monsters: [{ spawnTime: new Date(SERVER - 5 * 60 * 1000).toISOString() }] };
        observeMessage('new_battle', stale, SERVER);
        expect(clockOffsetMs()).toBeNull();
        observeMessage('action_completed', actionCompleted(SERVER - 40), SERVER);
        observeMessage('new_battle', stale, SERVER);
        expect(clockOffsetMs()).toBe(40);
    });

    test('a message with no usable stamp is ignored', () => {
        observeMessage('action_completed', { endCharacterAction: { updatedAt: 'not a date' } }, SERVER);
        observeMessage('action_completed', {}, SERVER);
        expect(clockOffsetMs()).toBeNull();
    });

    test('a clock just inside the threshold is left alone, just outside is corrected', () => {
        noteServerStamp(SERVER - CORRECTION_THRESHOLD_MS, SERVER);
        expect(serverNow()).toBe(Date.now());
        resetServerClock();
        learnServerClock(SERVER - CORRECTION_THRESHOLD_MS - 1, SERVER);
        expect(serverNow()).toBe(Date.now() - CORRECTION_THRESHOLD_MS - 1);
    });

    test('an old minimum ages out after two windows, so a corrected clock is followed', () => {
        // A clock 2 h behind: every sample reads -2 h
        vi.setSystemTime(SERVER);
        noteServerStamp(SERVER + 2 * HOUR, SERVER);
        expect(clockOffsetMs()).toBe(-2 * HOUR);
        // Fixed within the same window or the next: the old minimum is still held
        noteServerStamp(SERVER + WINDOW_MS - 20, SERVER + WINDOW_MS);
        expect(clockOffsetMs()).toBe(-2 * HOUR);
        // Two windows on, only samples taken since count
        vi.setSystemTime(SERVER + 2 * WINDOW_MS);
        noteServerStamp(Date.now() - 20, Date.now());
        noteServerStamp(Date.now() - 30, Date.now());
        expect(clockOffsetMs()).toBe(20);
        expect(serverNow()).toBe(Date.now());
    });
});

describe('localTimeOf', () => {
    beforeEach(() => {
        resetServerClock();
        vi.useFakeTimers();
        vi.setSystemTime(SERVER);
    });
    afterEach(() => vi.useRealTimers());

    test('is the identity on a clock within the threshold, and for an empty clock', () => {
        expect(localTimeOf(SERVER - 5_000)).toBe(SERVER - 5_000);
        noteServerStamp(SERVER - 8_000, SERVER);
        expect(localTimeOf(SERVER - 5_000)).toBe(SERVER - 5_000);
    });

    test.each([-2 * HOUR, 2 * HOUR])(
        'puts a server stamp back on a clock %i ms out, as it read at the time',
        (skew) => {
            vi.setSystemTime(SERVER + skew);
            learnServerClock(SERVER, SERVER + skew);
            const stamp = serverNow();
            expect(stamp).toBe(SERVER);
            expect(localTimeOf(stamp)).toBe(SERVER + skew);
        }
    );
});

describe('a message handled late is not a fast clock', () => {
    const SLEPT = 3 * HOUR;
    beforeEach(() => {
        resetServerClock();
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + SLEPT);
    });
    afterEach(() => vi.useRealTimers());

    /** A completion the server stamped `ago` ms before this device handles it */
    const handled = (ago) => observeMessage('action_completed', actionCompleted(Date.now() - ago), Date.now());
    const untouched = () => {
        expect(serverNow()).toBe(Date.now());
        expect(localTimeOf(SERVER)).toBe(SERVER);
    };

    test('no samples at all leave the device clock alone', () => {
        expect(clockOffsetMs()).toBeNull();
        untouched();
    });

    test('a first sample hours old leaves the offset unknown', () => {
        handled(SLEPT);
        expect(clockOffsetMs()).toBeNull();
        untouched();
    });

    test.each([3_000, 5 * 60_000])('a burst queued during a sleep does not agree with itself (%i ms actions)', (ms) => {
        for (let ago = SLEPT; ago > SLEPT - 30 * ms; ago -= ms) {
            handled(ago);
            vi.advanceTimersByTime(2);
        }
        untouched();
    });

    test('on a correct clock a late message after the gap does not move an agreed offset', () => {
        handled(100);
        vi.advanceTimersByTime(30_000);
        handled(100);
        vi.advanceTimersByTime(2 * WINDOW_MS);
        handled(SLEPT);
        expect(clockOffsetMs()).toBe(100);
        untouched();
    });

    test('a fast clock is corrected once two completions agree, long actions included', () => {
        handled(2 * HOUR);
        untouched();
        vi.advanceTimersByTime(5 * 60_000);
        handled(2 * HOUR + 200);
        expect(clockOffsetMs()).toBe(2 * HOUR);
        expect(serverNow()).toBe(Date.now() - 2 * HOUR);
        expect(serverTimeOf(localTimeOf(SERVER))).toBe(SERVER);
    });

    test('a fast clock put right is followed at once', () => {
        learnServerClock(Date.now() - 2 * HOUR);
        vi.advanceTimersByTime(30_000);
        handled(50);
        untouched();
    });

    test('a slow clock is believed from one completion', () => {
        handled(-2 * HOUR);
        expect(serverNow()).toBe(Date.now() + 2 * HOUR);
    });

    test('localTimeOf reads the clock no more than once, so it cannot drift by a millisecond', () => {
        learnServerClock(Date.now() - 2 * HOUR);
        let tick = Date.now();
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => tick++);
        expect(localTimeOf(SERVER)).toBe(SERVER + 2 * HOUR);
        spy.mockRestore();
    });
});
