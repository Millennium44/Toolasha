/**
 * A build that did not check `trackerVersion` can stamp a correct session "unreliable" or lower its self-returns,
 * and a sync brings that copy here. The worst outcome is losing or altering a correct session.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({ default: {} }));

const { REPAIR_ID, ensureSessionsRepaired, repairTransmuteSessions, resetRepairState, withoutMistakenRepair } =
    await import('./transmute-session-repair.js');
const { planAlchemyImportMerge } = await import('./alchemy-session-import.js');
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

    test('a lowered copy that recorded more attempts is kept as it is, still marked', () => {
        const further = lowered(recorded());
        further.totalAttempts = 14;
        further.totalSuccesses = 9;
        further.results[MIRROR].count += 3;
        for (const merged of [mergeSessionCopies(recorded(), further), mergeSessionCopies(further, recorded())]) {
            expect(merged).toBe(further);
            expect(merged.repair.outcome).toBe('repaired');
        }
    });

    test('a flagged copy that recorded more attempts is kept, with the mark taken off', () => {
        const further = recorded({ totalAttempts: 14 });
        expect(mergeSessionCopies(recorded(), flagged(further))).toEqual(further);
        expect(mergeSessionCopies(flagged(further), recorded())).toEqual(further);
    });

    test('an unversioned session still prefers the stamped copy, untouched', () => {
        for (const stamp of [flagged, lowered]) {
            const stamped = stamp(unversioned());
            expect(mergeSessionCopies(unversioned(), stamped)).toBe(stamped);
            expect(mergeSessionCopies(stamped, unversioned())).toBe(stamped);
        }
    });
});

describe('importing a backup an older build wrote', () => {
    const costs = { input: { cost: 500, units: 5, mode: 'ask' } };

    test.each([
        ['flagged', flagged],
        ['lowered', lowered],
    ])('a %s copy leaves the clean stored one alone, costs and all', (_name, stamp) => {
        const stored = [recorded({ costs })];
        const plan = planAlchemyImportMerge(stored, [stamp(recorded({ costs }))], 20_000);
        expect(plan.merged[0]).toBe(stored[0]);
        expect(plan.merged[0]).toEqual(recorded({ costs }));
    });

    test('a session corrected by hand before the older build lowered it is also left alone', () => {
        const stored = [recorded({ editedAt: 8000 })];
        const plan = planAlchemyImportMerge(stored, [lowered(recorded({ editedAt: 8000 }))], 20_000);
        expect(plan.merged[0]).toBe(stored[0]);
    });

    test('one storage does not hold is added as it was recorded', () => {
        expect(planAlchemyImportMerge([], [lowered(recorded())]).merged).toEqual([recorded()]);
    });

    test('a count corrected by hand in the file is never added to, on import or on any later read', async () => {
        // 5 lowered to 2 by the older build, put back by hand, the stamp left in the file
        for (const count of [5, 8]) {
            const corrected = lowered(recorded());
            corrected.results[MIRROR].count = count;
            const { merged } = planAlchemyImportMerge([], [corrected]);
            expect(merged).toEqual([corrected]);
            resetRepairState();
            expect(await ensureSessionsRepaired('char', merged, async () => true)).toEqual([corrected]);
            expect(await ensureSessionsRepaired('char', merged, async () => true)).toEqual([corrected]);
        }
    });

    test('a correction made in the file still replaces the stored copy', () => {
        const corrected = { ...recorded(), totalSuccesses: 7 };
        const plan = planAlchemyImportMerge([recorded()], [flagged(corrected)], 20_000);
        expect(plan.merged).toEqual([{ ...corrected, editedAt: 20_000 }]);
    });

    test('an unversioned stamped session is imported as the file has it', () => {
        const file = lowered(unversioned());
        expect(planAlchemyImportMerge([], [file]).merged).toEqual([file]);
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
        ['a count above the repaired one', (session) => (session.results[MIRROR].count = 4)],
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
