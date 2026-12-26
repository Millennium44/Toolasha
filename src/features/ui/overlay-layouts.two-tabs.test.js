/**
 * Two tabs saving layouts at once, through the real Storage against a hand-rolled fake IDBDatabase
 * shared by both. Each tab is its own copy of the modules, as two pages are.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'A', getCurrentCharacterGameMode: () => 'standard', on: () => {} },
}));

/** One page: its own storage and layouts modules over the shared database */
async function openTab(db) {
    vi.resetModules();
    const { default: storage } = await import('../../core/storage.js');
    storage.db = db;
    return await import('./overlay-layouts.js');
}

const file = (order) => ({ config: { order }, toolasha: { version: 1, settings: { order } } });

describe('two tabs saving layouts in the same instant', () => {
    let fake;
    let one;
    let two;
    beforeEach(async () => {
        fake = createFakeDb({ overlayLayouts: { Old: { savedAt: 1, file: file(['coins']) } } });
        one = await openTab(fake.db);
        two = await openTab(fake.db);
    });
    const stored = () => Object.keys(one.liveLayouts(fake.data.get('overlayLayouts'))).sort();

    test('both saves are kept', async () => {
        await Promise.all([one.saveLayout('Combat one', file(['dps'])), two.saveLayout('Market two', file(['coins']))]);
        expect(stored()).toEqual(['Combat one', 'Market two', 'Old']);
    });

    test('a save beside a delete keeps both changes', async () => {
        await Promise.all([one.deleteLayout('Old'), two.saveLayout('New', file(['dps']))]);
        expect(stored()).toEqual(['New']);
        expect(fake.data.get('overlayLayouts').Old.removedAt).toBeGreaterThan(1);
    });

    test('a refused write changes nothing and says so', async () => {
        fake.holds.refuse = true;
        const map = await one.saveLayout('Lost', file(['dps']));
        expect(Object.keys(map)).toEqual(['Old']);
        expect(stored()).toEqual(['Old']);
    });
});
