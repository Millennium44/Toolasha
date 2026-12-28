/** @vitest-environment happy-dom */
/**
 * The History window while the browser window changes under it, through the listener `initialize()` wires:
 * the clamp itself is tested in `index.test.js`, where calling it by hand cannot say that anything calls it.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (_key, _store, fallback = null) => fallback,
        getJSON: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        setJSON: async () => true,
        updateMany: async () => ({ values: {}, written: [] }),
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => null,
    requestAdoptionConsent: async () => null,
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'c1',
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/config.js', () => ({
    default: { getSetting: (key) => key === 'market_pooledHistory', onSettingChange: () => {} },
}));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {}, marketData: {} } }));
vi.mock('./market-price-store.js', () => ({
    default: {
        initialize: async () => {},
        cleanup: () => {},
        ingestSnapshot: () => {},
        priceFor: () => null,
        onChange: () => () => {},
    },
}));
vi.mock('./market-history-api.js', () => ({
    default: {
        connect: () => {},
        disconnect: () => {},
        report: () => {},
        fetchHistory: async () => [],
        cooldownRemainingMs: () => 0,
        currentSource: () => ({ key: 'mooket2', hasVolume: true, avgLabel: 'Avg' }),
    },
}));

const { default: panel } = await import('./index.js');

const width = window.innerWidth;
const height = window.innerHeight;
const resizeTo = (innerWidth, innerHeight) => {
    Object.assign(window, { innerWidth, innerHeight });
    window.dispatchEvent(new Event('resize'));
};

beforeEach(async () => {
    Object.assign(window, { innerWidth: 1366, innerHeight: 800 });
    await panel.initialize();
    panel.panel.getBoundingClientRect = () => ({
        left: parseFloat(panel.panel.style.left),
        top: parseFloat(panel.panel.style.top),
        width: 396,
        height: 300,
    });
    Object.assign(panel.panel.style, { left: '500px', top: '100px' });
});

afterEach(() => {
    panel.disable();
    Object.assign(window, { innerWidth: width, innerHeight: height });
});

describe('the History window while the browser window changes', () => {
    test('a window that shrinks or turns brings an open panel back inside', () => {
        panel.prefs.open = true;

        resizeTo(412, 800);

        expect(panel.panel.style.left).toBe('16px');
    });

    test('a closed panel is left where it is', () => {
        panel.prefs.open = false;

        resizeTo(412, 800);

        expect(panel.panel.style.left).toBe('500px');
    });
});
