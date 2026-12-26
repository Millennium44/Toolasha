/**
 * A three-way record edited, switched away from and back, and edited twice more before the first write
 * lands. Real Storage (its debounce holds one queued write per key) over a fake IDBDatabase.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

const character = vi.hoisted(() => ({ id: 'A' }));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
    },
}));
vi.mock('./adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'A',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: storage } = await import('../core/storage.js');
const { createCuratedRecord } = await import('./persisted-record.js');

let fake;
let record;
let bases = 0;
beforeEach(() => {
    character.id = 'A';
    fake = createFakeDb({});
    storage.db = fake.db;
    bases += 1;
    record = createCuratedRecord({ base: `pins${bases}`, empty: () => ({}), threeWay: true, migrate: 'discard' });
});

/** Add keys to the view and save, without waiting for the write */
function add(...keys) {
    const next = { ...record.get() };
    for (const key of keys) next[key] = 1;
    record.set(next);
    record.save();
}

/** To another character and back, nothing loaded in between */
function switchAwayAndBack() {
    character.id = 'B';
    record.reset();
    character.id = 'A';
    record.reset();
}

async function stored() {
    await storage.flushAll();
    return Object.keys(fake.data.get(`pins${bases}_A`) ?? {}).sort();
}

describe('saves made after a switch away and back, before the first write lands', () => {
    test('the edit made on the loaded list is kept', async () => {
        await record.load();
        add('one');
        switchAwayAndBack();
        add('two');
        add('three');
        expect(await stored()).toEqual(['one', 'three', 'two']);
    });

    test('an edit made before any load is kept too', async () => {
        add('one');
        switchAwayAndBack();
        add('two');
        expect(await stored()).toEqual(['one', 'two']);
    });

    test('within one loaded view a removal before the write lands still sticks', async () => {
        await record.load();
        add('one', 'two');
        const next = { ...record.get() };
        delete next.one;
        record.set(next);
        record.save();
        expect(await stored()).toEqual(['two']);
    });
});
