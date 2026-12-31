/**
 * Switching character with the real data manager: whether the game's price ranges are off belongs to the server, so
 * it outlives the switch, and a book that arrives afterwards is still heard.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildOrderBooksNoRanges, buildOrderBooksUpdated } from '../__fixtures__/wire/market.js';

const wire = vi.hoisted(() => ({ handlers: new Map() }));
const stored = vi.hoisted(() => new Map());

vi.mock('../core/websocket.js', () => ({
    default: {
        on: (event, handler) => wire.handlers.set(event, handler),
        off: () => {},
        onSocketEvent: () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../core/storage.js', () => ({
    default: {
        get: async (key, _s, fallback = null) => stored.get(key) ?? fallback,
        set: async () => true,
        delete: async () => true,
        getJSON: async (_k, _s, fallback) => fallback,
        setJSON: async () => true,
        getAllKeys: async () => [],
        flushAll: async () => {},
        tryGet: async (key) => ({ found: stored.has(key), value: stored.get(key) }),
        update: async (key, mutate) => {
            const next = mutate(stored.get(key));
            if (next !== undefined) stored.set(key, next);
        },
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        isFeatureEnabled: () => true,
        clearSettingsCache: () => {},
        loadSettings: async () => {},
        applyColorSettings: () => {},
    },
}));
vi.mock('../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
vi.mock('../features/market/network-alert.js', () => ({ default: { hide: () => {}, show: () => {} } }));

const { default: dataManager } = await import('../core/data-manager.js');
const { default: featureRegistry } = await import('../core/feature-registry.js');
const bands = await import('../utils/market-values.js');
const { default: marketAPI } = await import('./marketplace.js');

const originalWindow = globalThis.window;
const MILK = '/items/milk';
const initPayload = (id) => ({
    character: { id, name: id },
    characterSkills: [],
    characterItems: [],
    characterActions: [],
    characterQuests: [],
});
/** Market events are delivered on the next macrotask, as on the page */
const book = async (message) => {
    wire.handlers.get('market_item_order_books_updated')(message);
    await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
});

describe('a character switch while the ranges are off', () => {
    test('keeps the state without a fresh book, and still hears the ranges come back', async () => {
        globalThis.window = { ...(originalWindow || {}), Toolasha: { Utils: { marketValues: bands } } };
        const values = { marketValuesVersion: 1, marketItemValues: { [MILK]: { 0: 50 } } };
        bands.applyMarketValuesMessage(values);
        marketAPI.marketData = { [MILK]: { 0: { a: 84, b: 72, p: 0, v: 0 } } };
        marketAPI.lastFetchTimestamp = Date.now();
        const guessed = marketAPI.getPrice(MILK);
        expect(guessed.ask).toBeLessThan(84);

        featureRegistry.replaceFeatures([]);
        featureRegistry.setupCharacterSwitchHandler();
        const init = wire.handlers.get('init_character_data');
        await init(initPayload('char-1'));
        await book(buildOrderBooksNoRanges());
        expect(marketAPI.getPrice(MILK)).toEqual({ ask: 84, bid: 72 });

        dataManager.lastCharacterSwitchTime = 0;
        await init(initPayload('char-2'));
        expect(dataManager.getCurrentCharacterId()).toBe('char-2');
        expect(marketAPI.getPrice(MILK)).toEqual({ ask: 84, bid: 72 });

        const version = marketAPI.priceVersion;
        await book(buildOrderBooksUpdated());
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(marketAPI.getPrice(MILK)).toEqual(guessed);
        expect(marketAPI.priceVersion).toBeGreaterThan(version);
        expect(stored.get('Toolasha_marketAPI_priceRanges_live')).toMatchObject({ off: false });
    });
});
