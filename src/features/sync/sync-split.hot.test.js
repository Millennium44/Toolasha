/**
 * The split layout's hot-record cuts (#1203): records rewritten on most pushes are cut away from the cold
 * records beside them, so a push re-uploads them and not the neighbors a key hash put them with.
 */
import { describe, test, expect } from 'vitest';

import {
    BASE_TARGET_CHARS,
    BIG_RECORD_CHARS,
    MAX_PARTS,
    createSplitSource,
    cutPayload,
    hotRecordFlags,
    planCut,
    scanPayload,
    unpackSplit,
} from './sync-split.js';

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
            false,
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

describe('hot-record cuts', () => {
    test('every fixture round-trips byte for byte, plain, gzipped and sealed', async () => {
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
        const cold = cutPayload(text, scan, after.fields.target, null, false).spans.find((span) =>
            text.slice(span.start, span.end).includes('"combatLootRec_202_2026-12-08"')
        );
        expect(keysIn(text.slice(cold.start, cold.end)).length).toBeGreaterThan(1);
    });

    test('a store that is all hot is cut exactly as it was without the rule', async () => {
        const text = fixtures().allHot;
        const scan = await scanPayload(text);
        for (const target of [BASE_TARGET_CHARS, 64 * 1024]) {
            expect(cutPayload(text, scan, target, null, true)).toEqual(cutPayload(text, scan, target, null, false));
        }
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

    test('hot cuts that push the part count over the cap raise the scale, and it then holds', async () => {
        const chars = Array.from({ length: 40 }, (_, index) => `c${String(index).padStart(2, '0')}`);
        const networth = {};
        for (const char of chars) {
            networth[`combatLootRec_${char}_2026-12-07`] = rec(200);
            networth[`combatLootRec_${char}_2026-12-08`] = rec(200, 1);
        }
        const stores = { settings: records('s', 1250, 4000), networthHistory: networth };
        const text = payloadText(stores);
        const scan = await scanPayload(text);
        const without = cutPayload(text, scan, BASE_TARGET_CHARS, null, false);
        expect(without.spans.length).toBeLessThanOrEqual(MAX_PARTS);
        expect(cutPayload(text, scan, BASE_TARGET_CHARS, null, true).spans.length).toBeGreaterThan(MAX_PARTS);

        const first = await plan(text);
        expect(first.fields.target).toBeGreaterThan(BASE_TARGET_CHARS);
        expect(first.parts.length).toBeLessThanOrEqual(MAX_PARTS);
        // Every hot record still has a part of its own at the raised scale
        for (const char of chars) {
            const hot = `combatLootRec_${char}_2026-12-08`;
            const part = first.parts.find((p) => text.slice(p.start, p.end).includes(`"${hot}"`));
            expect(keysIn(text.slice(part.start, part.end))).toEqual([hot]);
        }
        // The next push against that manifest keeps the scale, the divisors and every part
        const again = await plan(text, first.manifest);
        expect(again.fields.target).toBe(first.fields.target);
        expect(again.fields.divisors).toEqual(first.fields.divisors);
        expect(again.parts.map((part) => part.f)).toEqual(first.parts.map((part) => part.f));
        // And a hot change after that rewrites its own part only, at the same scale
        stores.networthHistory['combatLootRec_c07_2026-12-08'] = rec(210, 2);
        const changedText = payloadText(stores);
        const next = await plan(changedText, again.manifest);
        expect(next.fields.target).toBe(first.fields.target);
        const known = new Set(again.parts.map((part) => part.f));
        expect(
            next.parts.filter((part) => !known.has(part.f)).map((p) => keysIn(changedText.slice(p.start, p.end)))
        ).toEqual([['combatLootRec_c07_2026-12-08']]);
    });

    test('hot cuts that cannot fit under the cap at any scale are dropped, never exceeding it', async () => {
        const networth = {};
        for (let index = 0; index < 60; index += 1) {
            const char = `c${String(index).padStart(2, '0')}`;
            networth[`combatLootRec_${char}_2026-12-07`] = rec(50);
            networth[`combatLootRec_${char}_2026-12-08`] = rec(50, 1);
        }
        const text = payloadText({ networthHistory: networth });
        const scan = await scanPayload(text);
        const cut = planCut(text, scan, null);
        expect(cut.spans.length).toBeLessThanOrEqual(MAX_PARTS);
        expect(cut.spans).toEqual(cutPayload(text, scan, cut.target, null, false).spans);
        expect(await roundTrip(text, { compress: false })).toBe(text);
    });
});
