import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

/** An in-memory `combatExport` store with `storage.update`'s contract (one value, written or not, or null) */
const db = vi.hoisted(() => ({
    data: new Map(),
    /** When set, the next update fails as a quota or commit failure does */
    failNext: false,
    teardown: new Set(),
    settings: {},
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, _store, fallback) => (db.data.has(key) ? structuredClone(db.data.get(key)) : fallback)),
        update: vi.fn(async (key, mutate) => {
            if (db.failNext) {
                db.failNext = false;
                return null;
            }
            const current = db.data.has(key) ? structuredClone(db.data.get(key)) : undefined;
            const next = mutate(current, db.data.has(key));
            if (next === undefined) return { written: false, value: current };
            db.data.set(key, structuredClone(next));
            return { written: true, value: next };
        }),
        onBeforeTeardown: vi.fn((listener) => {
            db.teardown.add(listener);
            return () => db.teardown.delete(listener);
        }),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (id, fallback) => (id in db.settings ? db.settings[id] : fallback),
    },
}));

const {
    CHECKPOINT_MAX_AGE_MS,
    CHECKPOINT_WRITE_INTERVAL_MS,
    baselineDigest,
    checkpointFingerprint,
    checkpointsEnabled,
    clearCheckpoint,
    createCheckpointWriter,
    describeCheckpointMismatch,
    isResumableCheckpoint,
    loadCheckpoint,
    partWayCount,
} = await import('./upgrade-checkpoint.js');

const KEY = 'combatSimUpgradeCheckpoint_101';
const dtoSignature = (dto) => JSON.stringify(dto);

/** The params a panel builds, with a party of two (same-named items, nonzero levels) */
function params(overrides = {}) {
    return {
        playerDTOs: [
            {
                hrid: '/players/me',
                equipment: { '/equipment_types/main_hand': { hrid: '/items/fine_sword', enhancementLevel: 7 } },
            },
            {
                hrid: '/players/friend',
                equipment: { '/equipment_types/main_hand': { hrid: '/items/fine_sword', enhancementLevel: 7 } },
            },
        ],
        playerIndex: 0,
        selfHrid: '/players/me',
        zoneHrid: '/actions/combat/fly',
        difficultyTier: 2,
        hours: 10,
        communityBuffs: { combat: 3 },
        upgradeModes: ['equipment', 'ability'],
        enhancementSteps: 3,
        houseTargets: null,
        ...overrides,
    };
}

const fingerprintOf = (p, extra = {}) =>
    checkpointFingerprint(p, { ownerId: '101', dtoSignature, version: null, settings: { a: 1 }, ...extra });

/** A writer that has seen its candidates and baseline */
function startedWriter(options = {}) {
    const writer = createCheckpointWriter({
        key: KEY,
        ownerId: '101',
        fingerprint: fingerprintOf(params()),
        summary: { zoneHrid: '/actions/combat/fly', difficultyTier: 2, hours: 10 },
        ...options,
    });
    return writer;
}

function begin(writer) {
    writer.begin({
        seed: 42,
        priceEntries: [['drop|/items/x', { priced: true, unitValue: 5 }]],
        candidates: [{ description: 'a' }, { description: 'b' }, { description: 'c' }],
        candidateKeys: ['k:a', 'k:b', 'k:c'],
        rows: [],
        firstPassMs: 0,
    });
}

beforeEach(() => {
    db.data.clear();
    db.failNext = false;
    db.teardown.clear();
    db.settings = {};
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
});
afterEach(() => {
    vi.useRealTimers();
});

describe('the fingerprint and the game rules', () => {
    test("live rules, the test server's, and another patch of it are three different runs", () => {
        const live = fingerprintOf(params());
        const test = fingerprintOf(params(), { rules: 'test-rules:t1@l1' });
        const other = fingerprintOf(params(), { rules: 'test-rules:t2@l1' });
        // Left out is live: a record made before rules existed still reads as a live run
        expect(fingerprintOf(params(), { rules: null })).toEqual(live);
        expect(describeCheckpointMismatch(live, test)).toEqual(['the game rules (live or test-server)']);
        expect(describeCheckpointMismatch(test, live)).toEqual(['the game rules (live or test-server)']);
        expect(describeCheckpointMismatch(test, other)).toEqual(['the game rules (live or test-server)']);
        expect(describeCheckpointMismatch(test, fingerprintOf(params(), { rules: 'test-rules:t1@l1' }))).toEqual([]);
    });
});

describe('the fingerprint', () => {
    test('equal inputs give equal fingerprints; each kind of change names itself', () => {
        const base = fingerprintOf(params());
        expect(fingerprintOf(params())).toEqual(base);
        expect(describeCheckpointMismatch(base, fingerprintOf(params()))).toEqual([]);

        const gear = params();
        gear.playerDTOs[1].equipment['/equipment_types/main_hand'].enhancementLevel = 8;
        expect(describeCheckpointMismatch(base, fingerprintOf(gear))).toEqual([expect.stringContaining('equipment')]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params({ difficultyTier: 3 })))).toEqual([
            expect.stringContaining('zone'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params({ hours: 20 })))).toEqual([
            expect.stringContaining('hours'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params({ communityBuffs: { combat: 4 } })))).toEqual([
            expect.stringContaining('community'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params({ enhancementSteps: 2 })))).toEqual([
            expect.stringContaining('upgrade choices'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params({ playerIndex: 1 })))).toEqual([
            expect.stringContaining('analysed player'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params(), { ownerId: '202' }))).toEqual([
            expect.stringContaining('character'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params(), { settings: { a: 2 } }))).toEqual([
            expect.stringContaining('setting'),
        ]);
        expect(describeCheckpointMismatch(base, fingerprintOf(params(), { version: '9.9.9' }))).toEqual([
            expect.stringContaining('version'),
        ]);
        // A game update can change an item's stats that the baseline never wears
        expect(describeCheckpointMismatch(base, fingerprintOf(params(), { gameVersion: '2026-12-10' }))).toEqual([
            expect.stringContaining('game update'),
        ]);
    });

    test('key order does not matter, and a missing fingerprint matches nothing', () => {
        const a = fingerprintOf(params({ communityBuffs: { x: 1, y: 2 } }));
        const b = fingerprintOf(params({ communityBuffs: { y: 2, x: 1 } }));
        expect(a).toEqual(b);
        expect(describeCheckpointMismatch(null, a).length).toBe(Object.keys(a).length);
    });

    test('a baseline digest tells apart metrics that differ in one figure', () => {
        const m = { dps: 100, profitPerHour: 5, unpriced: [] };
        expect(baselineDigest(m)).toBe(baselineDigest({ ...m }));
        expect(baselineDigest(m)).not.toBe(baselineDigest({ ...m, dps: 100.0001 }));
    });

    test('checkpoints are off without the shared seed, and off when the setting is off', () => {
        expect(checkpointsEnabled()).toBe(true);
        db.settings.combatSim_sharedSeed = false;
        expect(checkpointsEnabled()).toBe(false);
        db.settings = { combatSim_resumeUpgradeAnalysis: false };
        expect(checkpointsEnabled()).toBe(false);
    });
});

describe('the writer', () => {
    test('writes nothing until the baseline is measured, then at most once per interval', async () => {
        const writer = startedWriter();
        expect(await writer.claim()).toBe(true);
        begin(writer);
        await vi.advanceTimersByTimeAsync(CHECKPOINT_WRITE_INTERVAL_MS * 2);
        // The claim's empty record only
        expect(await loadCheckpoint(KEY, { ownerId: '101' })).toBeNull();

        writer.baseline('digest-1');
        writer.row(0, { candidate: { description: 'a' }, goldPer: { dps: Infinity } }, 1000);
        writer.row(2, { candidate: { description: 'c' } }, 2000);
        await vi.advanceTimersByTimeAsync(CHECKPOINT_WRITE_INTERVAL_MS);
        const saved = await loadCheckpoint(KEY, { ownerId: '101' });
        expect(saved).toMatchObject({ seed: 42, baselineDigest: 'digest-1', firstPassMs: 2000 });
        expect(saved.rows.map(([index]) => index)).toEqual([0, 2]);
        // Infinity survives (IndexedDB stores by structured clone)
        expect(saved.rows[0][1].goldPer.dps).toBe(Infinity);
        expect(writer.status).toBe('saved');
    });

    test('what a staged search has of each fight is kept beside the rows, and a resumed run keeps it', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        writer.stage(0, { stages: 1, seeds: [5], measured: { hours: 6 } }, 100);
        writer.stage(0, { stages: 2, seeds: [5, 6], measured: { hours: 24 } }, 200);
        writer.stage(1, { stages: 1, seeds: [5], measured: { hours: 6 } }, 300);
        writer.row(0, { candidate: { description: 'a' } }, 400);
        await writer.close({ finished: false });
        const saved = await loadCheckpoint(KEY, { ownerId: '101' });
        expect(saved.stages).toEqual([
            [0, { stages: 2, seeds: [5, 6], measured: { hours: 24 } }],
            [1, { stages: 1, seeds: [5], measured: { hours: 6 } }],
        ]);
        expect(saved.firstPassMs).toBe(400);
        // The first has its row; only the other is part-way
        expect(partWayCount(saved)).toBe(1);
        expect(partWayCount({ rows: [] })).toBe(0);
    });

    test('the baseline lands at once, and a row after a quiet spell does too: a reload right after loses nothing', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        await vi.advanceTimersByTimeAsync(0);
        expect(await loadCheckpoint(KEY, { ownerId: '101' })).toMatchObject({ baselineDigest: 'd', rows: [] });
        // Within the interval: held for it
        writer.row(0, { candidate: { description: 'a' } }, 5);
        await vi.advanceTimersByTimeAsync(0);
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(CHECKPOINT_WRITE_INTERVAL_MS);
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(1);
        // A quiet spell, then a row: written straight away
        await vi.advanceTimersByTimeAsync(CHECKPOINT_WRITE_INTERVAL_MS * 3);
        writer.row(1, { candidate: { description: 'b' } }, 6);
        await vi.advanceTimersByTimeAsync(0);
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(2);
        await writer.close({ finished: false });
    });

    test('a row is kept as it was when it finished, not as later passes change it', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        const row = { candidate: { description: 'a' }, score: null };
        writer.row(0, row, 10);
        row.score = 99;
        await writer.flush();
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows[0][1].score).toBeNull();
    });

    test('a fresh run in another tab takes the record over; this tab stops writing and says so', async () => {
        const mine = startedWriter();
        await mine.claim();
        begin(mine);
        mine.baseline('mine');
        await mine.flush();

        const theirs = startedWriter();
        expect(await theirs.claim()).toBe(true);
        begin(theirs);
        theirs.baseline('theirs');
        await theirs.flush();

        mine.row(0, { candidate: { description: 'a' } }, 5);
        await mine.flush();
        expect(mine.status).toBe('taken');
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).baselineDigest).toBe('theirs');
        // Its finish does not clear the other tab's record either
        await mine.close({ finished: true });
        expect(await loadCheckpoint(KEY, { ownerId: '101' })).not.toBeNull();
    });

    test('turned off mid-run: nothing more is written', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        await writer.flush();
        db.settings.combatSim_resumeUpgradeAnalysis = false;
        writer.row(0, { candidate: { description: 'a' } }, 5);
        await writer.close({ finished: false });
        expect(db.data.get(KEY).rows).toEqual([]);
    });

    test('rows handed in at the start are copies, not the objects the run goes on to change', async () => {
        const writer = startedWriter();
        await writer.claim();
        const saved = { candidate: { description: 'a' }, score: null };
        writer.begin({
            seed: 1,
            priceEntries: [],
            candidates: [{}, {}],
            candidateKeys: ['a', 'b'],
            rows: [[0, saved]],
        });
        saved.score = 5;
        writer.baseline('d');
        await writer.flush();
        expect(db.data.get(KEY).rows[0][1].score).toBeNull();
    });

    test('a failed write keeps the last good record and reports it', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        writer.row(0, { candidate: { description: 'a' } }, 5);
        await writer.flush();
        db.failNext = true;
        writer.row(1, { candidate: { description: 'b' } }, 6);
        await writer.flush();
        expect(writer.status).toBe('failed');
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(1);
    });

    test('a finished run clears its record; a stopped one writes what is pending and keeps it', async () => {
        const stopped = startedWriter();
        await stopped.claim();
        begin(stopped);
        stopped.baseline('d');
        stopped.row(0, { candidate: { description: 'a' } }, 5);
        await stopped.close({ finished: false });
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(1);

        const finished = startedWriter();
        await finished.claim();
        begin(finished);
        finished.baseline('d');
        await finished.close({ finished: true });
        expect(await loadCheckpoint(KEY, { ownerId: '101' })).toBeNull();
    });

    test('a page closing writes what is pending before the connection goes', async () => {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        writer.row(1, { candidate: { description: 'b' } }, 5);
        expect(db.teardown.size).toBe(1);
        for (const listener of db.teardown) listener('pagehide');
        await vi.advanceTimersByTimeAsync(0);
        expect((await loadCheckpoint(KEY, { ownerId: '101' })).rows).toHaveLength(1);
        await writer.close({ finished: false });
        expect(db.teardown.size).toBe(0);
    });

    test('a resume takes over only the record it loaded, and keeps its start time and rows', async () => {
        const first = startedWriter();
        await first.claim();
        begin(first);
        first.baseline('d');
        first.row(0, { candidate: { description: 'a' } }, 5);
        await first.close({ finished: false });
        const loaded = await loadCheckpoint(KEY, { ownerId: '101' });

        const resumed = startedWriter({ resumeOf: loaded });
        expect(resumed.startedAt).toBe(loaded.startedAt);
        expect(await resumed.claim()).toBe(true);
        // A second tab resuming the same loaded copy finds it already taken
        const late = startedWriter({ resumeOf: loaded });
        expect(await late.claim()).toBe(false);
        expect(late.status).toBe('taken');

        resumed.begin({ ...loaded, rows: loaded.rows });
        resumed.baseline('d');
        resumed.row(1, { candidate: { description: 'b' } }, 9);
        await resumed.flush();
        const now = await loadCheckpoint(KEY, { ownerId: '101' });
        expect(now.rows.map(([index]) => index)).toEqual([0, 1]);
        expect(now.startedAt).toBe(loaded.startedAt);
    });
});

describe('what reads as resumable', () => {
    async function savedRecord() {
        const writer = startedWriter();
        await writer.claim();
        begin(writer);
        writer.baseline('d');
        writer.row(0, { candidate: { description: 'a' } }, 5);
        await writer.close({ finished: false });
        return db.data.get(KEY);
    }

    test('a fresh record of this character, this build', async () => {
        const record = await savedRecord();
        expect(isResumableCheckpoint(record, { ownerId: '101' })).toBe(true);
    });

    test('not another character’s, a cleared one, an old one or a malformed one', async () => {
        const record = await savedRecord();
        expect(isResumableCheckpoint(record, { ownerId: '202' })).toBe(false);
        expect(isResumableCheckpoint({ cleared: true, at: Date.now() }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint(record, { ownerId: '101', now: record.savedAt + CHECKPOINT_MAX_AGE_MS + 1 })).toBe(
            false
        );
        expect(isResumableCheckpoint({ ...record, scriptVersion: 'old' }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint({ ...record, v: 2 }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint({ ...record, baselineDigest: null }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint({ ...record, rows: [[7, {}]] }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint({ ...record, candidateKeys: ['k:a'] }, { ownerId: '101' })).toBe(false);
        expect(isResumableCheckpoint('junk', { ownerId: '101' })).toBe(false);
    });

    test('Discard clears whatever is there; a run-scoped clear leaves another run’s record', async () => {
        const record = await savedRecord();
        expect(await clearCheckpoint(KEY, { runId: 'someone-else' })).toBe(false);
        expect(isResumableCheckpoint(db.data.get(KEY), { ownerId: '101' })).toBe(true);
        expect(await clearCheckpoint(KEY)).toBe(true);
        expect(db.data.get(KEY)).toMatchObject({ cleared: true });
        expect(record.runId).toBeTruthy();
    });
});
