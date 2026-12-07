/**
 * The guild idle week: samples from the roster messages, one per guild per 10-minute bucket, kept apart per
 * guild, merged as a union, and aged by the record's own newest bucket.
 *
 * Fixtures follow the shapes the Guild feature already reads (`init_character_data.guildCharacterMap` and
 * `guildSharableCharacterMap`: charId → {guildID, ...} and charId → {name, actionType, isOnline, ...}). They are
 * NOT captured wire: there is no capture of these two maps in `src/__fixtures__/wire/`.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const db = vi.hoisted(() => ({ store: new Map(), unreadable: false, settings: {}, failSets: 0 }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => {
            if (db.unreadable) return null;
            return db.store.has(key)
                ? { found: true, value: structuredClone(db.store.get(key)) }
                : { found: false, value: null };
        },
        get: async (key, _s, fallback = null) => (db.store.has(key) ? structuredClone(db.store.get(key)) : fallback),
        set: async (key, value, _s, _i, options) => {
            if (db.failSets > 0) {
                db.failSets -= 1;
                return false;
            }
            const stored = db.store.has(key) ? structuredClone(db.store.get(key)) : undefined;
            db.store.set(key, structuredClone(options?.fold ? (options.fold(stored, value) ?? value) : value));
            return true;
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in db.settings ? db.settings[key] : (fallback ?? true)),
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { on: () => {}, off: () => {}, characterData: null, getInitClientData: () => null },
}));
vi.mock('../../utils/performance-monitor.js', () => ({ default: { startSpan: () => () => {} } }));

import {
    bucketOf,
    weekStartOf,
    idleWeekKey,
    mergeIdleWeeks,
    sampleFromRoster,
    recordIdleCheck,
    readIdleWeek,
    summarizeWeek,
    resetIdleWeekState,
    noteServerTime,
    nowMs,
    MAX_BUCKET,
    BUCKET_MS,
    WEEK_MS,
} from './guild-idle-week.js';
import { guildXPTracker } from './guild-xp-tracker.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';

const MIN = 60 * 1000;
// Monday 2026-11-30 00:00 UTC
const MONDAY = Date.UTC(2026, 10, 30);
const clone = (value) => JSON.parse(JSON.stringify(value));

const maps = (guildID, members) => ({
    guildCharacterMap: Object.fromEntries(Object.keys(members).map((id) => [id, { guildID, guildExperience: 1 }])),
    sharableMap: Object.fromEntries(
        Object.entries(members).map(([id, actionType]) => [id, { name: `M${id}`, actionType, isOnline: true }])
    ),
});

const stored = (guildId) => db.store.get(idleWeekKey(guildId));

beforeEach(() => {
    db.store.clear();
    db.unreadable = false;
    db.failSets = 0;
    db.settings = {};
    resetIdleWeekState();
    vi.useFakeTimers();
    vi.setSystemTime(MONDAY + 2 * 60 * MIN);
});
afterEach(() => vi.useRealTimers());

describe('week and bucket arithmetic', () => {
    test('a week runs Monday 00:00 UTC to the next Monday', () => {
        expect(weekStartOf(MONDAY)).toBe(MONDAY);
        expect(weekStartOf(MONDAY + WEEK_MS - 1)).toBe(MONDAY);
        expect(weekStartOf(MONDAY + WEEK_MS)).toBe(MONDAY + WEEK_MS);
        expect(weekStartOf(MONDAY - 1)).toBe(MONDAY - WEEK_MS);
        expect(new Date(weekStartOf(Date.UTC(2026, 11, 2, 15))).getUTCDay()).toBe(1);
    });

    test('a bucket is ten minutes', () => {
        expect(bucketOf(MONDAY)).toBe(bucketOf(MONDAY + 9 * MIN + 59_000));
        expect(bucketOf(MONDAY + 10 * MIN)).toBe(bucketOf(MONDAY) + 1);
    });
});

describe('sampling a roster', () => {
    test('mixed idle and active members: only members present in both maps and the guild count', () => {
        const { guildCharacterMap, sharableMap } = maps('g1', { 1: '', 2: '/action_types/combat', 3: '' });
        // A member of another guild riding in the same message, and one with no guild entry at all
        guildCharacterMap[4] = { guildID: 'g2' };
        sharableMap[4] = { name: 'Other', actionType: '' };
        sharableMap[5] = { name: 'Stray', actionType: '' };
        expect(sampleFromRoster('g1', guildCharacterMap, sharableMap)).toEqual({ s: ['1', '2', '3'], i: ['1', '3'] });
    });

    test('a roster naming nobody is no sample', () => {
        expect(sampleFromRoster('g1', {}, {})).toBeNull();
        expect(sampleFromRoster(null, {}, {})).toBeNull();
    });
});

describe('recording', () => {
    test('a check lands in the guild record under its bucket', async () => {
        const m = maps('g1', { 1: '', 2: 'combat' });
        expect(await recordIdleCheck({ guildId: 'g1', ...m })).toBe(true);
        expect(stored('g1').buckets[bucketOf(Date.now())]).toEqual({ s: ['1', '2'], i: ['1'] });
    });

    test('two calls in one bucket are one check, in memory and after the memory is gone', async () => {
        const m = maps('g1', { 1: '', 2: 'combat' });
        await recordIdleCheck({ guildId: 'g1', ...m });
        expect(await recordIdleCheck({ guildId: 'g1', ...m })).toBe(false);
        resetIdleWeekState(); // another tab, another device: storage alone has to dedupe
        vi.setSystemTime(Date.now() + 5 * MIN);
        await recordIdleCheck({ guildId: 'g1', ...m });
        expect(Object.keys(stored('g1').buckets)).toHaveLength(1);
        vi.setSystemTime(MONDAY + 2 * 60 * MIN + 10 * MIN);
        await recordIdleCheck({ guildId: 'g1', ...m });
        expect(Object.keys(stored('g1').buckets)).toHaveLength(2);
    });

    test('a fuller roster in the same bucket replaces a thinner one; a thinner never replaces a fuller', async () => {
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '', 2: '', 3: 'combat' }) });
        expect(stored('g1').buckets[bucketOf(Date.now())].s).toEqual(['1', '2', '3']);
        resetIdleWeekState();
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        expect(stored('g1').buckets[bucketOf(Date.now())].s).toEqual(['1', '2', '3']);
    });

    test('two guilds are kept apart', async () => {
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        await recordIdleCheck({ guildId: 'g2', ...maps('g2', { 7: '', 8: '' }) });
        expect(stored('g1').buckets[bucketOf(Date.now())].s).toEqual(['1']);
        expect(stored('g2').buckets[bucketOf(Date.now())].s).toEqual(['7', '8']);
        // A message naming guild g1 but carrying g2's maps samples nobody from g2
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g2', { 9: '' }) })).toBe(false);
    });

    test('setting off, or its parent off: nothing is recorded', async () => {
        db.settings = { guildIdleWeek: false };
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) })).toBe(false);
        db.settings = { guildIdleDisplay: false };
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) })).toBe(false);
        expect(db.store.size).toBe(0);
    });

    test('a write that does not commit leaves the bucket unrecorded, so the next arrival tries again', async () => {
        const m = maps('g1', { 1: '', 2: 'combat' });
        db.failSets = 1;
        expect(await recordIdleCheck({ guildId: 'g1', ...m })).toBe(false);
        expect(stored('g1')).toBeUndefined();
        expect(await recordIdleCheck({ guildId: 'g1', ...m })).toBe(true);
        expect(stored('g1').buckets[bucketOf(Date.now())].s).toEqual(['1', '2']);
    });

    test('a failed write does not clear a newer sample’s marker', async () => {
        db.failSets = 1;
        const first = recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        const second = recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '', 2: '', 3: '' }) });
        expect(await first).toBe(false);
        expect(await second).toBe(true);
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '', 2: '', 3: '' }) })).toBe(false);
    });

    test('an unreadable store is not written blind, and the next message tries again', async () => {
        db.unreadable = true;
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) })).toBe(false);
        db.unreadable = false;
        expect(await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) })).toBe(true);
    });

    test('a device clock far off the server’s is corrected from the login timestamp', async () => {
        noteServerTime(new Date(Date.now() + 3 * 24 * 60 * MIN).toISOString());
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        expect(Object.keys(stored('g1').buckets)).toEqual([String(bucketOf(Date.now() + 3 * 24 * 60 * MIN))]);
    });
});

describe('through the tracker', () => {
    const login = (guildID, members) => {
        const { guildCharacterMap, sharableMap } = maps(guildID, members);
        return {
            guild: { id: guildID, name: `Guild ${guildID}` },
            guildCharacterMap,
            guildSharableCharacterMap: sharableMap,
        };
    };

    beforeEach(() => {
        guildXPTracker.disable();
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
    });

    test('the login snapshot records without the Guild panel or the XP tracker setting', async () => {
        db.settings = { guildXPTracker: false };
        await guildXPTracker._onCharacterInit(login('g1', { 1: '', 2: 'combat', 3: '' }));
        await vi.waitFor(() => expect(stored('g1')).toBeTruthy());
        expect(stored('g1').buckets[bucketOf(Date.now())]).toEqual({ s: ['1', '2', '3'], i: ['1', '3'] });
    });

    test('a character swap: the second character’s guild gets its own snapshot only', async () => {
        await guildXPTracker._onCharacterInit(login('g1', { 1: '', 2: '' }));
        await vi.waitFor(() => expect(stored('g1')).toBeTruthy());
        guildXPTracker.disable();
        await guildXPTracker._onCharacterInit(login('g2', { 7: 'combat' }));
        await vi.waitFor(() => expect(stored('g2')).toBeTruthy());
        expect(stored('g1').buckets[bucketOf(Date.now())].s).toEqual(['1', '2']);
        expect(stored('g2').buckets[bucketOf(Date.now())].s).toEqual(['7']);
    });

    test('a swap while the login is mid-await records nothing for the departed character', async () => {
        db.settings = { guildXPTracker: true };
        const pending = guildXPTracker._onCharacterInit(login('g1', { 1: '' }));
        guildXPTracker.disable(); // the switch lands during the leaderboard read
        await pending;
        await Promise.resolve();
        expect(stored('g1')).toBeUndefined();
    });

    test('a replayed login payload is recorded at its own time and teaches no clock error', async () => {
        const stale = login('g1', { 1: '' });
        stale.currentTimestamp = new Date(Date.now() - 3 * 60 * 60 * MIN).toISOString();
        await guildXPTracker._onCharacterInit(stale);
        await vi.waitFor(() => expect(stored('g1')).toBeTruthy());
        expect(Object.keys(stored('g1').buckets)).toEqual([String(bucketOf(Date.parse(stale.currentTimestamp)))]);
        expect(Math.abs(nowMs() - Date.now())).toBeLessThan(1000);
    });

    test('a delta is not a check when nothing is held to compare it against', async () => {
        guildXPTracker.memberMeta = {};
        const one = maps('g1', { 1: '' });
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: one.guildCharacterMap,
            guildSharableCharacterMap: one.sharableMap,
        });
        await Promise.resolve();
        expect(stored('g1')).toBeUndefined();
    });

    test('a roster update records; a one-member delta does not', async () => {
        guildXPTracker.memberMeta = Object.fromEntries(
            ['1', '2', '3', '4'].map((id) => [id, { name: `M${id}`, actionType: '' }])
        );
        guildXPTracker.ownGuildID = 'g1';
        const { guildCharacterMap, sharableMap } = maps('g1', { 1: '' });
        await guildXPTracker._onMembersUpdated({ guildCharacterMap, guildSharableCharacterMap: sharableMap });
        await Promise.resolve();
        expect(stored('g1')).toBeUndefined();
        const full = maps('g1', { 1: '', 2: 'combat', 3: '' });
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: full.guildCharacterMap,
            guildSharableCharacterMap: full.sharableMap,
        });
        await vi.waitFor(() => expect(stored('g1')).toBeTruthy());
        expect(stored('g1').buckets[bucketOf(Date.now())].i).toEqual(['1', '3']);
    });
});

describe('the week summary', () => {
    const seed = async (offsetsMin, members) => {
        const start = Date.now();
        for (const off of offsetsMin) {
            vi.setSystemTime(start + off * MIN);
            resetIdleWeekState();
            await recordIdleCheck({ guildId: 'g1', ...maps('g1', members(off)) });
        }
        // Read the tally as of the last check, so every seeded check lies inside the rolling window
        vi.setSystemTime(start + Math.max(0, ...offsetsMin) * MIN);
    };

    test('counts idle in X of Y checks, most idle first, never-idle members unlisted', async () => {
        await seed([0, 10, 20, 30], (off) => ({
            1: off < 20 ? '' : 'combat',
            2: '',
            3: 'combat',
            ...(off >= 20 ? { 4: '' } : {}),
        }));
        const summary = summarizeWeek(await readIdleWeek('g1'), Date.now());
        expect(summary.checks).toBe(4);
        expect(summary.members.map((m) => [m.id, m.idle, m.seen])).toEqual([
            ['2', 4, 4],
            ['4', 2, 2], // ties: the more recently idle first
            ['1', 2, 4],
        ]);
        expect(summary.members[2].lastIdleAt).toBe((bucketOf(Date.now()) - 2) * BUCKET_MS); // idle until 10 min in
    });

    test('a member who left (not in the roster) is not listed', async () => {
        await seed([0], () => ({ 1: '', 2: '' }));
        expect(summarizeWeek(await readIdleWeek('g1'), Date.now(), ['1']).members.map((m) => m.id)).toEqual(['1']);
    });

    test('the window rolls: the last 7 days count, not the calendar week', async () => {
        // A check 7 days and 10 minutes ago is out; one 6 days ago is in, though it lies in last calendar week
        vi.setSystemTime(MONDAY - 7 * 24 * 60 * MIN + 2 * 60 * MIN);
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        resetIdleWeekState();
        vi.setSystemTime(MONDAY - 24 * 60 * MIN);
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 2: '' }) });
        resetIdleWeekState();
        vi.setSystemTime(MONDAY + 5 * MIN);
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: 'combat', 2: 'combat' }) });
        const record = await readIdleWeek('g1');
        const now = MONDAY + 2 * 60 * MIN + 10 * MIN;
        expect(summarizeWeek(record, now)).toEqual({
            checks: 2,
            members: [{ id: '2', idle: 1, seen: 2, lastIdleAt: bucketOf(MONDAY - 24 * 60 * MIN) * BUCKET_MS }],
        });
        // Read earlier, the oldest check is still inside the window
        expect(summarizeWeek(record, MONDAY).checks).toBe(3);
    });

    test('a check further ahead than the clock tolerance is not counted yet', async () => {
        const now = MONDAY + 60 * MIN;
        const ahead = { v: 1, buckets: { [bucketOf(now + 30 * MIN)]: { s: ['1'], i: ['1'] } } };
        expect(summarizeWeek(ahead, now).checks).toBe(0);
        const near = { v: 1, buckets: { [bucketOf(now + 4 * MIN)]: { s: ['1'], i: ['1'] } } };
        expect(summarizeWeek(near, now).checks).toBe(1);
    });

    test('an empty roster means not loaded: it filters nobody out', async () => {
        await seed([0], () => ({ 1: '' }));
        expect(summarizeWeek(await readIdleWeek('g1'), Date.now(), []).members.map((m) => m.id)).toEqual(['1']);
    });

    test('no checks in the last 7 days reads as zero checks', () => {
        expect(summarizeWeek({ v: 1, buckets: {} }, Date.now())).toEqual({ checks: 0, members: [] });
    });
});

describe('merge and retention', () => {
    const rec = (entries) => ({
        v: 1,
        buckets: Object.fromEntries(entries.map(([b, s, i]) => [b, { s, i }])),
    });
    const b0 = bucketOf(MONDAY);

    test('union in both orders, and merge(L, L) is L', () => {
        const a = rec([[b0, ['1', '2'], ['1']]]);
        const b = rec([[b0 + 1, ['1'], []]]);
        expect(mergeIdleWeeks(a, b)).toEqual(mergeIdleWeeks(b, a));
        expect(Object.keys(mergeIdleWeeks(a, b).buckets)).toHaveLength(2);
        const l = mergeIdleWeeks(a, b);
        expect(JSON.stringify(mergeIdleWeeks(l, l))).toBe(JSON.stringify(l));
        expect(JSON.stringify(mergeIdleWeeks(l, clone(l)))).toBe(JSON.stringify(l));
    });

    test('the same bucket on two devices is one entry, whichever side is incoming', () => {
        const thin = rec([[b0, ['1'], ['1']]]);
        const full = rec([[b0, ['1', '2'], ['2']]]);
        expect(mergeIdleWeeks(thin, full)).toEqual(mergeIdleWeeks(full, thin));
        expect(mergeIdleWeeks(thin, full).buckets[b0].s).toEqual(['1', '2']);
    });

    test('the last 8 weeks are kept, counted from the newest bucket, not the clock', () => {
        const weekBuckets = WEEK_MS / BUCKET_MS;
        const entries = [];
        for (let w = 0; w < 10; w++) entries.push([b0 - w * weekBuckets, ['1'], ['1']]);
        const merged = mergeIdleWeeks(rec(entries), null);
        expect(Object.keys(merged.buckets)).toHaveLength(8);
        expect(merged.buckets[b0 - 7 * weekBuckets]).toBeTruthy();
        expect(merged.buckets[b0 - 8 * weekBuckets]).toBeUndefined();
        // Years later on this clock, nothing changes: a merge never reads it
        vi.setSystemTime(MONDAY + 900 * 24 * 60 * MIN);
        expect(mergeIdleWeeks(merged, merged)).toEqual(merged);
    });

    test('one far-future key cannot age out the real weeks or block the next check', async () => {
        const real = rec([[b0, ['1'], ['1']]]);
        const ms = rec([[Date.now(), ['9'], ['9']]]); // milliseconds where a bucket index belongs
        const unsafe = rec([[String(2 ** 60), ['9'], ['9']]]);
        const yearAhead = rec([[b0 + 52 * (WEEK_MS / BUCKET_MS), ['9'], ['9']]]);
        for (const bad of [ms, unsafe]) {
            expect(Object.keys(mergeIdleWeeks(real, bad).buckets)).toEqual([String(b0)]);
        }
        expect(Number.isSafeInteger(Date.now()) && Date.now() > MAX_BUCKET).toBe(true);
        const kept = mergeIdleWeeks(real, yearAhead);
        expect(Object.keys(kept.buckets)).toHaveLength(2); // kept, but it sets no cutoff
        // The poisoned record syncs in, and this device's next check still lands
        db.store.set(idleWeekKey('g1'), kept);
        await recordIdleCheck({ guildId: 'g1', ...maps('g1', { 1: '' }) });
        expect(stored('g1').buckets[bucketOf(Date.now())]).toBeTruthy();
        expect(stored('g1').buckets[b0]).toBeTruthy();
    });

    test('no echo: a horizon bucket survives merge(L, L), the pull fold and the swapped baseline branch', () => {
        const registration = mergeForKey('guildHistory', idleWeekKey('g1'));
        const gist = rec([[b0, ['1'], ['1']]]);
        const local = mergeIdleWeeks(
            gist,
            rec([
                [b0 + 40 * (WEEK_MS / BUCKET_MS), ['1'], []],
                [b0 + 2, ['1'], []],
            ])
        );
        expect(registration.merge(clone(local), clone(local))).toEqual(local);
        expect(registration.foldPull(clone(local), registration.merge(clone(local), clone(gist)), {})).toEqual(local);
        // Only this device moved: the pull applies merge(pulled, local) and must give local back
        expect(registration.merge(clone(gist), clone(local))).toEqual(local);
    });

    test('junk in a record is dropped, not thrown on', () => {
        expect(mergeIdleWeeks(null, undefined)).toEqual({ v: 1, buckets: {} });
        expect(mergeIdleWeeks({ buckets: { x: { s: ['1'] }, 5: { s: [] }, 6: 'no' } }, [])).toEqual({
            v: 1,
            buckets: {},
        });
    });

    test('registered for the guild history store, live-safe, and a pull of this device’s own earlier upload is L', () => {
        const registration = mergeForKey('guildHistory', idleWeekKey('g1'));
        expect(registration).toBeTruthy();
        expect(registration.liveSafe).toBe(true);
        const l = mergeIdleWeeks(
            rec([
                [b0, ['1', '2'], ['1']],
                [b0 + 3, ['1', '2'], []],
            ]),
            null
        );
        const upload = registration.merge(clone(l), rec([[b0, ['1', '2'], ['1']]]));
        expect(upload).toEqual(l);
        expect(registration.foldPull(clone(l), clone(upload), { download: {} })).toEqual(l);
        // And when this device has since recorded more, the pull still gives back this device's copy
        const ahead = mergeIdleWeeks(l, rec([[b0 + 5, ['1'], ['1']]]));
        expect(registration.foldPull(clone(ahead), clone(upload), { download: {} })).toEqual(ahead);
        // A key outside the prefix is not claimed
        expect(mergeForKey('guildHistory', 'guildIdleWeeks')).toBeFalsy();
    });
});
