/**
 * Trial samples and building bonuses.
 *
 * Two claims here are load-bearing. A record from a previous week must never be
 * merged into this week's tiles (it is archived into the history instead),
 * because last week's tiers would be fitted into this week's growth curve and
 * every projection would inherit them. And an
 * unresolvable building bonus must come back as null, not zero: the panel prints
 * a caption off that distinction, and a zero would quietly present base figures
 * as final ones.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    store: {},
    clientData: {},
    buildingLevels: {},
    settings: {},
    failNextRead: false,
    // A dropped IndexedDB connection: reads say they could not be made
    unavailable: false,
    testServer: false,
    /** Runs once, just before the next write lands */
    beforeSet: null,
}));

vi.mock('../../utils/game-server.js', () => ({
    isTestServer: () => game.testServer === true,
    liveGameOrigin: (o) => o,
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (game.failNextRead) {
                game.failNextRead = false;
                throw new Error('IndexedDB is having a day');
            }
            return key in game.store ? game.store[key] : fallback;
        },
        tryGet: async (key) => {
            if (game.unavailable) return null;
            if (game.failNextRead) {
                game.failNextRead = false;
                throw new Error('IndexedDB is having a day');
            }
            return key in game.store
                ? { found: true, value: structuredClone(game.store[key]) }
                : { found: false, value: null };
        },
        set: async (key, value, _store, _immediate, options) => {
            // A write that lands later than it was asked for: a sync pull storing a value in between
            const intervening = game.beforeSet;
            game.beforeSet = null;
            intervening?.();
            // A folding write is handed what is stored when it lands, as the real one is
            game.store[key] = options?.fold ? (options.fold(game.store[key], value) ?? value) : value;
            return true;
        },
        delete: async (key) => {
            delete game.store[key];
            return true;
        },
        getAllKeys: async () => Object.keys(game.store),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get guildBuildingLevelMap() {
            return game.buildingLevels;
        },
        getInitClientData: () => game.clientData,
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback) },
}));

const {
    BUILDING_PATTERNS,
    GUILD_BUILDING_MAX_LEVEL,
    MAX_SAMPLES,
    buildingBonusFromDetail,
    emptyRecord,
    findBuildingHrid,
    guildTrialsStorageKey,
    loadTrialRecord,
    mergeTrialRecords,
    archiveCycle,
    clearTrialStorage,
    CLEAR_MARGIN_MS,
    MAX_ARCHIVED_CYCLES,
    isJunkTile,
    purgeJunkTiles,
    purgeLegacyTrialRecord,
    recordProvenance,
    recordServerTiers,
    probeBuildingDetailMap,
    readBuildingBonus,
    readBuildingRules,
    readPayoutBonuses,
    recordTileSample,
    saveTrialRecord,
    personalSlot,
    tilePersonalStats,
    adoptTilePersonal,
    adoptPersonalStats,
    loadWorkBases,
    saveWorkBases,
    scrubWaveObservations,
    loadTrialRoster,
    saveTrialRoster,
    trialRosterStorageKey,
    loadTrialStats,
    saveTrialStats,
    trialStatsStorageKey,
    tileKey,
    archiveEarlierCycles,
    rollRecordToWeek,
} = await import('./guild-trials-store.js');

const { NOTICE_BOARD_KEY, NOTICE_BOARD_NAME, NOTICE_BOARD_PERSONAL, NOTICE_BOARD_SAMPLES } =
    await import('./guild-notice-board.fixture.js');

const { parseCurrentTrialsData, TRIAL_MAX_TIER, trialWeekStart } = await import('./guild-trials-math.js');
const { tierTimingForecast } = await import('./guild-trial-tier-timing.js');
const CLEARS = await import('./guild-trial-tier-clears.fixture.js');
const { trialResultsOf } = await import('./guild-trial-results.js');

const now = Date.parse('2026-08-04T12:00:00Z');
const thisWeek = trialWeekStart(now);

beforeEach(() => {
    game.store = {};
    game.clientData = {};
    game.buildingLevels = {};
    game.settings = {};
    game.failNextRead = false;
    game.unavailable = false;
    game.testServer = false;
});

describe('keys', () => {
    test('a record is keyed by guild name, as the XP history is', () => {
        expect(guildTrialsStorageKey('Milky Way')).toBe('guildTrials_Milky Way');
    });

    test('before the guild is known the record has somewhere to go', () => {
        expect(guildTrialsStorageKey(null)).toBe('guildTrials_default');
    });

    test('a tile is keyed by kind as well as name', () => {
        expect(tileKey({ kind: 'combat', name: 'Trial Chameleon' })).toBe('combat::trial chameleon');
        expect(tileKey({ kind: 'skilling', name: 'Trial Chameleon' })).not.toBe(
            tileKey({ kind: 'combat', name: 'Trial Chameleon' })
        );
    });
});

describe('recording samples', () => {
    const tile = (overrides = {}) => ({
        name: 'Trial Chameleon',
        kind: 'combat',
        level: 140,
        tier: 5,
        readings: [{ current: 618_000, max: 618_000 }],
        ...overrides,
    });

    test('the first sample creates the tile', () => {
        const record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        const entry = record.tiles['combat::trial chameleon'];

        expect(entry.name).toBe('Trial Chameleon');
        expect(entry.kind).toBe('combat');
        expect(entry.tier).toBe(5);
        expect(entry.samples).toEqual([{ t: now, readings: [{ current: 618_000, max: 618_000 }] }]);
    });

    test('samples accumulate in time order', () => {
        let record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        record = recordTileSample(record, tile({ readings: [{ current: 400_000, max: 618_000 }] }), now + 5000);

        expect(record.tiles['combat::trial chameleon'].samples.map((sample) => sample.t)).toEqual([now, now + 5000]);
    });

    test('stated total points are kept as a timestamped series, even with no bar', () => {
        // A trial not joined sends a Trials-tab card with points but no reading —
        // the bar samples stay empty, but the point series grows so a loose rate
        // can be fitted for a trial you are not in.
        const carded = (points, extra = {}) => ({ name: 'Cooking', kind: 'skilling', tier: 2, points, ...extra });
        let record = recordTileSample(emptyRecord(thisWeek), carded(360), now);
        record = recordTileSample(record, carded(420), now + 5000);
        const entry = record.tiles['skilling::cooking'];

        expect(entry.samples).toEqual([]); // no bar readings arrived
        expect(entry.pointSamples).toEqual([
            { t: now, points: 360 },
            { t: now + 5000, points: 420 },
        ]);
    });

    test('a tier badge seen to move is timestamped, and the first sighting is not', () => {
        // The only rate signal a trial nobody here joined ever gives. A card
        // first opened already badged T16 says nothing about when T16 banked —
        // it may have been half an hour earlier — so only a badge watched
        // *changing* starts the clock.
        const carded = (tier, points) => ({ name: 'Milking', kind: 'skilling', tier, points });
        let record = recordTileSample(emptyRecord(thisWeek), carded(16, 2278), now);
        expect(record.tiles['skilling::milking'].tierSeenAt).toEqual({});

        // Watched: the card is read every render while the tab is open
        record = recordTileSample(record, carded(16, 2278), now + 240_000);
        record = recordTileSample(record, carded(17, 2412), now + 300_000);
        record = recordTileSample(record, carded(17, 2412), now + 560_000);
        record = recordTileSample(record, carded(18, 2550), now + 620_000);
        expect(record.tiles['skilling::milking'].tierSeenAt).toEqual({
            17: now + 300_000,
            18: now + 620_000,
        });

        // A redraw restating the badge does not move the timestamp it already has
        record = recordTileSample(record, carded(18, 2550), now + 700_000);
        expect(record.tiles['skilling::milking'].tierSeenAt[18]).toBe(now + 620_000);
    });

    test('a badge that moved while the tab was shut is a sighting, not a clear', () => {
        // T16 read, the tab shut, reopened twenty minutes later on T19. The
        // reopen is not when T19 banked, and pairing it with the watched T20
        // clear measured a slice of the interval — a rate several times too high
        const carded = (tier, points) => ({ name: 'Milking', kind: 'skilling', tier, points });
        let record = recordTileSample(emptyRecord(thisWeek), carded(15, 2150), now - 30_000);
        record = recordTileSample(record, carded(16, 2278), now);
        expect(record.tiles['skilling::milking'].tierSeenAt).toEqual({ 16: now });

        record = recordTileSample(record, carded(19, 2700), now + 20 * 60_000);
        expect(record.tiles['skilling::milking'].tierSeenAt).toEqual({ 16: now });

        // …but it restarts the watch, so the next move is timed
        record = recordTileSample(record, carded(20, 2850), now + 20 * 60_000 + 60_000);
        expect(record.tiles['skilling::milking'].tierSeenAt).toEqual({ 16: now, 20: now + 21 * 60_000 });
    });

    test('a tier another cycle this week already stamped is stamped again, and the merge keeps the new one', () => {
        // An earlier cycle of the same week stamped T17. This cycle's T17 clear,
        // watched, must be written — the old stamp used to block it for good —
        // and a read-merge-write against the stored copy must not bring the old
        // one back as the "earlier sighting"
        game.testServer = true;
        const carded = (tier) => ({ name: 'Milking', kind: 'skilling', tier, points: 0 });
        const old = now - 2 * 24 * 3_600_000;
        let record = recordTileSample(emptyRecord(thisWeek), carded(16), now - 30_000);
        record.tiles['skilling::milking'].tierSeenAt = { 17: old };
        record = recordTileSample(record, carded(17), now);
        expect(record.tiles['skilling::milking'].tierSeenAt[17]).toBe(now);

        const stored = {
            weekStart: thisWeek,
            tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', tierSeenAt: { 17: old } } },
        };
        expect(mergeTrialRecords(stored, record).tiles['skilling::milking'].tierSeenAt[17]).toBe(now);
        expect(mergeTrialRecords(record, stored).tiles['skilling::milking'].tierSeenAt[17]).toBe(now);
    });

    test('live keeps the earlier stamp of a tier, however far apart', () => {
        // Live runs one cycle a week: two stamps of one tier are one clear, and
        // a late one is a sighting that came late, never a newer cycle's
        const carded = (tier) => ({ name: 'Milking', kind: 'skilling', tier, points: 0 });
        const early = now - 2 * 3_600_000;
        let record = recordTileSample(emptyRecord(thisWeek), carded(16), now - 30_000);
        record.tiles['skilling::milking'].tierSeenAt = { 17: early };
        record = recordTileSample(record, carded(17), now);
        expect(record.tiles['skilling::milking'].tierSeenAt[17]).toBe(early);

        const late = {
            weekStart: thisWeek,
            tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', tierSeenAt: { 17: now } } },
        };
        expect(mergeTrialRecords(late, record).tiles['skilling::milking'].tierSeenAt[17]).toBe(early);
        expect(mergeTrialRecords(record, late).tiles['skilling::milking'].tierSeenAt[17]).toBe(early);
    });

    test('the last badge read survives a merge, latest wins', () => {
        const merged = mergeTrialRecords(
            {
                weekStart: thisWeek,
                tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', tierReadAt: 1000 } },
            },
            {
                weekStart: thisWeek,
                tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', tierReadAt: 4000 } },
            }
        );
        expect(merged.tiles['skilling::milking'].tierReadAt).toBe(4000);
    });

    test('a repeat at the same instant replaces rather than duplicates', () => {
        // The panel observer fires several times for one React render, and a
        // zero-span pair reads as an infinite rate
        let record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        record = recordTileSample(record, tile({ readings: [{ current: 1, max: 618_000 }] }), now);

        const samples = record.tiles['combat::trial chameleon'].samples;
        expect(samples).toHaveLength(1);
        expect(samples[0].readings[0].current).toBe(1);
    });

    test('a tier total is remembered once per tier, and every new tier is added', () => {
        let record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        record = recordTileSample(record, tile(), now + 1000);
        record = recordTileSample(
            record,
            tile({ tier: 6, level: 150, readings: [{ current: 700_000, max: 760_000 }] }),
            now + 2000
        );

        expect(record.tiles['combat::trial chameleon'].tiers).toEqual([
            { tier: 5, total: 618_000 },
            { tier: 6, total: 760_000 },
        ]);
    });

    test('a bar with no maximum contributes no tier observation', () => {
        const record = recordTileSample(emptyRecord(thisWeek), tile({ readings: [{ current: 5, max: 0 }] }), now);
        expect(record.tiles['combat::trial chameleon'].tiers).toEqual([]);
    });

    test('samples are capped so a whole hour of trial cannot grow without bound', () => {
        let record = emptyRecord(thisWeek);
        for (let index = 0; index < MAX_SAMPLES + 50; index += 1) {
            record = recordTileSample(record, tile(), now + index * 1000);
        }

        const samples = record.tiles['combat::trial chameleon'].samples;
        expect(samples).toHaveLength(MAX_SAMPLES);
        // The newest are the ones kept
        expect(samples[samples.length - 1].t).toBe(now + (MAX_SAMPLES + 49) * 1000);
    });

    test('the record handed in is not mutated', () => {
        const before = emptyRecord(thisWeek);
        recordTileSample(before, tile(), now);
        expect(before.tiles).toEqual({});
    });

    test('two trials live side by side', () => {
        let record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        record = recordTileSample(
            record,
            tile({ name: 'Trial Milking', kind: 'skilling', tier: 2, readings: [{ current: 10, max: 100 }] }),
            now
        );

        expect(Object.keys(record.tiles).sort()).toEqual(['combat::trial chameleon', 'skilling::trial milking']);
    });
});

describe('loading and saving', () => {
    test('a record from this week comes back', async () => {
        game.store['guildTrials_Milky Way'] = {
            weekStart: thisWeek,
            tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', samples: [] } },
        };
        const record = await loadTrialRecord('Milky Way', now);

        expect(record.weekStart).toBe(thisWeek);
        expect(Object.keys(record.tiles)).toEqual(['skilling::milking']);
    });

    test('the game’s lists survive a save and a load, and a record with none stays the shape it was', async () => {
        const scheduled = { skilling: { trials: ['alchemy', 'brewing'], at: thisWeek + 3_600_000 } };
        const slim = [{ weekStart: thisWeek - 7 * 24 * 3600_000, cycleFrom: null, skilling: ['alchemy'] }];
        const record = { weekStart: thisWeek, tiles: {}, guildName: 'Milky Way', scheduled, cycleTrials: slim };
        expect(await saveTrialRecord('Milky Way', record)).toBe(true);
        const stored = game.store['guildTrials_Milky Way'];
        expect(stored.scheduled).toEqual(scheduled);
        expect(stored.cycleTrials).toEqual(slim);

        const loaded = await loadTrialRecord('Milky Way', now);
        expect(loaded.scheduled).toEqual(scheduled);
        expect(loaded.cycleTrials).toEqual(slim);

        // A record from before the lists existed has neither, loaded or saved
        game.store['guildTrials_Milky Way'] = { weekStart: thisWeek, tiles: {}, guildName: 'Milky Way' };
        const old = await loadTrialRecord('Milky Way', now);
        expect(old).not.toHaveProperty('scheduled');
        expect(old).not.toHaveProperty('cycleTrials');
        await saveTrialRecord('Milky Way', old);
        expect(game.store['guildTrials_Milky Way']).not.toHaveProperty('scheduled');
        expect(game.store['guildTrials_Milky Way']).not.toHaveProperty('cycleTrials');
    });

    test('a record from last week is discarded, not merged', async () => {
        game.store['guildTrials_Milky Way'] = {
            weekStart: thisWeek - 7 * 24 * 3600_000,
            tiles: { a: { samples: [1, 2, 3] } },
        };
        const record = await loadTrialRecord('Milky Way', now);

        expect(record).toMatchObject({ weekStart: thisWeek, tiles: {} });
    });

    describe('last week is archived when the week rolls over', () => {
        const lastWeek = thisWeek - 7 * 24 * 3600_000;
        // A live week as it is left on disk: one card read on the Trials tab, one
        // trial filed off the guild payload alone
        const lastWeeksRecord = (extra = {}) => ({
            weekStart: lastWeek,
            guildName: 'Milky Way',
            tiles: {
                'combat::trial badger': {
                    name: 'Trial Badger',
                    kind: 'combat',
                    level: 150,
                    tier: 6,
                    points: 2240,
                    pointsByTier: { 6: 2240 },
                    samples: [{ t: lastWeek + 1000, readings: [{ current: 5, max: 10 }] }],
                    tiers: [],
                },
                'skilling::alchemy': {
                    name: 'Alchemy',
                    kind: 'skilling',
                    samples: [],
                    tiers: [],
                    pointsByTier: {},
                    tierSeenAt: {},
                    serverTier: 9,
                    serverTierAt: lastWeek + 2000,
                    serverDone: true,
                },
            },
            history: [],
            ...extra,
        });

        test('a load of last week’s record starts this week with last week in the history', async () => {
            game.store['guildTrials_Milky Way'] = lastWeeksRecord();
            const record = await loadTrialRecord('Milky Way', now);

            expect(record).toMatchObject({ weekStart: thisWeek, tiles: {}, guildName: 'Milky Way' });
            expect(record.history).toHaveLength(1);
            expect(record.history[0]).toMatchObject({
                reason: 'the week rolled over',
                weekStart: lastWeek,
                archivedAt: thisWeek,
            });
            expect(Object.keys(record.history[0].tiles).sort()).toEqual(['combat::trial badger', 'skilling::alchemy']);
        });

        test('another guild’s record is still discarded, not archived as this guild’s', async () => {
            game.store['guildTrials_Milky Way'] = lastWeeksRecord({ guildName: 'Andromeda' });
            const record = await loadTrialRecord('Milky Way', now);
            expect(record).toMatchObject({ weekStart: thisWeek, tiles: {}, history: [] });
        });

        test('two copies that rolled the week at different moments are one archive', () => {
            const tab = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            const device = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            expect(mergeTrialRecords(tab, device).history).toHaveLength(1);
            // …and a copy still holding last week merges into the same one
            expect(mergeTrialRecords(lastWeeksRecord(), tab).history).toHaveLength(1);
            expect(mergeTrialRecords(tab, lastWeeksRecord()).history).toHaveLength(1);
        });

        test('the fuller copy of the week wins its archive', () => {
            const partial = lastWeeksRecord();
            delete partial.tiles['skilling::alchemy'];
            const merged = mergeTrialRecords(
                rollRecordToWeek(partial, thisWeek),
                rollRecordToWeek(lastWeeksRecord(), thisWeek)
            );
            expect(Object.keys(merged.history[0].tiles)).toHaveLength(2);
        });

        test('this week’s tiles of the same trials are not dropped as stale copies of last week’s', () => {
            const rolled = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            const thisWeeks = {
                weekStart: thisWeek,
                tiles: {
                    // A Trials-tab read with no bar, and a payload-only tile
                    'combat::trial badger': { name: 'Trial Badger', kind: 'combat', tier: 2, samples: [], tiers: [] },
                    'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', samples: [], tiers: [], serverTier: 1 },
                },
            };
            const merged = mergeTrialRecords(rolled, thisWeeks);
            expect(Object.keys(merged.tiles).sort()).toEqual(['combat::trial badger', 'skilling::alchemy']);
        });

        test('a server tier filed into the archived week after the rollover survives a merge with the stored copy', () => {
            // The last hour ran past Friday 00:00: the payload moved Alchemy from 9 to 11 in the archive
            const stored = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            const updated = structuredClone(stored);
            Object.assign(updated.history[0].tiles['skilling::alchemy'], {
                serverTier: 11,
                serverTierAt: thisWeek + 5 * 60_000,
                tierSeenAt: { 11: thisWeek + 5 * 60_000 },
            });

            for (const merged of [mergeTrialRecords(stored, updated), mergeTrialRecords(updated, stored)]) {
                expect(merged.history).toHaveLength(1);
                const tiles = merged.history[0].tiles;
                expect(tiles['skilling::alchemy']).toMatchObject({
                    serverTier: 11,
                    serverTierAt: thisWeek + 5 * 60_000,
                });
                expect(tiles['skilling::alchemy'].tierSeenAt[11]).toBe(thisWeek + 5 * 60_000);
                // The card read in it is untouched
                expect(tiles['combat::trial badger']).toMatchObject({ tier: 6, points: 2240 });
            }
        });

        test('the copy that states more keeps a payload-only trial the other copy filed into the archive', () => {
            // The stored copy holds a fuller card (more samples); the other heard one more party
            const stored = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            stored.history[0].tiles['combat::trial badger'].samples.push({
                t: thisWeek - 60_000,
                readings: [{ current: 6, max: 10 }],
            });
            const updated = rollRecordToWeek(lastWeeksRecord(), thisWeek);
            delete updated.history[0].tiles['combat::trial badger'];
            updated.history[0].tiles['skilling::brewing'] = {
                name: 'Brewing',
                kind: 'skilling',
                samples: [],
                tiers: [],
                serverTier: 0,
                serverTierAt: thisWeek + 5 * 60_000,
            };
            const tiles = mergeTrialRecords(stored, updated).history[0].tiles;
            expect(tiles['combat::trial badger'].samples).toHaveLength(2);
            expect(tiles['skilling::brewing']).toMatchObject({ serverTier: 0 });
        });

        test('a stale device’s record from weeks ago never pushes the newer weeks out of the capped history', () => {
            const WEEK = 7 * 24 * 3600_000;
            const archive = (weeksAgo) => ({
                archivedAt: thisWeek - (weeksAgo - 1) * WEEK,
                reason: 'the week rolled over',
                weekStart: thisWeek - weeksAgo * WEEK,
                tiles: { 'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', serverTier: weeksAgo } },
            });
            // This device: the last four weeks, oldest first, as the archive writes them
            const current = { ...emptyRecord(thisWeek), history: [4, 3, 2, 1].map(archive) };
            // A device last used four weeks ago, still holding weeks seven to five
            const stale = { ...emptyRecord(thisWeek - 4 * WEEK), history: [7, 6, 5].map(archive) };

            const weeksAgo = (merged) => merged.history.map((cycle) => (thisWeek - cycle.weekStart) / WEEK);
            expect(weeksAgo(mergeTrialRecords(current, stale))).toEqual([4, 3, 2, 1]);
            expect(weeksAgo(mergeTrialRecords(stale, current))).toEqual([4, 3, 2, 1]);
        });

        test('the archive keeps the history cap', () => {
            const held = Array.from({ length: MAX_ARCHIVED_CYCLES }, (unused, index) => ({
                archivedAt: lastWeek - (index + 1) * 7 * 24 * 3600_000,
                reason: 'the week rolled over',
                weekStart: lastWeek - (index + 1) * 7 * 24 * 3600_000,
                tiles: { x: {} },
            }));
            const rolled = rollRecordToWeek(lastWeeksRecord({ history: held }), thisWeek);
            expect(rolled.history).toHaveLength(MAX_ARCHIVED_CYCLES);
            expect(rolled.history[rolled.history.length - 1].weekStart).toBe(lastWeek);
        });
    });

    test('no record at all is a fresh one for this week', async () => {
        expect(await loadTrialRecord('Milky Way', now)).toMatchObject({ weekStart: thisWeek, tiles: {} });
    });

    test('a storage failure is "unreadable", not a fresh record and not a crash', async () => {
        // A fresh record taken for the truth here is what used to be written
        // back over the stored week
        game.failNextRead = true;
        expect(await loadTrialRecord('Milky Way', now)).toBeNull();
        game.unavailable = true;
        expect(await loadTrialRecord('Milky Way', now)).toBeNull();
    });

    test('saving round-trips', async () => {
        const record = recordTileSample(
            emptyRecord(thisWeek),
            { name: 'Trial Swarm', kind: 'combat', tier: 3, level: 120, readings: [{ current: 1, max: 2 }] },
            now
        );
        expect(await saveTrialRecord('Milky Way', record)).toBe(true);
        expect(await loadTrialRecord('Milky Way', now)).toMatchObject({ tiles: record.tiles });
    });

    test('the cycle boundary survives a load and a merge, the later one winning', async () => {
        game.store['guildTrials_Milky Way'] = { weekStart: thisWeek, tiles: {}, cycleStart: 1_000 };
        expect((await loadTrialRecord('Milky Way', now)).cycleStart).toBe(1_000);

        expect(
            mergeTrialRecords({ weekStart: 5, tiles: {}, cycleStart: 1_000 }, { weekStart: 5, tiles: {} })
        ).toMatchObject({ cycleStart: 1_000 });
        expect(
            mergeTrialRecords(
                { weekStart: 5, tiles: {}, cycleStart: 1_000 },
                { weekStart: 5, tiles: {}, cycleStart: 2_000 }
            )
        ).toMatchObject({ cycleStart: 2_000 });
        expect(
            mergeTrialRecords({ weekStart: 4, tiles: {}, cycleStart: 9 }, { weekStart: 5, tiles: {} })
        ).not.toHaveProperty('cycleStart');
        expect(mergeTrialRecords({ weekStart: 5, tiles: {} }, { weekStart: 5, tiles: {} })).not.toHaveProperty(
            'cycleStart'
        );
    });

    test('a backward correction within one cycle survives a merge with the stale stored boundary', () => {
        const stored = { weekStart: 5, tiles: {}, cycleStart: 10_000_000, cycleStartAt: 100 };
        const corrected = { weekStart: 5, tiles: {}, cycleStart: 9_900_000, cycleStartAt: 200 };
        expect(mergeTrialRecords(stored, corrected)).toMatchObject({ cycleStart: 9_900_000, cycleStartAt: 200 });
        // Either side can be the one in hand: the write stamp decides, not the argument order
        expect(mergeTrialRecords(corrected, stored)).toMatchObject({ cycleStart: 9_900_000, cycleStartAt: 200 });
        // A forward correction is the same rule
        expect(mergeTrialRecords(corrected, { ...stored, cycleStartAt: 300 })).toMatchObject({
            cycleStart: 10_000_000,
        });
    });

    test('a genuinely newer cycle still wins over an older boundary written later', () => {
        const older = { weekStart: 5, tiles: {}, cycleStart: 1_000_000, cycleStartAt: 900 };
        const newer = { weekStart: 5, tiles: {}, cycleStart: 1_000_000 + 3 * 3_600_000, cycleStartAt: 100 };
        expect(mergeTrialRecords(older, newer)).toMatchObject({ cycleStart: newer.cycleStart, cycleStartAt: 100 });
        expect(mergeTrialRecords(newer, older)).toMatchObject({ cycleStart: newer.cycleStart });
    });

    test('a boundary with no write stamp falls back to the later value, and the stamp is carried', async () => {
        expect(
            mergeTrialRecords(
                { weekStart: 5, tiles: {}, cycleStart: 10_000_000 },
                { weekStart: 5, tiles: {}, cycleStart: 9_900_000, cycleStartAt: 200 }
            )
        ).toMatchObject({ cycleStart: 10_000_000 });
        expect(
            mergeTrialRecords({ weekStart: 5, tiles: {} }, { weekStart: 5, tiles: {}, cycleStartAt: 5 })
        ).not.toHaveProperty('cycleStartAt');
        game.store['guildTrials_Milky Way'] = { weekStart: thisWeek, tiles: {}, cycleStart: 1_000, cycleStartAt: 50 };
        expect(await loadTrialRecord('Milky Way', now)).toMatchObject({ cycleStart: 1_000, cycleStartAt: 50 });
        expect(
            mergeTrialRecords({ weekStart: 4, tiles: {} }, { weekStart: 5, tiles: {}, cycleStart: 7, cycleStartAt: 8 })
        ).toMatchObject({
            cycleStart: 7,
            cycleStartAt: 8,
        });
    });
});

describe('the personal half of a guild-keyed record', () => {
    /** An In Progress card carrying the footer's own figures */
    const footer = (personal, overrides = {}) => ({
        name: 'Foraging',
        kind: 'skilling',
        tier: 4,
        personalTier: 5,
        readings: [{ current: 10, max: 100 }],
        personal,
        ...overrides,
    });

    const forageTile = (record) => record.tiles['skilling::foraging'];

    test('two characters in one guild keep their own figures', () => {
        // The record is keyed by guild name and must stay that way — the
        // samples are the guild's. The footer's Success Rate is not: merging
        // both alts' into one block fitted the decline model across two players
        let record = recordTileSample(emptyRecord(thisWeek), footer({ 'Success Rate': '49.6%' }), now, 111);
        record = recordTileSample(record, footer({ 'Success Rate': '8.0%' }), now + 5000, 222);

        const tile = forageTile(record);
        expect(tilePersonalStats(tile, 111).personal['Success Rate']).toBe('49.6%');
        expect(tilePersonalStats(tile, 222).personal['Success Rate']).toBe('8.0%');
        expect(tilePersonalStats(tile, 111).personalByTier['5']['Success Rate']).toBe('49.6%');
        expect(tilePersonalStats(tile, 222).personalByTier['5']['Success Rate']).toBe('8.0%');

        // …while the guild's own half is still shared between them
        expect(tile.samples).toHaveLength(2);
    });

    test('a character with no readings of its own is told so, not handed somebody else’s', () => {
        const record = recordTileSample(emptyRecord(thisWeek), footer({ 'Success Rate': '49.6%' }), now, 111);
        expect(tilePersonalStats(forageTile(record), 333)).toEqual({ personal: {}, personalByTier: {} });
    });

    test('one character’s repeated readings still merge field by field', () => {
        let record = recordTileSample(emptyRecord(thisWeek), footer({ 'Work Power': '161' }), now, 111);
        record = recordTileSample(record, footer({ 'Success Rate': '49.6%' }), now + 5000, 111);

        expect(tilePersonalStats(forageTile(record), 111).personal).toEqual({
            'Work Power': '161',
            'Success Rate': '49.6%',
        });
    });

    test('a legacy record’s personal half survives to the first character that reads it', async () => {
        game.store['guildTrials_Milky Way'] = {
            weekStart: thisWeek,
            guildName: 'Milky Way',
            guildId: 'g1',
            tiles: {
                'skilling::foraging': {
                    name: 'Foraging',
                    kind: 'skilling',
                    samples: [{ t: now, readings: [{ current: 10, max: 100 }] }],
                    personal: { 'Success Rate': '49.6%' },
                    personalByTier: { 5: { 'Success Rate': '49.6%' } },
                },
            },
        };

        // It was almost certainly this character's — nobody else has opened the
        // tab in a build that could file it anywhere else — so the forecast it
        // has been building all hour is kept rather than dropped
        const first = await loadTrialRecord('Milky Way', now, 111, { guildId: 'g1' });
        expect(tilePersonalStats(forageTile(first), 111).personal['Success Rate']).toBe('49.6%');
        expect(tilePersonalStats(forageTile(first), 111).personalByTier['5']['Success Rate']).toBe('49.6%');
        // Adopted on disk, not only in hand
        expect(forageTile(game.store['guildTrials_Milky Way']).personal).toBeUndefined();

        // …and the alt through the same door afterwards inherits nothing
        const second = await loadTrialRecord('Milky Way', now, 222, { guildId: 'g1' });
        expect(tilePersonalStats(forageTile(second), 222)).toEqual({ personal: {}, personalByTier: {} });
        // while the first character still has what it claimed
        expect(tilePersonalStats(forageTile(second), 111).personal['Success Rate']).toBe('49.6%');
    });

    test('an un-adopted tile answers with its own figures, so nothing is lost before the migration runs', () => {
        const tile = { name: 'Foraging', personal: { 'Work Power': '161' }, personalByTier: { 5: {} } };
        expect(tilePersonalStats(tile, 111).personal['Work Power']).toBe('161');
        expect(tilePersonalStats(tile).personal['Work Power']).toBe('161');
    });

    test('a character that already has its own slot inherits nothing', () => {
        const tile = {
            name: 'Foraging',
            personal: { 'Success Rate': '8.0%' },
            personalByCharacter: { 111: { personal: { 'Success Rate': '49.6%' }, personalByTier: {} } },
        };
        const { tile: after, changed } = adoptTilePersonal(tile, 111);
        expect(changed).toBe(false);
        expect(tilePersonalStats(after, 111).personal['Success Rate']).toBe('49.6%');
    });

    test('with no character known there is nothing to adopt to', () => {
        expect(personalSlot(null)).toBe('default');
        const record = { tiles: { a: { personal: { x: '1' } } } };
        expect(adoptPersonalStats(record, null).changed).toBe(false);
    });

    test('a merge keeps both characters’ figures apart', () => {
        const base = recordTileSample(emptyRecord(thisWeek), footer({ 'Success Rate': '49.6%' }), now, 111);
        const incoming = recordTileSample(emptyRecord(thisWeek), footer({ 'Success Rate': '8.0%' }), now + 5000, 222);

        const merged = mergeTrialRecords(base, incoming);
        expect(tilePersonalStats(forageTile(merged), 111).personal['Success Rate']).toBe('49.6%');
        expect(tilePersonalStats(forageTile(merged), 222).personal['Success Rate']).toBe('8.0%');
    });

    test('the guild identity checks are untouched by the split', async () => {
        expect(recordProvenance({ guildId: 'g1' }, { guildId: 'g2' })).toBe('foreign');
        expect(recordProvenance({ guildName: 'Milky Way' }, { guildName: 'milky way' })).toBe('own');

        // A foreign record is still discarded whole, personal half included
        game.store['guildTrials_New Guild'] = {
            weekStart: thisWeek,
            guildId: 'old-guild',
            tiles: {
                'skilling::foraging': { name: 'Foraging', samples: [], personal: { 'Success Rate': '49.6%' } },
            },
        };
        const record = await loadTrialRecord('New Guild', now, 111, { guildId: 'new-guild' });
        expect(record.tiles).toEqual({});

        // …and adoption leaves the stamp exactly as it found it
        const stamped = { weekStart: thisWeek, guildId: 'g1', guildName: 'Milky Way', tiles: {} };
        expect(adoptPersonalStats(stamped, 111).record).toEqual(stamped);
    });
});

describe('provenance, and healing what is already stored', () => {
    test('a record naming another guild is not this guild\u2019s', () => {
        // The reported failure lived exactly here: the poisoned copy had been
        // adopted onto the *new* guild's own key, so nothing about keying could
        // reach it. What it could not fake is which guild it was recorded in.
        expect(recordProvenance({ guildId: 'g1' }, { guildId: 'g2' })).toBe('foreign');
        expect(recordProvenance({ guildName: 'Old Guild' }, { guildName: 'New Guild' })).toBe('foreign');
        expect(recordProvenance({ guildId: 'g1' }, { guildId: 'g1' })).toBe('own');
        expect(recordProvenance({ guildName: 'Milky Way' }, { guildName: 'milky way' })).toBe('own');
    });

    test('a record from before provenance existed is unknown, not foreign', () => {
        // Discarding these outright would throw away every correct record the
        // moment this shipped. They are settled by the panel instead
        expect(recordProvenance({ tiles: {} }, { guildId: 'g1' })).toBe('unknown');
        expect(recordProvenance({ guildId: 'g1' }, {})).toBe('unknown');
        expect(recordProvenance(null, {})).toBe('unknown');
    });

    test('loading refuses a record belonging to another guild', async () => {
        game.store['guildTrials_New Guild'] = {
            weekStart: thisWeek,
            guildId: 'old-guild',
            tiles: { 'skilling::milking': { name: 'Milking', samples: [{ t: 1, readings: [] }] } },
        };

        const record = await loadTrialRecord('New Guild', now, null, { guildId: 'new-guild' });
        expect(record.tiles).toEqual({});
    });

    test('a record that names this guild is loaded as ever', async () => {
        game.store['guildTrials_New Guild'] = {
            weekStart: thisWeek,
            guildId: 'new-guild',
            tiles: { 'skilling::milking': { name: 'Milking', samples: [] } },
        };

        const record = await loadTrialRecord('New Guild', now, null, { guildId: 'new-guild' });
        expect(Object.keys(record.tiles)).toEqual(['skilling::milking']);
    });

    test('saving stamps which guild the record belongs to', async () => {
        await saveTrialRecord('Milky Way', emptyRecord(thisWeek), null, { guildId: 'g1' });
        expect(game.store['guildTrials_Milky Way']).toMatchObject({ guildId: 'g1', guildName: 'Milky Way' });
    });

    test('the legacy shared bucket is purged', async () => {
        game.store['guildTrials_default'] = { weekStart: thisWeek, tiles: {} };
        expect(await purgeLegacyTrialRecord()).toBe(true);
        expect(game.store['guildTrials_default']).toBeUndefined();
    });

    test('the escape hatch clears trial keys and leaves the XP history alone', async () => {
        game.store['guildTrials_Milky Way'] = { weekStart: thisWeek, tiles: {} };
        game.store['guildTrials_char_30404'] = { weekStart: thisWeek, tiles: {} };
        game.store['guildTrialSession_Milky Way'] = { startedAt: 1 };
        game.store['guildXP_Milky Way'] = { 'Milky Way': [{ t: 1, xp: 2 }] };

        const { removed } = await clearTrialStorage();

        expect(removed.sort()).toEqual([
            'guildTrialSession_Milky Way',
            'guildTrials_Milky Way',
            'guildTrials_char_30404',
        ]);
        // Months of guild XP, nothing to do with trials
        expect(game.store['guildXP_Milky Way']).toBeTruthy();
    });
});

describe('a clear survives a sync pull', () => {
    const KEY = 'guildTrials_Milky Way';
    const CLEAR_NOW = thisWeek + 1_000_000;
    const CLEAR_AT = CLEAR_NOW - 5 * 60_000;
    const sample = (t) => ({ t, readings: [{ current: t % 1000, max: 4000 }] });
    const record = (times, guildName = 'Milky Way', extra = {}) => ({
        weekStart: thisWeek,
        guildName,
        tiles: {
            'skilling::milking': { name: 'Milking', kind: 'skilling', tier: 2, samples: times.map(sample), tiers: [] },
        },
        history: [],
        trialResults: [],
        ...extra,
    });
    const timesIn = (stored) => (stored?.tiles?.['skilling::milking']?.samples || []).map((s) => s.t);

    test('the cleared key is stamped, not deleted, and the stub loads as an empty week', async () => {
        game.store[KEY] = record([thisWeek + 1, thisWeek + 2]);
        await clearTrialStorage(CLEAR_NOW);

        expect(game.store[KEY]).toMatchObject({ clearedAt: CLEAR_AT, tiles: {}, guildName: 'Milky Way' });
        expect(await loadTrialRecord('Milky Way', now)).toMatchObject({ weekStart: thisWeek, tiles: {} });
    });

    test('a pull of the pre-clear copy leaves the cleared data gone', async () => {
        const preClear = record([thisWeek + 1, thisWeek + 2], 'Milky Way', {
            history: [{ archivedAt: thisWeek - 5, reason: 'x', weekStart: thisWeek - 1, tiles: {} }],
        });
        game.store[KEY] = preClear;
        await clearTrialStorage(CLEAR_NOW);

        const pulled = mergeTrialRecords(game.store[KEY], structuredClone(preClear));

        expect(pulled.tiles).toEqual({});
        expect(pulled.history).toEqual([]);
        expect(pulled.clearedAt).toBe(CLEAR_AT);
    });

    test('a device that never saw the clear learns it from the folded record', async () => {
        game.store[KEY] = record([thisWeek + 1, thisWeek + 2]);
        await clearTrialStorage(CLEAR_NOW);
        const stamped = game.store[KEY];

        const other = mergeTrialRecords(record([thisWeek + 1, thisWeek + 2]), stamped);

        expect(other.tiles).toEqual({});
        expect(other.clearedAt).toBe(CLEAR_AT);
    });

    test('samples recorded after the clear survive the fold, older ones in the same tile do not', async () => {
        const after = CLEAR_AT + 5_000;
        game.store[KEY] = record([thisWeek + 1]);
        await clearTrialStorage(CLEAR_NOW);

        const pulled = mergeTrialRecords(game.store[KEY], record([thisWeek + 1, after]));

        expect(timesIn(pulled)).toEqual([after]);
    });

    test('a save from a tab still holding pre-clear samples does not write them back', async () => {
        const after = CLEAR_AT + 5_000;
        game.store[KEY] = record([thisWeek + 1, thisWeek + 2]);
        await clearTrialStorage(CLEAR_NOW);

        expect(await saveTrialRecord('Milky Way', record([thisWeek + 1, thisWeek + 2, after]))).toBe(true);

        expect(timesIn(game.store[KEY])).toEqual([after]);
        expect(game.store[KEY].clearedAt).toBe(CLEAR_AT);
    });

    test('an as-is write keeps the stored clear epoch', async () => {
        game.store[KEY] = record([thisWeek + 1]);
        await clearTrialStorage(CLEAR_NOW);

        expect(await saveTrialRecord('Milky Way', record([CLEAR_AT + 1]), null, { overwrite: true })).toBe(true);

        expect(game.store[KEY].clearedAt).toBe(CLEAR_AT);
        expect(timesIn(game.store[KEY])).toEqual([CLEAR_AT + 1]);
    });

    test('memory read from a stamped character key does not cut a never-cleared guild key', async () => {
        const CHAR = 'guildTrials_char_30404';
        const after = CLEAR_AT + 5_000;
        // The character's key was cleared, then recorded into again
        game.store[CHAR] = record([after], null, { clearedAt: CLEAR_AT });
        // The guild's own key never was
        game.store[KEY] = record([thisWeek + 1, thisWeek + 2]);

        const memory = await loadTrialRecord(null, now, 30404);
        expect(timesIn(memory)).toEqual([after]);
        // Whatever stamp memory carries, even one put on it by hand, is not the guild key's
        expect(await saveTrialRecord('Milky Way', { ...memory, clearedAt: CLEAR_AT })).toBe(true);

        expect(timesIn(game.store[KEY])).toEqual([thisWeek + 1, thisWeek + 2, after]);
        expect(game.store[KEY]).not.toHaveProperty('clearedAt');
    });

    test('the epoch is set back by the clock margin', async () => {
        game.store[KEY] = record([thisWeek + 1]);
        await clearTrialStorage(CLEAR_NOW);

        expect(game.store[KEY].clearedAt).toBe(CLEAR_NOW - CLEAR_MARGIN_MS);
        // Recorded a minute before the clear by a clock a little behind: kept
        expect(timesIn(mergeTrialRecords(game.store[KEY], record([CLEAR_NOW - 60_000])))).toEqual([CLEAR_NOW - 60_000]);
    });

    test('an archive made after the clear from pre-clear tiles is dropped, its newer tiles kept', () => {
        const stub = { ...record([]), tiles: {}, weekStart: null, clearedAt: CLEAR_AT };
        const tile = (times, name) => ({ name, kind: 'skilling', tier: 1, samples: times.map(sample), tiers: [] });
        const archive = (tiles) => ({ archivedAt: CLEAR_NOW + 60_000, reason: 'x', weekStart: thisWeek, tiles });
        const stale = record([], 'Milky Way', {
            history: [archive({ 'skilling::a': tile([thisWeek + 1], 'A') })],
        });
        expect(mergeTrialRecords(stub, stale).history).toEqual([]);

        const mixed = record([], 'Milky Way', {
            history: [archive({ 'skilling::a': tile([thisWeek + 1], 'A'), 'skilling::b': tile([CLEAR_AT + 9], 'B') })],
        });
        const kept = mergeTrialRecords(stub, mixed).history;
        expect(kept).toHaveLength(1);
        expect(Object.keys(kept[0].tiles)).toEqual(['skilling::b']);
    });

    test('results of a cleared trial archived after the clear are dropped, a newer one is kept', () => {
        const stub = { ...record([]), tiles: {}, weekStart: null, clearedAt: CLEAR_AT };
        const result = (trial, serverTierAt) => ({
            weekStart: thisWeek,
            cycleFrom: null,
            archivedAt: CLEAR_NOW + 60_000,
            trial,
            kind: 'skilling',
            name: trial,
            cardTier: 3,
            serverTier: 3,
            serverTierAt,
        });
        const stale = record([], 'Milky Way', {
            trialResults: [result('alchemy', thisWeek + 5), result('brewing', CLEAR_AT + 5)],
        });

        const kept = mergeTrialRecords(stub, stale).trialResults.map((r) => r.trial);

        expect(kept).toEqual(['brewing']);
    });

    test('an archive filed before the clear that gained a later statement survives, with its result', () => {
        const stub = { ...record([]), tiles: {}, weekStart: null, clearedAt: CLEAR_AT };
        const laterAt = CLEAR_AT + 30_000;
        const cycle = {
            archivedAt: CLEAR_AT - 60_000,
            reason: 'x',
            weekStart: thisWeek,
            tiles: {
                'skilling::a': {
                    name: 'A',
                    kind: 'skilling',
                    tier: 1,
                    samples: [sample(thisWeek + 1)],
                    serverTierAt: laterAt,
                },
            },
        };
        const result = {
            weekStart: thisWeek,
            cycleFrom: null,
            archivedAt: CLEAR_AT - 60_000,
            trial: 'alchemy',
            kind: 'skilling',
            name: 'Alchemy',
            cardTier: 3,
            serverTier: 3,
            serverTierAt: laterAt,
        };
        const folded = mergeTrialRecords(stub, record([], 'Milky Way', { history: [cycle], trialResults: [result] }));

        expect(folded.history).toHaveLength(1);
        expect(folded.history[0].tiles['skilling::a'].samples).toEqual([]);
        expect(folded.history[0].tiles['skilling::a'].serverTierAt).toBe(laterAt);
        expect(folded.trialResults.map((r) => r.trial)).toContain('alchemy');
    });

    test('a stub stays cleared across a week roll', async () => {
        game.store[KEY] = record([thisWeek + 1]);
        await clearTrialStorage(CLEAR_NOW);
        const nextWeek = now + 7 * 24 * 3600_000;

        const loaded = await loadTrialRecord('Milky Way', nextWeek);
        expect(loaded.tiles).toEqual({});
        expect(await saveTrialRecord('Milky Way', loaded)).toBe(true);
        expect(game.store[KEY].clearedAt).toBe(CLEAR_AT);
        expect(game.store[KEY].tiles).toEqual({});
    });

    test('a load applies the stored stamp, so a record written after the clear shows no cleared tiles', async () => {
        game.store[KEY] = record([thisWeek + 1, CLEAR_AT + 7], 'Milky Way', { clearedAt: CLEAR_AT });

        const loaded = await loadTrialRecord('Milky Way', now);

        expect(timesIn(loaded)).toEqual([CLEAR_AT + 7]);
        // The stub itself loads as an empty week
        game.store[KEY] = { weekStart: null, tiles: {}, clearedAt: CLEAR_AT, guildName: 'Milky Way' };
        expect(await loadTrialRecord('Milky Way', now)).toMatchObject({ weekStart: thisWeek, tiles: {} });
    });

    test('an as-is write does not overwrite a stamp that lands between its probe and its set', async () => {
        game.store[KEY] = record([thisWeek + 1]);
        const memory = record([thisWeek + 1, CLEAR_AT + 7]);
        // A pull stores a stamped copy after the write has probed storage
        game.beforeSet = () => {
            game.store[KEY] = { weekStart: null, tiles: {}, clearedAt: CLEAR_AT, guildName: 'Milky Way' };
        };

        expect(await saveTrialRecord('Milky Way', memory, null, { overwrite: true })).toBe(true);

        expect(game.store[KEY].clearedAt).toBe(CLEAR_AT);
        expect(timesIn(game.store[KEY])).toEqual([CLEAR_AT + 7]);
    });

    test('an as-is write leaves out what the stored stamp clears', async () => {
        game.store[KEY] = { weekStart: null, tiles: {}, clearedAt: CLEAR_AT, guildName: 'Milky Way' };

        const memory = record([thisWeek + 1, CLEAR_AT + 7]);
        expect(await saveTrialRecord('Milky Way', memory, null, { overwrite: true })).toBe(true);

        expect(timesIn(game.store[KEY])).toEqual([CLEAR_AT + 7]);
    });

    test('a record no clear has touched folds as it did, with no epoch added', () => {
        const folded = mergeTrialRecords(record([1, 2]), record([2, 3]));

        expect(timesIn(folded)).toEqual([1, 2, 3]);
        expect(folded).not.toHaveProperty('clearedAt');
    });
});

describe('archiving a finished cycle', () => {
    /**
     * A record with one tile that has been sampled.
     * @param {number[]} times - Sample times
     * @returns {Object} The record
     */
    const sampled = (times) => ({
        weekStart: thisWeek,
        tiles: {
            'skilling::milking': {
                name: 'Milking',
                kind: 'skilling',
                tier: 2,
                samples: times.map((t) => ({ t, readings: [{ current: t, max: 4000 }] })),
                tiers: [],
            },
        },
    });

    test('the tiles are put away rather than thrown away', () => {
        const before = sampled([10, 20]);
        const after = archiveCycle(before, 'a new cycle is scheduled', now);

        expect(after.tiles).toEqual({});
        expect(after.history).toHaveLength(1);
        expect(after.history[0]).toMatchObject({ reason: 'a new cycle is scheduled', archivedAt: now });
        expect(Object.keys(after.history[0].tiles)).toEqual(['skilling::milking']);
    });

    test('archiving nothing adds no entry', () => {
        const after = archiveCycle(emptyRecord(thisWeek), 'nothing to keep', now);
        expect(after.history).toEqual([]);
    });

    test('the accuracy summary rides along with the tiles when there is one', () => {
        const accuracy = {
            elite: { at: 5, players: 2, matched: 2, unmatched: 0, measuredOnly: 0, metrics: {} },
        };
        const after = archiveCycle(sampled([10]), 'a new cycle is scheduled', now, { accuracy });
        expect(after.history[0].accuracy).toEqual(accuracy);
    });

    test('no accuracy leaves no key, so an old archive and an empty one stay different', () => {
        // The trend view's whole tolerance for old archives rests on this: an
        // entry with no `accuracy` key is "written before this existed", never
        // "measured nothing"
        const plain = archiveCycle(sampled([10]), 'a new cycle is scheduled', now);
        expect(plain.history[0]).not.toHaveProperty('accuracy');

        const empty = archiveCycle(sampled([10]), 'a new cycle is scheduled', now, { accuracy: {} });
        expect(empty.history[0]).not.toHaveProperty('accuracy');
    });

    test('an archive written by the old three-argument call still works', () => {
        const after = archiveCycle(sampled([10]), 'a new cycle is scheduled', now);
        expect(after.history[0].tiles).toBeDefined();
    });

    test('archiving a week already held keeps one entry, the one that states more', () => {
        const withPoints = (record, points) => ({
            ...record,
            tiles: { 'skilling::milking': { ...record.tiles['skilling::milking'], points } },
        });
        let held = archiveCycle(withPoints(sampled([10, 20]), 840), 'a new cycle is scheduled', now);

        // Zeroed cards sampled back into the same week's record and archived
        // again, pass after pass
        for (let pass = 1; pass <= MAX_ARCHIVED_CYCLES + 2; pass += 1) {
            held = archiveCycle({ ...held, tiles: sampled([pass]).tiles }, 'a new cycle is scheduled', now + pass);
        }
        expect(held.history).toHaveLength(1);
        expect(held.history[0].tiles['skilling::milking'].points).toBe(840);

        // A fuller reading of the same week does replace it…
        const fuller = archiveCycle(withPoints({ ...held, ...sampled([30]) }, 1200), 'a new cycle is scheduled', now);
        expect(fuller.history).toHaveLength(1);
        expect(fuller.history[0].tiles['skilling::milking'].points).toBe(1200);

        // …and another week is its own entry
        const nextWeek = archiveCycle(
            { ...sampled([40]), history: fuller.history, weekStart: thisWeek + 7 * 24 * 60 * 60 * 1000 },
            'a new cycle is scheduled',
            now
        );
        expect(nextWeek.history).toHaveLength(2);
    });

    test('only the last few cycles are kept', () => {
        let held = sampled([10]);
        for (let cycle = 0; cycle < MAX_ARCHIVED_CYCLES + 3; cycle += 1) {
            held = archiveCycle(held, `cycle ${cycle}`, now + cycle);
            held.tiles = sampled([cycle]).tiles;
        }
        expect(held.history.length).toBeLessThanOrEqual(MAX_ARCHIVED_CYCLES);
    });
});

describe('finding a building', () => {
    test('matches however the hrid is punctuated', () => {
        const levels = {
            '/guild_buildings/builders_hall': 4,
            '/guild_buildings/treasury': 2,
            '/guild_buildings/skilling_encampment': 1,
            '/guild_buildings/combat_encampment': 3,
        };

        expect(findBuildingHrid(levels, BUILDING_PATTERNS.buildersHall)).toBe('/guild_buildings/builders_hall');
        expect(findBuildingHrid(levels, BUILDING_PATTERNS.treasury)).toBe('/guild_buildings/treasury');
        expect(findBuildingHrid(levels, BUILDING_PATTERNS.skillingEncampment)).toBe(
            '/guild_buildings/skilling_encampment'
        );
        expect(findBuildingHrid(levels, BUILDING_PATTERNS.combatEncampment)).toBe('/guild_buildings/combat_encampment');
    });

    test('a different spelling of the same building still matches', () => {
        expect(findBuildingHrid({ '/guild_buildings/buildersHall': 1 }, BUILDING_PATTERNS.buildersHall)).toBe(
            '/guild_buildings/buildersHall'
        );
    });

    test('a building the guild has not built is not found', () => {
        expect(findBuildingHrid({ '/guild_buildings/treasury': 1 }, BUILDING_PATTERNS.buildersHall)).toBeNull();
        expect(findBuildingHrid(null, BUILDING_PATTERNS.treasury)).toBeNull();
    });
});

describe('reading a bonus off a detail entry', () => {
    test('the buff shape the rest of the codebase reads', () => {
        // ratioBoost + (level - 1) × ratioBoostLevelBonus, as shrine buffs resolve
        const detail = { buffs: [{ ratioBoost: 0.05, ratioBoostLevelBonus: 0.02 }] };
        expect(buildingBonusFromDetail(detail, 1)).toBeCloseTo(0.05, 12);
        expect(buildingBonusFromDetail(detail, 4)).toBeCloseTo(0.11, 12);
    });

    test('a flat per-level field', () => {
        expect(buildingBonusFromDetail({ bonusPerLevel: 0.03 }, 5)).toBeCloseTo(0.15, 12);
    });

    test('an entry that says nothing usable says nothing', () => {
        expect(buildingBonusFromDetail({ name: 'Builders Hall' }, 4)).toBeNull();
        expect(buildingBonusFromDetail(null, 4)).toBeNull();
    });

    test('an unbuilt building has no bonus', () => {
        expect(buildingBonusFromDetail({ bonusPerLevel: 0.03 }, 0)).toBeNull();
    });
});

describe('the detail map probe', () => {
    test('finds the map whatever the client calls it', () => {
        game.clientData = { guildBuildingDetailDict: { a: 1 } };
        expect(probeBuildingDetailMap()).toEqual({ a: 1 });
    });

    test('prefers the most likely spelling when several are present', () => {
        game.clientData = { guildShrineDetailMap: { b: 2 }, guildBuildingDetailMap: { a: 1 } };
        expect(probeBuildingDetailMap()).toEqual({ a: 1 });
    });

    test('no map at all is an empty one', () => {
        expect(probeBuildingDetailMap()).toEqual({});
    });
});

describe('the game’s own building rules', () => {
    // Read out of `initClientData` by the player: the Builder's Hall entry
    // carries `guildPointsBonusPerLevel: 0.02` and the Treasury
    // `guildTokenBonusPerLevel: 0.02`, both with `maxLevel: 20` — the same
    // numbers the upgrade popups quote, now available at runtime instead of
    // only as a rule this file hardcodes.
    const detailMap = {
        '/guild_buildings/builders_hall': { name: "Builder's Hall", guildPointsBonusPerLevel: 0.02, maxLevel: 20 },
        '/guild_buildings/treasury': { name: 'Treasury', guildTokenBonusPerLevel: 0.02, maxLevel: 20 },
    };

    test('the per-level bonus comes off the entry, not the constant', () => {
        expect(readBuildingRules(BUILDING_PATTERNS.buildersHall, { detailMap })).toEqual({
            bonusPerLevel: 0.02,
            maxLevel: 20,
            source: 'client',
        });
        expect(readBuildingRules(BUILDING_PATTERNS.treasury, { detailMap })).toMatchObject({
            bonusPerLevel: 0.02,
            source: 'client',
        });
    });

    test('a rebalance moves the panel with it', () => {
        const rebalanced = {
            '/guild_buildings/builders_hall': { guildPointsBonusPerLevel: 0.03, maxLevel: 25 },
        };
        expect(readBuildingRules(BUILDING_PATTERNS.buildersHall, { detailMap: rebalanced })).toMatchObject({
            bonusPerLevel: 0.03,
            maxLevel: 25,
        });

        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 24 },
            detailMap: rebalanced,
        });
        // Twenty-four levels is within the rebalanced cap, at the rebalanced rate
        expect(bonus.level).toBe(24);
        expect(bonus.bonus).toBeCloseTo(0.72, 10);
    });

    test('with no client data the confirmed constants stand in', () => {
        expect(readBuildingRules(BUILDING_PATTERNS.treasury, { detailMap: {} })).toEqual({
            bonusPerLevel: 0.02,
            maxLevel: 20,
            source: 'constant',
        });
    });

    test('the detail map is found by what it contains when its name is not known', () => {
        game.clientData = { someRenamedGuildBuildings: detailMap };
        expect(probeBuildingDetailMap()).toEqual(detailMap);
    });

    test('the payout bonus is read straight off the entry', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 10 },
            detailMap,
        });
        // The guild the panel was calibrated against: level 10, +20%
        expect(bonus).toMatchObject({ level: 10, source: 'client' });
        expect(bonus.bonus).toBeCloseTo(0.2, 10);
    });
});

describe('payout bonuses', () => {
    test('resolved from client data when the game describes the building', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 3 },
            detailMap: {
                '/guild_buildings/builders_hall': { buffs: [{ ratioBoost: 0.1, ratioBoostLevelBonus: 0.05 }] },
            },
        });

        expect(bonus).toMatchObject({
            hrid: '/guild_buildings/builders_hall',
            level: 3,
            bonus: 0.2,
            source: 'client',
        });
    });

    test('a level with nothing describing it falls back to the confirmed 2% per level', () => {
        // From the Build dialog: Level 10 → Level 11 moves Guild Points from
        // +20% to +22%, so the bonus is the level times 2%
        const hall = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 10 },
            detailMap: {},
        });
        expect(hall).toMatchObject({ level: 10, bonus: 0.2, source: 'formula' });

        const treasury = readBuildingBonus({
            pattern: BUILDING_PATTERNS.treasury,
            levelMap: { '/guild_buildings/treasury': 5 },
            detailMap: {},
        });
        expect(treasury).toMatchObject({ level: 5, bonus: 0.1, source: 'formula' });
    });

    test('client data still wins over the formula when the game describes the building', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.treasury,
            levelMap: { '/guild_buildings/treasury': 10 },
            detailMap: { '/guild_buildings/treasury': { bonusPerLevel: 0.05 } },
        });

        expect(bonus).toMatchObject({ bonus: 0.5, source: 'client' });
    });

    test('unknown when nothing is known at all', () => {
        expect(readBuildingBonus({ pattern: BUILDING_PATTERNS.treasury, levelMap: {}, detailMap: {} })).toMatchObject({
            hrid: null,
            level: 0,
            bonus: null,
            source: 'unknown',
        });
    });

    test('a manual override wins, and is read as a percentage', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            override: 25,
            levelMap: { '/guild_buildings/builders_hall': 3 },
            detailMap: { '/guild_buildings/builders_hall': { bonusPerLevel: 0.01 } },
        });

        expect(bonus).toMatchObject({ bonus: 0.25, source: 'manual' });
    });

    test('an override of zero is not an override', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            override: 0,
            levelMap: { '/guild_buildings/builders_hall': 2 },
            detailMap: { '/guild_buildings/builders_hall': { bonusPerLevel: 0.01 } },
        });

        expect(bonus).toMatchObject({ bonus: 0.02, source: 'client' });
    });

    test('both buildings are reported together, reading the data manager and settings', () => {
        game.buildingLevels = { '/guild_buildings/builders_hall': 2, '/guild_buildings/treasury': 5 };
        game.clientData = {
            guildBuildingDetailMap: { '/guild_buildings/builders_hall': { bonusPerLevel: 0.05 } },
        };
        game.settings = { guildTrialsTreasuryBonus: 12 };

        const bonuses = readPayoutBonuses();
        expect(bonuses.buildersHall).toMatchObject({ level: 2, bonus: 0.1, source: 'client' });
        expect(bonuses.treasury).toMatchObject({ level: 5, bonus: 0.12, source: 'manual' });
    });

    test('with nothing configured and nothing on the wire, both are unknown', () => {
        const bonuses = readPayoutBonuses();
        expect(bonuses.buildersHall.bonus).toBeNull();
        expect(bonuses.treasury.bonus).toBeNull();
    });
});

describe('the building level cap', () => {
    // Buildings and shrines max out at level 20 in-game (Buildings tab: "Lv. x
    // / 20") — a different ladder from the 21 trial tiers, and GUILD_BUILDING_MAX_LEVEL
    // must stay 20 regardless of what TRIAL_MAX_TIER is.
    test('is 20, and is a different number from the 21-tier trial ladder', () => {
        expect(GUILD_BUILDING_MAX_LEVEL).toBe(20);
        expect(GUILD_BUILDING_MAX_LEVEL).not.toBe(TRIAL_MAX_TIER);
    });

    test('level 20 itself is trusted as-is, via the formula', () => {
        const hall = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 20 },
            detailMap: {},
        });
        expect(hall).toMatchObject({ level: 20, bonus: 0.4, source: 'formula' });
    });

    test('a level past 20 on the wire is clamped, not trusted or extrapolated', () => {
        const hall = readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            levelMap: { '/guild_buildings/builders_hall': 21 },
            detailMap: {},
        });
        // Clamped to 20 (bonus 0.4), not read as a 21st level (which would be 0.42)
        expect(hall).toMatchObject({ level: 20, bonus: 0.4, source: 'formula' });

        const wayOver = readBuildingBonus({
            pattern: BUILDING_PATTERNS.treasury,
            levelMap: { '/guild_buildings/treasury': 300 },
            detailMap: {},
        });
        expect(wayOver).toMatchObject({ level: 20, bonus: 0.4, source: 'formula' });
    });

    test('the clamp applies to the client-detail path too, not only the formula fallback', () => {
        const bonus = readBuildingBonus({
            pattern: BUILDING_PATTERNS.treasury,
            levelMap: { '/guild_buildings/treasury': 25 },
            detailMap: { '/guild_buildings/treasury': { bonusPerLevel: 0.01 } },
        });
        expect(bonus).toMatchObject({ level: 20, bonus: 0.2, source: 'client' });
    });
});

describe('a guild notice board that is already on disk', () => {
    /** The tile exactly as the live export carried it */
    const noticeTile = () => ({
        name: NOTICE_BOARD_NAME,
        kind: 'skilling',
        level: null,
        tier: null,
        points: null,
        completed: false,
        personal: { ...NOTICE_BOARD_PERSONAL },
        samples: NOTICE_BOARD_SAMPLES.map((sample) => ({ ...sample })),
        tiers: [],
    });

    test('it is recognised as junk on every count', () => {
        expect(isJunkTile(noticeTile(), NOTICE_BOARD_KEY)).toBe(true);
        // The Overview tab's guild statistics, attached to it as a player's own
        expect(noticeTile().personal['Guild Members']).toBe('106');
    });

    test('a real trial is not', () => {
        expect(
            isJunkTile(
                { name: 'Milking', kind: 'skilling', samples: [{ t: 1, readings: [{ current: 20, max: 57_120 }] }] },
                'skilling::milking'
            )
        ).toBe(false);
    });

    test('a real trial carrying one impossible reading is refused too', () => {
        // Whatever the name says, a nineteen-digit bar is not a bar
        const tile = {
            name: 'Milking',
            kind: 'skilling',
            samples: [{ t: 1, readings: [{ current: 1_309_080_597_314_011_148, max: 1_525_897_111_936_438_314 }] }],
        };
        expect(isJunkTile(tile, 'skilling::milking')).toBe(true);
    });

    test('purging drops it and names what went, keeping everything else', () => {
        const record = {
            weekStart: 1,
            tiles: {
                [NOTICE_BOARD_KEY]: noticeTile(),
                'skilling::milking': { name: 'Milking', kind: 'skilling', samples: [] },
            },
        };

        const { record: cleaned, purged } = purgeJunkTiles(record);
        expect(Object.keys(cleaned.tiles)).toEqual(['skilling::milking']);
        expect(purged).toHaveLength(1);
        // One short line of it, so a log line stays a log line
        expect(purged[0].length).toBeLessThan(50);
    });

    test('an archived cycle is cleaned too, or the export carries it a week later', () => {
        const record = {
            weekStart: 1,
            tiles: {},
            history: [{ endedAt: 2, tiles: { [NOTICE_BOARD_KEY]: noticeTile() } }],
        };

        const { record: cleaned, purged } = purgeJunkTiles(record);
        expect(cleaned.history[0].tiles).toEqual({});
        expect(purged).toHaveLength(1);
    });

    test('nothing to purge is the same record back, so there is no needless write', () => {
        const record = { weekStart: 1, tiles: { 'skilling::milking': { name: 'Milking', samples: [] } } };
        expect(purgeJunkTiles(record).record).toBe(record);
        expect(purgeJunkTiles(null).purged).toEqual([]);
    });

    test('loading heals what is stored, once, and writes the clean copy back', async () => {
        game.store['guildTrials_MilkMaxxing'] = {
            weekStart: thisWeek,
            tiles: {
                [NOTICE_BOARD_KEY]: noticeTile(),
                'skilling::milking': { name: 'Milking', kind: 'skilling', samples: [] },
            },
        };

        const record = await loadTrialRecord('MilkMaxxing', now);
        expect(Object.keys(record.tiles)).toEqual(['skilling::milking']);
        // And it is gone from storage rather than filtered on every read
        expect(Object.keys(game.store['guildTrials_MilkMaxxing'].tiles)).toEqual(['skilling::milking']);
    });
});

describe('a tile that never gained points', () => {
    // A trial the party wiped on: completed, zero points, and nothing else on
    // the card. It has to survive a merge and an archive like any other, or a
    // failed trial disappears from the week's history instead of being in it
    const wiped = () => ({
        name: 'Trial Hedgehog',
        kind: 'combat',
        tier: 1,
        points: 0,
        completed: true,
        pointsByTier: { 1: 0 },
        samples: [],
        tiers: [],
    });

    test('a stated zero survives a sample that carries no points at all', () => {
        const record = { weekStart: 1, tiles: { 'combat::trial hedgehog': wiped() } };
        const after = recordTileSample(record, { name: 'Trial Hedgehog', kind: 'combat', readings: [] }, 2);

        const tile = after.tiles['combat::trial hedgehog'];
        expect(tile.points).toBe(0);
        expect(tile.completed).toBe(true);
        expect(tile.pointsByTier).toEqual({ 1: 0 });
    });

    test('and survives a merge with a record that never saw it', () => {
        const mine = { weekStart: 1, tiles: { 'combat::trial hedgehog': wiped() } };
        const theirs = { weekStart: 1, tiles: {} };

        const merged = mergeTrialRecords(mine, theirs);
        expect(merged.tiles['combat::trial hedgehog'].points).toBe(0);
        expect(mergeTrialRecords(theirs, mine).tiles['combat::trial hedgehog'].points).toBe(0);
    });

    test('and is archived with the rest of the cycle', () => {
        const record = { weekStart: 1, tiles: { 'combat::trial hedgehog': wiped() } };
        const archived = archiveCycle(record, 2);

        expect(archived.tiles).toEqual({});
        expect(archived.history?.length).toBe(1);
        expect(archived.history[0].tiles['combat::trial hedgehog'].points).toBe(0);
    });
});

describe('merging two records for one guild', () => {
    /**
     * A record holding one skilling tile with the given sample times.
     * @param {number} weekStart - Which week it belongs to
     * @param {number[]} times - Sample timestamps
     * @param {Object} [extra] - Fields to override on the tile
     * @returns {Object} A record
     */
    function record(weekStart, times, extra = {}) {
        return {
            weekStart,
            tiles: {
                'skilling::milking': {
                    name: 'Trial Milking',
                    kind: 'skilling',
                    level: 110,
                    tier: 2,
                    samples: times.map((t) => ({ t, readings: [{ current: t % 1000, max: 4000 }] })),
                    tiers: [{ tier: 2, total: 4000 }],
                    ...extra,
                },
            },
        };
    }

    test('unions the samples, in order, without duplicating the shared one', () => {
        // The two records are two views of one series: this session's, written
        // under `default` before the guild name arrived, and the last session's,
        // written under the name
        const merged = mergeTrialRecords(record(thisWeek, [10, 20]), record(thisWeek, [20, 30]));

        expect(merged.tiles['skilling::milking'].samples.map((sample) => sample.t)).toEqual([10, 20, 30]);
    });

    test('a tile only one of them has is kept', () => {
        const stored = record(thisWeek, [10]);
        const held = record(thisWeek, [20]);
        held.tiles['combat::badger'] = { name: 'Trial Badger', kind: 'combat', samples: [{ t: 5, readings: [] }] };

        expect(Object.keys(mergeTrialRecords(stored, held).tiles).length).toBe(2);
        expect(Object.keys(mergeTrialRecords(stored, held).tiles).sort()).toEqual([
            'combat::badger',
            'skilling::milking',
        ]);
    });

    test('the tier from whichever record saw the trial most recently wins', () => {
        const older = record(thisWeek, [10], { tier: 2, level: 110 });
        const newer = record(thisWeek, [90], { tier: 5, level: 140 });

        expect(mergeTrialRecords(older, newer).tiles['skilling::milking'].tier).toBe(5);
        expect(mergeTrialRecords(newer, older).tiles['skilling::milking'].tier).toBe(5);
    });

    test('last week is not spliced onto this week', () => {
        // A different ladder entirely: merging them would fit a growth curve
        // across two of them
        const lastWeek = record(thisWeek - 7 * 24 * 3600_000, [10]);
        const merged = mergeTrialRecords(lastWeek, record(thisWeek, [20]));

        expect(merged.weekStart).toBe(thisWeek);
        expect(merged.tiles['skilling::milking'].samples.map((sample) => sample.t)).toEqual([20]);
    });

    test('the sample cap still holds after a merge', () => {
        const many = (from) => Array.from({ length: MAX_SAMPLES }, (unused, index) => from + index);
        const merged = mergeTrialRecords(record(thisWeek, many(0)), record(thisWeek, many(MAX_SAMPLES)));

        expect(merged.tiles['skilling::milking'].samples).toHaveLength(MAX_SAMPLES);
        // The newest are the ones kept
        expect(merged.tiles['skilling::milking'].samples[0].t).toBe(MAX_SAMPLES);
    });

    test('nothing on one side is the other side, unchanged', () => {
        const held = record(thisWeek, [10]);
        expect(mergeTrialRecords(null, held).tiles).toEqual(held.tiles);
        expect(mergeTrialRecords(held, null).tiles).toEqual(held.tiles);
    });
});

describe('what the Trials card says is merged by when the card was read', () => {
    const at = trialWeekStart(Date.parse('2026-12-23T12:00:00Z')) + 3600_000;
    const card = (tier) => ({
        name: 'Milking',
        kind: 'skilling',
        tier,
        level: 100 + tier * 10,
        points: tier * 50,
        signups: { signed: tier, total: 40 },
    });
    const bar = { name: 'Milking', kind: 'skilling', readings: [{ value: 5, max: 100 }] };
    const merged = (a, b) => mergeTrialRecords(a, b).tiles['skilling::milking'];

    test('a trial nobody here joined keeps the newer badge, whichever copy is folded into the other', () => {
        const early = recordTileSample(null, card(5), at, 1);
        const late = recordTileSample(null, card(12), at + 1800_000, 2);

        for (const tile of [merged(early, late), merged(late, early)]) {
            expect(tile).toMatchObject({ tier: 12, level: 220, points: 600, signups: { signed: 12, total: 40 } });
            expect(tile.pointsByTier).toEqual({ 5: 250, 12: 600 });
        }
    });

    test('a tab watching the bar does not put back the badge it read earlier', () => {
        const watching = recordTileSample(recordTileSample(null, card(5), at, 1), bar, at + 2400_000, 1);
        const late = recordTileSample(null, card(12), at + 1800_000, 2);

        for (const tile of [merged(watching, late), merged(late, watching)]) {
            expect(tile).toMatchObject({ tier: 12, level: 220, points: 600 });
            expect(tile.samples).toHaveLength(1);
        }
    });

    test('a card read zeroed after the cycle does not take the badge another copy read', () => {
        const reached = recordTileSample(null, card(12), at, 1);
        const zeroed = recordTileSample(null, { ...card(0), points: 0 }, at + 1800_000, 2);

        for (const tile of [merged(reached, zeroed), merged(zeroed, reached)]) {
            expect(tile).toMatchObject({ tier: 12, level: 220, points: 600 });
            // Stamped with its own read, so it is filed with the cycle it was read in
            expect(tile.tierReadAt).toBe(at);
        }
    });
});

describe('merging keeps both sides’ tier-clear timings', () => {
    test('a union, earliest sighting per tier', () => {
        // Two records of one week are two views of the same badges — the
        // session that started before the guild's name arrived writes under
        // `default`. Dropping either side's timings drops measured intervals,
        // and there are only ever a handful.
        const base = {
            weekStart: thisWeek,
            tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', tierSeenAt: { 17: 1000, 18: 5000 } } },
        };
        const incoming = {
            weekStart: thisWeek,
            tiles: {
                'skilling::milking': { name: 'Milking', kind: 'skilling', tierSeenAt: { 18: 4000, 19: 9000 } },
            },
        };

        const merged = mergeTrialRecords(base, incoming);
        expect(merged.tiles['skilling::milking'].tierSeenAt).toEqual({ 17: 1000, 18: 4000, 19: 9000 });
    });
});

describe('what the game says a tier is worth', () => {
    const tile = (overrides = {}) => ({
        name: 'Trial Chameleon',
        kind: 'combat',
        level: 140,
        tier: 5,
        points: 1200,
        readings: [{ current: 618_000, max: 618_000 }],
        ...overrides,
    });

    test('a card carrying both a tier and a points line is filed against that tier', () => {
        const record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        expect(record.tiles['combat::trial chameleon'].pointsByTier).toEqual({ 5: 1200 });
    });

    test('a card with no tier of its own files nothing', () => {
        // The In Progress card carries the reading and no tier. The record's
        // carried-over tier is good enough for a total that is checked against
        // movement, and not good enough to hang a payout figure on
        let record = recordTileSample(emptyRecord(thisWeek), tile(), now);
        record = recordTileSample(record, tile({ tier: null, level: null, points: 9999 }), now + 5000);

        expect(record.tiles['combat::trial chameleon'].pointsByTier).toEqual({ 5: 1200 });
    });

    test('each tier keeps its own figure as the trial climbs', () => {
        let record = recordTileSample(emptyRecord(thisWeek), tile({ tier: 5, points: 1200 }), now);
        record = recordTileSample(record, tile({ tier: 6, points: 1400 }), now + 5000);

        expect(record.tiles['combat::trial chameleon'].pointsByTier).toEqual({ 5: 1200, 6: 1400 });
    });

    test('the merge that runs when the guild name arrives keeps the Trials tab’s data', () => {
        // Found by the payout block reading as zero: `mergeTrialRecords` rebuilt
        // each tile without `points`, `signups` or `pointsByTier`, so the first
        // render of every session threw away everything the Trials tab had said
        const named = {
            weekStart: thisWeek,
            tiles: {
                'combat::trial chameleon': {
                    name: 'Trial Chameleon',
                    kind: 'combat',
                    tier: 5,
                    points: 1200,
                    signups: { signed: 3, total: 56 },
                    pointsByTier: { 5: 1200 },
                    samples: [{ t: 10, readings: [{ current: 1, max: 2 }] }],
                    tiers: [],
                },
            },
        };
        const fresh = {
            weekStart: thisWeek,
            tiles: {
                'combat::trial chameleon': {
                    name: 'Trial Chameleon',
                    kind: 'combat',
                    samples: [{ t: 20, readings: [{ current: 1, max: 2 }] }],
                    tiers: [],
                },
            },
        };

        const merged = mergeTrialRecords(named, fresh).tiles['combat::trial chameleon'];
        expect(merged.points).toBe(1200);
        expect(merged.signups).toEqual({ signed: 3, total: 56 });
        expect(merged.pointsByTier).toEqual({ 5: 1200 });
        expect(merged.tier).toBe(5);
    });
});

describe('the record cannot be wiped by a failed read or a stale copy', () => {
    const KEY = 'guildTrials_Milky Way';
    const sample = (t) => ({ t, readings: [{ current: t % 1000, max: 4000 }] });
    const record = (times, extra = {}) => ({
        weekStart: thisWeek,
        guildName: 'Milky Way',
        tiles: {
            'skilling::milking': { name: 'Milking', kind: 'skilling', tier: 2, samples: times.map(sample), tiers: [] },
        },
        history: [],
        ...extra,
    });
    const storedTimes = () => (game.store[KEY]?.tiles['skilling::milking']?.samples || []).map((s) => s.t);

    test('a save while storage cannot be read is skipped, not written blind over the stored record', async () => {
        game.store[KEY] = record([1, 2, 3]);
        game.unavailable = true;

        expect(await saveTrialRecord('Milky Way', record([4]))).toBe(false);
        expect(storedTimes()).toEqual([1, 2, 3]);
    });

    test('a save merges what is stored under the record in hand, so another writer’s samples survive', async () => {
        game.store[KEY] = record([1, 2]);

        expect(await saveTrialRecord('Milky Way', record([2, 3]))).toBe(true);
        expect(storedTimes()).toEqual([1, 2, 3]);
    });

    test('a value a sync pull stores between the probe and the write is folded in, not written over', async () => {
        game.store[KEY] = record([1]);
        // The pull lands after the save has probed storage and before its debounced write does
        game.beforeSet = () => {
            game.store[KEY] = record([1, 9]);
        };

        expect(await saveTrialRecord('Milky Way', record([1, 2]))).toBe(true);
        expect(storedTimes()).toEqual([1, 2, 9]);
    });

    test('once storage is back, the next save lands everything', async () => {
        game.store[KEY] = record([1]);
        game.unavailable = true;
        await saveTrialRecord('Milky Way', record([2]));
        expect(storedTimes()).toEqual([1]);

        game.unavailable = false;
        await saveTrialRecord('Milky Way', record([2, 3]));
        expect(storedTimes()).toEqual([1, 2, 3]);
    });

    test('an overwrite is the one save that may lose tiles, and it keeps the archive', async () => {
        game.store[KEY] = record([1, 2]);
        const archived = archiveCycle(record([1, 2]), 'a new cycle is scheduled', now);

        await saveTrialRecord('Milky Way', archived, null, { overwrite: true });
        expect(game.store[KEY].tiles).toEqual({});
        expect(game.store[KEY].history).toHaveLength(1);

        // A tab that never archived cannot bring the tile back to life
        await saveTrialRecord('Milky Way', record([1, 2]));
        expect(game.store[KEY].tiles).toEqual({});
        expect(game.store[KEY].history).toHaveLength(1);
    });

    test('a merge does not double up the archived cycles both sides hold', () => {
        const cycle = { archivedAt: now, reason: 'a new cycle is scheduled', weekStart: thisWeek, tiles: {} };
        const merged = mergeTrialRecords(record([1], { history: [cycle] }), record([2], { history: [cycle] }));
        expect(merged.history).toHaveLength(1);
    });

    test('a record that has moved on a week keeps its archive and provenance through a merge', () => {
        const lastWeek = record([1], { weekStart: thisWeek - 7 * 24 * 3600_000 });
        const cycle = { archivedAt: now, reason: 'a new cycle is scheduled', weekStart: thisWeek, tiles: {} };
        const merged = mergeTrialRecords(lastWeek, record([2], { history: [cycle], guildId: 'g1' }));
        expect(merged.weekStart).toBe(thisWeek);
        // This week's archive kept, and last week's tiles archived beside it rather than dropped
        expect(merged.history).toHaveLength(2);
        expect(merged.history).toContainEqual(cycle);
        expect(merged.history).toContainEqual(
            expect.objectContaining({ reason: 'the week rolled over', weekStart: thisWeek - 7 * 24 * 3600_000 })
        );
        expect(merged.guildId).toBe('g1');
        expect(merged.guildName).toBe('Milky Way');
    });

    test('the week’s stats are kept per guild, and per character before the guild is known', async () => {
        expect(trialStatsStorageKey('Milky Way', 111)).toBe(trialStatsStorageKey('Milky Way', 222));
        expect(trialStatsStorageKey(null, 111)).not.toBe(trialStatsStorageKey(null, 222));
        expect(trialStatsStorageKey('Milky Way', 111)).not.toBe(trialStatsStorageKey('Andromeda', 111));
        // Still under the prefix the escape hatch clears
        expect(trialStatsStorageKey(null, null).startsWith('guildTrials')).toBe(true);

        await saveTrialStats({ weekStart: thisWeek, trials: { badger: { reported: 1 } } }, { guildName: 'Milky Way' });
        expect((await loadTrialStats(now, { guildName: 'Andromeda' })).trials).toEqual({});
        expect((await loadTrialStats(now, { characterId: 111 })).trials).toEqual({});
        expect((await loadTrialStats(now, { guildName: 'Milky Way' })).trials).toEqual({ badger: { reported: 1 } });
    });

    test('the learned work bases, the roster and the stats merge the same way and refuse a blind write', async () => {
        game.store.guildTrialsWorkBases = { crafting: { baseWork: 40_000 } };
        await saveWorkBases({ milking: { baseWork: 30_000 } });
        expect(await loadWorkBases()).toEqual({ crafting: { baseWork: 40_000 }, milking: { baseWork: 30_000 } });

        const scope = { guildName: 'Milky Way', characterId: 111 };
        game.store['guildTrialsStats_Milky Way'] = { weekStart: thisWeek, trials: { a: { reported: 1 } } };
        await saveTrialStats({ weekStart: thisWeek, trials: { b: { reported: 2 } } }, scope);
        expect((await loadTrialStats(now, scope)).trials).toEqual({ a: { reported: 1 }, b: { reported: 2 } });
        // Last week's comparison is not folded into this week's
        await saveTrialStats({ weekStart: thisWeek + 7 * 24 * 3600_000, trials: { c: { reported: 3 } } }, scope);
        expect(game.store['guildTrialsStats_Milky Way'].trials).toEqual({ c: { reported: 3 } });

        game.store.guildTrialsRoster = { battleId: 1, roster: { 0: 'Ada' }, at: 1 };
        await saveTrialRoster({ battleId: 2, roster: { 0: 'Bea' }, at: 2 });
        expect(await loadTrialRoster()).toEqual({ battleId: 2, roster: { 0: 'Bea' }, at: 2 });

        game.unavailable = true;
        expect(await saveWorkBases({ milking: { baseWork: 1 } })).toBe(false);
        expect(await saveTrialStats({ weekStart: thisWeek, trials: {} })).toBe(false);
        expect(await saveTrialRoster({ battleId: 3, roster: {}, at: 3 })).toBe(false);
        expect(game.store.guildTrialsWorkBases.milking.baseWork).toBe(30_000);
        expect(game.store.guildTrialsRoster.battleId).toBe(2);
    });
});

describe('the fight roster is kept per guild and character', () => {
    const entry = (ownerId, guildName, name, at = 10) => ({
        battleId: 1,
        tier: 2,
        roster: { 0: name },
        slotIds: { 0: ownerId },
        ownerId,
        guildName,
        at,
    });

    test('two alts in one guild keep their own roster', async () => {
        await saveTrialRoster(entry(111, 'Milky Way', 'Ada'));
        await saveTrialRoster(entry(222, 'Milky Way', 'Bea'));
        expect((await loadTrialRoster('Milky Way', 111)).roster).toEqual({ 0: 'Ada' });
        expect((await loadTrialRoster('Milky Way', 222)).roster).toEqual({ 0: 'Bea' });
        expect(trialRosterStorageKey('Milky Way', 111)).toBe('guildTrialsRoster_Milky Way__111');
        // Nothing is written to the shared key an older build reads
        expect('guildTrialsRoster' in game.store).toBe(false);
    });

    test('the shared key of an older build is taken in once for its writer, and left in place', async () => {
        game.store.guildTrialsRoster = entry(111, 'Milky Way', 'Ada');
        expect((await loadTrialRoster('Milky Way', 111)).roster).toEqual({ 0: 'Ada' });
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(game.store['guildTrialsRoster_Milky Way__111'].roster).toEqual({ 0: 'Ada' });
        expect(game.store.guildTrialsRoster.roster).toEqual({ 0: 'Ada' });
        // Once its own key holds a roster, a later shared write is not read
        game.store.guildTrialsRoster = entry(111, 'Milky Way', 'Zed', 20);
        expect((await loadTrialRoster('Milky Way', 111)).roster).toEqual({ 0: 'Ada' });
    });

    test('another alt, another guild, or an unowned entry is refused from the shared key', async () => {
        game.store.guildTrialsRoster = entry(111, 'Milky Way', 'Ada');
        expect(await loadTrialRoster('Milky Way', 222)).toBeNull();
        expect(await loadTrialRoster('Andromeda', 111)).toBeNull();
        game.store.guildTrialsRoster = { battleId: 1, roster: { 0: 'Ada' }, at: 1 };
        expect(await loadTrialRoster('Milky Way', 111)).toBeNull();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(Object.keys(game.store).filter((key) => key.startsWith('guildTrialsRoster_'))).toEqual([]);
    });

    test('a roster written before the guild was known is found once it is', async () => {
        await saveTrialRoster(entry(111, null, 'Ada'));
        expect('guildTrialsRoster_char_111' in game.store).toBe(true);
        expect((await loadTrialRoster('Milky Way', 111)).roster).toEqual({ 0: 'Ada' });
        expect(await loadTrialRoster('Milky Way', 222)).toBeNull();
    });
});

describe('a reading of part of a multi-monster wave', () => {
    const badger = (readings, readingTier = 1) => ({
        name: 'Trial Badger',
        kind: 'combat',
        tier: null,
        readingTier,
        readings,
    });

    test('one Badger card of two is sampled but files no tier observation', () => {
        const record = recordTileSample(
            emptyRecord(thisWeek),
            badger([{ current: 400_000, max: 485_760, source: 'cards', slots: 1, waveCount: 2 }]),
            now
        );
        const entry = record.tiles['combat::trial badger'];

        expect(entry.samples).toHaveLength(1);
        expect(entry.tiers).toEqual([]);
    });

    test('the whole wave files an observation that says what it summed', () => {
        const record = recordTileSample(
            emptyRecord(thisWeek),
            badger([{ current: 900_000, max: 971_520, source: 'cards', slots: 2, waveCount: 2 }]),
            now
        );
        expect(record.tiles['combat::trial badger'].tiers).toEqual([
            { tier: 1, total: 971_520, source: 'cards', slots: 2, waveCount: 2 },
        ]);
    });

    test('a stored partial observation is scrubbed, even before the game data can place the wave', () => {
        const whole = { tier: 1, total: 971_520, source: 'pool', slots: 2, waveCount: 2 };
        const record = {
            weekStart: thisWeek,
            tiles: {
                'combat::trial badger': {
                    name: 'Trial Badger',
                    kind: 'combat',
                    samples: [],
                    tiers: [{ tier: 1, total: 485_760, source: 'cards', slots: 1, waveCount: 2 }, whole],
                },
            },
        };
        const scrubbed = scrubWaveObservations(record, () => null);
        expect(scrubbed.tiles['combat::trial badger'].tiers).toEqual([whole]);
    });

    test('a one-card observation filed before the game data arrived is scrubbed once it has', () => {
        // Tagged `cards`, one slot, and no `waveCount`: the card was sampled
        // before init_client_data could say a Badger wave is two
        const early = { tier: 1, total: 485_760, source: 'cards', slots: 1 };
        const whole = { tier: 1, total: 971_520, source: 'cards', slots: 2, waveCount: 2 };
        const record = {
            weekStart: thisWeek,
            tiles: {
                'combat::trial badger': {
                    name: 'Trial Badger',
                    kind: 'combat',
                    samples: [],
                    tiers: [early, whole],
                },
                'combat::trial chameleon': {
                    name: 'Trial Chameleon',
                    kind: 'combat',
                    samples: [],
                    tiers: [{ tier: 1, total: 572_000, source: 'cards', slots: 1 }],
                },
            },
        };

        // No game data yet: nothing can say it is partial, so it stays
        expect(scrubWaveObservations(record, () => null)).toBe(record);

        const counts = { 'Trial Badger': 2, 'Trial Chameleon': 1 };
        const scrubbed = scrubWaveObservations(record, (name) => counts[name] ?? null);
        expect(scrubbed.tiles['combat::trial badger'].tiers).toEqual([whole]);
        expect(scrubbed.tiles['combat::trial chameleon'].tiers).toHaveLength(1);
    });
});

describe('saveWorkBases — retiring a learned base', () => {
    test('a refused entry is dropped from storage too, not merged back from it', async () => {
        game.unavailable = false;
        game.store.guildTrialsWorkBases = { 'trial badger': { baseWork: 330_449 }, crafting: { baseWork: 40_000 } };
        await saveWorkBases({ crafting: { baseWork: 40_000 } }, { keep: (key) => key !== 'trial badger' });
        expect(await loadWorkBases()).toEqual({ crafting: { baseWork: 40_000 } });
    });
});

describe('recordServerTiers — the guild payload’s tier clears on a tile', () => {
    const t0 = 1_790_715_740_155;
    const tile = (over = {}) => ({
        name: 'Milking',
        kind: 'skilling',
        tier: 7,
        samples: [],
        tiers: [],
        tierSeenAt: { 6: t0 - 40_000, 7: t0 + 4_000 },
        ...over,
    });
    const record = (over) => ({ weekStart: 0, tiles: { 'skilling::milking': tile(over) } });

    test('a stated stamp is written over a watched one; unstated tiers keep theirs', () => {
        const next = recordServerTiers(record(), 'skilling::milking', {
            bankedTier: 8,
            clears: { 7: t0, 8: t0 + 45_000 },
            at: t0 + 46_000,
        });
        expect(next.tiles['skilling::milking'].tierSeenAt).toEqual({ 6: t0 - 40_000, 7: t0, 8: t0 + 45_000 });
        expect(next.tiles['skilling::milking']).toMatchObject({
            serverTier: 8,
            serverTierAt: t0 + 46_000,
            serverDone: false,
        });
    });

    test('a tile the record does not have, or nothing new, leaves the record as it was', () => {
        const held = record();
        expect(recordServerTiers(held, 'skilling::brewing', { bankedTier: 4, at: t0 })).toBe(held);
        const once = recordServerTiers(held, 'skilling::milking', { bankedTier: 7, clears: { 7: t0 }, at: t0 });
        expect(recordServerTiers(once, 'skilling::milking', { bankedTier: 7, clears: { 7: t0 }, at: t0 })).toBe(once);
    });

    test('a card sample keeps the statement, and a merge keeps the newer one', () => {
        const stated = recordServerTiers(record(), 'skilling::milking', { bankedTier: 8, at: t0 + 46_000 });
        const sampled = recordTileSample(
            stated,
            { name: 'Milking', kind: 'skilling', tier: 8, readings: [] },
            t0 + 50_000
        );
        expect(sampled.tiles['skilling::milking']).toMatchObject({ serverTier: 8, serverTierAt: t0 + 46_000 });

        const older = recordServerTiers(record(), 'skilling::milking', { bankedTier: 7, at: t0 + 1_000 });
        const merged = mergeTrialRecords(older, sampled);
        expect(merged.tiles['skilling::milking']).toMatchObject({ serverTier: 8, serverTierAt: t0 + 46_000 });
        expect(mergeTrialRecords(sampled, older).tiles['skilling::milking'].serverTier).toBe(8);
    });

    test('two statements of one clear merge to the one that says the party is done', () => {
        // `serverTierAt` is the clear's own stamp, so a party that finished
        // without banking again states the same instant with `done` flipped
        const running = recordServerTiers(record(), 'skilling::milking', { bankedTier: 8, at: t0 + 45_000 });
        const finished = recordServerTiers(record(), 'skilling::milking', {
            bankedTier: 8,
            done: true,
            at: t0 + 45_000,
        });
        expect(mergeTrialRecords(finished, running).tiles['skilling::milking'].serverDone).toBe(true);
        expect(mergeTrialRecords(running, finished).tiles['skilling::milking'].serverDone).toBe(true);
    });

    describe('a trial no card was read for', () => {
        const create = { name: 'Brewing', kind: 'skilling' };

        test('the tile is started with the statement and nothing a card would state', () => {
            const held = record();
            const next = recordServerTiers(held, 'skilling::brewing', {
                bankedTier: 4,
                clears: { 4: t0 },
                at: t0,
                create,
            });
            const tile = next.tiles['skilling::brewing'];
            expect(tile).toMatchObject({ name: 'Brewing', kind: 'skilling', serverTier: 4, serverTierAt: t0 });
            expect(tile.tierSeenAt).toEqual({ 4: t0 });
            for (const field of ['tier', 'points', 'completed', 'level']) expect(tile[field]).toBeUndefined();
            // The other tile is untouched, and the record keeps everything else on it
            expect(next.tiles['skilling::milking']).toBe(held.tiles['skilling::milking']);
            expect(next.weekStart).toBe(held.weekStart);
        });

        test('a record with no tiles yet takes one; with no tier stated none is started', () => {
            const bare = { weekStart: 0 };
            expect(recordServerTiers(bare, 'skilling::brewing', { bankedTier: null, at: t0, create })).toBe(bare);
            expect(
                recordServerTiers(bare, 'skilling::brewing', { bankedTier: 2, at: t0, create }).tiles
            ).toHaveProperty('skilling::brewing');
        });

        test('a card scrape later lands on the same tile, and the card’s own figures stand beside the server’s', () => {
            const filed = recordServerTiers({ weekStart: 0, tiles: {} }, tileKey(create), {
                bankedTier: 4,
                at: t0,
                create,
            });
            const scraped = recordTileSample(
                filed,
                { name: 'Brewing', kind: 'skilling', level: 140, tier: 3, points: 700, readings: [] },
                t0 + 5_000
            );
            expect(Object.keys(scraped.tiles)).toEqual(['skilling::brewing']);
            expect(scraped.tiles['skilling::brewing']).toMatchObject({ tier: 3, points: 700, serverTier: 4 });
        });

        test('an archive of an earlier copy does not drop a tier the server stated since it was taken', () => {
            const archivedAt = t0 - 10 * 60_000;
            const stale = {
                name: 'Brewing',
                kind: 'skilling',
                tier: 5,
                samples: [{ t: archivedAt - 60_000, readings: [{ current: 1, max: 9 }] }],
                tiers: [],
            };
            const withArchive = {
                weekStart: thisWeek,
                tiles: {},
                history: [
                    {
                        archivedAt,
                        reason: 'a new cycle is scheduled',
                        weekStart: thisWeek,
                        tiles: { 'skilling::brewing': stale },
                    },
                ],
            };
            // The same copy a stale tab still holds, plus a statement it heard since
            const heard = recordServerTiers(
                { weekStart: thisWeek, tiles: { 'skilling::brewing': stale } },
                'skilling::brewing',
                {
                    bankedTier: 2,
                    at: t0,
                }
            );
            const merged = mergeTrialRecords(withArchive, heard);
            const tile = merged.tiles['skilling::brewing'];
            expect(tile).toMatchObject({ serverTier: 2, serverTierAt: t0 });
            // …and none of the archived readings or badge come back with it
            expect(tile.samples).toEqual([]);
            expect(tile.tier).toBeUndefined();

            // A copy with no statement since the archive is still dropped, as before
            const old = recordServerTiers(
                { weekStart: thisWeek, tiles: { 'skilling::brewing': stale } },
                'skilling::brewing',
                {
                    bankedTier: 5,
                    at: archivedAt - 30_000,
                }
            );
            expect(mergeTrialRecords(withArchive, old).tiles['skilling::brewing']).toBeUndefined();
        });
    });
});

describe('archiveEarlierCycles — a week with more than one cycle in it', () => {
    // The live capture's skilling hour: every party's clear plus its countdown
    // ends the hour at one instant
    const read = (skillingStatus = 'in_progress', combat = { status: '', parties: null }) =>
        parseCurrentTrialsData(
            JSON.stringify({
                skilling: { status: skillingStatus, parties: CLEARS.LAST_PAYLOAD_PARTIES },
                combat,
            })
        );
    const offset = CLEARS.SERVER_CLOCK_OFFSET_MS;
    const lastCycle = CLEARS.TILES.cooking.tierSeenAt[20];
    const record = () => ({
        weekStart: 0,
        tiles: {
            // Cooking: this cycle's clears beside two of the last cycle's, and
            // the last cycle's badge, points and finish
            'skilling::cooking': {
                name: 'Cooking',
                kind: 'skilling',
                ...CLEARS.TILES.cooking,
                tier: 20,
                completed: true,
                pointsByTier: { 20: 2_880 },
                tierReadAt: lastCycle + 5_000,
                samples: [{ t: lastCycle - 60_000, readings: [{ current: 1, max: 2 }] }],
            },
            'skilling::milking': { name: 'Milking', kind: 'skilling', ...CLEARS.TILES.milking },
            // The last cycle's combat hour, finished
            'combat::trial badger': {
                name: 'Trial Badger',
                kind: 'combat',
                tier: 9,
                completed: true,
                pointsByTier: { 9: 700 },
                tierReadAt: lastCycle + 3_600_000,
            },
        },
        history: [],
    });

    test('a tile archived later under the same cycle keeps its result when the first copy stands', () => {
        const first = archiveEarlierCycles(record(), read(), { offset, at: CLEARS.CAPTURED_AT });
        const late = {
            'skilling::alchemy': {
                name: 'Alchemy',
                kind: 'skilling',
                serverTier: 7,
                serverTierAt: lastCycle,
                serverDone: true,
                samples: [],
                tiers: [],
            },
        };
        const second = archiveEarlierCycles({ ...first, tiles: { ...first.tiles, ...late } }, read(), {
            offset,
            at: CLEARS.CAPTURED_AT + 1000,
        });

        // One cycle's archive, still the first copy…
        expect(second.history).toHaveLength(1);
        expect(second.history[0].tiles['skilling::alchemy']).toBeUndefined();
        // …and Alchemy's result, read before that dedupe
        expect(second.trialResults.find((result) => result.trial === 'alchemy')).toMatchObject({ serverTier: 7 });
        expect(second.trialResults.some((result) => result.trial === 'badger')).toBe(true);
    });

    test('the last cycle is archived and this one’s clears stay', () => {
        const held = record();
        const next = archiveEarlierCycles(held, read(), { offset, at: CLEARS.CAPTURED_AT });

        expect(next.history).toHaveLength(1);
        expect(Object.keys(next.history[0].tiles).sort()).toEqual(['combat::trial badger', 'skilling::cooking']);
        // Only the last cycle's part: this cycle's clears stay out of the archive
        const archived = next.history[0].tiles['skilling::cooking'];
        expect(Object.keys(archived.tierSeenAt).map(Number)).toEqual([18, 20]);
        expect(archived).toMatchObject({ tier: 20, completed: true, pointsByTier: { 20: 2_880 } });
        expect(archived.serverTier).toBeUndefined();

        // Milking has nothing from before this hour, and is left alone
        expect(next.tiles['skilling::milking']).toBe(held.tiles['skilling::milking']);
        // The finished combat trial had nothing from this cycle at all
        expect(next.tiles['combat::trial badger']).toBeUndefined();

        const cooking = next.tiles['skilling::cooking'];
        expect(Object.keys(cooking.tierSeenAt).map(Number)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
        expect(cooking).toMatchObject({ completed: false, pointsByTier: {}, samples: [], serverTier: 17 });
        // The last cycle's badge would outrank the payload's tier
        expect(cooking.tier).toBeUndefined();

        const timing = tierTimingForecast(cooking, {
            timeLeftMs: CLEARS.TIME_LEFT_AT_RENDER_MS,
            now: CLEARS.RENDERED_AT,
            bankedTiers: 17,
        });
        expect(timing.currentTier).toBe(18);
        expect(timing.intervals).toBe(8);
    });

    test('the earlier cycle is archived with the accuracy it was given', () => {
        const accuracy = { 'trial badger': { measured: 1, reported: 2 } };
        const next = archiveEarlierCycles(record(), read(), { offset, at: CLEARS.CAPTURED_AT, accuracy });
        expect(next.history.at(-1).accuracy).toEqual(accuracy);
    });

    test('a current part with no bar samples survives the next ordinary save', () => {
        // Cooking's current part carries clears and a server statement and no
        // bar sample; judged by bar samples alone it read as older than its
        // archived part and the merge deleted it
        const next = archiveEarlierCycles(record(), read(), { offset, at: CLEARS.CAPTURED_AT });
        expect(next.tiles['skilling::cooking'].samples).toEqual([]);

        const merged = mergeTrialRecords(next, next);
        expect(merged.tiles['skilling::cooking']).toMatchObject({ serverTier: 17 });
        expect(Object.keys(merged.tiles['skilling::cooking'].tierSeenAt).map(Number)).toEqual([
            9, 10, 11, 12, 13, 14, 15, 16, 17,
        ]);
    });

    test('against an earlier cycle a tile newer by any stamp survives, and one with nothing newer does not', () => {
        const archived = { name: 'Milking', kind: 'skilling', tierReadAt: 2_000, samples: [{ t: 1_000 }] };
        const stale = { ...archived, pointSamples: [{ t: 1_500, points: 3 }] };
        const entry = { archivedAt: 3_000, weekStart: 0, cycleFrom: 2_400_000, tiles: { m: archived } };
        const held = { weekStart: 0, tiles: {}, history: [entry] };
        expect(mergeTrialRecords(held, { weekStart: 0, tiles: { m: stale } }).tiles.m).toBeUndefined();
        const read = { ...stale, tierReadAt: 2_500 };
        expect(mergeTrialRecords(held, { weekStart: 0, tiles: { m: read } }).tiles.m).toBeDefined();
    });

    test('against any other archive only bar samples count, as on live', () => {
        // A scheduled-phase archive: a zeroed card read afterwards must not
        // carry a stale copy of the tile back
        const archived = { name: 'Milking', kind: 'skilling', samples: [{ t: 1_000 }] };
        const entry = { archivedAt: 3_000, weekStart: 0, reason: 'a new cycle is scheduled', tiles: { m: archived } };
        const held = { weekStart: 0, tiles: {}, history: [entry] };
        const read = { ...archived, tierReadAt: 2_500, pointSamples: [{ t: 2_500, points: 0 }] };
        expect(mergeTrialRecords(held, { weekStart: 0, tiles: { m: read } }).tiles.m).toBeUndefined();
    });

    test('a tile holding both cycles is split at the boundary, not archived whole', () => {
        const HOUR = 3_600_000;
        const start = CLEARS.CAPTURED_AT;
        const from = start - 60_000;
        const hour = parseCurrentTrialsData(
            JSON.stringify({
                skilling: {
                    status: 'in_progress',
                    parties: {
                        '/guild_skilling/milking': {
                            highestTier: 1,
                            tierStartedAtMs: start + 60_000,
                            budgetRemainingMs: HOUR - 60_000,
                            highestTierReachedAtMs: start + 60_000,
                            done: false,
                        },
                    },
                },
            })
        );
        const sample = (t) => ({ t, readings: [{ current: 1, max: 2 }] });
        const mixed = {
            name: 'Milking',
            kind: 'skilling',
            level: 3,
            tier: 4,
            points: 500,
            signups: 6,
            tierReadAt: start + 5 * 60_000,
            serverTier: 5,
            serverTierAt: start + 6 * 60_000,
            serverDone: false,
            completed: true,
            pointsByTier: { 4: 500 },
            samples: [sample(start - 20 * 60_000), sample(start + 10 * 60_000)],
            pointSamples: [
                { t: start - 10 * 60_000, points: 1 },
                { t: start + 12 * 60_000, points: 2 },
            ],
            tierSeenAt: { 3: start - 30 * 60_000, 4: start + 8 * 60_000 },
        };
        const next = archiveEarlierCycles({ weekStart: 0, tiles: { 'skilling::milking': mixed }, history: [] }, hour, {
            offset: 0,
            at: start,
        });

        const old = next.history[0].tiles['skilling::milking'];
        const live = next.tiles['skilling::milking'];
        const stamps = (tile) => [
            ...tile.samples.map((s) => s.t),
            ...tile.pointSamples.map((s) => s.t),
            ...Object.values(tile.tierSeenAt),
            ...[tile.tierReadAt, tile.serverTierAt].filter(Number.isFinite),
        ];
        expect(stamps(old).every((t) => t < from)).toBe(true);
        expect(stamps(live).every((t) => t >= from)).toBe(true);
        // The new cycle's badge and server statement are not the old cycle's
        // Tier 4's points were written by the post-boundary badge read: the new cycle's
        expect(old).toMatchObject({ completed: true, pointsByTier: {} });
        expect(live.pointsByTier).toEqual({ 4: 500 });
        for (const field of ['level', 'tier', 'points', 'signups', 'tierReadAt', 'serverTier']) {
            expect(old[field]).toBeUndefined();
        }
        // Union of the timed entries is the original
        const byTime = (a, b) => a - b;
        expect([...stamps(old), ...stamps(live)].sort(byTime)).toEqual(stamps(mixed).sort(byTime));
        expect(old.samples.length + live.samples.length).toBe(mixed.samples.length);
        expect(old.pointSamples.length + live.pointSamples.length).toBe(mixed.pointSamples.length);
        expect(live).toMatchObject({ tier: 4, points: 500, serverTier: 5, completed: false });
    });

    test('a new-cycle read takes the current values, and the accumulated ladder stays with the archive', () => {
        const HOUR = 3_600_000;
        const start = CLEARS.CAPTURED_AT;
        const hour = parseCurrentTrialsData(
            JSON.stringify({
                skilling: {
                    status: 'in_progress',
                    parties: {
                        '/guild_skilling/milking': {
                            highestTier: 1,
                            tierStartedAtMs: start + 60_000,
                            budgetRemainingMs: HOUR - 60_000,
                            highestTierReachedAtMs: start + 60_000,
                            done: false,
                        },
                    },
                },
            })
        );
        const sample = (t) => ({ t, readings: [{ current: 1, max: 2 }] });
        const base = {
            name: 'Milking',
            kind: 'skilling',
            completed: true,
            tiers: [{ tier: 3, total: 100 }],
            pointsByTier: { 3: 300, 4: 400 },
            personalByCharacter: { 7: { personal: { successRate: 0.5 }, personalByTier: {} } },
            liveTier: 4,
            liveTierTarget: 200,
            samples: [sample(start - 20 * 60_000)],
            tierSeenAt: { 3: start - 30 * 60_000 },
        };
        const run = (tile) =>
            archiveEarlierCycles({ weekStart: 0, tiles: { 'skilling::milking': tile }, history: [] }, hour, {
                offset: 0,
                at: start,
            });

        // A read after the boundary wrote them: the new cycle's
        const read = run({
            ...base,
            tier: 4,
            points: 400,
            tierReadAt: start + 5 * 60_000,
            samples: [...base.samples, sample(start + 4 * 60_000)],
        });
        const live = read.tiles['skilling::milking'];
        expect(live).toMatchObject({ tiers: [], pointsByTier: { 4: 400 } });
        // Unstamped, so it may be the old cycle's: the socket restates it within the new one
        expect(live.liveTier).toBeUndefined();
        // Accumulated over every sample, so the whole of it is not the new cycle's
        expect(live.personalByCharacter).toBeUndefined();
        const old = read.history[0].tiles['skilling::milking'];
        expect(old).toMatchObject({ tiers: base.tiers, pointsByTier: { 3: 300 } });
        expect(old.personalByCharacter[7].personal).toEqual({ successRate: 0.5 });
        expect(old.liveTier).toBe(4);

        // Nothing read since: the earlier cycle keeps them all
        const idle = run({
            ...base,
            tier: 4,
            tierReadAt: start - 5 * 60_000,
            serverTier: 5,
            serverTierAt: start + 1_000,
        });
        expect(idle.history[0].tiles['skilling::milking']).toMatchObject({ tiers: base.tiers, liveTier: 4 });
        expect(idle.tiles['skilling::milking'].tiers).toEqual([]);
    });

    test('combat reads from the cycle’s skilling hour are not an earlier cycle at the combat hour', () => {
        const HOUR = 3_600_000;
        const skillingStart = CLEARS.CAPTURED_AT;
        const combatStart = skillingStart + HOUR;
        const combatHour = parseCurrentTrialsData(
            JSON.stringify({
                skilling: { status: 'completed', parties: null },
                combat: {
                    status: 'in_progress',
                    parties: {
                        '/guild_combat/badger': {
                            highestTier: 1,
                            tierStartedAtMs: combatStart + 60_000,
                            budgetRemainingMs: HOUR - 60_000,
                            highestTierReachedAtMs: combatStart + 60_000,
                            done: false,
                        },
                    },
                },
            })
        );
        const scheduled = {
            name: 'Badger',
            kind: 'combat',
            samples: [{ t: skillingStart + 10 * 60_000, readings: [{ current: 0, max: 5 }] }],
            tierSeenAt: {},
        };
        const held = { weekStart: 0, tiles: { 'combat::badger': scheduled }, history: [] };

        // With the cycle's skilling start remembered it is this cycle's
        expect(archiveEarlierCycles(held, combatHour, { offset: 0, at: combatStart, cycleStart: skillingStart })).toBe(
            held
        );
        // With no cycle start ever observed, the combat hour's start is the cut
        expect(archiveEarlierCycles(held, combatHour, { offset: 0, at: combatStart }).history).toHaveLength(1);
        // A start from a cycle ago is not this one's
        const stale = skillingStart - 5 * HOUR;
        expect(
            archiveEarlierCycles(held, combatHour, { offset: 0, at: combatStart, cycleStart: stale }).history
        ).toHaveLength(1);
    });

    test('once cleaned it has nothing more to archive', () => {
        const once = archiveEarlierCycles(record(), read(), { offset, at: CLEARS.CAPTURED_AT });
        expect(archiveEarlierCycles(once, read(), { offset, at: CLEARS.CAPTURED_AT + 5_000 })).toBe(once);
    });

    test('with no hour running, or no clock offset, nothing is decided', () => {
        const held = record();
        expect(archiveEarlierCycles(held, read('completed'), { offset, at: CLEARS.CAPTURED_AT })).toBe(held);
        expect(archiveEarlierCycles(held, read(), { offset: null, at: CLEARS.CAPTURED_AT })).toBe(held);
    });

    test('each earlier cycle of the week is its own archive', () => {
        // Every earlier cycle went in under one week and reason, so cycle N
        // replaced cycle N−1 and the history held one of them
        const HOUR = 3_600_000;
        const hour = (start) =>
            parseCurrentTrialsData(
                JSON.stringify({
                    skilling: {
                        status: 'in_progress',
                        parties: {
                            '/guild_skilling/milking': {
                                highestTier: 1,
                                tierStartedAtMs: start + 60_000,
                                budgetRemainingMs: HOUR - 60_000,
                                highestTierReachedAtMs: start + 60_000,
                                done: false,
                            },
                        },
                    },
                })
            );
        const tile = (t) => ({
            name: 'Milking',
            kind: 'skilling',
            samples: [{ t, readings: [{ current: 1, max: 2 }] }],
            tierSeenAt: {},
        });
        const first = CLEARS.CAPTURED_AT;
        const second = first + 3 * HOUR;
        const held = { weekStart: 0, tiles: { 'skilling::milking': tile(first - 10 * 60_000) }, history: [] };
        const once = archiveEarlierCycles(held, hour(first), { offset: 0, at: first });
        expect(once.history).toHaveLength(1);

        const later = { ...once, tiles: { 'skilling::milking': tile(first + 10 * 60_000) } };
        const twice = archiveEarlierCycles(later, hour(second), { offset: 0, at: second });
        expect(twice.history).toHaveLength(2);
        expect(twice.history.map((entry) => entry.tiles['skilling::milking'].samples[0].t)).toEqual([
            first - 10 * 60_000,
            first + 10 * 60_000,
        ]);
    });

    test('a party missing either stamp states no hour', () => {
        // Parsed, a missing stamp is null, and null adds as 0: a party with no
        // countdown put the hour's start at its clear less a whole hour, one
        // with no clear at the epoch
        const held = record();
        const party = (tierStartedAtMs, budgetRemainingMs) => ({
            highestTier: 3,
            tierStartedAtMs,
            budgetRemainingMs,
            highestTierReachedAtMs: tierStartedAtMs,
            done: false,
        });
        const partial = parseCurrentTrialsData(
            JSON.stringify({
                skilling: {
                    status: 'in_progress',
                    parties: {
                        '/guild_skilling/milking': party(CLEARS.CAPTURED_AT - offset + 2 * 3_600_000, null),
                        '/guild_skilling/cooking': party(null, 3_000_000),
                    },
                },
            })
        );
        expect(archiveEarlierCycles(held, partial, { offset, at: CLEARS.CAPTURED_AT })).toBe(held);
    });

    test('a combat hour archives the combat tiles before it and leaves its own cycle’s skilling', () => {
        const combatStartedAt = CLEARS.CAPTURED_AT + 30 * 60_000;
        const combat = {
            status: 'in_progress',
            parties: {
                1: {
                    highestTier: 0,
                    budgetRemainingMs: 3_600_000,
                    tierStartedAtMs: combatStartedAt - offset,
                    done: false,
                },
            },
        };
        const held = record();
        held.tiles['skilling::cooking'] = { ...held.tiles['skilling::cooking'], tierReadAt: CLEARS.CAPTURED_AT };
        held.tiles['skilling::cooking'].samples = [];
        held.tiles['skilling::cooking'].tierSeenAt = { 17: CLEARS.TILES.cooking.tierSeenAt[17] };
        const next = archiveEarlierCycles(held, read('completed', combat), { offset, at: combatStartedAt });

        expect(next.tiles['combat::trial badger']).toBeUndefined();
        expect(next.tiles['skilling::cooking']).toBe(held.tiles['skilling::cooking']);
    });
});

describe('trial stats — one cycle at a time on the test server', () => {
    const scope = { guildName: 'Milky Way' };
    const HOUR = 3_600_000;
    const first = now - 3 * HOUR;
    const second = now;
    const pair = (at, reported) => ({ reported, measured: reported - 1, at });

    test('live keeps the week’s blob as it always was, whatever cycle is passed', async () => {
        await saveTrialStats(
            { weekStart: thisWeek, trials: { badger: pair(first, 10) } },
            { ...scope, cycleAt: first }
        );
        await saveTrialStats(
            { weekStart: thisWeek, trials: { chameleon: pair(second, 20) } },
            { ...scope, cycleAt: second }
        );
        const stored = game.store[trialStatsStorageKey('Milky Way')];
        expect(stored).toEqual({
            weekStart: thisWeek,
            trials: { badger: pair(first, 10), chameleon: pair(second, 20) },
        });
        expect(await loadTrialStats(now, { ...scope, cycleAt: second })).toEqual({
            weekStart: thisWeek,
            trials: { badger: pair(first, 10), chameleon: pair(second, 20) },
        });
    });

    test('a later cycle’s pair for the same boss no longer overwrites the earlier one', async () => {
        game.testServer = true;
        await saveTrialStats(
            { weekStart: thisWeek, trials: { badger: pair(first, 10) } },
            { ...scope, cycleAt: first }
        );
        // The damage module's load-merge-save: the load for the new cycle is fresh
        const loaded = await loadTrialStats(now, { ...scope, cycleAt: second });
        expect(loaded).toEqual({ weekStart: thisWeek, trials: {}, cycleAt: second });
        loaded.trials.badger = pair(second, 30);
        await saveTrialStats(loaded, scope);

        const stored = game.store[trialStatsStorageKey('Milky Way')];
        expect(stored.trials).toEqual({ badger: pair(second, 30) });
        expect(stored.cycleAt).toBe(second);
        expect(stored.earlierCycles).toEqual([{ cycleAt: first, trials: { badger: pair(first, 10) } }]);
    });

    test('two encounters of one cycle are unioned', async () => {
        game.testServer = true;
        await saveTrialStats(
            { weekStart: thisWeek, trials: { badger: pair(first, 10) } },
            { ...scope, cycleAt: first }
        );
        await saveTrialStats(
            { weekStart: thisWeek, trials: { chameleon: pair(first + HOUR / 2, 20) } },
            { ...scope, cycleAt: first + 20 * 60_000 }
        );
        const loaded = await loadTrialStats(now, { ...scope, cycleAt: first + 30 * 60_000 });
        expect(Object.keys(loaded.trials).sort()).toEqual(['badger', 'chameleon']);
        expect(loaded.cycleAt).toBe(first);
    });

    test('a blob written before cycles were stamped is placed by its newest entry', async () => {
        game.testServer = true;
        game.store[trialStatsStorageKey('Milky Way')] = { weekStart: thisWeek, trials: { badger: pair(first, 10) } };
        expect((await loadTrialStats(now, { ...scope, cycleAt: second })).trials).toEqual({});
        expect((await loadTrialStats(now, { ...scope, cycleAt: first })).trials).toEqual({ badger: pair(first, 10) });
        // …and without a cycle to compare against, it reads as it always did
        expect((await loadTrialStats(now, scope)).trials).toEqual({ badger: pair(first, 10) });
    });
});

describe('trial results — each trial’s tier kept after its week leaves the archive', () => {
    const WEEK = 7 * 24 * 3600_000;
    const weekOf = (n) => thisWeek - n * WEEK;

    /**
     * A finished live week as it is left on disk: the captured skilling tiles
     * (tier clears and payload statements off a real trial), plus a Badger card
     * read on the Trials tab.
     * @param {number} weekStart - The week
     * @param {number} badgerTier - What the Badger card read
     * @param {Object} [extra] - Record fields
     * @returns {Object} The record
     */
    const finishedWeek = (weekStart, badgerTier, extra = {}) => {
        const tiles = {};
        for (const [skill, timing] of Object.entries(CLEARS.TILES)) {
            const name = skill[0].toUpperCase() + skill.slice(1);
            tiles[`skilling::${skill}`] = {
                name,
                kind: 'skilling',
                samples: [],
                tiers: [],
                pointsByTier: {},
                ...timing,
            };
        }
        tiles['combat::trial badger'] = {
            name: 'Trial Badger',
            kind: 'combat',
            level: 150,
            tier: badgerTier,
            points: 2240,
            pointsByTier: { [badgerTier]: 2240 },
            completed: true,
            samples: [{ t: weekStart + 1000, readings: [{ current: 5, max: 10 }] }],
            tiers: [],
        };
        return { weekStart, guildName: 'Milky Way', guildId: 'g1', tiles, history: [], ...extra };
    };

    /**
     * A record that has rolled through `count` finished weeks up to this one.
     * @param {number} count - How many weeks
     * @returns {Object} This week's record
     */
    const rolledThrough = (count) => {
        let record = finishedWeek(weekOf(count), 1);
        for (let n = count - 1; n >= 0; n -= 1) {
            record = rollRecordToWeek(record, weekOf(n));
            if (n > 0) record = { ...record, tiles: finishedWeek(weekOf(n), (n % 20) + 1).tiles };
        }
        return record;
    };

    test('a week rolled over files a result per trial, from the captured tiles', () => {
        const rolled = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        const byTrial = Object.fromEntries(rolled.trialResults.map((r) => [r.trial, r]));
        expect(byTrial.badger).toMatchObject({ weekStart: weekOf(1), cardTier: 6, points: 2240 });
        expect(byTrial.milking).toMatchObject({ weekStart: weekOf(1), serverTier: CLEARS.TILES.milking.serverTier });
        expect(rolled.trialResults).toHaveLength(Object.keys(CLEARS.TILES).length + 1);
    });

    test('a week the four-cycle archive drops keeps its results', () => {
        const record = rolledThrough(6);
        expect(record.history).toHaveLength(MAX_ARCHIVED_CYCLES);
        const badgerWeeks = record.trialResults.filter((r) => r.trial === 'badger').map((r) => r.weekStart);
        expect(badgerWeeks).toEqual([6, 5, 4, 3, 2, 1].map(weekOf));
    });

    test('a record written before results existed shows its archived weeks on load', async () => {
        const rolled = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        const legacy = { ...rolled };
        delete legacy.trialResults;
        game.store['guildTrials_Milky Way'] = legacy;
        const record = await loadTrialRecord('Milky Way', now, null, { guildId: 'g1' });
        expect(record.trialResults.filter((r) => r.trial === 'badger')).toHaveLength(1);
    });

    test('an as-is write carries the results its archive states', async () => {
        const archived = archiveCycle(finishedWeek(thisWeek, 6), 'a new cycle is scheduled', now);
        const withoutResults = { ...archived };
        delete withoutResults.trialResults;
        await saveTrialRecord('Milky Way', withoutResults, null, { overwrite: true });
        expect(game.store['guildTrials_Milky Way'].trialResults.length).toBeGreaterThan(0);
    });

    test('a stale device’s old record merged in never drops the newer weeks', () => {
        const current = rolledThrough(60);
        // The oldest weeks only, from a device last seen long ago, merged in last
        const oldest = current.trialResults.filter((r) => r.weekStart <= weekOf(50));
        const stale = { weekStart: weekOf(48), guildId: 'g1', tiles: {}, history: [], trialResults: oldest };
        for (const merged of [mergeTrialRecords(current, stale), mergeTrialRecords(stale, current)]) {
            const weeks = [...new Set(merged.trialResults.map((r) => r.weekStart))];
            expect(weeks).toHaveLength(52);
            expect(weeks[weeks.length - 1]).toBe(weekOf(1));
            expect(weeks[0]).toBe(weekOf(52));
        }
    });

    test('another guild’s record contributes no results to this guild’s', () => {
        const own = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        const foreign = rollRecordToWeek(finishedWeek(weekOf(2), 9, { guildId: 'g2', guildName: 'Other' }), thisWeek);
        const merged = mergeTrialRecords(own, foreign);
        expect(merged.trialResults.length).toBeGreaterThan(0);
        expect(merged.trialResults.some((r) => r.weekStart === weekOf(2))).toBe(false);
        // …nor its archive, which the next fold would read them back off
        expect(merged.history.some((cycle) => cycle.weekStart === weekOf(2))).toBe(false);
        expect(trialResultsOf(merged).some((r) => r.weekStart === weekOf(2))).toBe(false);
    });

    test('a save never folds in a stored copy naming another guild', async () => {
        game.store['guildTrials_Milky Way'] = rollRecordToWeek(
            finishedWeek(weekOf(2), 9, { guildId: 'g2', guildName: 'Other' }),
            thisWeek
        );
        const own = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        await saveTrialRecord('Milky Way', own, null, { guildId: 'g1' });

        const stored = game.store['guildTrials_Milky Way'];
        expect(stored.guildId).toBe('g1');
        expect(trialResultsOf(stored).map((r) => r.weekStart)).not.toContain(weekOf(2));
        expect(trialResultsOf(stored).filter((r) => r.trial === 'badger')).toMatchObject([{ cardTier: 6 }]);
    });

    describe('a re-archive of one cycle the whole-cycle dedupe drops', () => {
        const CYCLE = 'an earlier cycle of this week';
        const cycleFrom = thisWeek + 3600_000;
        const cardBadger = (extra = {}) => ({
            name: 'Trial Badger',
            kind: 'combat',
            tier: 5,
            points: 2000,
            pointsByTier: { 5: 2000 },
            completed: true,
            samples: [],
            tiers: [],
            ...extra,
        });
        const serverOnly = (name, kind, tier, at) => ({
            name,
            kind,
            samples: [],
            tiers: [],
            pointsByTier: {},
            tierSeenAt: {},
            serverTier: tier,
            serverTierAt: at,
            serverDone: true,
        });
        const archive = (record, tiles, at) => archiveCycle({ ...record, tiles }, CYCLE, at, { cycleFrom });
        const start = () => ({ weekStart: thisWeek, guildId: 'g1', guildName: 'Milky Way', tiles: {}, history: [] });

        test('another trial’s statement keeps its result', () => {
            const first = archive(start(), { 'combat::trial badger': cardBadger() }, now);
            const second = archive(
                first,
                { 'skilling::alchemy': serverOnly('Alchemy', 'skilling', 7, now + 1000) },
                now + 1000
            );

            // The archive keeps the copy worth more whole…
            expect(Object.keys(second.history[0].tiles)).toEqual(['combat::trial badger']);
            // …and each trial's result stands
            const byTrial = Object.fromEntries(second.trialResults.map((result) => [result.trial, result]));
            expect(byTrial.badger).toMatchObject({ cardTier: 5, points: 2000 });
            expect(byTrial.alchemy).toMatchObject({ serverTier: 7, cardTier: null, cycleFrom });
        });

        test('a newer statement of the same trial raises its result', () => {
            const first = archive(
                start(),
                { 'combat::trial badger': cardBadger({ serverTier: 5, serverTierAt: now }) },
                now
            );
            const second = archive(
                first,
                { 'combat::trial badger': serverOnly('Trial Badger', 'combat', 7, now + 1000) },
                now + 1000
            );

            expect(second.trialResults).toHaveLength(1);
            expect(second.trialResults[0]).toMatchObject({
                cardTier: 5,
                points: 2000,
                serverTier: 7,
                serverTierAt: now + 1000,
            });
        });

        test('a copy the re-archive replaces keeps its results, on a record not folded before', () => {
            const held = archive(start(), { 'skilling::alchemy': serverOnly('Alchemy', 'skilling', 7, now) }, now);
            const legacy = { ...held };
            delete legacy.trialResults;
            const next = archive(legacy, { 'combat::trial badger': cardBadger() }, now + 1000);

            expect(Object.keys(next.history[0].tiles)).toEqual(['combat::trial badger']);
            expect(next.trialResults.map((result) => result.trial).sort()).toEqual(['alchemy', 'badger']);
        });

        test('the results survive the save and load that follow', async () => {
            const first = archive(start(), { 'combat::trial badger': cardBadger() }, now);
            const second = archive(
                first,
                { 'skilling::alchemy': serverOnly('Alchemy', 'skilling', 7, now + 1000) },
                now + 1000
            );
            await saveTrialRecord('Milky Way', second, null, { guildId: 'g1', overwrite: true });

            const loaded = await loadTrialRecord('Milky Way', now + 2000, null, { guildId: 'g1' });
            expect(loaded.trialResults.map((result) => result.trial).sort()).toEqual(['alchemy', 'badger']);
        });

        test('a foreign archive folds neither the new tiles nor what was kept', () => {
            const first = archive(start(), { 'combat::trial badger': cardBadger() }, now);
            const foreign = archiveCycle(
                { ...first, tiles: { 'skilling::alchemy': serverOnly('Alchemy', 'skilling', 7, now + 1000) } },
                'belongs to another guild',
                now + 1000
            );

            expect(foreign.trialResults).toEqual([]);
            expect(trialResultsOf(foreign)).toEqual([]);
        });
    });

    test('a cycle archived off another guild’s record files no results', () => {
        const archived = archiveCycle(finishedWeek(thisWeek, 6), 'belongs to another guild', now);
        expect(archived.history).toHaveLength(1);
        expect(archived.trialResults).toEqual([]);
    });

    test('a late payload statement written into an archived week reaches its result', () => {
        const rolled = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        const history = rolled.history.map((cycle) => ({
            ...cycle,
            tiles: {
                ...cycle.tiles,
                'combat::trial badger': {
                    ...cycle.tiles['combat::trial badger'],
                    serverTier: 8,
                    serverTierAt: thisWeek + 60_000,
                },
            },
        }));
        const merged = mergeTrialRecords(rolled, { ...rolled, history });
        expect(merged.trialResults.find((r) => r.trial === 'badger')).toMatchObject({ cardTier: 6, serverTier: 8 });
    });

    test('one week of results is small enough to keep a year of', () => {
        const rolled = rollRecordToWeek(finishedWeek(weekOf(1), 6), thisWeek);
        const bytes = JSON.stringify(rolled.trialResults).length;
        // Measured: 5 trials, 1,082 bytes before each kept its packed tier clears (334 a trial with them, still
        // about 87 KB for a year of weeks)
        expect(bytes / rolled.trialResults.length).toBeLessThan(400);
    });
});

describe('the weekly reset inside a test-server cycle', () => {
    const HOUR = 3_600_000;
    const WEEK_MS = 7 * 24 * HOUR;
    const lastWeek = thisWeek - WEEK_MS;
    // The daily cycle began three hours before the weekly reset and finished before it
    const cycleBegan = thisWeek - 3 * HOUR;
    const nextCycle = thisWeek + 21 * HOUR;
    const alchemy = (tier, points, at) => ({
        name: 'Alchemy',
        kind: 'skilling',
        level: 100 + tier * 10,
        tier,
        points,
        pointsByTier: { [tier]: points },
        completed: true,
        tierReadAt: at,
        samples: [{ t: at - 60_000, readings: [{ current: 30, max: 100 }] }],
        tiers: [],
        tierSeenAt: { [tier]: at - 120_000 },
    });
    const running = (at = cycleBegan + 90 * 60_000) => ({
        weekStart: lastWeek,
        tiles: { 'skilling::alchemy': alchemy(12, 1300, at) },
        guildId: 'g1',
        guildName: 'Milky Way',
        history: [],
        trialResults: [],
        cycleStart: cycleBegan,
        cycleStartAt: cycleBegan + 60_000,
    });
    // The next cycle's skilling hour, ten minutes in, as the guild payload states it
    const nextHour = () =>
        parseCurrentTrialsData(
            JSON.stringify({
                skilling: {
                    status: 'in_progress',
                    parties: {
                        '/guild_skilling/brewing': {
                            highestTier: 1,
                            budgetRemainingMs: 50 * 60_000,
                            tierStartedAtMs: nextCycle + 10 * 60_000,
                            highestTierReachedAtMs: nextCycle + 10 * 60_000,
                            done: false,
                        },
                    },
                },
                combat: { status: '', parties: null },
            })
        );

    test('the rollover keeps the running cycle whole; it is archived once, at its end, with its cycleFrom', () => {
        game.testServer = true;
        const rolled = rollRecordToWeek(running(), thisWeek);
        expect(rolled.weekStart).toBe(thisWeek);
        expect(rolled.history).toEqual([]);
        expect(rolled.tiles['skilling::alchemy'].tier).toBe(12);
        expect(rolled.cycleStart).toBe(cycleBegan);

        const ended = archiveEarlierCycles(rolled, nextHour(), { offset: 0, at: nextCycle + 16 * 60_000 });
        expect(ended.history).toHaveLength(1);
        expect(ended.history[0]).toMatchObject({ weekStart: thisWeek, cycleFrom: nextCycle });
        const results = trialResultsOf(ended);
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ trial: 'alchemy', cardTier: 12, cycleFrom: nextCycle });

        // The next weekly reset carries nothing of it again, and files it under no second key
        const later = rollRecordToWeek({ ...ended, tiles: {} }, thisWeek + WEEK_MS);
        expect(trialResultsOf(later)).toHaveLength(1);
        expect(later.history).toHaveLength(1);
    });

    test('a record untouched for over a cycle is no running cycle, and is archived at the rollover as before', () => {
        game.testServer = true;
        const rolled = rollRecordToWeek(running(thisWeek - 30 * HOUR), thisWeek);
        expect(rolled.tiles).toEqual({});
        expect(rolled.history[0]).toMatchObject({ reason: 'the week rolled over', weekStart: lastWeek });
        expect(rolled.history[0].cycleFrom).toBeUndefined();
    });

    test('a device that slept through the running cycle archives the one before it at the rollover', () => {
        game.testServer = true;
        // Wednesday's cycle read on Wednesday evening (~22 h before the reset, inside a day), its cycleStart
        // the day before; Thursday's cycle never seen. Carried, those tiles would be archived under Thursday's key
        const wednesday = { ...running(thisWeek - 22 * HOUR), cycleStart: cycleBegan - 24 * HOUR };
        const rolled = rollRecordToWeek(wednesday, thisWeek);
        expect(rolled.tiles).toEqual({});
        expect(rolled.history[0]).toMatchObject({ reason: 'the week rolled over', weekStart: lastWeek });
    });

    test('live is unchanged: the weekly reset is the cycle boundary', () => {
        const rolled = rollRecordToWeek(running(), thisWeek);
        expect(rolled.tiles).toEqual({});
        expect(rolled.history[0]).toMatchObject({ reason: 'the week rolled over', weekStart: lastWeek });
        expect(trialResultsOf(rolled)[0]).toMatchObject({ trial: 'alchemy', cardTier: 12, cycleFrom: null });
    });

    test('a copy still on last week folds into the carried cycle, not into a second archive', () => {
        game.testServer = true;
        const tab = rollRecordToWeek(running(), thisWeek);
        const folded = mergeTrialRecords(tab, running(cycleBegan + 100 * 60_000));
        expect(folded.weekStart).toBe(thisWeek);
        expect(folded.history).toEqual([]);
        expect(folded.tiles['skilling::alchemy'].tier).toBe(12);
    });

    test('a split piece an older build stored stays as it was, beside the whole cycle', () => {
        game.testServer = true;
        // An older build's rollover piece, synced in: never rewritten, never hidden
        const piece = {
            archivedAt: thisWeek,
            reason: 'the week rolled over',
            weekStart: lastWeek,
            tiles: { 'skilling::alchemy': alchemy(12, 1300, cycleBegan + 90 * 60_000) },
        };
        const folded = mergeTrialRecords(rollRecordToWeek(running(), thisWeek), {
            weekStart: thisWeek,
            tiles: {},
            guildId: 'g1',
            guildName: 'Milky Way',
            history: [piece],
        });
        expect(folded.history).toEqual([piece]);
        expect(folded.tiles['skilling::alchemy'].tier).toBe(12);
    });
});

describe('the card’s own percent into the next tier', () => {
    const KEY = 'skilling::milking';
    const carded = (level, levelProgress = null, completed = true) => ({
        name: 'Milking',
        kind: 'skilling',
        level,
        tier: level >= 100 ? (level - 100) / 10 + 1 : null,
        points: 2700,
        completed,
        readings: [],
        levelProgress,
    });

    test('a running card’s percent is never kept; the finished card’s replaces nothing but itself', () => {
        // "+70%" read while the trial runs, then the finished card reads "+64%"
        let record = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 70 }, false), now);
        expect(record.tiles[KEY]).not.toHaveProperty('levelProgress');
        record = recordTileSample(record, carded(280, { level: 280, pct: 64 }, true), now + 60_000);
        expect(record.tiles[KEY].levelProgress).toEqual({ level: 280, pct: 64, at: now + 60_000 });
        // Only a running read ever seen: nothing kept
        const running = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 70 }, false), now);
        expect(running.tiles[KEY]).not.toHaveProperty('levelProgress');
        // …and the archived result has no percent
        const archived = archiveCycle(running, 'the week rolled over', now + 3_600_000);
        expect(archived.trialResults[0]).not.toHaveProperty('endProgress');
        expect(archived.trialResults[0]).not.toHaveProperty('progress');
    });

    test('a read after the record knows the trial is over counts as finished', () => {
        const held = () => ({
            name: 'Milking',
            kind: 'skilling',
            samples: [],
            pointSamples: [],
            tiers: [],
            pointsByTier: {},
            tierSeenAt: {},
        });
        // The guild payload stated the party done; the card itself does not say Completed
        const done = recordTileSample(
            {
                ...emptyRecord(thisWeek),
                tiles: { [KEY]: { ...held(), serverTier: 19, serverTierAt: now, serverDone: true } },
            },
            carded(280, { level: 280, pct: 64 }, false),
            now + 1000
        );
        expect(done.tiles[KEY].levelProgress).toEqual({ level: 280, pct: 64, at: now + 1000 });
        // An end recorded before the read
        const ended = recordTileSample(
            { ...emptyRecord(thisWeek), tiles: { [KEY]: { ...held(), endedAt: now } } },
            carded(280, { level: 280, pct: 64 }, false),
            now + 1000
        );
        expect(ended.tiles[KEY].levelProgress.pct).toBe(64);
        // An end recorded after the read is not this read's
        const before = recordTileSample(
            { ...emptyRecord(thisWeek), tiles: { [KEY]: { ...held(), endedAt: now + 5000 } } },
            carded(280, { level: 280, pct: 70 }, false),
            now + 1000
        );
        expect(before.tiles[KEY]).not.toHaveProperty('levelProgress');
    });

    test('the finished figure reaches the archived result', () => {
        let record = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 70 }, false), now);
        record = recordTileSample(record, carded(280, { level: 280, pct: 64 }, true), now + 60_000);
        const archived = archiveCycle(record, 'the week rolled over', now + 3_600_000);
        expect(archived.trialResults[0]).toMatchObject({ cardTier: 19, endProgress: 64, endProgressAt: now + 60_000 });
    });

    test('a card read is kept with its level and when it was read; a read without one leaves it alone', () => {
        let record = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 64 }), now);
        expect(record.tiles[KEY].levelProgress).toEqual({ level: 280, pct: 64, at: now });
        // A later read with no percent beside the level states nothing: the figure stays, with its own level
        record = recordTileSample(record, carded(290), now + 60_000);
        expect(record.tiles[KEY]).toMatchObject({ level: 290, levelProgress: { level: 280, pct: 64, at: now } });
        // A newer figure replaces it
        record = recordTileSample(record, carded(290, { level: 290, pct: 7 }), now + 120_000);
        expect(record.tiles[KEY].levelProgress).toEqual({ level: 290, pct: 7, at: now + 120_000 });
    });

    test('a card with no percent writes no figure at all', () => {
        const record = recordTileSample(emptyRecord(thisWeek), carded(300), now);
        expect(record.tiles[KEY]).not.toHaveProperty('levelProgress');
    });

    test('the merge keeps the newest read, from either side, never the higher percent', () => {
        const older = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 90 }), now);
        const newer = recordTileSample(emptyRecord(thisWeek), carded(280, { level: 280, pct: 64 }), now + 5000);
        expect(mergeTrialRecords(older, newer).tiles[KEY].levelProgress).toEqual({
            level: 280,
            pct: 64,
            at: now + 5000,
        });
        expect(mergeTrialRecords(newer, older).tiles[KEY].levelProgress).toEqual({
            level: 280,
            pct: 64,
            at: now + 5000,
        });
        // A side from a build before the figure keeps the other side's
        const legacy = recordTileSample(emptyRecord(thisWeek), carded(280), now + 9000);
        expect(mergeTrialRecords(legacy, newer).tiles[KEY].levelProgress).toEqual({
            level: 280,
            pct: 64,
            at: now + 5000,
        });
        expect(mergeTrialRecords(newer, legacy).tiles[KEY].levelProgress).toEqual({
            level: 280,
            pct: 64,
            at: now + 5000,
        });
        expect(mergeTrialRecords(legacy, legacy).tiles[KEY]).not.toHaveProperty('levelProgress');
    });

    test('two copies of one archived cycle keep the newer figure', () => {
        const lastWeek = thisWeek - 7 * 24 * 60 * 60 * 1000;
        const archived = (levelProgress) => ({
            archivedAt: thisWeek,
            reason: 'the week rolled over',
            weekStart: lastWeek,
            tiles: {
                [KEY]: {
                    name: 'Milking',
                    kind: 'skilling',
                    level: 280,
                    tier: 19,
                    points: 2700,
                    completed: true,
                    samples: [],
                    tiers: [],
                    pointsByTier: { 19: 2700 },
                    tierSeenAt: {},
                    ...(levelProgress ? { levelProgress } : {}),
                },
            },
        });
        const side = (levelProgress) => ({ ...emptyRecord(thisWeek), history: [archived(levelProgress)] });
        const old = { level: 280, pct: 90, at: lastWeek + 1000 };
        const fresh = { level: 280, pct: 64, at: lastWeek + 5000 };
        for (const [a, b] of [
            [side(old), side(fresh)],
            [side(fresh), side(old)],
            [side(null), side(fresh)],
            [side(fresh), side(null)],
        ]) {
            const merged = mergeTrialRecords(a, b);
            expect(merged.history).toHaveLength(1);
            expect(merged.history[0].tiles[KEY].levelProgress).toEqual(fresh);
        }
    });
});

describe('the guild payload’s end percent', () => {
    const KEY = 'skilling::enhancing';
    const held = () => ({
        name: 'Enhancing',
        kind: 'skilling',
        samples: [],
        tiers: [],
        pointsByTier: {},
        tierSeenAt: {},
        serverTier: 19,
        serverTierAt: now,
    });
    const record = () => ({ ...emptyRecord(thisWeek), tiles: { [KEY]: held() } });

    test('a finished party’s fraction is kept as a whole percent for the tier it banked', () => {
        // The live Enhancing party: highestTier 19, nextTierProgress 0.6471, the card's "+64%"
        const next = recordServerTiers(record(), KEY, {
            bankedTier: 19,
            done: true,
            at: now,
            seenAt: now + 1000,
            endProgress: { tier: 19, nextTierProgress: 0.6471 },
        });
        expect(next.tiles[KEY]).toMatchObject({
            serverDone: true,
            serverProgress: { tier: 19, pct: 64, at: now + 1000 },
        });
    });

    test('an exact whole-percent fraction is not floored one short (0.58 * 100 is 57.999...)', () => {
        for (const [fraction, pct] of [
            [0.29, 29],
            [0.57, 57],
            [0.58, 58],
            [0.9999, 99],
        ]) {
            const next = recordServerTiers(record(), KEY, {
                bankedTier: 19,
                done: true,
                at: now,
                seenAt: now + 1000,
                endProgress: { tier: 19, nextTierProgress: fraction },
            });
            expect(next.tiles[KEY].serverProgress.pct).toBe(pct);
        }
    });

    test('the last tier and a malformed fraction keep nothing', () => {
        for (const endProgress of [
            { tier: 21, nextTierProgress: 0.5 },
            { tier: 19, nextTierProgress: 1 },
            { tier: 19, nextTierProgress: null },
            null,
        ]) {
            const next = recordServerTiers(record(), KEY, {
                bankedTier: 19,
                done: true,
                at: now,
                seenAt: now,
                endProgress,
            });
            expect(next.tiles[KEY]).not.toHaveProperty('serverProgress');
        }
    });

    test('alone it writes only the figure, and the same figure twice changes nothing', () => {
        const once = recordServerTiers(record(), KEY, {
            at: now,
            seenAt: now + 1000,
            endProgress: { tier: 19, nextTierProgress: 0.6471 },
        });
        expect(once.tiles[KEY]).toEqual({ ...held(), serverProgress: { tier: 19, pct: 64, at: now + 1000 } });
        // An older read never replaces a newer one
        const older = recordServerTiers(once, KEY, {
            at: now,
            seenAt: now,
            endProgress: { tier: 19, nextTierProgress: 0.9 },
        });
        expect(older).toBe(once);
    });

    test('a card sample carries it through, and the merge keeps the newest from either side', () => {
        const a = recordServerTiers(record(), KEY, {
            at: now,
            seenAt: now + 1000,
            endProgress: { tier: 19, nextTierProgress: 0.9 },
        });
        const b = recordServerTiers(record(), KEY, {
            at: now,
            seenAt: now + 5000,
            endProgress: { tier: 19, nextTierProgress: 0.6471 },
        });
        const sampled = recordTileSample(
            b,
            { name: 'Enhancing', kind: 'skilling', tier: 19, points: 2700, readings: [] },
            now + 9000
        );
        expect(sampled.tiles[KEY].serverProgress).toEqual({ tier: 19, pct: 64, at: now + 5000 });
        expect(mergeTrialRecords(a, b).tiles[KEY].serverProgress).toEqual({ tier: 19, pct: 64, at: now + 5000 });
        expect(mergeTrialRecords(b, a).tiles[KEY].serverProgress).toEqual({ tier: 19, pct: 64, at: now + 5000 });
        expect(mergeTrialRecords(record(), b).tiles[KEY].serverProgress).toEqual({ tier: 19, pct: 64, at: now + 5000 });
    });
});

describe('an overwrite save queued across a sync pull (#1234)', () => {
    const KEY = 'guildTrials_Milky Way';
    const WEEK = 7 * 24 * 3600_000;
    const sample = (t) => ({ t, readings: [{ current: t % 1000, max: 4000 }] });
    const tile = (name, times, extra = {}) => ({
        name,
        kind: 'skilling',
        tier: 2,
        samples: times.map(sample),
        tiers: [],
        ...extra,
    });
    // This tab's record: two tiles of the cycle it is about to put away
    const ours = () => ({
        weekStart: thisWeek,
        guildName: 'Milky Way',
        tiles: {
            'skilling::milking': tile('Milking', [thisWeek + 1_000, thisWeek + 2_000]),
            'skilling::cooking': tile('Cooking', [thisWeek + 1_500]),
        },
        history: [],
        trialResults: [],
    });
    // Another device's copy of the same week: the same cycle sampled further, a trial this tab never saw, and a
    // finished week (with its results) archived before this one
    const lastWeek = () =>
        archiveCycle(
            {
                weekStart: thisWeek - WEEK,
                guildName: 'Milky Way',
                tiles: {
                    'combat::trial badger': {
                        name: 'Trial Badger',
                        kind: 'combat',
                        level: 150,
                        tier: 9,
                        points: 2240,
                        pointsByTier: { 9: 2240 },
                        completed: true,
                        samples: [sample(thisWeek - WEEK + 1_000)],
                        tiers: [],
                    },
                },
            },
            'the week rolled over',
            thisWeek
        );
    const theirs = () => ({
        weekStart: thisWeek,
        guildName: 'Milky Way',
        tiles: {
            'skilling::milking': tile('Milking', [thisWeek + 1_000, thisWeek + 3_000]),
            'skilling::brewing': tile('Brewing', [thisWeek + 2_500]),
        },
        history: lastWeek().history,
        trialResults: lastWeek().trialResults,
    });
    // Every sample time a record holds for a trial, live or archived
    const timesOf = (record, key) =>
        [
            ...(record?.tiles?.[key]?.samples || []),
            ...(record?.history || []).flatMap((cycle) => cycle?.tiles?.[key]?.samples || []),
        ]
            .map((s) => s.t)
            .sort((a, b) => a - b);
    const resultKeys = (record) => trialResultsOf(record).map((r) => `${r.weekStart}|${r.kind}:${r.trial}`);
    const keepsTheirs = (stored) => {
        expect(timesOf(stored, 'skilling::milking')).toEqual(expect.arrayContaining([thisWeek + 3_000]));
        expect(timesOf(stored, 'skilling::brewing')).toEqual([thisWeek + 2_500]);
        expect(stored.history.some((cycle) => cycle.weekStart === thisWeek - WEEK)).toBe(true);
        expect(resultKeys(stored)).toEqual(expect.arrayContaining(resultKeys(theirs())));
        // …and this tab's own samples and archive are there too
        expect(timesOf(stored, 'skilling::milking')).toEqual(
            expect.arrayContaining([thisWeek + 1_000, thisWeek + 2_000])
        );
        expect(timesOf(stored, 'skilling::cooking')).toEqual([thisWeek + 1_500]);
        expect(stored.history.some((cycle) => cycle.reason === 'a new cycle is scheduled')).toBe(true);
    };

    afterEach(() => {
        game.beforeSet = null;
    });

    test('the fixture’s other device has results to lose', () => {
        expect(resultKeys(theirs()).length).toBeGreaterThan(0);
    });

    test('a pull applied after the archive is queued and before it lands is not written over', async () => {
        const basis = ours();
        game.store[KEY] = structuredClone(basis);
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
        // The pull stores the fold of both devices while the as-is write waits on its debounce (or on the pull)
        game.beforeSet = () => {
            game.store[KEY] = mergeTrialRecords(game.store[KEY], theirs());
        };

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
        keepsTheirs(game.store[KEY]);
    });

    test('a pull stored before the archive was queued, not yet taken into memory, is not written over', async () => {
        const basis = ours();
        game.store[KEY] = mergeTrialRecords(structuredClone(basis), theirs());
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
        keepsTheirs(game.store[KEY]);
    });

    describe('the other device sampled inside the archived cycle, between this tab’s samples', () => {
        // Two samplers interleave: none of these is newer than this tab's newest, so the merge would drop the live
        // tile as one its archive covers
        const interleaved = () => ({
            ...theirs(),
            tiles: { 'skilling::milking': tile('Milking', [thisWeek + 1_000, thisWeek + 1_250, thisWeek + 1_750]) },
        });
        const keepsInterleaved = (stored) => {
            expect(timesOf(stored, 'skilling::milking')).toEqual(
                expect.arrayContaining([thisWeek + 1_000, thisWeek + 1_250, thisWeek + 1_750, thisWeek + 2_000])
            );
            expect(stored.history.some((cycle) => cycle.weekStart === thisWeek - WEEK)).toBe(true);
        };

        test('a pull between the probe and the landing', async () => {
            const basis = ours();
            game.store[KEY] = structuredClone(basis);
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
            game.beforeSet = () => {
                game.store[KEY] = mergeTrialRecords(game.store[KEY], interleaved());
            };

            expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
            keepsInterleaved(game.store[KEY]);
            // Filed with the cycle they belong to, not left live
            expect(game.store[KEY].tiles['skilling::milking']).toBeUndefined();
        });

        test('a pull stored before the overwrite was queued', async () => {
            const basis = ours();
            game.store[KEY] = mergeTrialRecords(structuredClone(basis), interleaved());
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);

            expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
            keepsInterleaved(game.store[KEY]);
        });

        test('they stay through the ordinary saves of a memory that has not taken the pull in', async () => {
            const basis = ours();
            game.store[KEY] = mergeTrialRecords(structuredClone(basis), interleaved());
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
            await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis });

            // The sampler's next saves, from the archived record this tab still holds
            expect(await saveTrialRecord('Milky Way', archived)).toBe(true);
            expect(await saveTrialRecord('Milky Way', structuredClone(archived))).toBe(true);
            keepsInterleaved(game.store[KEY]);
            // …and a load of it, as a pull's adoption reads it
            keepsInterleaved(await loadTrialRecord('Milky Way', now));
        });
    });

    describe('the other device differs by one stated field, with no sample of its own', () => {
        // Same samples as this tab; only a field the merge folds differs
        const sameSamples = (extra) => ({
            ...ours(),
            tiles: { 'skilling::milking': tile('Milking', [thisWeek + 1_000, thisWeek + 2_000], extra) },
        });
        const archivedOrLive = (stored, key) => [
            stored.tiles?.[key],
            ...(stored.history || []).map((cycle) => cycle?.tiles?.[key]),
        ];

        test('a server tier statement older than this tab’s last sample survives the archive', async () => {
            const basis = ours();
            game.store[KEY] = structuredClone(basis);
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
            game.beforeSet = () => {
                game.store[KEY] = mergeTrialRecords(
                    game.store[KEY],
                    sameSamples({ serverTier: 3, serverTierAt: thisWeek + 1_800, tierSeenAt: { 3: thisWeek + 1_700 } })
                );
            };

            expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
            const copies = archivedOrLive(game.store[KEY], 'skilling::milking').filter(Boolean);
            expect(copies.some((copy) => copy.serverTier === 3 && copy.serverTierAt === thisWeek + 1_800)).toBe(true);
            expect(copies.some((copy) => copy.tierSeenAt?.[3] === thisWeek + 1_700)).toBe(true);
        });

        test('a result held only in the results list, stated further on the other device, survives', async () => {
            const result = (progress) => ({
                weekStart: thisWeek - 3 * WEEK,
                kind: 'skilling',
                trial: 'alchemy',
                name: 'Alchemy',
                cardTier: 5,
                progress,
                archivedAt: thisWeek - 2 * WEEK,
            });
            const basis = { ...ours(), trialResults: [result(40)] };
            game.store[KEY] = structuredClone(basis);
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
            game.beforeSet = () => {
                game.store[KEY] = mergeTrialRecords(game.store[KEY], { ...ours(), trialResults: [result(80)] });
            };

            expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
            const alchemy = trialResultsOf(game.store[KEY]).find((r) => r.trial === 'alchemy');
            expect(alchemy.progress).toBe(80);
        });
    });

    test('another guild’s record on the key files nothing into this guild’s archive', async () => {
        const basis = { ...ours(), guildId: 'g1' };
        // Another guild's copy under the same key: the same trial, sampled no later than this tab, with a tier
        game.store[KEY] = {
            ...ours(),
            guildId: 'g2',
            guildName: 'Other',
            tiles: {
                'skilling::milking': tile('Milking', [thisWeek + 1_000, thisWeek + 1_500], {
                    serverTier: 9,
                    serverTierAt: thisWeek + 1_600,
                    personalByCharacter: { 222: { personal: { 'Success Rate': '99%' } } },
                }),
            },
        };
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis, guildId: 'g1' })).toBe(
            true
        );
        const stored = game.store[KEY];
        expect(stored.guildId).toBe('g1');
        expect(timesOf(stored, 'skilling::milking')).toEqual([thisWeek + 1_000, thisWeek + 2_000]);
        const copies = [
            stored.tiles['skilling::milking'],
            ...stored.history.map((c) => c.tiles?.['skilling::milking']),
        ];
        expect(copies.some((copy) => copy?.serverTier === 9)).toBe(false);
        expect(copies.some((copy) => copy?.personalByCharacter?.[222])).toBe(false);
        expect(trialResultsOf(stored).some((r) => r.serverTier === 9)).toBe(false);
    });

    test('the sampler’s next save waits for the archive’s write to land, so it never takes its place', async () => {
        // storage keeps only the newest queued write per key: an ordinary save queued while the overwrite is still
        // debounced would replace it. Saves to one key run in order, each after the last has landed
        const storage = (await import('../../core/storage.js')).default;
        const land = storage.set;
        const calls = [];
        let release = null;
        const held = vi.spyOn(storage, 'set').mockImplementation(async (...args) => {
            calls.push(args[4]?.fold ? 'fold' : 'plain');
            if (calls.length === 1) await new Promise((resolve) => (release = resolve));
            return land(...args);
        });
        try {
            const basis = ours();
            game.store[KEY] = mergeTrialRecords(structuredClone(basis), theirs());
            const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
            const overwrite = saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis });
            const sampler = saveTrialRecord('Milky Way', archived);
            await vi.waitFor(() => expect(release).toBeTypeOf('function'));
            // The overwrite is still on its way: the sampler's save has not reached storage
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(calls).toHaveLength(1);
            release();
            expect(await overwrite).toBe(true);
            expect(await sampler).toBe(true);
            expect(calls).toHaveLength(2);
            keepsTheirs(game.store[KEY]);
        } finally {
            held.mockRestore();
        }
    });

    test('an archive lands as-is over what this tab’s own ordinary saves wrote', async () => {
        game.testServer = true;
        const offset = CLEARS.SERVER_CLOCK_OFFSET_MS;
        const read = parseCurrentTrialsData(
            JSON.stringify({
                skilling: { status: 'in_progress', parties: CLEARS.LAST_PAYLOAD_PARTIES },
                combat: { status: '', parties: null },
            })
        );
        const lastCycle = CLEARS.TILES.cooking.tierSeenAt[20];
        const week = trialWeekStart(CLEARS.CAPTURED_AT);
        const memory = {
            weekStart: week,
            guildName: 'Milky Way',
            tiles: {
                'skilling::cooking': {
                    name: 'Cooking',
                    kind: 'skilling',
                    ...CLEARS.TILES.cooking,
                    tier: 20,
                    completed: true,
                    pointsByTier: { 20: 2_880 },
                    tierReadAt: lastCycle + 5_000,
                    samples: [sample(lastCycle - 60_000), sample(CLEARS.CAPTURED_AT - 5_000)],
                },
                'skilling::milking': { name: 'Milking', kind: 'skilling', ...CLEARS.TILES.milking },
            },
            // An earlier week with its results, as a long-running record carries
            history: lastWeek().history.map((cycle) => ({ ...cycle, weekStart: week - WEEK })),
            trialResults: [],
        };
        // Storage holds what the sampler's own saves wrote: stamped, results folded, merged twice over
        expect(await saveTrialRecord('Milky Way', memory)).toBe(true);
        expect(await saveTrialRecord('Milky Way', memory)).toBe(true);

        const next = archiveEarlierCycles(memory, read, { offset, at: CLEARS.CAPTURED_AT });
        expect(await saveTrialRecord('Milky Way', next, null, { overwrite: true, basis: memory })).toBe(true);

        // As-is: the earlier cycle's sample is gone from the live tile, where a merge would have kept it
        const cooking = game.store[KEY].tiles['skilling::cooking'];
        expect(cooking.samples.map((s) => s.t)).toEqual([CLEARS.CAPTURED_AT - 5_000]);
        expect(cooking.completed).toBe(false);
        expect(game.store[KEY].tiles).toEqual(next.tiles);
    });

    test('with nothing pulled, the archive still lands as-is, though memory holds samples not yet saved', async () => {
        const basis = ours();
        // Storage is a save behind memory: the newest milking sample was never written
        const behind = structuredClone(basis);
        behind.tiles['skilling::milking'].samples = [sample(thisWeek + 1_000)];
        game.store[KEY] = behind;
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
        expect(game.store[KEY].tiles).toEqual({});
        expect(timesOf(game.store[KEY], 'skilling::milking')).toEqual([thisWeek + 1_000, thisWeek + 2_000]);
    });

    test('a test-server cycle roll during the pull keeps the other device’s samples of both cycles', async () => {
        game.testServer = true;
        const offset = CLEARS.SERVER_CLOCK_OFFSET_MS;
        const read = parseCurrentTrialsData(
            JSON.stringify({
                skilling: { status: 'in_progress', parties: CLEARS.LAST_PAYLOAD_PARTIES },
                combat: { status: '', parties: null },
            })
        );
        const week = trialWeekStart(CLEARS.CAPTURED_AT);
        const lastCycle = CLEARS.TILES.cooking.tierSeenAt[20];
        const cooking = (times) => ({
            name: 'Cooking',
            kind: 'skilling',
            ...CLEARS.TILES.cooking,
            tier: 20,
            completed: true,
            pointsByTier: { 20: 2_880 },
            tierReadAt: lastCycle + 5_000,
            samples: times.map(sample),
        });
        const basis = {
            weekStart: week,
            guildName: 'Milky Way',
            tiles: { 'skilling::cooking': cooking([lastCycle - 60_000]) },
            history: [],
        };
        const next = archiveEarlierCycles(basis, read, { offset, at: CLEARS.CAPTURED_AT });
        expect(next.history).toHaveLength(1);
        game.store[KEY] = structuredClone(basis);
        // The other device sampled the last cycle once more, and the running one since
        const running = CLEARS.CAPTURED_AT - 1_000;
        game.beforeSet = () => {
            game.store[KEY] = mergeTrialRecords(game.store[KEY], {
                ...structuredClone(basis),
                tiles: { 'skilling::cooking': cooking([lastCycle - 60_000, lastCycle - 30_000, running]) },
            });
        };

        expect(await saveTrialRecord('Milky Way', next, null, { overwrite: true, basis })).toBe(true);
        expect(timesOf(game.store[KEY], 'skilling::cooking')).toEqual(
            expect.arrayContaining([lastCycle - 60_000, lastCycle - 30_000, running])
        );
    });

    test('a cleared trial: the other device’s samples since the clear survive, the clear stands', async () => {
        const clearAt = thisWeek + 500;
        const basis = ours();
        // The stored key is the clear's stub; this tab's samples are all after it
        game.store[KEY] = { weekStart: null, tiles: {}, history: [], trialResults: [], clearedAt: clearAt };
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);
        game.beforeSet = () => {
            game.store[KEY] = mergeTrialRecords(game.store[KEY], {
                weekStart: thisWeek,
                guildName: 'Milky Way',
                tiles: { 'skilling::brewing': tile('Brewing', [thisWeek + 100, thisWeek + 2_500]) },
                history: [],
            });
        };

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
        expect(game.store[KEY].clearedAt).toBe(clearAt);
        expect(timesOf(game.store[KEY], 'skilling::brewing')).toEqual([thisWeek + 2_500]);
        expect(timesOf(game.store[KEY], 'skilling::milking')).toEqual([thisWeek + 1_000, thisWeek + 2_000]);
    });

    test('with nothing pulled, a cleared trial’s archive still lands as-is under the stub', async () => {
        const clearAt = thisWeek + 500;
        const basis = ours();
        game.store[KEY] = { weekStart: null, tiles: {}, history: [], trialResults: [], clearedAt: clearAt };
        const archived = archiveCycle(basis, 'a new cycle is scheduled', now);

        expect(await saveTrialRecord('Milky Way', archived, null, { overwrite: true, basis })).toBe(true);
        expect(game.store[KEY].tiles).toEqual({});
        expect(game.store[KEY].clearedAt).toBe(clearAt);
    });

    test('the load’s self-heal merges a pull that lands before it, and still heals', async () => {
        const stored = ours();
        stored.tiles[NOTICE_BOARD_KEY] = {
            name: NOTICE_BOARD_NAME,
            kind: 'skilling',
            samples: NOTICE_BOARD_SAMPLES,
            tiers: [],
        };
        stored.tiles['skilling::milking'].personal = { 'Success Rate': '49.6%' };
        game.store[KEY] = stored;
        game.beforeSet = () => {
            game.store[KEY] = mergeTrialRecords(game.store[KEY], theirs());
        };

        await loadTrialRecord('Milky Way', now, 111);
        const written = game.store[KEY];
        expect(written.tiles[NOTICE_BOARD_KEY]).toBeUndefined();
        // The reader keeps the figures it adopted. (The pulled copy's shared block may stay beside them, as
        // `adoptTilePersonal` leaves it for a character with no slot yet.)
        expect(written.tiles['skilling::milking'].personalByCharacter['111'].personal).toEqual({
            'Success Rate': '49.6%',
        });
        expect(timesOf(written, 'skilling::milking')).toEqual(
            expect.arrayContaining([thisWeek + 1_000, thisWeek + 2_000, thisWeek + 3_000])
        );
        expect(timesOf(written, 'skilling::brewing')).toEqual([thisWeek + 2_500]);
        expect(written.history.some((cycle) => cycle.weekStart === thisWeek - WEEK)).toBe(true);
    });
});
