/**
 * The split layout's hot-record cuts (#1203): records rewritten on most pushes are cut away from the cold
 * records beside them, so a push re-uploads them and not the neighbors a key hash put them with.
 */
import { describe, test, expect } from 'vitest';

import {
    BASE_TARGET_CHARS,
    BIG_RECORD_CHARS,
    GIST_FILE_RESERVE,
    HOT_CUT_BUDGET,
    MAX_PARTS,
    chooseHotFlags,
    createSplitSource,
    cutPayload,
    hotRecordFlags,
    isHotWriteKey,
    planColdCut,
    planCut,
    scanPayload,
    unpackSplit,
} from './sync-split.js';
import { partDigest } from './sync-crypto.js';
import { MAX_GIST_FILES, partFileName } from './sync-layout.js';

/** A payload in the shape `buildPayloadJSON` writes */
function payloadText(stores, exportedAt = '2026-12-08T10:00:00.000Z') {
    const storeText = Object.entries(stores)
        .map(
            ([name, entries]) =>
                `${JSON.stringify(name)}:{${Object.entries(entries)
                    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
                    .join(',')}}`
        )
        .join(',');
    return `{"formatVersion":1,"exportedAt":${JSON.stringify(exportedAt)},"syncScope":"everything","stores":{${storeText}}}`;
}

/** A record of about `size` characters */
const rec = (size, index = 0) => ({ note: 'x'.repeat(size), index });

/** `count` cold records `<prefix>_<n>` of about `size` characters each */
function records(prefix, count, size) {
    const out = {};
    for (let index = 0; index < count; index += 1) {
        out[`${prefix}_${String(index).padStart(5, '0')}`] = rec(size, index);
    }
    return out;
}

/** The record keys a span of payload text holds */
const keysIn = (piece) => [...piece.matchAll(/"([^"]+)":\{"note"/g)].map((match) => match[1]);

/** A manifest the way a write leaves it, from a plan's fields */
const manifestOf = (fields) => ({ toolashaSync: 1, ...fields });

/** Plan a payload against a gist manifest through the real packing path */
async function plan(text, base = null, options = { compress: false }) {
    const source = createSplitSource(text, options);
    const planned = await source.plan(base);
    return { source, ...planned, manifest: manifestOf(planned.fields) };
}

/** Pack every part and read them back the way a pull does */
async function roundTrip(text, options) {
    const { source, parts, keys, manifest } = await plan(text, null, options);
    const contents = [];
    for (const part of parts) contents.push(await source.pack(part, keys));
    return unpackSplit(manifest, contents, options.passphrase ?? '');
}

/**
 * A networth store as the recorders leave it, sorted: per character an older and a newest day of each hot
 * family, with cold series records between the families.
 */
function networthStore(characters, { size = 4000, newest = () => '2026-12-08' } = {}) {
    const store = {};
    for (const family of ['combatLootRec', 'itemFlowRec']) {
        for (const char of characters) {
            for (const day of ['2026-12-05', '2026-12-06', '2026-12-07']) store[`${family}_${char}_${day}`] = rec(size);
            store[`${family}_${char}_${newest(char)}`] = rec(size, 1);
        }
    }
    for (let index = 0; index < 120; index += 1) store[`networthSeries_${String(index).padStart(4, '0')}`] = rec(size);
    return store;
}

/** The fixtures every round trip runs over */
function fixtures() {
    return {
        interleaved: payloadText({
            settings: records('s', 200, 2000),
            networthHistory: networthStore(['101', '202', '303']),
            alchemyHistory: {
                ...records('alchemyNote', 20, 3000),
                'coinifySessionsRec_101_2026-12-07': rec(3000),
                'coinifySessionsRec_101_2026-12-08': rec(3000),
                'transmuteSessionsRec_101_2026-12-08': rec(3000),
                zzz_cold: rec(3000),
            },
        }),
        allHot: payloadText({
            settings: records('s', 50, 2000),
            xpHistory: { xpHistory_101: rec(90_000), xpHistory_202: rec(90_000), xpHistory_303: rec(90_000) },
        }),
        bigHot: payloadText({
            xpHistory: {
                'abilityCheckpointRec_101_2026-12': rec(2000),
                xpHistory_101: rec(BIG_RECORD_CHARS + 10),
                xpHistory_202: rec(500),
            },
            networthHistory: networthStore(['101']),
        }),
        perCharacterDates: payloadText({
            networthHistory: networthStore(['101', '202', '303'], {
                newest: (char) => ({ 101: '2026-12-08', 202: '2026-12-02', 303: '2026-11-30' })[char],
            }),
        }),
        escaped: payloadText({
            networthHistory: { 'q"uote': rec(100), 'combatLootRec_1_2026-12-01': rec(100), 'back\\slash': rec(100) },
            queueSnapshots: { queueSnapshot_1: rec(100) },
        }),
    };
}

// Large payloads: under a second alone, has passed the 5 s default on a loaded machine
const SLOW_CASE = { timeout: 30_000 };

describe('hotRecordFlags', () => {
    test('static prefixes: every key of the family, and nothing else in the store', () => {
        expect(
            hotRecordFlags('xpHistory', [
                'abilityCheckpointRec_1_2026-12',
                'skillCheckpointRec_1_2026-12',
                'xpHistory_1',
                'xpHistory',
            ])
        ).toEqual([false, false, true, true]);
        expect(
            hotRecordFlags('alchemyHistory', [
                'coinifySessionsRec_1_2026-01-01',
                'decomposeSessionsRec_1_2026-12-08',
                'transmuteSessionsRec_2_2026-12-08',
                'coinifySessions_1',
            ])
        ).toEqual([true, true, true, false]);
        expect(hotRecordFlags('queueSnapshots', ['queueSnapshot_1', 'queueSnapshot_2'])).toEqual([true, true]);
    });

    test('dated families: only the newest date per family and character among the keys present', () => {
        const keys = [
            'combatLootRec_101_2026-12-07',
            'combatLootRec_101_2026-12-08',
            'combatLootRec_202_2026-12-01',
            'combatLootRec_202_2026-11-30',
            'itemFlowRec_101_2026-12-06',
            'itemFlowRec_202_2026-12-08',
            'itemFlowRec_202_2026-12-07',
            'prodIncomeRec_101_2026-11',
            'prodIncomeRec_101_2026-12',
            'chestOpenRec_101_2026-12',
            'networthSeries_101_2026-12',
            'combatLootRec_101_2026-12-09_extra',
            null,
        ];
        expect(hotRecordFlags('networthHistory', keys)).toEqual([
            false,
            true,
            true,
            false,
            true,
            true,
            false,
            false,
            true,
            false,
            // The net-worth series' newest month (#909)
            true,
            false,
            false,
        ]);
        // Order does not matter, only which keys are present
        expect(hotRecordFlags('networthHistory', [...keys].reverse())).toEqual(
            hotRecordFlags('networthHistory', keys).reverse()
        );
    });

    test('a store with no hot records, and a hot prefix in the wrong store, are cold', () => {
        expect(hotRecordFlags('settings', ['xpHistory_1', 'queueSnapshot_1'])).toBeNull();
        expect(hotRecordFlags('combatStats', ['consumableTracker_1'])).toBeNull();
        expect(hotRecordFlags('toString', ['a'])).toBeNull();
    });
});

/**
 * A networth store in the order the payload carries it (sorted keys), with each character's monthly net-worth
 * series beside the dated recorders: `months` months of series per character, the last one the newest.
 */
function networthWithSeries(characters, { size = 2000, seriesSize = 8000, months = 4 } = {}) {
    const store = {};
    for (const char of characters) {
        for (const family of ['combatLootRec', 'itemFlowRec']) {
            for (const day of ['2026-12-06', '2026-12-07', '2026-12-08']) store[`${family}_${char}_${day}`] = rec(size);
        }
        for (let month = 0; month < months; month += 1) {
            store[`networthSeries_${char}_2026-${String(12 - months + 1 + month).padStart(2, '0')}`] = rec(seriesSize);
        }
        store[`prodIncomeRec_${char}_2026-11`] = rec(size);
        store[`prodIncomeRec_${char}_2026-12`] = rec(size);
    }
    const keys = Object.keys(store).sort();
    return Object.fromEntries(keys.map((key) => [key, store[key]]));
}

describe('the net-worth series is cut by its newest month (#909)', () => {
    const keys = [
        'combatLootRec_101_2026-12-08',
        'networthSeries_101_2026-10',
        'networthSeries_101_2026-11',
        'networthSeries_101_2026-12',
        'networthSeries_202_2026-11',
        'networthSeries_202_2026-12',
        'networthSeriesTomb_101',
        'prodIncomeRec_101_2026-12',
    ];

    test("each character's newest month is hot, its older months cold", () => {
        expect(hotRecordFlags('networthHistory', keys)).toEqual([true, false, false, true, false, true, false, true]);
    });

    test('the whole-family cut never makes the older months hot', () => {
        expect(hotRecordFlags('networthHistory', keys, { newestOnly: false })).toEqual([
            true,
            false,
            false,
            true,
            false,
            true,
            false,
            true,
        ]);
    });

    test('without it the store is cut exactly as before', () => {
        expect(hotRecordFlags('networthHistory', keys, { newestOnlyFamilies: false })).toEqual([
            true,
            false,
            false,
            false,
            false,
            false,
            false,
            true,
        ]);
    });

    test('the write counter calls the current month hot and an old one cold', () => {
        const now = Date.parse('2026-12-10T03:00:00.000Z');
        expect(isHotWriteKey('networthHistory', 'networthSeries_101_2026-12', now)).toBe(true);
        expect(isHotWriteKey('networthHistory', 'networthSeries_101_2026-10', now)).toBe(false);
        expect(isHotWriteKey('networthHistory', 'networthSeriesTomb_101', now)).toBe(false);
    });

    test('adding the series never leaves the store a coarser cut than it had without it, at any budget', async () => {
        const text = payloadText({ networthHistory: networthWithSeries(['101', '202', '303', '404']) });
        const scan = await scanPayload(text);
        const storeKeys = scan.stores.find((store) => store.name === 'networthHistory').keys;
        const flagsFor = (options) => hotRecordFlags('networthHistory', storeKeys, options);
        const steps = [
            { newestOnly: true, newestOnlyFamilies: true },
            { newestOnly: true, newestOnlyFamilies: false },
            { newestOnly: false, newestOnlyFamilies: true },
            { newestOnly: false, newestOnlyFamilies: false },
        ];
        const edges = (flags) => flags.slice(1).filter((flag, index) => flag !== flags[index]).length;
        // Four characters in payload order (each family's keys together, characters in turn): the series' newest
        // months add 8 edges to the finer cut, and 6 to the whole-family one
        expect(steps.map((step) => edges(flagsFor(step)))).toEqual([31, 23, 8, 2]);
        for (let budget = 0; budget <= HOT_CUT_BUDGET; budget += 1) {
            const got = chooseHotFlags(scan, budget).get('networthHistory') ?? null;
            // What the build before this one chose: finer cut, else whole families, else none
            const before = [steps[1], steps[3]].map(flagsFor).find((flags) => edges(flags) <= budget) ?? null;
            const expected = steps.map(flagsFor).find((flags) => edges(flags) <= budget) ?? null;
            expect(got, `budget ${budget}`).toEqual(expected);
            // Every record the earlier build cut hot is still hot
            if (before) before.forEach((hot, index) => hot && expect(got[index], `budget ${budget}`).toBe(true));
        }
    });

    test('with the full budget to itself, a three-character store cuts every newest month hot', async () => {
        const text = payloadText({ networthHistory: networthWithSeries(['101', '202', '303']) });
        const scan = await scanPayload(text);
        const { spans } = planCut(text, scan, null);
        const pieces = spans.map((span) => keysIn(text.slice(span.start, span.end)));
        for (const char of ['101', '202', '303']) {
            expect(pieces.find((piece) => piece.includes(`networthSeries_${char}_2026-12`))).toEqual([
                `networthSeries_${char}_2026-12`,
            ]);
        }
    });

    test('an hourly point re-uploads the newest month alone, through the real packing path', async () => {
        const stores = { settings: records('s', 200, 2000), networthHistory: networthWithSeries(['101', '202']) };
        const before = await plan(payloadText(stores));
        stores.networthHistory['networthSeries_202_2026-12'] = rec(8050, 7);
        const text = payloadText(stores);
        const after = await plan(text, before.manifest);
        const known = new Set(before.parts.map((part) => part.f));
        const changed = after.parts.filter((part) => !known.has(part.f));
        expect(after.parts.length).toBe(before.parts.length);
        expect(changed.map((part) => keysIn(text.slice(part.start, part.end)))).toEqual([
            ['networthSeries_202_2026-12'],
        ]);
        // A build without the series rule drags the older months along with it
        const scan = await scanPayload(text);
        const cold = cutPayload(text, scan, after.fields.target, null).spans.find((span) =>
            text.slice(span.start, span.end).includes('"networthSeries_202_2026-12"')
        );
        expect(keysIn(text.slice(cold.start, cold.end)).length).toBeGreaterThan(1);
    });

    test('a reader joins the new cut back byte for byte, plain, gzipped and sealed', async () => {
        const text = payloadText({
            settings: records('s', 100, 2000),
            networthHistory: networthWithSeries(['101', '202', '303']),
        });
        for (const options of [{ compress: false }, { compress: true }, { compress: true, passphrase: 'p' }]) {
            expect(await roundTrip(text, options)).toBe(text);
        }
    });
});

describe('isHotWriteKey (the write counter’s view of the same records)', () => {
    // 2026-12-10 03:00 UTC: already the 10th in UTC+9, where a recorder files today's row under the 9th
    const now = Date.parse('2026-12-10T03:00:00.000Z');

    test('the static families, in their own store only', () => {
        expect(isHotWriteKey('xpHistory', 'xpHistory_603281', now)).toBe(true);
        expect(isHotWriteKey('queueSnapshots', 'queueSnapshot_603281', now)).toBe(true);
        expect(isHotWriteKey('alchemyHistory', 'coinifySessionsRec_603281_2025-02-01', now)).toBe(true);
        expect(isHotWriteKey('xpHistory', 'skillCheckpointRec_603281_2026-12-10', now)).toBe(false);
        expect(isHotWriteKey('queueSnapshots', 'queueSeen_603281', now)).toBe(false);
        expect(isHotWriteKey('settings', 'xpHistory_603281', now)).toBe(false);
    });

    test('a dated row is hot within two days of this device’s UTC date, whatever its time zone', () => {
        for (const day of ['2026-12-10', '2026-12-09', '2026-12-08', '2026-12-11']) {
            expect(isHotWriteKey('networthHistory', `combatLootRec_603281_${day}`, now)).toBe(true);
            expect(isHotWriteKey('networthHistory', `itemFlowRec_603281_${day}`, now)).toBe(true);
        }
        expect(isHotWriteKey('networthHistory', 'combatLootRec_603281_2026-12-07', now)).toBe(false);
        expect(isHotWriteKey('networthHistory', 'itemFlowRec_603281_2025-12-10', now)).toBe(false);
    });

    test('a monthly row is hot for its month, and the month before only in its first two days', () => {
        const firstDay = Date.parse('2026-12-01T03:00:00.000Z');
        expect(isHotWriteKey('networthHistory', 'prodIncomeRec_603281_2026-12', firstDay)).toBe(true);
        expect(isHotWriteKey('networthHistory', 'prodIncomeRec_603281_2026-11', firstDay)).toBe(true);
        const midMonth = Date.parse('2026-12-20T03:00:00.000Z');
        expect(isHotWriteKey('networthHistory', 'prodIncomeRec_603281_2026-11', midMonth)).toBe(false);
        expect(isHotWriteKey('networthHistory', 'prodIncomeRec_603281_2026-12', midMonth)).toBe(true);
    });

    test('a loot log hour is hot within two days, as a long run keeps rewriting the hour it started in', () => {
        for (const hour of ['2026-12-10T02', '2026-12-09T18', '2026-12-08T03', '2026-12-10T05']) {
            expect(isHotWriteKey('lootLogHistory', `lootLogRec_603281_${hour}`, now)).toBe(true);
        }
        // An older hour (an evicted chunk's delete, an edit to a settled hour) still sends the push
        expect(isHotWriteKey('lootLogHistory', 'lootLogRec_603281_2026-12-08T02', now)).toBe(false);
        expect(isHotWriteKey('lootLogHistory', 'lootLogRec_603281_2025-12-10T03', now)).toBe(false);
        // The cap floor, the deletions record and the pre-chunk array are never hot
        expect(isHotWriteKey('lootLogHistory', 'lootLogRecFloor_603281_2026-12-10T02', now)).toBe(false);
        expect(isHotWriteKey('lootLogHistory', 'lootLogRecTomb_603281', now)).toBe(false);
        expect(isHotWriteKey('lootLogHistory', 'lootLog_603281', now)).toBe(false);
        expect(isHotWriteKey('lootLogHistory', 'lootLogRec_603281_2026-12-10T2x', now)).toBe(false);
        // In its own store only
        expect(isHotWriteKey('networthHistory', 'lootLogRec_603281_2026-12-10T02', now)).toBe(false);
    });

    test('a net worth detail snapshot is hot within two days, the one a new snapshot deletes included', () => {
        const hourAgo = now - 60 * 60 * 1000;
        const dayAgo = now - 25 * 60 * 60 * 1000;
        expect(isHotWriteKey('networthHistory', `networthDetail_603281_${now}`, now)).toBe(true);
        expect(isHotWriteKey('networthHistory', `networthDetail_603281_${hourAgo}`, now)).toBe(true);
        expect(isHotWriteKey('networthHistory', `networthDetail_603281_${dayAgo}`, now)).toBe(true);
        expect(isHotWriteKey('networthHistory', `networthDetail_603281_${now - 3 * 86400000}`, now)).toBe(false);
        // The pre-split array key is cold
        expect(isHotWriteKey('networthHistory', 'networthDetail_603281', now)).toBe(false);
        expect(isHotWriteKey('networthHistory', `networthDetail_603281_${now}`, NaN)).toBe(false);
    });

    test('the loot log and detail snapshots stay out of the hot cut, which every device must lay out alike', () => {
        const hour = 'lootLogRec_603281_2026-12-10T02';
        expect(hotRecordFlags('lootLogHistory', [hour])).toBeNull();
        expect(hotRecordFlags('networthHistory', [`networthDetail_603281_${now}`])).toEqual([false]);
    });

    test("character select's activity records are hot in their own store only", () => {
        expect(isHotWriteKey('characterActivityStatus', 'character_603281', now)).toBe(true);
        expect(isHotWriteKey('characterActivityStatus', 'accountPreferences', now)).toBe(true);
        expect(isHotWriteKey('characterActivityStatus', 'character_603281_x', now)).toBe(false);
        expect(isHotWriteKey('characterActivityStatus', 'accountPreferencesOld', now)).toBe(false);
        expect(isHotWriteKey('settings', 'character_603281', now)).toBe(false);
        expect(hotRecordFlags('characterActivityStatus', ['character_603281'])).toBeNull();
    });

    test('anything malformed, or with no clock, is cold', () => {
        expect(isHotWriteKey('networthHistory', 'combatLootRec_603281', now)).toBe(false);
        expect(isHotWriteKey('networthHistory', 'combatLootRecTomb_603281', now)).toBe(false);
        expect(isHotWriteKey('networthHistory', 'combatLootRec_603281_2026-12-10', NaN)).toBe(false);
        expect(isHotWriteKey('xpHistory', null, now)).toBe(false);
        expect(isHotWriteKey(null, 'xpHistory_603281', now)).toBe(false);
    });
});

describe('hot-record cuts', () => {
    test('every fixture round-trips byte for byte, plain, gzipped and sealed', SLOW_CASE, async () => {
        for (const [name, text] of Object.entries(fixtures())) {
            for (const options of [{ compress: false }, { compress: true }, { compress: true, passphrase: 'p' }]) {
                expect(await roundTrip(text, options), `${name} ${JSON.stringify(options)}`).toBe(text);
            }
            const { spans } = planCut(text, await scanPayload(text), null);
            expect(spans.map((span) => text.slice(span.start, span.end)).join('')).toBe(text);
        }
    });

    test('interleaved hot and cold records: each run of hot records is a part of its own', async () => {
        const text = fixtures().interleaved;
        const { spans } = planCut(text, await scanPayload(text), null);
        const pieces = spans.map((span) => keysIn(text.slice(span.start, span.end)));
        for (const hot of [
            'combatLootRec_101_2026-12-08',
            'combatLootRec_303_2026-12-08',
            'itemFlowRec_202_2026-12-08',
        ]) {
            expect(pieces.find((keys) => keys.includes(hot))).toEqual([hot]);
        }
        // The alchemy family is one run, cut away from the cold records on both sides
        const alchemy = pieces.find((keys) => keys.includes('coinifySessionsRec_101_2026-12-07'));
        expect(alchemy).toEqual([
            'coinifySessionsRec_101_2026-12-07',
            'coinifySessionsRec_101_2026-12-08',
            'transmuteSessionsRec_101_2026-12-08',
        ]);
    });

    test('changing only a hot record changes only its part, through the real packing path', async () => {
        const stores = {
            settings: records('s', 200, 2000),
            networthHistory: networthStore(['101', '202', '303'], { size: 6000 }),
        };
        const before = await plan(payloadText(stores));
        stores.networthHistory['combatLootRec_202_2026-12-08'] = rec(6100, 2);
        const text = payloadText(stores);
        const after = await plan(text, before.manifest);
        const known = new Set(before.parts.map((part) => part.f));
        const changed = after.parts.filter((part) => !known.has(part.f));
        expect(after.parts.length).toBe(before.parts.length);
        expect(changed.map((part) => keysIn(text.slice(part.start, part.end)))).toEqual([
            ['combatLootRec_202_2026-12-08'],
        ]);
        // Without the hot cuts the same change drags cold neighbors along
        const scan = await scanPayload(text);
        const cold = cutPayload(text, scan, after.fields.target, null).spans.find((span) =>
            text.slice(span.start, span.end).includes('"combatLootRec_202_2026-12-08"')
        );
        expect(keysIn(text.slice(cold.start, cold.end)).length).toBeGreaterThan(1);
    });

    test('a store that is all hot is cut exactly as it was without the rule', async () => {
        const text = fixtures().allHot;
        const scan = await scanPayload(text);
        expect(chooseHotFlags(scan).has('xpHistory')).toBe(false);
        expect(planCut(text, scan, null)).toEqual(planColdCut(text, scan, null));
    });

    test('a hot record over the big-record line sits alone, cut from the cold record before it', async () => {
        const text = fixtures().bigHot;
        const { spans } = planCut(text, await scanPayload(text), null);
        const pieces = spans.map((span) => text.slice(span.start, span.end));
        expect(pieces.find((piece) => piece.includes('"xpHistory_101"'))).toMatch(/^"xpHistory_101":\{[^}]*\},$/);
        expect(keysIn(pieces.find((piece) => piece.includes('"xpHistory_202"')))).toEqual(['xpHistory_202']);
        expect(keysIn(pieces.find((piece) => piece.includes('abilityCheckpointRec')))).toEqual([
            'abilityCheckpointRec_101_2026-12',
        ]);
    });

    test("several characters' dated records: each character's own newest day is the hot one", async () => {
        const text = fixtures().perCharacterDates;
        const { spans } = planCut(text, await scanPayload(text), null);
        const pieces = spans.map((span) => keysIn(text.slice(span.start, span.end)));
        for (const hot of [
            'combatLootRec_101_2026-12-08',
            'combatLootRec_202_2026-12-07',
            'combatLootRec_303_2026-12-07',
            'itemFlowRec_202_2026-12-07',
        ]) {
            expect(pieces.find((keys) => keys.includes(hot))).toEqual([hot]);
        }
        // An older day than the character's newest is cold, whatever other characters' newest days are
        for (const cold of ['combatLootRec_202_2026-12-02', 'combatLootRec_303_2026-11-30']) {
            expect(pieces.find((keys) => keys.includes(cold)).length).toBeGreaterThan(1);
        }
    });

    test('a newer day moving in rewrites the new record and the parts it and the old newest join', async () => {
        const stores = { networthHistory: networthStore(['101', '202'], { size: 6000 }) };
        const before = await plan(payloadText(stores));
        stores.networthHistory['combatLootRec_101_2026-12-09'] = rec(6000, 9);
        const keys = Object.keys(stores.networthHistory).sort();
        const sorted = Object.fromEntries(keys.map((key) => [key, stores.networthHistory[key]]));
        const text = payloadText({ networthHistory: sorted });
        const after = await plan(text, before.manifest);
        const known = new Set(before.parts.map((part) => part.f));
        const changed = after.parts.filter((part) => !known.has(part.f));
        // The new day alone, and the cold run that the old newest day now belongs to
        expect(changed.length).toBeLessThanOrEqual(2);
        expect(changed.map((part) => keysIn(text.slice(part.start, part.end)))).toContainEqual([
            'combatLootRec_101_2026-12-09',
        ]);
    });

    test('the hot budget fits two generations of the most parts a write can need in the file ceiling', () => {
        expect(HOT_CUT_BUDGET).toBe(31);
        expect(GIST_FILE_RESERVE).toBeGreaterThanOrEqual(6);
        // Two full generations, the manifest, one marker and the reserve fit; one more cut each would not
        expect(2 * (MAX_PARTS + HOT_CUT_BUDGET) + 2 + GIST_FILE_RESERVE).toBeLessThanOrEqual(MAX_GIST_FILES);
        expect(2 * (MAX_PARTS + HOT_CUT_BUDGET + 1) + 2 + GIST_FILE_RESERVE).toBeGreaterThan(MAX_GIST_FILES);
    });

    test('near the cap, hot cuts are added without moving the scale, and old and new builds share cold parts', async () => {
        const big = {};
        for (let index = 0; index < 84; index += 1)
            big[`run_${String(index).padStart(3, '0')}`] = rec(BIG_RECORD_CHARS);
        const text = payloadText({
            combatExport: big,
            networthHistory: networthStore(['101', '202', '303'], { size: 500 }),
        });
        const scan = await scanPayload(text);
        const cold = planColdCut(text, scan, null);
        const cut = planCut(text, scan, null);
        expect(cold.target).toBe(BASE_TARGET_CHARS);
        expect(cut.target).toBe(cold.target);
        expect(cut.divisors).toEqual(cold.divisors);
        expect(cold.spans.length).toBeLessThanOrEqual(MAX_PARTS);
        expect(cut.spans.length).toBeGreaterThan(MAX_PARTS);
        expect(cut.spans.length).toBeLessThanOrEqual(MAX_PARTS + HOT_CUT_BUDGET);
        for (const hot of ['combatLootRec_101_2026-12-08', 'itemFlowRec_303_2026-12-08']) {
            const span = cut.spans.find((s) => text.slice(s.start, s.end).includes(`"${hot}"`));
            expect(keysIn(text.slice(span.start, span.end))).toEqual([hot]);
        }

        // Through the real packing path: every part an old build (no hot cuts) makes that holds no hot record is
        // a part this build makes too, under the same name
        const planned = await plan(text);
        expect(planned.fields.target).toBe(cold.target);
        const names = new Set(planned.parts.map((part) => part.f));
        const scanFlags = chooseHotFlags(scan);
        const hotKeys = new Set(
            [...scanFlags].flatMap(([name, flags]) =>
                scan.stores.find((store) => store.name === name).keys.filter((_, index) => flags[index])
            )
        );
        let shared = 0;
        for (const span of cold.spans) {
            const piece = text.slice(span.start, span.end);
            if (keysIn(piece).some((key) => hotKeys.has(key))) continue;
            const hash = await partDigest(`toolasha-part/1/none\n${piece}`, null);
            expect(names.has(partFileName(span.store, hash))).toBe(true);
            shared += 1;
        }
        expect(shared).toBe(cold.spans.length - 1);

        // The next push against that manifest keeps every part
        const again = await plan(text, planned.manifest);
        expect(again.parts.map((part) => part.f)).toEqual(planned.parts.map((part) => part.f));
        expect(await roundTrip(text, { compress: false })).toBe(text);
    });

    test('hot cuts never change the scale or divisors, at any scale the gist holds', async () => {
        const text = payloadText({
            settings: records('s', 1250, 4000),
            networthHistory: networthStore(['101', '202', '303'], { size: 6000 }),
        });
        const scan = await scanPayload(text);
        for (const base of [null, { target: BASE_TARGET_CHARS * 4 }, { target: BASE_TARGET_CHARS * 2 ** 11 }]) {
            const cold = planColdCut(text, scan, base, null);
            const cut = planCut(text, scan, base, null);
            expect(cut.target).toBe(cold.target);
            expect(cut.divisors).toEqual(cold.divisors);
            expect(cut.spans.length).toBeGreaterThan(cold.spans.length);
        }
    });

    test('over budget, a store falls back to whole-family runs, never to another scale', async () => {
        const chars = Array.from({ length: 40 }, (_, index) => `c${String(index).padStart(2, '0')}`);
        const networth = { 'chestOpenRec_c00_2026-12': rec(200), ...networthStore(chars, { size: 200 }) };
        const text = payloadText({ settings: records('s', 200, 2000), networthHistory: networth });
        const scan = await scanPayload(text);
        const keys = scan.stores.find((store) => store.name === 'networthHistory').keys;
        expect(hotRecordFlags('networthHistory', keys).filter(Boolean).length).toBe(80);
        expect(chooseHotFlags(scan).get('networthHistory')).toEqual(
            hotRecordFlags('networthHistory', keys, { newestOnly: false })
        );
        const cold = planColdCut(text, scan, null);
        const cut = planCut(text, scan, null);
        expect(cut.target).toBe(cold.target);
        expect(cut.divisors).toEqual(cold.divisors);
        expect(cut.spans.length).toBeLessThanOrEqual(cold.spans.length + 2);
        // The families are one run, cut from the cold records on both sides
        for (const span of cut.spans) {
            const inSpan = keysIn(text.slice(span.start, span.end));
            const family = inSpan.filter((key) => /^(combatLootRec|itemFlowRec)_/.test(key));
            if (family.length) expect(family).toEqual(inSpan);
        }
    });

    test('the budget goes to stores in a fixed order, each taking its finer cut, its coarser one, or none', async () => {
        const scan = await scanPayload(fixtures().interleaved);
        const share = (budget) => Object.fromEntries([...chooseHotFlags(scan, budget)].map(([name, f]) => [name, f]));
        const keysOf = (name) => scan.stores.find((store) => store.name === name).keys;
        const fine = hotRecordFlags('networthHistory', keysOf('networthHistory'));
        const coarse = hotRecordFlags('networthHistory', keysOf('networthHistory'), { newestOnly: false });
        const alchemy = hotRecordFlags('alchemyHistory', keysOf('alchemyHistory'));
        expect(share(0)).toEqual({});
        expect(share(1)).toEqual({ networthHistory: coarse });
        expect(share(2)).toEqual({ alchemyHistory: alchemy });
        expect(share(3)).toEqual({ alchemyHistory: alchemy, networthHistory: coarse });
        expect(share(14)).toEqual({ alchemyHistory: alchemy, networthHistory: fine });
        expect(share(HOT_CUT_BUDGET)).toEqual(share(14));
    });

    test('a cold cut already over the cap leaves the hot cuts only what fits under cap plus budget', async () => {
        const stores = {};
        for (let index = 0; index < 115; index += 1) stores[`store${String(index).padStart(3, '0')}`] = { a: 1 };
        stores.networthHistory = networthStore(['101', '202', '303'], { size: 200 });
        const text = payloadText(stores);
        const scan = await scanPayload(text);
        const cold = planColdCut(text, scan, null);
        const cut = planCut(text, scan, null);
        expect(cold.spans.length).toBeGreaterThan(MAX_PARTS);
        expect(cut.target).toBe(cold.target);
        expect(cut.spans.length).toBeGreaterThan(cold.spans.length);
        expect(cut.spans.length).toBeLessThanOrEqual(MAX_PARTS + HOT_CUT_BUDGET);
        expect(await roundTrip(text, { compress: false })).toBe(text);
    });
});
