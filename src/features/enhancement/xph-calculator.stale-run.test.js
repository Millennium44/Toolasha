/** @vitest-environment happy-dom */

/** A run still waiting on market volume must not overwrite the table a newer run drew. */

import { describe, test, expect, vi, afterEach } from 'vitest';

const volume = vi.hoisted(() => ({ waiting: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => false,
        Z_FLOATING_PANEL: 1,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: { '/items/test_sword': { name: 'Test Sword', itemLevel: 1, enhancementCosts: [{}] } },
        }),
    },
}));
vi.mock('../../utils/enhancement-calculator.js', () => ({
    calculateEnhancement: ({ targetLevel }) => ({
        visitCounts: Array(targetLevel).fill(1),
        successRates: Array(targetLevel).fill({ actualRate: 50 }),
        attempts: targetLevel,
        totalTime: targetLevel * 10,
        protectionCount: 0,
    }),
}));
vi.mock('./enhancement-xp.js', () => ({ calculateSuccessXP: () => 10, calculateFailureXP: () => 1 }));
vi.mock('./enhancement-params-source.js', () => ({ benchNote: () => '', enhancementParamsFor: () => ({ teas: {} }) }));
vi.mock('./tooltip-enhancement.js', () => ({
    getCheapestProtectionPrice: () => ({ price: 0 }),
    getRealisticBaseItemPrice: () => 1,
    calculatePerAttemptMaterialCost: () => ({ cost: 1, hasCost: true, costPartial: false }),
    calculateEnhancementPath: () => null,
    buildEnhancementTooltipHTML: () => '',
}));
vi.mock('../../utils/market-data.js', () => ({ getItemPriceInfo: () => ({ price: 1_000_000, estimated: false }) }));
vi.mock('../../utils/liquidity-cap.js', () => ({
    capProfitRate: () => new Promise((resolve) => volume.waiting.push(() => resolve({ capped: false }))),
    liquidityMarkerHtml: () => '',
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: async () => {},
    clearSize: async () => {},
    restoreGeometry: async () => {},
    markPanelInteracted: () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));

const { default: calc } = await import('./xph-calculator.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
const run = async (maxLevel) => {
    document.querySelector('#mwi-xph-maxlevel').value = String(maxLevel);
    document.querySelector('#mwi-xph-run').click();
    await flush();
};

afterEach(() => calc.disable());

describe('two runs in flight', () => {
    test('the newer run keeps the table when the older one finishes last', async () => {
        calc.initialize();
        await run(2);
        await run(8);
        expect(volume.waiting).toHaveLength(2);

        volume.waiting[1]();
        await flush();
        expect(calc.lastResults.map((r) => r.enhancementLevel)).toEqual([8]);

        volume.waiting[0]();
        await flush();
        expect(calc.lastResults.map((r) => r.enhancementLevel)).toEqual([8]);
    });
});
