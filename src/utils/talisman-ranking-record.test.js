import { describe, test, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => ({ map: new Map(), fail: false }));
vi.mock('../core/storage.js', () => ({
    default: {
        getJSON: async (key) => {
            if (store.fail) throw new Error('db down');
            return store.map.has(key) ? store.map.get(key) : null;
        },
        update: async (key, mutate) => {
            if (store.fail) throw new Error('db down');
            const next = mutate(store.map.get(key), store.map.has(key));
            if (next === undefined) return { written: false, value: store.map.get(key) };
            store.map.set(key, next);
            return { written: true, value: next };
        },
    },
}));

const { ageText, buildRankingRecord, describeRecord, loadRankingRecord, readRecord, recordKey, saveRankingRecord } =
    await import('./talisman-ranking-record.js');

const COMBAT = '/talisman_types/combat';
const FOR_COMBAT = { kind: 'combat', zoneHrid: '/actions/combat/fly', zoneName: 'Smelly Planet', tier: 3 };
const row = (hrid, extra = {}) => ({ hrid, value: 10, byGrade: [1, 2, 3, 4, 5, 6], valuePct: 10, errPct: 1, ...extra });
const done = (extra = {}) => ({
    status: 'done',
    metricKey: 'dps',
    grade: 3,
    setGrade: 2,
    set: { grade: 4 },
    isSelf: true,
    rows: [
        row('/talisman_modifiers/armor'),
        row('/talisman_modifiers/smite', { special: true, name: 'Smite', detail: {} }),
    ],
    ...extra,
});
const build = (result = done(), extra = {}) =>
    buildRankingRecord(result, {
        characterId: 32030,
        typeHrid: COMBAT,
        metricLabel: 'DPS',
        forWhat: FOR_COMBAT,
        now: 1000,
        ...extra,
    });

beforeEach(() => {
    store.map = new Map();
    store.fail = false;
});

describe('what is kept', () => {
    test('only what the suggestion reads, aimed at the recommended set grade', () => {
        const record = build();
        expect(record).toMatchObject({
            v: 1,
            characterId: '32030',
            typeHrid: COMBAT,
            at: 1000,
            grade: 4,
            metricKey: 'dps',
        });
        expect(record.rows).toEqual([
            { hrid: '/talisman_modifiers/armor', value: 10, byGrade: [1, 2, 3, 4, 5, 6], valuePct: 10, errPct: 1 },
            {
                hrid: '/talisman_modifiers/smite',
                value: 10,
                byGrade: [1, 2, 3, 4, 5, 6],
                valuePct: 10,
                errPct: 1,
                special: true,
            },
        ]);
    });

    test('the grade falls back to the cap, then the simulated grade', () => {
        expect(build(done({ set: null })).grade).toBe(2);
        expect(build(done({ set: null, setGrade: undefined })).grade).toBe(3);
        expect(build(done({ set: null, setGrade: undefined, grade: 0 }))).toBeNull();
    });

    test("never another player's ranking, a stopped one, an empty one or one with nothing to say it was for", () => {
        expect(build(done({ isSelf: false }))).toBeNull();
        expect(build(done({ status: 'stopped' }))).toBeNull();
        expect(build(done({ rows: [] }))).toBeNull();
        expect(build(done(), { forWhat: null })).toBeNull();
        expect(build(done(), { characterId: null })).toBeNull();
    });

    test('flags and damaged numbers are kept or cut as read', () => {
        const record = build(
            done({
                rows: [
                    row('/talisman_modifiers/armor', {
                        noEffect: true,
                        gainUnreal: true,
                        byGrade: [1, NaN],
                        errPct: NaN,
                    }),
                ],
            })
        );
        expect(record.rows[0]).toEqual({
            hrid: '/talisman_modifiers/armor',
            value: 10,
            valuePct: 10,
            noEffect: true,
            gainUnreal: true,
        });
    });
});

describe('the store', () => {
    test('one key per character and type', () => {
        expect(recordKey(32030, COMBAT)).toBe('talismanLineRanking_32030_combat');
        expect(recordKey(7, '/talisman_types/skilling')).toBe('talismanLineRanking_7_skilling');
    });

    test('a saved ranking reads back', async () => {
        const record = build();
        expect(await saveRankingRecord(record)).toBe(true);
        expect(await loadRankingRecord(32030, COMBAT)).toEqual({ status: 'ok', record });
    });

    test('nothing saved reads as none; another character or type finds none', async () => {
        expect(await loadRankingRecord(32030, COMBAT)).toEqual({ status: 'none' });
        await saveRankingRecord(build());
        expect(await loadRankingRecord(99, COMBAT)).toEqual({ status: 'none' });
        expect(await loadRankingRecord(32030, '/talisman_types/skilling')).toEqual({ status: 'none' });
    });

    test('a newer ranking replaces an older one, and an older one never covers a newer', async () => {
        const first = build(done(), { now: 1000 });
        const second = build(done({ metricKey: 'xp' }), { now: 2000 });
        await saveRankingRecord(first);
        await saveRankingRecord(second);
        expect((await loadRankingRecord(32030, COMBAT)).record.metricKey).toBe('xp');
        // A slower run from another tab that started earlier lands last
        expect(await saveRankingRecord(first)).toBe(false);
        expect((await loadRankingRecord(32030, COMBAT)).record.at).toBe(2000);
    });

    test('a record of a version this build does not know, or damaged, is unreadable and never guessed at', async () => {
        store.map.set(recordKey(32030, COMBAT), { ...build(), v: 2 });
        expect(await loadRankingRecord(32030, COMBAT)).toEqual({ status: 'unreadable' });
        store.map.set(recordKey(32030, COMBAT), { v: 1, rows: 'x' });
        expect(await loadRankingRecord(32030, COMBAT)).toEqual({ status: 'unreadable' });
        // A newer-version record does not stop this build writing its own
        store.map.set(recordKey(32030, COMBAT), { ...build(), v: 2, at: 99999 });
        expect(await saveRankingRecord(build())).toBe(true);
    });

    test("a record filed under another character is not read as this one's", () => {
        expect(readRecord(build(), 99, COMBAT)).toBeNull();
        expect(readRecord(build(), 32030, '/talisman_types/skilling')).toBeNull();
        expect(readRecord(JSON.stringify(build()), 32030, COMBAT)).not.toBeNull();
        expect(readRecord('{not json', 32030, COMBAT)).toBeNull();
    });

    test('a store that fails: save says no, load says unreadable', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        store.fail = true;
        expect(await saveRankingRecord(build())).toBe(false);
        expect(await loadRankingRecord(32030, COMBAT)).toEqual({ status: 'unreadable' });
        errors.mockRestore();
    });
});

describe('words', () => {
    test('how long ago', () => {
        expect(ageText(10_000)).toBe('just now');
        expect(ageText(60_000)).toBe('1 minute ago');
        expect(ageText(5 * 60_000)).toBe('5 minutes ago');
        expect(ageText(3600_000)).toBe('1 hour ago');
        expect(ageText(47 * 3600_000)).toBe('47 hours ago');
        expect(ageText(10 * 24 * 3600_000)).toBe('10 days ago');
    });

    test('what it was for', () => {
        expect(describeRecord(build())).toBe('Smelly Planet T3, DPS, G4');
        const skilling = build(done(), {
            forWhat: { kind: 'action', actionHrid: '/actions/x', actionName: 'Foraging' },
        });
        expect(describeRecord(skilling)).toBe('Foraging, DPS, G4');
    });
});
