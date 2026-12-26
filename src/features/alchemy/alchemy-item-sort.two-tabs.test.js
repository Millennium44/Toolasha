/**
 * The order choice is one record for every character, so two tabs write it. A tab's save used to put its own copy
 * over what the other had chosen since it loaded.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'A',
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentCharacterName: () => 'Main',
        on: () => {},
        off: () => {},
    },
}));

const KEY = 'alchemyItemSortOrder';
let fake;

async function openTab() {
    vi.resetModules();
    const { default: storage } = await import('../../core/storage.js');
    storage.db = { ...fake.db, close() {} };
    const { default: feature } = await import('./alchemy-item-sort.js');
    const loading = feature.loadOrder();
    await vi.advanceTimersByTimeAsync(10);
    await loading;
    return feature;
}

async function choose(tab, action, mode) {
    tab.order = { ...tab.order, [action]: mode };
    const saving = tab.saveOrder();
    await vi.advanceTimersByTimeAsync(10_000);
    await saving;
}

beforeEach(() => {
    vi.useFakeTimers();
    fake = createFakeDb({ [KEY]: { '/actions/alchemy/transmute': 'xp' } });
});

afterEach(() => vi.useRealTimers());

describe('the alchemy order choice in two tabs', () => {
    test("a save keeps the other tab's choice for another action", async () => {
        const first = await openTab();
        const second = await openTab();
        await choose(first, '/actions/alchemy/coinify', 'profit');
        await choose(second, '/actions/alchemy/decompose', 'xp');
        expect(fake.data.get(KEY)).toEqual({
            '/actions/alchemy/transmute': 'xp',
            '/actions/alchemy/coinify': 'profit',
            '/actions/alchemy/decompose': 'xp',
        });
    });

    test('a tab that did not touch an action does not put its old choice back', async () => {
        const first = await openTab();
        const second = await openTab();
        await choose(first, '/actions/alchemy/transmute', 'game');
        await choose(second, '/actions/alchemy/coinify', 'profit');
        expect(fake.data.get(KEY)).toEqual({
            '/actions/alchemy/transmute': 'game',
            '/actions/alchemy/coinify': 'profit',
        });
    });
});
