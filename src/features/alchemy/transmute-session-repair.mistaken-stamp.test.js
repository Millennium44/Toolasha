/**
 * A build that did not check `trackerVersion` can stamp a correct session "unreliable" or lower its self-returns,
 * and a sync brings that copy here. The worst outcome is losing or altering a correct session.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({ default: {} }));

const { REPAIR_ID, ensureSessionsRepaired, repairTransmuteSessions, resetRepairState, withoutMistakenRepair } =
    await import('./transmute-session-repair.js');
const { mergeSessionCopies } = await import('./alchemy-session-store.js');

const MIRROR = '/items/mirror_of_protection';
const FRAGMENT = '/items/star_fragment';

/** As the tracker records it: 10 attempts, 6 successes, one of them 800 fragments */
const recorded = (extra = {}) => ({
    id: 'transmute_1000',
    startTime: 1000,
    lastActivityTime: 5000,
    trackerVersion: 6,
    inputItemHrid: MIRROR,
    bulkMultiplier: 1,
    totalAttempts: 10,
    totalSuccesses: 6,
    results: {
        [MIRROR]: { count: 5, totalValue: 0, priceEach: 0, isSelfReturn: true, unpriced: false },
        [FRAGMENT]: { count: 800, totalValue: 8000, priceEach: 10, isSelfReturn: false, unpriced: false },
    },
    ...extra,
});
const flagged = (session) => ({
    ...session,
    repair: { id: REPAIR_ID, at: 9000, outcome: 'unreliable', reason: 'other outputs already exceed' },
});
const lowered = (session, to = 2) => {
    const from = session.results[MIRROR].count;
    return {
        ...session,
        results: {
            ...session.results,
            [MIRROR]: { ...session.results[MIRROR], count: to, recordedCount: from, countBasis: 'derived' },
        },
        repair: { id: REPAIR_ID, at: 9000, outcome: 'repaired', basis: 'derived', itemHrid: MIRROR, from, to },
    };
};
const unversioned = () => {
    const { trackerVersion: _version, ...session } = recorded();
    return session;
};

beforeEach(() => resetRepairState());

describe('two copies of one session', () => {
    test.each([
        ['flagged', flagged],
        ['lowered', lowered],
        ['lowered to nothing', (session) => lowered(session, 0)],
    ])('a versioned session keeps its own counts over a %s copy, whichever side holds it', (_name, stamp) => {
        expect(mergeSessionCopies(recorded(), stamp(recorded()))).toEqual(recorded());
        expect(mergeSessionCopies(stamp(recorded()), recorded())).toEqual(recorded());
    });

    test('the copy without the stamp wins even when the stamped one cannot be put back', () => {
        const odd = lowered(recorded());
        odd.results[MIRROR].recordedCount = 7;
        expect(mergeSessionCopies(recorded(), odd)).toEqual(recorded());
        expect(mergeSessionCopies(odd, recorded())).toEqual(recorded());
    });

    test('a stamped copy that recorded more attempts is kept, with the stamp undone', () => {
        const further = lowered(recorded());
        further.totalAttempts = 14;
        further.totalSuccesses = 9;
        further.results[MIRROR].count += 3;
        for (const merged of [mergeSessionCopies(recorded(), further), mergeSessionCopies(further, recorded())]) {
            expect(merged.totalAttempts).toBe(14);
            expect(merged.repair).toBeUndefined();
            expect(merged.results).toEqual({
                ...recorded().results,
                [MIRROR]: { ...recorded().results[MIRROR], count: 8 },
            });
        }
    });

    test('an unversioned session still prefers the stamped copy, untouched', () => {
        for (const stamp of [flagged, lowered]) {
            const stamped = stamp(unversioned());
            expect(mergeSessionCopies(unversioned(), stamped)).toBe(stamped);
            expect(mergeSessionCopies(stamped, unversioned())).toBe(stamped);
        }
    });
});

describe('a stamped copy with no other to compare', () => {
    test('is read as it was recorded, and written back once', async () => {
        const save = vi.fn(async () => true);
        const sessions = [flagged(recorded()), lowered(recorded({ id: 'transmute_2000' }))];
        const read = await ensureSessionsRepaired('char', sessions, save);
        expect(read).toEqual([recorded(), recorded({ id: 'transmute_2000' })]);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledWith(read);
        // The next examination finds nothing to do
        expect(repairTransmuteSessions(read).changed).toBe(false);
    });

    test('is also read past when a pull brings it after the history was examined', async () => {
        const save = vi.fn(async () => true);
        await ensureSessionsRepaired('char', [recorded()], save);
        expect(await ensureSessionsRepaired('char', [flagged(recorded())], save)).toEqual([recorded()]);
        expect(save).not.toHaveBeenCalled();
    });

    test('an unversioned session keeps its stamp', async () => {
        const sessions = [flagged(unversioned()), lowered(unversioned())];
        expect(repairTransmuteSessions(sessions)).toMatchObject({ changed: false, undone: 0 });
        expect(withoutMistakenRepair(sessions[1])).toBe(sessions[1]);
    });

    test.each([
        ['a hand edit since', (session) => (session.editedAt = 9500)],
        ['a count summed from several parts', (session) => (session.results[MIRROR].recordedCount = 9)],
        ['a count below the repaired one', (session) => (session.results[MIRROR].count = 1)],
        ['the output gone', (session) => delete session.results[MIRROR]],
        ['a lowered part under an unreliable stamp', (session) => (session.repair.outcome = 'unreliable')],
    ])('is left whole, stamp and all, with %s', (_name, change) => {
        const session = lowered(recorded());
        change(session);
        const before = structuredClone(session);
        expect(withoutMistakenRepair(session)).toBe(session);
        expect(session).toEqual(before);
    });
});
