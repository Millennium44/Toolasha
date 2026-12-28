/**
 * The price check switch with the real settings module: a press in Settings, and a character switch, which brings
 * another character's value without a change being told.
 */
import { expect, test, vi } from 'vitest';
import { buildOrderBooksNoRanges } from '../__fixtures__/wire/market.js';

const game = vi.hoisted(() => ({ handlers: new Map(), character: 'on', stored: { on: true, off: false } }));

vi.mock('../core/storage.js', () => ({
    default: { tryGet: async () => ({ found: false }), set: async () => {}, isRestorePending: () => false },
}));
vi.mock('../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../core/settings-storage.js', () => ({
    default: {
        lastLoadReadable: true,
        SAVE_ALL_KEYS: Symbol('all'),
        saveSettings: async () => {},
        saveSettingsKeepingStored: async () => true,
        loadSettings: async () => ({
            market_priceChecks: { id: 'market_priceChecks', type: 'checkbox', isTrue: game.stored[game.character] },
        }),
        buildDefaults: () => ({}),
        setCharacterId: () => {},
        getCharacterStorageKey: () => 'settings',
        SHARED_SETTINGS_KEY: 'shared',
    },
}));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getMarketItemValues: () => ({ marketValuesVersion: 1, marketItemValues: { '/items/cheese': { 0: 1000 } } }),
        on: (event, handler) => game.handlers.set(event, handler),
        getItemDetails: () => null,
        getMarketListings: () => [],
        getCurrentCharacterName: () => game.character,
        getCurrentCharacterId: () => game.character,
        rememberAutoReloadPreference: () => {},
    },
}));

const { default: config } = await import('../core/config.js');
const { getMarketValuesEpoch, holdToTrades, refreshMarketValues, setRangeStateListener } =
    await import('./market-values.js');

const load = async (character) => {
    config.clearSettingsCache();
    game.character = character;
    await config.loadSettings(character);
};
const held = () => holdToTrades(1e9, null, '/items/cheese').askEstimated === true;

test('a press and a character switch both reprice everything, unless checks are off on both sides', async () => {
    refreshMarketValues(0);
    const heard = vi.fn();
    setRangeStateListener(heard);
    await load('off');
    game.handlers.get('market_item_order_books_updated')(buildOrderBooksNoRanges());

    /** Whether everything was repriced, and whether a silly offer is held now */
    const after = async (act) => {
        const epoch = getMarketValuesEpoch();
        heard.mockClear();
        await act();
        const repriced = getMarketValuesEpoch() > epoch;
        expect(heard.mock.calls.some(([state]) => state.changed && !state.observed)).toBe(repriced);
        return [repriced, held()];
    };
    expect(await after(() => load('off'))).toEqual([false, false]);
    expect(await after(() => load('on'))).toEqual([true, true]);
    // The same value, but it read off while the settings were on their way
    expect(await after(() => load('on'))).toEqual([true, true]);
    expect(await after(() => load('off'))).toEqual([true, false]);
    expect(await after(() => config.setSetting('market_priceChecks', true))).toEqual([true, true]);
    expect(await after(() => config.setSetting('market_priceChecks', false))).toEqual([true, false]);
});
