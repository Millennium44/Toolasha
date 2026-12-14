/** @vitest-environment happy-dom
 *
 * Labyrinth shop prices follow an Iron Cow's valuation switch, through the real config module.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const KEY = 'profitCalc_ironCowValuation';
const store = vi.hoisted(() => ({ characterId: null, valuations: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async () => ({ found: false, value: undefined }),
        set: () => {},
        get: async (_key, _store, fallback) => fallback,
        isRestorePending: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterName: () => 'TestChar',
        getCurrentCharacterId: () => store.characterId,
        rememberAutoReloadPreference: () => {},
    },
}));
vi.mock('../../core/settings-storage.js', () => ({
    default: {
        lastLoadReadable: true,
        SAVE_ALL_KEYS: Symbol('settings.saveAllKeys'),
        saveSettings: vi.fn(() => Promise.resolve()),
        saveSettingsKeepingStored: vi.fn(() => Promise.resolve(true)),
        loadSettings: vi.fn(async () => ({
            labyrinthShopPrices: { isTrue: true },
            [KEY]: { value: 'vendor' },
        })),
        buildDefaults: vi.fn(() => ({})),
        setCharacterId: vi.fn(),
        getCharacterStorageKey: () => 'script_settingsMap_char-1',
        SHARED_SETTINGS_KEY: 'script_settingsMap_shared',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));

// The valuation answers by the mode the real config holds, as the real book does
const { default: config } = await import('../../core/config.js');
vi.mock('../../utils/ironcow-valuation.js', async () => {
    const { default: cfg } = await import('../../core/config.js');
    return {
        ironCowBook: (hrid) =>
            hrid === '/items/star_fragment' ? store.valuations[cfg.getSetting('profitCalc_ironCowValuation')] : null,
    };
});
const { default: labyrinthShopPrices } = await import('./labyrinth-shop-prices.js');

function shopItem() {
    const grid = document.createElement('div');
    grid.className = 'LabyrinthPanel_buyableGrid__x';
    const item = document.createElement('div');
    item.className = 'LabyrinthPanel_item__y';
    item.innerHTML = '<svg><use href="/static/items.svg#star_fragment"></use></svg>';
    grid.appendChild(item);
    document.body.appendChild(grid);
    return item;
}

beforeEach(async () => {
    document.body.innerHTML = '';
    store.valuations = {
        vendor: { ask: 500, bid: 500, source: 'vendor' },
        book: { ask: 700, bid: 600, source: 'book' },
    };
    store.characterId = 'char-1';
    await config.loadSettings();
});

afterEach(() => labyrinthShopPrices.disable());

describe('an Iron Cow switching valuation while the shop is open', () => {
    test('reprices the tiles already drawn', () => {
        const item = shopItem();
        labyrinthShopPrices.initialize();
        labyrinthShopPrices.refreshAll();
        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('500');

        config.setSettingValue(KEY, 'book');

        expect(item.querySelector('.mwi-lsp-ask').textContent).toBe('700');
        expect(item.querySelector('.mwi-lsp-bid').textContent).toBe('600');
    });

    test('a switch after disable() draws nothing', () => {
        const item = shopItem();
        labyrinthShopPrices.initialize();
        labyrinthShopPrices.disable();

        config.setSettingValue(KEY, 'book');

        expect(item.querySelector('.mwi-labyrinth-shop-price')).toBeNull();
    });
});
