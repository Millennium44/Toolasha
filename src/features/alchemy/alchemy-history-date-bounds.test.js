/* global process */
/**
 * The date filter's earliest and latest days are the player's own calendar days, on both sides of UTC.
 * In its own file because it changes process.env.TZ (see vitest.forks-files.js).
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_key, _store, fallback) => fallback, set: async () => true },
}));
vi.mock('./transmute-history-tracker.js', () => ({ transmuteHistoryTracker: { loadSessions: async () => [] } }));
vi.mock('./decompose-history-tracker.js', () => ({ decomposeHistoryTracker: { loadSessions: async () => [] } }));
vi.mock('./coinify-history-tracker.js', () => ({ coinifyHistoryTracker: { loadSessions: async () => [] } }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));

vi.mock('../../utils/market-data.js', () => {
    return {
        onProfitPriceInputsChange: () => {},
        getItemPrice: () => null,
        getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
        getItemPrices: () => null,
        getPricingMode: () => 'ask',
    };
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({
            name: hrid.split('/').pop(),
            itemLevel: 10,
            sellPrice: 1000,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/dust', count: 1 }] },
        }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
    },
}));

const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { decomposeHistoryViewer } = await import('./decompose-history-viewer.js');
const { coinifyHistoryViewer } = await import('./coinify-history-viewer.js');

describe.each([
    ['transmute', transmuteHistoryViewer],
    ['decompose', decomposeHistoryViewer],
    ['coinify', coinifyHistoryViewer],
])('%s history date picker bounds', (kind, viewer) => {
    const originalTZ = process.env.TZ;
    afterEach(() => {
        if (originalTZ === undefined) delete process.env.TZ;
        else process.env.TZ = originalTZ;
        viewer.sessions = [];
        viewer.cachedDateRange = null;
    });

    test.each([
        // One run just after local midnight east of UTC, one late in the evening west of it
        ['Asia/Shanghai', '2026-11-09T17:00:00Z', '2026-11-10'],
        ['America/New_York', '2026-11-10T02:00:00Z', '2026-11-09'],
    ])('in %s the only recorded local day can be picked', (zone, startedAt, localDay) => {
        process.env.TZ = zone;
        viewer.sessions = [{ id: 'only', inputItemHrid: '/items/a', startTime: Date.parse(startedAt) }];
        viewer.cachedDateRange = null;
        const inputs = [...viewer.createDateFilterPopup().querySelectorAll('input[type="date"]')];
        expect(inputs.map(({ min, max }) => [min, max])).toEqual([
            [localDay, localDay],
            [localDay, localDay],
        ]);
    });
});
