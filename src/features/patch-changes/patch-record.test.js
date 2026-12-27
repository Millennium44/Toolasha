/** The kept record: what may replace it, and what each character is shown */

import { describe, test, expect } from 'vitest';
import { AFTER_PATCH, BEFORE_PATCH } from '../../__fixtures__/wire/patch-tables.js';
import { cutTables, joinPatches, keptFields, netChanges } from './patch-tables.js';
import { MAX_PATCHES, advance, mark, openRecord, viewOf } from './patch-record.js';

const live = (data, more = {}) => ({
    tables: cutTables(data),
    fields: keptFields(),
    stamp: data.versionTimestamp,
    server: 'live',
    characterId: '1',
    ...more,
});
/** The newer build again, some days later, with the bow at another speed */
const later = (day, interval) => {
    const data = structuredClone(AFTER_PATCH);
    data.versionTimestamp = `2026-12-${day}T00:00:00.123456789Z`;
    data.itemDetailMap['/items/arcane_bow'].equipmentDetail.combatStats.attackInterval = interval;
    return data;
};
const first = () => advance(undefined, live(BEFORE_PATCH));
const patched = () => advance(first(), live(AFTER_PATCH));
const view = (stored, id = '1') => viewOf(openRecord(stored).record, id);
const bowOf = (stored, id) => {
    const { record } = openRecord(stored);
    const net = netChanges(joinPatches(viewOf(record, id).patches), record.tables);
    return net.changed.items.get('/items/arcane_bow')?.changes.map(({ before, after }) => [before / 1e9, after / 1e9]);
};

describe('what is written', () => {
    test('the first copy is stored with nothing to show', () => {
        expect(view(first())).toEqual({ patches: [], last: 0, unread: false, untold: false });
        expect(first().lost).toBeUndefined();
    });

    test('an update adds what changed; the same build again writes nothing', () => {
        expect(view(patched())).toMatchObject({ last: 1, unread: true, untold: true });
        expect(advance(patched(), live(AFTER_PATCH))).toBeUndefined();
    });

    test('a new build with the same content moves the stamp and shows nothing', () => {
        const same = { ...BEFORE_PATCH, versionTimestamp: '2026-12-01T00:00:00Z', gameVersion: 'v2' };
        const next = advance(first(), live(same));
        expect(next.stamp).toBe(same.versionTimestamp);
        expect(next.patches).toEqual([]);
    });

    test('older data, data without a date and half-loaded data write nothing', () => {
        const stored = patched();
        expect(advance(stored, live(BEFORE_PATCH))).toBeUndefined();
        expect(advance(stored, live(later(28, 9e9), { stamp: undefined }))).toBeUndefined();
        expect(advance(stored, live(later(28, 9e9), { tables: null }))).toBeUndefined();
        const partial = later(28, 9e9);
        partial.itemDetailMap = { '/items/milk': partial.itemDetailMap['/items/milk'] };
        expect(advance(stored, live(partial))).toBeUndefined();
    });

    test('another server starts over instead of being compared', () => {
        const next = advance(first(), live(AFTER_PATCH, { server: 'test' }));
        expect(next).toMatchObject({ server: 'test', patches: [] });
        expect(next.lost).toBeUndefined();
    });

    test.each([
        ['broken text', (r) => ({ ...r, tables: r.tables.slice(0, 500) })],
        ['another shape', (r) => ({ ...r, format: 99 })],
        ['no patches', ({ patches: _patches, ...r }) => r],
    ])('a damaged record (%s) starts over and says so until the next update', (_what, damage) => {
        const next = advance(damage(patched()), live(AFTER_PATCH));
        expect(next).toMatchObject({ patches: [], lost: true });
        const after = advance(next, live(later(28, 9e9)));
        expect(after.lost).toBeUndefined();
        expect(view(after).patches).toHaveLength(1);
    });

    test('a copy cut to other fields is cut again without calling the added ones changed', () => {
        const old = first();
        const tables = JSON.parse(old.tables);
        for (const entry of Object.values(tables.items)) delete entry.consumableDetail;
        const { items, ...fields } = old.fields;
        const older = {
            ...old,
            tables: JSON.stringify(tables),
            fields: { ...fields, items: items.filter((field) => field !== 'consumableDetail') },
        };
        const same = advance(older, live(BEFORE_PATCH));
        expect(same.patches).toEqual([]);
        expect(same.fields).toEqual(keptFields());

        const { was } = advance(older, live(AFTER_PATCH)).patches[0];
        expect(was.items).toHaveProperty(['/items/arcane_bow']);
        // The tea did change, but what it was before was never kept
        expect(was.items).not.toHaveProperty(['/items/processing_tea']);
    });
});

describe('what a character is shown', () => {
    test('unread updates add up, and once read the same view stays until the next', () => {
        const two = advance(patched(), live(later(28, 5e9)));
        expect(bowOf(two, '1')).toEqual([[3.2, 5]]);

        const read = mark(two, '1', 2, { read: true });
        expect(view(read)).toMatchObject({ unread: false, untold: false });
        expect(bowOf(read, '1')).toEqual([[3.2, 5]]);
        expect(mark(read, '1', 2, { read: true })).toBeUndefined();

        const three = advance(read, live(later(29, 6e9)));
        expect(bowOf(three, '1')).toEqual([[5, 6]]);
    });

    test('an update every character has read is dropped at the next one, and kept while one has not', () => {
        const read = mark(patched(), '1', 1, { read: true });
        expect(advance(read, live(later(28, 5e9))).patches.map(({ id }) => id)).toEqual([2]);
        const alt = { ...read, chars: { ...read.chars, 2: { base: 0, seen: 0, told: 0 } } };
        const next = advance(alt, live(later(28, 5e9)));
        expect(next.patches.map(({ id }) => id)).toEqual([1, 2]);
        expect(bowOf(next, '2')).toEqual([[3.2, 5]]);
    });

    test('the notice alone does not count as read', () => {
        const told = mark(patched(), '1', 1, { read: false });
        expect(view(told)).toMatchObject({ unread: true, untold: false });
    });

    test('each character has its own place, and a new one is told about the last update only', () => {
        const two = advance(mark(patched(), '1', 1, { read: true }), live(later(28, 5e9), { characterId: '2' }));
        expect(bowOf(two, '2')).toEqual([[3, 5]]);
        expect(two.chars['1']).toEqual({ base: 0, seen: 1, told: 1 });
        expect(advance(two, live(later(28, 5e9), { characterId: '3' })).chars['3']).toEqual({
            base: 1,
            seen: 1,
            told: 1,
        });
        expect(mark(two, 'nobody', 2, { read: true })).toBeUndefined();
    });

    test('many updates are folded without losing where the first one started', () => {
        let stored = patched();
        for (let day = 25; day < 31; day++) stored = advance(stored, live(later(day, day * 1e9)));
        expect(stored.patches).toHaveLength(MAX_PATCHES);
        expect(bowOf(stored, '1')).toEqual([[3.2, 30]]);
    });
});
