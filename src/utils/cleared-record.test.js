import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const storageMock = vi.hoisted(() => ({
    stored: new Map(),
    tryGet: null,
    set: null,
    update: null,
}));
storageMock.tryGet = vi.fn(async (key) =>
    storageMock.stored.has(key) ? { found: true, value: storageMock.stored.get(key) } : { found: false, value: null }
);
storageMock.set = vi.fn(async (key, value) => {
    storageMock.stored.set(key, structuredClone(value));
    return true;
});
const realUpdate = async (key, mutate) => {
    const found = storageMock.stored.has(key);
    const value = mutate(found ? structuredClone(storageMock.stored.get(key)) : undefined, found);
    storageMock.stored.set(key, structuredClone(value));
    return { written: true, value };
};
storageMock.update = vi.fn(realUpdate);
vi.mock('../core/storage.js', () => ({ default: storageMock }));

import {
    loadClearClamps,
    CLEAR_CLAMP_KEY,
    CLEAR_FOLD_LIMIT,
    clearRecord,
    clearedAtOf,
    clearedRecord,
    clearStamp,
    entriesOf,
    entryStamp,
    mergeClearable,
    resetClearClamps,
    resetOwnClear,
} from './cleared-record.js';
import { resetServerClock, learnServerClock } from '../core/server-clock.js';

/** The union these records already had: everything from both sides, by id */
const union = (base, fresh) => {
    const byId = new Map();
    for (const entry of [...base, ...fresh]) byId.set(entry.id, entry);
    return [...byId.values()].sort((a, b) => a.at - b.at);
};
// The module reads the clamps at import, before this file's storage mock is filled in: start each test read
beforeEach(() => resetClearClamps());

const fold = mergeClearable(union, (entry) => entry?.at, { label: 'test' });
const at = (id, moment) => ({ id, at: moment });

describe('reading either shape', () => {
    test('a bare array is what these records held before, and reads as uncleared', () => {
        expect(entriesOf([at('a', 1)])).toEqual([at('a', 1)]);
        expect(clearedAtOf([at('a', 1)])).toBe(0);
    });

    test('anything unreadable is an empty, uncleared record', () => {
        expect(entriesOf(null)).toEqual([]);
        expect(entriesOf({ entries: 'nope' })).toEqual([]);
        expect(clearedAtOf({ clearedAt: 'soon' })).toBe(0);
    });

    test('clearedRecord normalises what it is handed', () => {
        expect(clearedRecord()).toEqual({ clearedAt: 0, entries: [] });
        expect(clearedRecord(null, '5')).toEqual({ clearedAt: 5, entries: [] });
    });
});

describe('a clear survives the fold', () => {
    test('the emptied record wins the round trip a fuller peer would otherwise win', () => {
        // Only the pulling device merges, so a clear that loses on the peer
        // loses everywhere: it comes back to the device that made it next pull
        const full = [at('a', 100), at('b', 200)];
        const cleared = clearedRecord([], 300);

        const peerPulled = fold(full, cleared);
        expect(peerPulled).toEqual({ clearedAt: 300, entries: [] });
        expect(fold(cleared, peerPulled)).toEqual({ clearedAt: 300, entries: [] });
    });

    test('entries the peer recorded after the clear survive it', () => {
        // The ordering hazard, and the reason the epoch is not a boolean
        const cleared = clearedRecord([], 300);
        const peer = clearedRecord([at('a', 100), at('c', 400)], 300);

        expect(fold(cleared, peer).entries).toEqual([at('c', 400)]);
    });

    test('an unstamped copy loses to a stamped clear', () => {
        expect(fold([at('a', 100)], clearedRecord([], 300)).entries).toEqual([]);
    });

    test('a record no clear has touched folds exactly as it did', () => {
        expect(fold([at('a', 100)], [at('b', 200)])).toEqual({
            clearedAt: 0,
            entries: [at('a', 100), at('b', 200)],
        });
    });

    test('the newer of two clears is the one that stands', () => {
        const merged = fold(clearedRecord([at('a', 150)], 100), clearedRecord([], 300));
        expect(merged).toEqual({ clearedAt: 300, entries: [] });
    });
});

describe('the mass-delete refusal', () => {
    const many = (count, from = 100) => Array.from({ length: count }, (_, i) => at(`e-${i}`, from + i));

    test('fires on a clear from elsewhere that would empty a long-lived record', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const local = many(CLEAR_FOLD_LIMIT + 1);

        const merged = fold(local, clearedRecord([], 10_000));

        expect(merged.entries).toHaveLength(CLEAR_FOLD_LIMIT + 1);
        // Held back whole: the epoch is not carried either, so the next fold
        // does not quietly finish what this one refused
        expect(merged.clearedAt).toBe(0);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    test('never stands in the way of a clear this device already holds', () => {
        const theirs = many(CLEAR_FOLD_LIMIT + 1);
        expect(fold(clearedRecord([], 10_000), theirs).entries).toEqual([]);
    });

    test('the limit itself still applies', () => {
        expect(fold(many(CLEAR_FOLD_LIMIT), clearedRecord([], 10_000)).entries).toEqual([]);
    });

    test('a held-back fold still applies the clear this device does hold', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // Ours is an older clear of our own; theirs is a newer one we refuse.
        // Our own still applies to what it covers.
        const local = clearedRecord(many(CLEAR_FOLD_LIMIT + 1, 100), 50);
        const merged = fold(local, clearedRecord([at('ancient', 10)], 10_000));

        expect(merged.clearedAt).toBe(50);
        expect(merged.entries.some((entry) => entry.id === 'ancient')).toBe(false);
        warn.mockRestore();
    });
});

describe('a clear on a device whose clock runs fast (server clock)', () => {
    const NOW = Date.parse('2026-12-14T12:00:00.000Z');
    const HOUR = 3_600_000;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(NOW));
        resetServerClock();
        resetClearClamps();
        storageMock.stored.clear();
    });

    afterEach(() => {
        resetServerClock();
        resetClearClamps();
        vi.useRealTimers();
    });

    test('a Clear is stamped with the server time, not the fast local clock', async () => {
        // This device runs an hour fast: the server said NOW - 1h when the local clock read NOW
        learnServerClock(NOW - HOUR, NOW);
        let held = null;
        const record = { set: (value) => (held = value), save: async () => true };
        await clearRecord(record);
        expect(held.clearedAt).toBe(NOW - HOUR);
    });

    test('a fast device’s Clear does not drop what another device records after it', async () => {
        learnServerClock(NOW - HOUR, NOW);
        let held = null;
        await clearRecord({ set: (value) => (held = value), save: async () => true });
        // Another device, on a correct clock, records a minute after the (real) Clear
        const merged = fold([at('later', NOW - HOUR + 60_000)], held);
        expect(merged.entries.map((e) => e.id)).toEqual(['later']);
    });

    test('a slow device’s Clear never drops what it records itself after the Clear', async () => {
        // This device runs ten minutes slow: the server said NOW + 10 min when the local clock read NOW
        learnServerClock(NOW + 10 * 60_000, NOW);
        let held = null;
        await clearRecord({ set: (value) => (held = value), save: async () => true });
        expect(held.clearedAt).toBe(NOW);
        // Its own next entry carries its own clock
        vi.setSystemTime(new Date(NOW + 60_000));
        const merged = fold(held, [at('mine', Date.now())]);
        expect(merged.entries.map((e) => e.id)).toEqual(['mine']);
    });

    test('entries recorded after a fast clock’s Clear survive it here, and the clamp stays put', async () => {
        // This device is correct, and has heard from the server
        learnServerClock(NOW, NOW);
        // The other device cleared, stamped an hour ahead of the server; this fold is the first to see it
        const theirs = clearedRecord([], NOW + HOUR);
        const merged = fold([at('before', NOW - 60_000)], theirs);
        expect(merged).toEqual({ clearedAt: NOW, entries: [] });
        await Promise.resolve();
        expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [NOW + HOUR]: NOW });
        // Ten minutes on, what this device recorded since survives the same epoch, which lands on the same instant
        vi.setSystemTime(new Date(NOW + 10 * 60_000));
        const later = fold([at('since', NOW + 5 * 60_000)], theirs);
        expect(later.entries.map((e) => e.id)).toEqual(['since']);
        expect(later.clearedAt).toBe(NOW);
    });

    test('until the server clock is known an epoch ahead is believed, so a real recent clear still applies', () => {
        const merged = fold([at('x', NOW)], clearedRecord([], NOW + HOUR));
        expect(merged).toEqual({ clearedAt: NOW + HOUR, entries: [] });
    });

    test('before the remembered clamps are read a far-future epoch is left out of the fold, dropping nothing', async () => {
        learnServerClock(NOW, NOW);
        resetClearClamps({ loaded: false });
        storageMock.stored.set(CLEAR_CLAMP_KEY, { [NOW + HOUR]: NOW - 30_000 });
        const first = fold([at('a', NOW - 60_000)], clearedRecord([], NOW + HOUR));
        expect(first.entries.map((e) => e.id)).toEqual(['a']);
        // A Clear arriving unjudged is not admitted as this device's own
        expect(first.clearedAt).toBe(0);
        await vi.waitFor(() => expect(storageMock.tryGet).toHaveBeenCalled());
        await Promise.resolve();
        await Promise.resolve();
        // The remembered clamp is the one used once read
        expect(fold([at('a', NOW - 60_000)], clearedRecord([], NOW + HOUR)).clearedAt).toBe(NOW - 30_000);
    });

    const many = (count) => Array.from({ length: count }, (_, i) => at('e' + i, NOW - HOUR + i));
    const settleClamps = async () => {
        await vi.waitFor(() => expect(storageMock.tryGet).toHaveBeenCalled());
        await loadClearClamps();
    };

    const flush = async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    test('a remembered clamp still applies after a reload, once its raw epoch is in the past', async () => {
        learnServerClock(NOW, NOW);
        const remote = clearedRecord([], NOW + HOUR);
        // 12:00: another device's Clear, stamped an hour ahead, is clamped to now and remembered
        const first = fold([at('old', NOW - 60_000)], remote);
        expect(first.entries).toEqual([]);
        await flush();
        expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [NOW + HOUR]: NOW });
        // 12:01: an entry recorded after the Clear
        vi.setSystemTime(new Date(NOW + 60_000));
        const kept = fold(clearedRecord([...first.entries, at('after', NOW + 60_000)], first.clearedAt), remote);
        expect(kept.entries.map((e) => e.id)).toEqual(['after']);
        // A reload at 13:01: the raw epoch is no longer ahead
        resetClearClamps({ loaded: false });
        resetServerClock();
        vi.setSystemTime(new Date(NOW + HOUR + 60_000));
        learnServerClock(Date.now(), Date.now());
        const early = fold(kept, remote);
        expect(early.entries.map((e) => e.id)).toEqual(['after']);
        await loadClearClamps();
        const late = fold(early, remote);
        expect(late.entries.map((e) => e.id)).toEqual(['after']);
        expect(late.clearedAt).toBe(NOW);
    });

    test('two tabs each clamping an epoch keep both: a reloaded tab still finds its own', async () => {
        const instance = async () => {
            vi.resetModules();
            const clock = await import('../core/server-clock.js');
            const cleared = await import('./cleared-record.js');
            clock.learnServerClock(Date.now(), Date.now());
            await cleared.loadClearClamps();
            return { ...cleared, fold: cleared.mergeClearable(union, (entry) => entry?.at, { label: 'test' }) };
        };
        const tabA = await instance();
        const tabB = await instance();
        const X = NOW + HOUR;
        const Y = NOW + 2 * HOUR;
        // Both tabs have read the (empty) map; A clamps X at 12:00, then B clamps Y a minute later
        tabA.fold([], clearedRecord([], X));
        await flush();
        vi.setSystemTime(new Date(NOW + 60_000));
        tabB.fold([], clearedRecord([], Y));
        await flush();
        expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [X]: NOW, [Y]: NOW + 60_000 });
        // A reloads after X has passed: its clamp is still found, so an entry from 12:00:30 stays
        vi.setSystemTime(new Date(NOW + 3 * HOUR));
        const reloaded = await instance();
        const out = reloaded.fold([at('after', NOW + 30_000)], clearedRecord([], X));
        expect(out.entries.map((e) => e.id)).toEqual(['after']);
        expect(out.clearedAt).toBe(NOW);
        vi.resetModules();
    });

    test('a clamp both tabs made keeps the earlier instant, which drops the least', async () => {
        learnServerClock(NOW, NOW);
        const X = NOW + HOUR;
        storageMock.stored.set(CLEAR_CLAMP_KEY, { [X]: NOW - 120_000 });
        // This tab read the map before the other tab stored its clamp, and clamps X itself, later
        fold([], clearedRecord([], X));
        await flush();
        expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [X]: NOW - 120_000 });
        // And takes the earlier instant itself, once the merge lands
        expect(fold([at('kept', NOW - 60_000)], clearedRecord([], X)).entries.map((e) => e.id)).toEqual(['kept']);
    });

    test('a clamp whose merge fails is kept in memory and merged again later', async () => {
        learnServerClock(NOW, NOW);
        const X = NOW + HOUR;
        storageMock.update.mockImplementationOnce(async () => null);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        fold([], clearedRecord([], X));
        await flush();
        expect(storageMock.stored.has(CLEAR_CLAMP_KEY)).toBe(false);
        // Memory still holds it: a later entry survives
        vi.setSystemTime(new Date(NOW + 60_000));
        expect(fold([at('after', NOW + 30_000)], clearedRecord([], X)).clearedAt).toBe(NOW);
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
        expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [X]: NOW });
        warn.mockRestore();
    });

    test('a past epoch never clamped applies as it is once the clamps are read', async () => {
        learnServerClock(NOW, NOW);
        const out = fold([at('before', NOW - 2 * HOUR), at('after', NOW - 60_000)], clearedRecord([], NOW - HOUR));
        expect(out.entries.map((e) => e.id)).toEqual(['after']);
        expect(out.clearedAt).toBe(NOW - HOUR);
    });

    test('when the clamps cannot be read, an incoming Clear stays unjudged and drops nothing', async () => {
        learnServerClock(NOW, NOW);
        resetClearClamps({ loaded: false });
        storageMock.tryGet.mockImplementation(async () => null);
        try {
            const remote = clearedRecord([], NOW - HOUR);
            const first = fold([at('before', NOW - 2 * HOUR)], remote);
            await loadClearClamps();
            const second = fold(first, remote);
            for (const out of [first, second]) {
                expect(out.entries.map((e) => e.id)).toEqual(['before']);
                expect(out.clearedAt).toBe(0);
            }
        } finally {
            storageMock.tryGet.mockImplementation(async (key) =>
                storageMock.stored.has(key)
                    ? { found: true, value: storageMock.stored.get(key) }
                    : { found: false, value: null }
            );
        }
    });

    test('a far-future Clear from another device, met before the clamps are read, cannot skip the mass-drop guard', async () => {
        learnServerClock(NOW, NOW);
        resetClearClamps({ loaded: false });
        const remote = clearedRecord([], NOW + HOUR);
        const first = fold(many(101), remote);
        expect(first.entries).toHaveLength(101);
        await settleClamps();
        // Folded again, once the clamps are read: the guard holds, nothing is dropped
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const second = fold(first, remote);
        expect(second.entries).toHaveLength(101);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    test('a Clear held here, met before the clamps are read, is kept in what the fold writes', async () => {
        learnServerClock(NOW, NOW);
        resetClearClamps({ loaded: false });
        const local = clearedRecord([at('old', NOW - HOUR)], NOW + HOUR);
        const first = fold(local, [at('a', NOW - 60_000)]);
        expect(first.clearedAt).toBe(NOW + HOUR);
        expect(first.entries.map((e) => e.id)).toEqual(['old', 'a']);
    });

    test('a far-future Clear from another device, once the clamps are read, still meets the guard', async () => {
        learnServerClock(NOW, NOW);
        resetClearClamps({ loaded: true });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const out = fold(many(101), clearedRecord([], NOW + HOUR));
        expect(out.entries).toHaveLength(101);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });
});

describe("an entry recorded after this device's own Clear", () => {
    const SERVER = 1_900_000_000_000;
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        resetServerClock();
        resetOwnClear();
    });
    afterEach(() => {
        vi.useRealTimers();
        resetServerClock();
        resetOwnClear();
    });

    test.each([90_000, 240_000])(
        'is never stamped before it, when the offset was learned after the Clear (clock %i ms fast)',
        (fast) => {
            vi.setSystemTime(SERVER + fast);
            // Cleared before any server stamp has been seen: stamped on this device's own, fast, clock
            const clear = clearStamp();
            expect(clear).toBe(SERVER + fast);
            vi.setSystemTime(SERVER + fast + 5_000);
            learnServerClock(SERVER + 5_000, SERVER + fast + 5_000);
            // The server's own now is behind the Clear
            expect(entryStamp()).toBe(clear + 1);
            // Once the server's time has passed the Clear, it is the server's again
            vi.setSystemTime(SERVER + fast + fast + 10_000);
            expect(entryStamp()).toBe(SERVER + fast + 10_000);
        }
    );

    test('stamps held at the Clear stay distinct and only go up', () => {
        vi.setSystemTime(SERVER + 180_000);
        const clear = clearStamp();
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);
        const stamps = [entryStamp(), entryStamp(), entryStamp()];
        expect(stamps).toEqual([clear + 1, clear + 2, clear + 3]);
        // Once the server's time passes them it is the server's again, and still later than the last held
        vi.setSystemTime(SERVER + 185_000 + 200_000);
        expect(entryStamp()).toBeGreaterThan(stamps[2]);
    });

    test('the floor survives a reload: a stored Clear read back holds entries up, and the fold keeps them', () => {
        vi.setSystemTime(SERVER + 180_000);
        const clear = clearStamp();
        // The reload: page memory is gone, the stored record is not
        resetOwnClear();
        const stored = clearedRecord([{ id: 'old', at: clear - 10_000 }], clear);
        const fold = mergeClearable(union, (entry) => entry.at, { label: 'reload' });
        fold(stored, clearedRecord([], 0));
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);
        const at = entryStamp();
        expect(at).toBe(clear + 1);
        const folded = fold(stored, clearedRecord([{ id: 'new', at }], 0));
        expect(entriesOf(folded).map((entry) => entry.id)).toEqual(['new']);
    });

    test('another tab holding a stored future Clear it did not make floors its entries too', () => {
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);
        const clear = SERVER + 180_000;
        const fold = mergeClearable(union, (entry) => entry.at, { label: 'tab' });
        fold(clearedRecord([], clear), clearedRecord([], 0));
        const at = entryStamp();
        expect(at).toBe(clear + 1);
        expect(entriesOf(fold(clearedRecord([], clear), clearedRecord([{ id: 'new', at }], 0))).length).toBe(1);
    });

    // #1432: before, the floor was learned only once some record carrying the Clear had been read
    test('a reload floors an entry stamped before its record loads: the own Clear is kept on this device', async () => {
        storageMock.stored.clear();
        // A clock 3 minutes fast, and Clear pressed before the first action_completed taught the offset
        vi.setSystemTime(SERVER + 180_000);
        const clear = clearStamp();
        expect(clear).toBe(SERVER + 180_000);
        const stored = clearedRecord([{ id: 'old', at: clear - 10_000 }], clear);
        // The page lives long enough to write it
        await new Promise((resolve) => setTimeout(resolve, 0));

        // A reload within those minutes: page memory is gone, storage is not, and the clamps are read at module load
        resetOwnClear();
        resetClearClamps({ loaded: false });
        await loadClearClamps();
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);

        // Recorded before its owner has read the record carrying the Clear; its load then folds the stored record
        const stamp = entryStamp();
        const loaded = fold(clearedRecord([{ id: 'new', at: stamp }], 0), stored);
        expect(entriesOf(loaded).map((entry) => entry.id)).toEqual(['new']);
        expect(stamp).toBe(clear + 1);
        // And a peer or a later page still holding the raw Clear keeps it too, after the server passes the Clear
        resetOwnClear();
        vi.setSystemTime(SERVER + 600_000);
        expect(entriesOf(fold(clearedRecord([], clear), loaded)).map((entry) => entry.id)).toEqual(['new']);
    });

    test('a clamp read that could not be made floors nothing yet; the next read, before a record loads, does', async () => {
        storageMock.stored.clear();
        vi.setSystemTime(SERVER + 180_000);
        const clear = clearStamp();
        await new Promise((resolve) => setTimeout(resolve, 0));
        resetOwnClear();
        resetClearClamps({ loaded: false });
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);
        // Storage not open yet at module load: the read answers null, and an entry stamped now is not floored
        storageMock.tryGet.mockResolvedValueOnce(null);
        await loadClearClamps();
        expect(entryStamp()).toBe(SERVER + 5_000);
        // The read every clearable record's load waits for (withClearClamps) seeds it
        await loadClearClamps();
        expect(entryStamp()).toBe(clear + 1);
    });

    test('a Clear stamped once the offset is known keeps no floor: it cannot be ahead of the server', async () => {
        storageMock.stored.clear();
        vi.setSystemTime(SERVER + 185_000);
        learnServerClock(SERVER + 5_000, SERVER + 185_000);
        clearStamp();
        await Promise.resolve();
        expect(storageMock.stored.has(CLEAR_CLAMP_KEY)).toBe(false);
    });

    test('the kept floor rides beside the clamps: a merge keeps both, and the clamp reader skips it', async () => {
        storageMock.stored.clear();
        storageMock.stored.set(CLEAR_CLAMP_KEY, { [SERVER + 3_600_000]: SERVER, floor: SERVER - 1_000 });
        vi.setSystemTime(SERVER + 60_000);
        const clear = clearStamp();
        await vi.waitFor(() =>
            expect(storageMock.stored.get(CLEAR_CLAMP_KEY)).toEqual({ [SERVER + 3_600_000]: SERVER, floor: clear })
        );
        resetOwnClear();
        resetClearClamps({ loaded: false });
        await loadClearClamps();
        // The clamp is still believed, and nothing reads 'floor' as an epoch
        expect(fold(clearedRecord([], SERVER + 3_600_000), clearedRecord([at('x', SERVER + 1)], 0)).clearedAt).toBe(
            SERVER
        );
    });

    test('a Clear far ahead of the server holds nothing up: it is clamped, not believed', () => {
        vi.setSystemTime(SERVER + 3_600_000);
        clearStamp();
        learnServerClock(SERVER, SERVER + 3_600_000);
        expect(entryStamp()).toBe(SERVER);
    });

    test('with no Clear, or a Clear behind the server, an entry is stamped as the server says', () => {
        vi.setSystemTime(SERVER);
        expect(entryStamp()).toBe(SERVER);
        clearStamp();
        vi.setSystemTime(SERVER + 4_000);
        expect(entryStamp()).toBe(SERVER + 4_000);
    });
});
