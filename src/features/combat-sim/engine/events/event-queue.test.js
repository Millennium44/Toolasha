// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
/**
 * Tests for EventQueue heap removal correctness
 */

import { describe, test, expect } from 'vitest';

import EventQueue from './event-queue.js';

function makeEvent(time, type, source = null, target = null) {
    return { time, type, source, target };
}

function drainTimes(queue) {
    const times = [];
    let event;
    while ((event = queue.getNextEvent()) !== undefined) {
        times.push(event.time);
    }
    return times;
}

describe('EventQueue clear* methods', () => {
    test('clearEventsOfType removes all matches even when heap sifts displace events into scanned slots', () => {
        // Push order crafts heap layout [1, 50X, 2, 60X, 51, 3]: removing 60X at index 3 moves the
        // tail element (3) into its slot, and _siftUp swaps it with parent 50X, which lands in the
        // already-visited slot 3 — a backward index scan would skip it and leave 50X in the queue.
        const queue = new EventQueue();
        queue.addEvent(makeEvent(1, 'keep'));
        queue.addEvent(makeEvent(50, 'X'));
        queue.addEvent(makeEvent(2, 'keep'));
        queue.addEvent(makeEvent(60, 'X'));
        queue.addEvent(makeEvent(51, 'keep'));
        queue.addEvent(makeEvent(3, 'keep'));

        queue.clearEventsOfType('X');

        expect(queue.containsEventOfType('X')).toBe(false);
        expect(drainTimes(queue)).toEqual([1, 2, 3, 51]);
    });

    test('clearEventsForUnit removes all events where the unit is source or target', () => {
        const queue = new EventQueue();
        const unitA = { name: 'a' };
        const unitB = { name: 'b' };
        queue.addEvent(makeEvent(1, 'attack', unitA, unitB));
        queue.addEvent(makeEvent(40, 'attack', unitB, unitA));
        queue.addEvent(makeEvent(2, 'tick', unitB, null));
        queue.addEvent(makeEvent(50, 'attack', unitA, null));
        queue.addEvent(makeEvent(41, 'tick', null, unitA));
        queue.addEvent(makeEvent(3, 'tick', null, null));

        queue.clearEventsForUnit(unitA);

        expect(queue.getMatching((e) => e.source === unitA || e.target === unitA)).toBeNull();
        expect(drainTimes(queue)).toEqual([2, 3]);
    });

    test('clearByTypeAndSource reports whether anything was cleared and leaves other events intact', () => {
        const queue = new EventQueue();
        const unit = { name: 'u' };
        queue.addEvent(makeEvent(5, 'attack', unit));
        queue.addEvent(makeEvent(6, 'tick', unit));

        expect(queue.clearByTypeAndSource('attack', unit)).toBe(true);
        expect(queue.clearByTypeAndSource('attack', unit)).toBe(false);
        expect(drainTimes(queue)).toEqual([6]);
    });
});

describe('EventQueue ordering', () => {
    test('preserves insertion order for events with the same timestamp', () => {
        const queue = new EventQueue();
        const events = ['first', 'second', 'third', 'fourth', 'fifth'].map((type) => makeEvent(10, type));

        for (const event of events) {
            queue.addEvent(event);
        }

        expect(events.map(() => queue.getNextEvent().type)).toEqual(['first', 'second', 'third', 'fourth', 'fifth']);
    });

    test('keeps stable equal-time ordering after an earlier event is removed', () => {
        const queue = new EventQueue();
        const earlier = makeEvent(5, 'earlier');
        const simultaneous = ['first', 'second', 'third', 'fourth'].map((type) => makeEvent(10, type));

        queue.addEvent(simultaneous[0]);
        queue.addEvent(earlier);
        for (const event of simultaneous.slice(1)) {
            queue.addEvent(event);
        }

        queue.clearEventsOfType('earlier');

        expect(simultaneous.map(() => queue.getNextEvent().type)).toEqual(['first', 'second', 'third', 'fourth']);
    });
});

describe('EventQueue type + source lookups', () => {
    const TYPES = ['attack', 'cast', 'check'];

    test('answer as a scan of the queue would, through random adds, pops and clears', () => {
        let state = 7;
        const roll = (n) => {
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return Math.floor((state / 2 ** 32) * n);
        };
        const units = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
        const queue = new EventQueue();
        const scan = (type, unit) =>
            queue.minHeap.data.find((event) => event.type === type && event.source === unit) ?? null;
        for (let step = 0; step < 4000; step++) {
            const type = TYPES[roll(3)];
            const unit = units[roll(3)];
            const action = roll(20);
            if (action < 11) queue.addEvent(makeEvent(roll(50), type, roll(6) ? unit : null, units[roll(3)]));
            else if (action < 16) queue.getNextEvent();
            else if (action === 16) {
                const queued = scan(type, unit) !== null;
                expect(queue.clearByTypeAndSource(type, unit)).toBe(queued);
                expect(scan(type, unit)).toBeNull();
            } else if (action === 17) queue.clearEventsOfType(type);
            else if (action === 18) queue.clearMatching((event) => event.time > 45);
            else if (roll(10) === 0) queue.clear();
            else queue.clearEventsForUnit(unit);
            for (const t of TYPES) for (const u of units) expect(queue.getByTypeAndSource(t, u)).toBe(scan(t, u));
        }
    });

    test('lets go of a unit once its events are cleared', () => {
        const queue = new EventQueue();
        const dead = { name: 'dead' };
        queue.addEvent(makeEvent(1, 'attack', dead));
        queue.addEvent(makeEvent(2, 'cast', dead));
        queue.clearEventsForUnit(dead);
        expect([...queue.minHeap.bySource.values()].every((sources) => !sources.has(dead))).toBe(true);
        queue.addEvent(makeEvent(3, 'attack', dead));
        expect(queue.getByTypeAndSource('attack', dead)?.time).toBe(3);
    });
});
