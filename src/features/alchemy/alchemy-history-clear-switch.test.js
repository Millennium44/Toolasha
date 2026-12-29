/**
 * Clear History reads the stored history before it deletes. A character switch during that read (or during the
 * delete) must never delete, or blank on screen, the history of the character who arrived.
 *
 * @vitest-environment happy-dom
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ character: 'char-a', cleared: [], onRead: null, onClear: null }));
const tracker = vi.hoisted(() => () => ({
    getCharacterScope: () => state.character,
    storedHistoryUnreadable: () => false,
    loadSessions: async () => [],
    loadStoredSessions: async () => {
        await Promise.resolve();
        state.onRead?.();
        return [];
    },
    clearHistory: async () => {
        state.cleared.push(state.character);
        await Promise.resolve();
        state.onClear?.();
        return true;
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => true },
}));
vi.mock('./transmute-history-tracker.js', () => ({ transmuteHistoryTracker: tracker() }));
vi.mock('./decompose-history-tracker.js', () => ({ decomposeHistoryTracker: tracker() }));
vi.mock('./coinify-history-tracker.js', () => ({ coinifyHistoryTracker: tracker() }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => null,
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
    getItemPrices: () => null,
    getPricingMode: () => 'ask',
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => state.character, getItemDetails: () => null },
}));

const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');

describe.each([
    ['transmute', transmuteHistoryViewer],
    ['decompose', decomposeHistoryViewer],
    ['coinify', coinifyHistoryViewer],
])('%s history: a character switch during Clear History', (_kind, viewer) => {
    const arrived = [{ id: 'session-b' }];

    beforeEach(() => {
        Object.assign(state, { character: 'char-a', cleared: [], onRead: null, onClear: null });
        vi.stubGlobal('confirm', () => true);
        vi.stubGlobal('alert', vi.fn());
        vi.spyOn(viewer, 'applyFilters').mockImplementation(() => {});
        vi.spyOn(viewer, 'renderTable').mockImplementation(() => {});
        viewer.sessions = [{ id: 'session-a' }];
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        viewer.sessions = [];
    });

    const switchCharacter = () => {
        state.character = 'char-b';
        viewer.sessions = arrived;
    };

    test('during the read before the delete: nothing is deleted, and it says so', async () => {
        state.onRead = switchCharacter;

        await viewer.clearHistory();

        expect(state.cleared).toEqual([]);
        expect(viewer.sessions).toBe(arrived);
        expect(alert).toHaveBeenCalledWith('The active character changed. Nothing was deleted.');
    });

    test('during the delete: only the confirmed character is cleared and the new table stays', async () => {
        state.onClear = switchCharacter;

        await viewer.clearHistory();

        expect(state.cleared).toEqual(['char-a']);
        expect(viewer.sessions).toBe(arrived);
    });

    test('without a switch the confirmed character is cleared', async () => {
        await viewer.clearHistory();

        expect(state.cleared).toEqual(['char-a']);
        expect(viewer.sessions).toEqual([]);
    });
});
