import { describe, test, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => ({ rows: [], enabled: true }));

vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => store.rows.push(definition),
    unregisterRow: (key) => {
        const at = store.rows.findIndex((row) => row.key === key);
        if (at >= 0) store.rows.splice(at, 1);
    },
}));
vi.mock('./prediction-calibration.js', () => ({
    predictionCalibration: {
        initialize: async () => store.enabled,
        disable: () => {},
        getRecords: () => [],
        clear: () => {},
    },
}));
vi.mock('./combat-calibration.js', () => ({ combatCalibration: { initialize: async () => {}, disable: () => {} } }));
vi.mock('./enhancement-calibration.js', () => ({ enhancementCalibration: { disable: () => {} } }));
vi.mock('./calibration-panel.js', () => ({
    calibrationPanel: { toggle: () => {} },
    registerCalibrationRow: () => store.rows.push({ key: 'predictionCalibration' }),
    forgetAlchemySessions: () => {},
}));

const { default: insights } = await import('./index.js');

describe('the calibration overlay tile follows the feature', () => {
    beforeEach(() => {
        store.rows = [];
        store.enabled = true;
    });

    test('cleanup withdraws the tile, and initialize registers it again', async () => {
        await insights.initialize();
        expect(store.rows.map((row) => row.key)).toEqual(['predictionCalibration']);

        insights.cleanup();
        expect(store.rows).toHaveLength(0);

        await insights.initialize();
        expect(store.rows.map((row) => row.key)).toEqual(['predictionCalibration']);
        insights.cleanup();
    });
});
