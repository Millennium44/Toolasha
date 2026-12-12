/**
 * @vitest-environment happy-dom
 *
 * A protected-category tick still queued in the store's debounce when the feature is switched off and on (a
 * character switch does the same) must not be undone by the list read back, nor replaced by the next tick's write.
 * Runs the real core/storage.js over a fake IndexedDB.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../../__fixtures__/fake-idb.js';

const character = vi.hoisted(() => ({ id: 'character' }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 0 } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentCharacterName: () => 'Main',
        getItemDetails: () => null,
        getInventory: () => [],
        getCurrentActions: () => [],
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese_sword': {
                    categoryHrid: '/item_categories/equipment',
                    alchemyDetail: { decomposeItems: [{}] },
                },
                '/items/milk': { categoryHrid: '/item_categories/resource', alchemyDetail: { decomposeItems: [{}] } },
                '/items/donut': { categoryHrid: '/item_categories/food', alchemyDetail: { decomposeItems: [{}] } },
            },
            itemCategoryDetailMap: {},
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'character',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../actions/action-panel-sort.js', () => ({
    default: { isPinned: () => false, togglePin: async () => {} },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_char1`,
    readScoped: async () => ({}),
    writeScoped: async () => {},
}));

const { default: storage } = await import('../../core/storage.js');
const { alchemyActionProtection: protection } = await import('./alchemy-action-protection.js');

const EQUIPMENT = '/item_categories/equipment';
const RESOURCE = '/item_categories/resource';
let data;

const press = (category, checked) => {
    const box = document.querySelector(
        `#mwi-alchemy-protection-popup input[data-alchemy-type="decompose"][data-category-hrid="${category}"]`
    );
    box.checked = checked;
    box.dispatchEvent(new Event('change'));
};
const diskList = () => [...data.entries()].find(([key]) => key.startsWith('alchemyProtectedCategories_'))?.[1];
const flush = () => vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
const openPopup = async ({ seeds = false } = {}) => {
    // A seed is awaited until its debounce fires; reading a stored list waits for nothing
    const starting = protection.initialize();
    if (seeds) await flush();
    await starting;
    await protection.openConfigPopup();
};

beforeEach(() => {
    vi.useFakeTimers();
    protection._owedTicks.clear();
    protection.disable();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    character.id = 'character';
});
afterEach(() => {
    protection.disable();
    document.body.innerHTML = '';
    vi.useRealTimers();
    storage.saveDebounceTimers.clear();
    storage.pendingWrites.clear();
    storage._writeGeneration.clear();
    storage.db = null;
});

describe('a tick still queued when the feature is switched off and on', () => {
    test('is kept when the next tick replaces the queued write', async () => {
        const fake = createFakeDb({});
        storage.db = fake.db;
        data = fake.data;
        await openPopup({ seeds: true });
        await flush();
        expect(diskList()).toBeTruthy();

        press(EQUIPMENT, true);
        protection.disable();
        await openPopup();
        press(RESOURCE, true);
        await flush();

        expect(diskList().decompose).toEqual(expect.arrayContaining([EQUIPMENT, RESOURCE]));
    });

    test('is kept when nothing was stored and the seed goes out at the re-enable', async () => {
        const fake = createFakeDb({});
        storage.db = fake.db;
        data = fake.data;
        await openPopup({ seeds: true });
        await flush();
        for (const key of [...data.keys()]) data.delete(key);

        press(EQUIPMENT, true);
        protection.disable();
        await openPopup({ seeds: true });
        await flush();

        expect(diskList().decompose).toContain(EQUIPMENT);
    });
});
