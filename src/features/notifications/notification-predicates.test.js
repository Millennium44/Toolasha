/**
 * Tests for the "has something actually happened" half of each notification.
 *
 * These are the rules that decide whether the player is interrupted, so the
 * cases worth pinning down are the ones that would produce a *wrong*
 * interruption: a count that went down because you collected it, a supply that
 * has been low for hours and is not news any more, a queue that never ends.
 */

import { describe, test, expect } from 'vitest';
import {
    listingsNewlyFinished,
    thresholdCrossing,
    isQueueExhausted,
    newlyIdleCharacters,
    labyrinthRunState,
    newDeaths,
    listingBeaten,
    goalAffordable,
    priceTargetReached,
} from './notification-predicates.js';
import { queueTimeLeft } from '../queue-monitor/queue-projection.js';

describe('labyrinthRunState', () => {
    test('the server’s own flag is believed either way', () => {
        expect(labyrinthRunState({ isActive: true })).toBe('active');
        expect(labyrinthRunState({ isActive: false })).toBe('ended');
    });

    test('the flag wins over the grid, so an ended run with a stale grid still reads ended', () => {
        expect(labyrinthRunState({ isActive: false, roomData: [[{}]], pathData: '[{"x":0,"y":0}]' })).toBe('ended');
    });

    test('without the flag, a grid or a queued path is what says a run is going', () => {
        expect(labyrinthRunState({ roomData: [[{}]] })).toBe('active');
        expect(labyrinthRunState({ pathData: '[{"x":0,"y":0}]' })).toBe('active');
        expect(labyrinthRunState({ roomData: '[[{}]]' })).toBe('active');
        expect(labyrinthRunState({ pathData: [{ x: 0, y: 0 }] })).toBe('active');
    });

    test('a payload that describes neither is unknown, never ended', () => {
        expect(labyrinthRunState({ currentFloor: 4 })).toBe('unknown');
        expect(labyrinthRunState({ roomData: [], pathData: '[]' })).toBe('unknown');
        expect(labyrinthRunState(null)).toBe('unknown');
        expect(labyrinthRunState(undefined)).toBe('unknown');
        expect(labyrinthRunState('nope')).toBe('unknown');
    });
});

describe('newDeaths', () => {
    test('a rise is the number of new deaths', () => {
        expect(newDeaths(0, 1)).toBe(1);
        expect(newDeaths(2, 5)).toBe(3);
    });

    test('the same count is nothing new', () => {
        expect(newDeaths(3, 3)).toBe(0);
    });

    test('a new session takes the count down, which is not a resurrection', () => {
        expect(newDeaths(7, 0)).toBe(0);
    });

    test('the first sighting is a baseline, not a death', () => {
        expect(newDeaths(null, 4)).toBe(0);
        expect(newDeaths(undefined, 4)).toBe(0);
    });

    test('an unreadable count on either side reports nothing', () => {
        expect(newDeaths(1, 'two')).toBe(0);
        expect(newDeaths('one', 2)).toBe(0);
        expect(newDeaths(1, undefined)).toBe(0);
    });
});

describe('listingsNewlyFinished', () => {
    test('a rise is news', () => {
        expect(listingsNewlyFinished(1, 2)).toBe(true);
        expect(listingsNewlyFinished(0, 1)).toBe(true);
    });

    test('the same count is not', () => {
        expect(listingsNewlyFinished(2, 2)).toBe(false);
    });

    test('collecting takes the count down and says nothing', () => {
        expect(listingsNewlyFinished(3, 0)).toBe(false);
    });

    test('the first observation of a session is never a change', () => {
        // Otherwise every page refresh announces a backlog that was already there
        expect(listingsNewlyFinished(null, 4)).toBe(false);
        expect(listingsNewlyFinished(undefined, 4)).toBe(false);
    });
});

describe('thresholdCrossing', () => {
    const threshold = 24 * 3600;

    test('fires on the way down, once', () => {
        const first = thresholdCrossing({ armed: true, secondsLeft: 3600, thresholdSeconds: threshold });
        expect(first).toEqual({ fire: true, armed: false });

        const second = thresholdCrossing({ armed: first.armed, secondsLeft: 1800, thresholdSeconds: threshold });
        expect(second.fire).toBe(false);
    });

    test('a healthy supply is silent and stays armed', () => {
        expect(thresholdCrossing({ armed: true, secondsLeft: 48 * 3600, thresholdSeconds: threshold })).toEqual({
            fire: false,
            armed: true,
        });
    });

    test('restocking above the threshold re-arms it', () => {
        const low = thresholdCrossing({ armed: true, secondsLeft: 60, thresholdSeconds: threshold });
        expect(low.fire).toBe(true);

        const restocked = thresholdCrossing({
            armed: low.armed,
            secondsLeft: 96 * 3600,
            thresholdSeconds: threshold,
        });
        expect(restocked.armed).toBe(true);

        // ...and the next time it runs down it is news again
        expect(thresholdCrossing({ armed: restocked.armed, secondsLeft: 60, thresholdSeconds: threshold })).toEqual({
            fire: true,
            armed: false,
        });
    });

    test('a missing reading changes nothing either way', () => {
        expect(thresholdCrossing({ armed: true, secondsLeft: Infinity, thresholdSeconds: threshold })).toEqual({
            fire: false,
            armed: true,
        });
        expect(thresholdCrossing({ armed: false, secondsLeft: NaN, thresholdSeconds: threshold })).toEqual({
            fire: false,
            armed: false,
        });
    });

    test('no threshold configured means no crossing', () => {
        expect(thresholdCrossing({ armed: true, secondsLeft: 1, thresholdSeconds: 0 }).fire).toBe(false);
    });
});

describe('isQueueExhausted', () => {
    const now = 1_000_000_000;
    const snapshot = (overrides) => ({
        characterId: 'alt',
        characterName: 'Alt',
        timestamp: now - 3600_000,
        actions: [{ actionName: 'Chopping' }],
        totalQueueSeconds: 1800,
        hasInfiniteAction: false,
        ...overrides,
    });

    test('projects from the snapshot: an hour has passed on half an hour of work', () => {
        expect(isQueueExhausted(snapshot(), now)).toBe(true);
    });

    test('still working when less time has passed than was queued', () => {
        expect(isQueueExhausted(snapshot({ totalQueueSeconds: 7200 }), now)).toBe(false);
    });

    test('an unbounded action never runs out', () => {
        expect(isQueueExhausted(snapshot({ hasInfiniteAction: true, totalQueueSeconds: 0 }), now)).toBe(false);
    });

    test('untimed counted work (a counted fight) means the elapsed total proves nothing', () => {
        expect(isQueueExhausted(snapshot({ hasUnknownAction: true }), now)).toBe(false);
    });

    test('a snapshot with nothing queued was already idle', () => {
        expect(isQueueExhausted(snapshot({ actions: [], totalQueueSeconds: 0 }), now)).toBe(true);
    });

    test('nothing to project from', () => {
        expect(isQueueExhausted(null, now)).toBe(false);
        expect(isQueueExhausted(snapshot({ timestamp: 0 }), now)).toBe(false);
    });
});

describe('listingBeaten', () => {
    const maxAge = 15 * 60 * 1000;
    const fresh = 2 * 60 * 1000;
    const sell = (overrides) => ({
        armed: true,
        isSell: true,
        listingPrice: 280000,
        bestPrice: 274000,
        priceAgeMs: fresh,
        maxPriceAgeMs: maxAge,
        ...overrides,
    });

    test('a sell listing above the best ask is undercut, once', () => {
        const first = listingBeaten(sell());
        expect(first).toEqual({ fire: true, armed: false });

        const second = listingBeaten(sell({ armed: first.armed }));
        expect(second.fire).toBe(false);
    });

    test('holding the best ask is not being undercut, tied or outright', () => {
        expect(listingBeaten(sell({ bestPrice: 280000 }))).toEqual({ fire: false, armed: true });
        expect(listingBeaten(sell({ bestPrice: 290000 }))).toEqual({ fire: false, armed: true });
    });

    test('a buy order below the best bid is outbid; holding the best bid is not', () => {
        expect(listingBeaten(sell({ isSell: false, bestPrice: 300000 })).fire).toBe(true);
        expect(listingBeaten(sell({ isSell: false, bestPrice: 280000 })).fire).toBe(false);
        expect(listingBeaten(sell({ isSell: false, bestPrice: 250000 })).fire).toBe(false);
    });

    test('becoming competitive again re-arms it, so the next undercut is news again', () => {
        const undercut = listingBeaten(sell());
        const resolved = listingBeaten(sell({ armed: undercut.armed, bestPrice: 285000 }));
        expect(resolved).toEqual({ fire: false, armed: true });

        expect(listingBeaten(sell({ armed: resolved.armed }))).toEqual({ fire: true, armed: false });
    });

    test('no cached price is unknown, not undercut, and leaves the state alone', () => {
        expect(listingBeaten(sell({ bestPrice: null }))).toEqual({ fire: false, armed: true });
        expect(listingBeaten(sell({ armed: false, bestPrice: null }))).toEqual({ fire: false, armed: false });
    });

    test('a figure older than the cache validity window proves nothing either way', () => {
        expect(listingBeaten(sell({ priceAgeMs: maxAge + 1 }))).toEqual({ fire: false, armed: true });
        expect(listingBeaten(sell({ armed: false, bestPrice: 285000, priceAgeMs: maxAge + 1 }))).toEqual({
            fire: false,
            armed: false,
        });
    });

    test('an undatable figure is no figure at all', () => {
        expect(listingBeaten(sell({ priceAgeMs: null })).fire).toBe(false);
        expect(listingBeaten(sell({ priceAgeMs: NaN })).fire).toBe(false);
        expect(listingBeaten(sell({ maxPriceAgeMs: 0 })).fire).toBe(false);
    });
});

describe('newlyIdleCharacters', () => {
    const now = 1_000_000_000;
    const queued = [{ actionName: 'Chopping' }];
    const done = {
        characterId: 'a',
        characterName: 'Alt',
        timestamp: now - 7200_000,
        totalQueueSeconds: 60,
        actions: queued,
    };
    const busy = {
        characterId: 'b',
        characterName: 'Bee',
        timestamp: now - 60_000,
        totalQueueSeconds: 99999,
        actions: queued,
    };

    test('reports only the ones that have run out', () => {
        expect(newlyIdleCharacters([done, busy], now, new Map()).map((c) => c.characterId)).toEqual(['a']);
    });

    test('an already-announced character stays quiet', () => {
        const announced = new Map([['a', done.timestamp + 60_000]]);
        expect(newlyIdleCharacters([done, busy], now, announced)).toEqual([]);
    });

    test('an empty reading re-dated to the old projected end is the same idle spell', () => {
        // Opening the idle character in another tab writes an empty reading dated when the queue ran out
        const [spell] = newlyIdleCharacters([done], now, new Map());
        const redated = { ...done, timestamp: done.timestamp + 60_000, actions: [], totalQueueSeconds: 0 };
        expect(newlyIdleCharacters([redated], now, new Map([['a', spell.idleSince]]))).toEqual([]);
    });

    test('a fresh snapshot for the same character can be announced again', () => {
        // A queue that ran out at a different moment is a new idle spell
        const announced = new Map([['a', done.timestamp + 60_000 - 1]]);
        expect(newlyIdleCharacters([done], now, announced).map((c) => c.characterId)).toEqual(['a']);
    });

    test('a nameless character still gets said out loud', () => {
        const [reported] = newlyIdleCharacters([{ ...done, characterName: '' }], now, new Map());
        expect(reported.characterName).toBe('A character');
    });
    describe('the offline hour cap', () => {
        const HOUR = 3600_000;
        // Left 21 hours ago with 30 hours of work queued
        const left = now - 21 * HOUR;
        const long = {
            characterId: 'c',
            characterName: 'Cap',
            timestamp: left,
            totalQueueSeconds: 30 * 3600,
            actions: queued,
        };

        test('a queue longer than the cap stops at the cap, dated at timestamp + cap', () => {
            const [spell] = newlyIdleCharacters([{ ...long, offlineHourCap: 20 }], now, new Map(), null, true);
            expect(spell).toMatchObject({ characterId: 'c', idleSince: left + 20 * HOUR, offlineCap: true });
            expect(isQueueExhausted({ ...long, offlineHourCap: 20 }, left + 20 * HOUR - 1, 0, true)).toBe(false);
            expect(isQueueExhausted({ ...long, offlineHourCap: 20 }, left + 20 * HOUR, 0, true)).toBe(true);
        });

        test("the cap counts from this device's later look at the unchanged queue, never earlier", () => {
            // This device saw the unchanged queue 90 minutes after the stored reading
            const seenAt = left + 90 * 60_000;
            const capped = { ...long, offlineHourCap: 20 };
            expect(newlyIdleCharacters([capped], now, new Map(), () => seenAt, true)).toEqual([]);
            const later = now + HOUR;
            const [spell] = newlyIdleCharacters([capped], later, new Map(), () => seenAt, true);
            expect(spell.idleSince).toBe(seenAt + 20 * HOUR);
            // A look older than the snapshot changes nothing
            const [same] = newlyIdleCharacters([capped], now, new Map(), () => left - HOUR, true);
            expect(same.idleSince).toBe(left + 20 * HOUR);
        });

        test('a cap longer than the queue leaves the claim key exactly as before', () => {
            const short = { ...done, offlineHourCap: 20 };
            const [withCap] = newlyIdleCharacters([short], now, new Map(), () => now, true);
            const [without] = newlyIdleCharacters([done], now, new Map(), null, true);
            expect(withCap.idleSince).toBe(done.timestamp + 60_000);
            expect(withCap.idleSince).toBe(without.idleSince);
            expect(withCap.offlineCap).toBe(false);
        });

        test("no field (an older build's record) projects uncapped, as before", () => {
            expect(newlyIdleCharacters([long], now, new Map(), null, true)).toEqual([]);
            expect(isQueueExhausted(long, left + 30 * HOUR - 1, 0, true)).toBe(false);
            const [spell] = newlyIdleCharacters([long], left + 30 * HOUR, new Map(), null, true);
            expect(spell.idleSince).toBe(left + 30 * HOUR);
        });

        test('without queue snapshot sync the cap is not applied: a character played on another device', () => {
            // Device 1 left it 21h ago with 30h queued; device 2 plays it online, and nothing syncs back
            const capped = { ...long, offlineHourCap: 20 };
            expect(newlyIdleCharacters([capped], now, new Map(), () => left)).toEqual([]);
            expect(isQueueExhausted(capped, now, left)).toBe(false);
        });

        test('a zero, negative or junk cap is no cap', () => {
            for (const offlineHourCap of [0, -5, 'x', null]) {
                expect(newlyIdleCharacters([{ ...long, offlineHourCap }], now, new Map(), null, true)).toEqual([]);
            }
        });

        test('an endless or untimed queue is still never announced, cap or not', () => {
            const endless = { ...long, offlineHourCap: 1, hasInfiniteAction: true };
            const untimed = { ...long, offlineHourCap: 1, hasUnknownAction: true };
            expect(newlyIdleCharacters([endless, untimed], now, new Map(), null, true)).toEqual([]);
        });

        test('the capped spell is announced once: the same reading again stays quiet', () => {
            const capped = { ...long, offlineHourCap: 20 };
            const [spell] = newlyIdleCharacters([capped], now, new Map(), null, true);
            const announced = new Map([['c', spell.idleSince]]);
            expect(newlyIdleCharacters([capped], now + 5 * HOUR, announced, null, true)).toEqual([]);
        });
    });
});

describe('goalAffordable', () => {
    const goal = (overrides) => ({ armed: true, affordable: false, costKnown: true, ...overrides });

    test('says nothing while the goal is still out of reach', () => {
        expect(goalAffordable(goal())).toEqual({ fire: false, armed: true });
    });

    test('fires the first time it comes into reach', () => {
        expect(goalAffordable(goal({ affordable: true }))).toEqual({ fire: true, armed: false });
    });

    test('stays quiet while it remains affordable', () => {
        expect(goalAffordable(goal({ affordable: true, armed: false }))).toEqual({ fire: false, armed: false });
    });

    test('spending back below the cost re-arms it', () => {
        expect(goalAffordable(goal({ armed: false }))).toEqual({ fire: false, armed: true });
    });

    test('an uncosted goal leaves the state exactly as it was', () => {
        // `savingsProgress(null, coins)` reports affordable false, which must
        // not be read as "still saving" — an unpriced target is unknown
        expect(goalAffordable(goal({ costKnown: false, armed: false }))).toEqual({ fire: false, armed: false });
        expect(goalAffordable(goal({ costKnown: false, armed: true }))).toEqual({ fire: false, armed: true });
    });
});

describe('priceTargetReached', () => {
    const seen = (over = {}) => ({ armed: true, met: true, priceAgeMs: 60_000, maxPriceAgeMs: 900_000, ...over });

    test('fires on the first fresh sighting that reaches the target', () => {
        expect(priceTargetReached(seen())).toEqual({ fire: true, armed: false });
    });

    test('and not again while it stays reached', () => {
        expect(priceTargetReached(seen({ armed: false }))).toEqual({ fire: false, armed: false });
    });

    test('the price back on the wrong side re-arms it', () => {
        expect(priceTargetReached(seen({ met: false, armed: false }))).toEqual({ fire: false, armed: true });
    });

    test('an unquoted side leaves the bit exactly as it was', () => {
        // Unknown is not unreached: re-arming on an empty book would announce
        // the same crossing twice on the next quote that landed
        expect(priceTargetReached(seen({ met: null, armed: false }))).toEqual({ fire: false, armed: false });
        expect(priceTargetReached(seen({ met: undefined, armed: true }))).toEqual({ fire: false, armed: true });
    });

    test('a stale sighting proves nothing in either direction', () => {
        expect(priceTargetReached(seen({ priceAgeMs: 900_001 }))).toEqual({ fire: false, armed: true });
        expect(priceTargetReached(seen({ met: false, priceAgeMs: 900_001, armed: false }))).toEqual({
            fire: false,
            armed: false,
        });
    });

    test('an undated sighting is no evidence at all', () => {
        expect(priceTargetReached(seen({ priceAgeMs: null }))).toEqual({ fire: false, armed: true });
        expect(priceTargetReached(seen({ maxPriceAgeMs: 0 }))).toEqual({ fire: false, armed: true });
    });
});

describe('an alt whose enhancing run is past its estimate', () => {
    const alt = (longestSeconds) => ({
        characterId: '7',
        characterName: 'Alt',
        timestamp: 1000,
        totalQueueSeconds: 600,
        actions: [{ estimatedSeconds: 600, isInfinite: false, longestSeconds }],
    });

    test('is announced at three averages or its longest run, whichever is first', () => {
        expect(newlyIdleCharacters([alt(null)], 1000 + 1_799_000, new Map())).toEqual([]);
        expect(newlyIdleCharacters([alt(null)], 1000 + 1_800_000, new Map())[0].idleSince).toBe(1000 + 1_800_000);
        expect(newlyIdleCharacters([alt(1200)], 1000 + 700_000, new Map())).toEqual([]);
        expect(newlyIdleCharacters([alt(1200)], 1000 + 1_200_000, new Map())).toHaveLength(1);
        expect(newlyIdleCharacters([alt(108_000)], 1000 + 1_800_000, new Map())).toHaveLength(1);
    });

    test('fires the moment the page stops saying past estimate, with or without an offline cap', () => {
        for (const longest of [null, 1200, 108_000]) {
            for (const offlineHourCap of [undefined, 0.3, 0.6]) {
                const snapshot = { ...alt(longest), offlineHourCap };
                for (let seconds = 600; seconds <= 3000; seconds += 60) {
                    const page = queueTimeLeft(snapshot, seconds, 0, true);
                    const fired = isQueueExhausted(snapshot, 1000 + seconds * 1000, 0, true);
                    expect(fired).toBe(!page.pastEstimate);
                    if (page.pastEstimate) expect(page.longestLeft).toBeGreaterThan(0);
                }
            }
        }
    });
});
