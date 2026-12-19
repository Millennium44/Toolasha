import { describe, test, expect, vi } from 'vitest';

const bus = vi.hoisted(() => ({ settings: new Map(), market: [] }));

vi.mock('../api/marketplace.js', () => ({
    default: {
        on: (cb) => bus.market.push(cb),
        off: (cb) => {
            bus.market = bus.market.filter((c) => c !== cb);
        },
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        onSettingChange: (key, cb) => {
            bus.settings.set(key, [...(bus.settings.get(key) || []), cb]);
            return () =>
                bus.settings.set(
                    key,
                    (bus.settings.get(key) || []).filter((c) => c !== cb)
                );
        },
    },
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: vi.fn(),
}));
vi.mock('../core/data-manager.js', () => ({ default: {} }));

const { onProfitPriceInputsChange } = await import('./market-data.js');

const listenerCount = () => bus.market.length + [...bus.settings.values()].reduce((n, l) => n + l.length, 0);

describe('onProfitPriceInputsChange', () => {
    test('fires on a pricing-mode change and a market refresh, and the returned function removes both', () => {
        const callback = vi.fn();
        const other = vi.fn();
        const off = onProfitPriceInputsChange(callback);
        onProfitPriceInputsChange(other);
        bus.settings.get('profitCalc_pricingMode').forEach((cb) => cb());
        bus.market.forEach((cb) => cb());
        expect(callback).toHaveBeenCalledTimes(2);

        expect(typeof off).toBe('function');
        off();
        off();
        bus.settings.get('profitCalc_pricingMode').forEach((cb) => cb());
        bus.market.forEach((cb) => cb());
        // Only the unsubscribed listener went quiet
        expect(callback).toHaveBeenCalledTimes(2);
        expect(other).toHaveBeenCalledTimes(4);
        expect(listenerCount()).toBeGreaterThan(0);
    });
});
