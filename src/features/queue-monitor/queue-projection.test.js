import { describe, test, expect } from 'vitest';
import { queueTimeLeft, remainingQueueSeconds, projectedQueueEnd, offlineCapEnd } from './queue-projection.js';

const timed = (estimatedSeconds) => ({ estimatedSeconds, isInfinite: false });
const untimed = { estimatedSeconds: null, isInfinite: false };
const endless = { estimatedSeconds: null, isInfinite: true };

describe('remainingQueueSeconds', () => {
    test('an all-timed queue burns down by the full elapsed time, floored at zero', () => {
        const snap = { totalQueueSeconds: 3600, actions: [timed(1800), timed(1800)] };
        expect(remainingQueueSeconds(snap, 600)).toBe(3000);
        expect(remainingQueueSeconds(snap, 99_999)).toBe(0);
    });

    test('timed work before an untimed row counts down while the tail behind it stays whole', () => {
        const snap = { totalQueueSeconds: 5400, actions: [timed(3600), untimed, timed(1800)] };
        expect(remainingQueueSeconds(snap, 1800)).toBe(3600);
    });

    test('past the timed prefix the known work keeps shrinking as a lower bound', () => {
        const snap = { totalQueueSeconds: 5400, actions: [timed(3600), untimed, timed(1800)] };
        expect(queueTimeLeft(snap, 3600)).toEqual({ seconds: 1800, isLowerBound: true });
        expect(queueTimeLeft(snap, 5000)).toEqual({ seconds: 400, isLowerBound: true });
    });

    test('a lower bound runs out at zero and stays flagged, never reading as exact', () => {
        const snap = { totalQueueSeconds: 5400, actions: [timed(3600), untimed, timed(1800)] };
        expect(queueTimeLeft(snap, 999_999)).toEqual({ seconds: 0, isLowerBound: true });
    });

    test('an untimed first row: the whole timed total is the bound at elapsed 0', () => {
        expect(queueTimeLeft({ totalQueueSeconds: 3600, actions: [untimed, timed(3600)] }, 0)).toEqual({
            seconds: 3600,
            isLowerBound: true,
        });
        expect(queueTimeLeft({ totalQueueSeconds: 0, actions: [untimed] }, 5)).toEqual({
            seconds: 0,
            isLowerBound: true,
        });
    });

    test('an untimed last row bounds the timed prefix', () => {
        const snap = { totalQueueSeconds: 3600, actions: [timed(3600), untimed] };
        expect(queueTimeLeft(snap, 600)).toEqual({ seconds: 3000, isLowerBound: true });
        expect(queueTimeLeft(snap, 3600)).toEqual({ seconds: 0, isLowerBound: true });
    });

    test('hasUnknownAction alone (no rows to read) is a lower bound too', () => {
        expect(queueTimeLeft({ totalQueueSeconds: 300, hasUnknownAction: true }, 100)).toEqual({
            seconds: 200,
            isLowerBound: true,
        });
    });

    test('an all-timed or empty queue is exact', () => {
        expect(queueTimeLeft({ totalQueueSeconds: 3600, actions: [timed(3600)] }, 600).isLowerBound).toBe(false);
        expect(queueTimeLeft({ totalQueueSeconds: 0, actions: [] }, 0)).toEqual({ seconds: 0, isLowerBound: false });
        expect(queueTimeLeft(null, 5)).toEqual({ seconds: 0, isLowerBound: false });
    });

    test('an endless row ends the walk: counting down to zero, not null', () => {
        const snap = { totalQueueSeconds: 600, actions: [timed(600), endless, untimed] };
        expect(remainingQueueSeconds(snap, 100)).toBe(500);
        expect(remainingQueueSeconds(snap, 9999)).toBe(0);
        expect(queueTimeLeft(snap, 100).isLowerBound).toBe(false);
    });

    test('an untimed row behind an endless one is irrelevant', () => {
        const snap = { totalQueueSeconds: 0, actions: [endless, untimed] };
        expect(remainingQueueSeconds(snap, 100)).toBe(0);
    });

    test('empty and malformed snapshots are zero', () => {
        expect(remainingQueueSeconds({ totalQueueSeconds: 0, actions: [] }, 10)).toBe(0);
        expect(remainingQueueSeconds(null, 10)).toBe(0);
        expect(remainingQueueSeconds({ totalQueueSeconds: 300 }, 100)).toBe(200);
    });
});

describe('the offline hour cap', () => {
    const HOUR = 3600;
    const base = { timestamp: 1_000_000, totalQueueSeconds: 30 * HOUR, actions: [timed(30 * HOUR)] };

    test('a queue longer than the cap counts down to the cap, then reads zero with the stop point', () => {
        const snap = { ...base, offlineHourCap: 20 };
        expect(queueTimeLeft(snap, HOUR, 0, true)).toEqual({
            seconds: 19 * HOUR,
            isLowerBound: false,
            offlineStopSeconds: 20 * HOUR,
        });
        expect(queueTimeLeft(snap, 25 * HOUR, 0, true).seconds).toBe(0);
        expect(projectedQueueEnd(snap, 0, true)).toEqual({ end: 1_000_000 + 20 * HOUR * 1000, offlineCap: true });
    });

    test("the cap counts from the later of the snapshot and this device's look", () => {
        const snap = { ...base, offlineHourCap: 20 };
        const seenAt = 1_000_000 + 1800 * 1000;
        expect(offlineCapEnd(snap, seenAt)).toBe(seenAt + 20 * HOUR * 1000);
        expect(queueTimeLeft(snap, HOUR, seenAt, true).offlineStopSeconds).toBe(20 * HOUR + 1800);
        expect(offlineCapEnd(snap, 5)).toBe(1_000_000 + 20 * HOUR * 1000);
    });

    test('a cap longer than the queue changes nothing', () => {
        const snap = { ...base, totalQueueSeconds: 5 * HOUR, actions: [timed(5 * HOUR)], offlineHourCap: 20 };
        expect(queueTimeLeft(snap, HOUR, 0, true)).toEqual({ seconds: 4 * HOUR, isLowerBound: false });
        expect(projectedQueueEnd(snap, 0, true)).toEqual({ end: 1_000_000 + 5 * HOUR * 1000, offlineCap: false });
    });

    test('no field: uncapped, exactly as before', () => {
        expect(queueTimeLeft(base, HOUR, 0, true)).toEqual({ seconds: 29 * HOUR, isLowerBound: false });
        expect(offlineCapEnd(base)).toBeNull();
        expect(projectedQueueEnd(base, 0, true)).toEqual({ end: 1_000_000 + 30 * HOUR * 1000, offlineCap: false });
    });

    test('an endless or untimed queue keeps its reading (the cap is not applied to it)', () => {
        const endlessTail = {
            ...base,
            offlineHourCap: 1,
            hasInfiniteAction: true,
            actions: [timed(30 * HOUR), endless],
        };
        expect(queueTimeLeft(endlessTail, HOUR, 0, true)).toEqual({ seconds: 29 * HOUR, isLowerBound: false });
        const untimedRow = { ...base, offlineHourCap: 1, actions: [untimed] };
        expect(queueTimeLeft(untimedRow, HOUR, 0, true)).toEqual({ seconds: 29 * HOUR, isLowerBound: true });
        expect(projectedQueueEnd({ ...base, hasUnknownAction: true, offlineHourCap: 1 }, 0, true)).toBeNull();
    });

    test('an untrusted cap (queue snapshots not syncing) is not applied at all', () => {
        const snap = { ...base, offlineHourCap: 20 };
        expect(queueTimeLeft(snap, HOUR)).toEqual({ seconds: 29 * HOUR, isLowerBound: false });
        expect(projectedQueueEnd(snap)).toEqual({ end: 1_000_000 + 30 * HOUR * 1000, offlineCap: false });
    });

    test('an empty reading ends at its own timestamp', () => {
        expect(projectedQueueEnd({ timestamp: 5, actions: [], offlineHourCap: 20 }, 0, true)).toEqual({
            end: 5,
            offlineCap: false,
        });
    });
});

describe('an enhancing row can run past its average', () => {
    /** An hour on average; `longestSeconds` null is an unlimited row nothing bounds */
    const enhancing = (longestSeconds) => ({ ...timed(3600), longestSeconds });
    const queue = (longestSeconds, extra = {}) => ({
        timestamp: 1_000_000,
        totalQueueSeconds: 5400,
        actions: [enhancing(longestSeconds), timed(1800)],
        ...extra,
    });

    test('past the estimate with no bound: the queue ends at three averages, and only probably', () => {
        // Three hours for the enhancing row, then the half hour behind it
        expect(projectedQueueEnd(queue(null)).end).toBe(1_000_000 + 12600 * 1000);
        expect(queueTimeLeft(queue(null), 5399)).toEqual({ seconds: 1, isLowerBound: false });
        expect(queueTimeLeft(queue(null), 5400)).toEqual({
            seconds: 0,
            isLowerBound: false,
            pastEstimate: true,
            longestLeft: Infinity,
        });
        expect(queueTimeLeft(queue(null), 12599).pastEstimate).toBe(true);
        expect(queueTimeLeft(queue(null), 9e6)).toEqual({ seconds: 0, isLowerBound: false, probablyFinished: true });
    });

    test('a longest run inside three averages ends it surely', () => {
        // Two hours at worst, then the half hour behind it
        expect(projectedQueueEnd(queue(7200)).end).toBe(1_000_000 + 9000 * 1000);
        expect(queueTimeLeft(queue(7200), 8000)).toMatchObject({ pastEstimate: true, longestLeft: 1000 });
        expect(queueTimeLeft(queue(7200), 9000)).toEqual({ seconds: 0, isLowerBound: false });
    });

    test('a longest run past three averages is surely done only when it has passed', () => {
        // Thirty hours asked for against a one hour average
        const long = queue(108_000);
        expect(projectedQueueEnd(long).end).toBe(1_000_000 + 12600 * 1000);
        // What is left runs to the longest end, not to the likely one the alert goes by
        expect(queueTimeLeft(long, 12599)).toMatchObject({ pastEstimate: true, longestLeft: 109_800 - 12599 });
        expect(queueTimeLeft(long, 12600)).toEqual({ seconds: 0, isLowerBound: false, probablyFinished: true });
        expect(queueTimeLeft(long, 109_800)).toEqual({ seconds: 0, isLowerBound: false });
    });

    test('two enhancing rows each get three of their own averages', () => {
        const two = { ...queue(null), totalQueueSeconds: 7200, actions: [enhancing(null), enhancing(null)] };
        expect(projectedQueueEnd(two).end).toBe(1_000_000 + 21600 * 1000);
    });

    test('the offline cap still ends it, and is not named before it is reached', () => {
        const capped = queue(null, { offlineHourCap: 2 });
        expect(projectedQueueEnd(capped, 0, true)).toEqual({ end: 1_000_000 + 7200 * 1000, offlineCap: true });
        expect(queueTimeLeft(capped, 600, 0, true)).toEqual({ seconds: 4800, isLowerBound: false });
        expect(queueTimeLeft(capped, 6000, 0, true)).toMatchObject({ pastEstimate: true, longestLeft: 1200 });
        // The cap bounds nothing where it may not be trusted
        expect(queueTimeLeft(capped, 6000).longestLeft).toBe(Infinity);
        expect(queueTimeLeft(capped, 7200, 0, true)).toEqual({
            seconds: 0,
            isLowerBound: false,
            offlineStopSeconds: 7200,
        });
    });

    test('a cap between the likely end and the longest run bounds the time left, and the last look moves it', () => {
        // Likely over at 3.5 hours; the cap at 5, or 6 when last looked at an hour in
        const capped = queue(null, { offlineHourCap: 5 });
        expect(projectedQueueEnd(capped, 0, true)).toEqual({ end: 1_000_000 + 12600 * 1000, offlineCap: false });
        expect(queueTimeLeft(capped, 6000, 0, true)).toMatchObject({ pastEstimate: true, longestLeft: 12000 });
        expect(queueTimeLeft(capped, 6000, 1_000_000 + 3_600_000, true).longestLeft).toBe(15600);
        expect(queueTimeLeft({ ...capped, actions: queue(7200).actions }, 6000, 0, true).longestLeft).toBe(3000);
    });

    test('a cap inside the estimate counts down to it as before', () => {
        expect(queueTimeLeft(queue(null, { offlineHourCap: 1 }), 600, 0, true)).toEqual({
            seconds: 3000,
            isLowerBound: false,
            offlineStopSeconds: 3600,
        });
    });

    test('an enhancing row behind an endless one changes nothing', () => {
        const snap = { timestamp: 0, totalQueueSeconds: 600, actions: [timed(600), endless, enhancing(null)] };
        expect(queueTimeLeft(snap, 700)).toEqual({ seconds: 0, isLowerBound: false });
    });
});
