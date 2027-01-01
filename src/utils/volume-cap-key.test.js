/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ settings: {}, writes: [] }));

vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => state.settings[key] ?? fallback ?? false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        setSetting: (key, value) => {
            state.settings[key] = value;
            state.writes.push([key, value]);
        },
    },
}));

const { capProfitRateCached } = await import('./liquidity-cap.js');
const { installVolumeCapKey, uninstallVolumeCapKey, addVolumeCapChip } = await import('./volume-cap-key.js');
const { default: marketLiquidity } = await import('../features/planner/market-liquidity.js');

const CAP = 'profitCalc_liquidityCap';
const BUYING = 'profitCalc_liquidityCapBuying';
const press = (target = document.body, init = {}) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true, ...init }));

const tooltipWithLine = () => {
    const el = document.createElement('div');
    el.innerHTML =
        '<div class="ItemTooltipText_itemTooltipText__x"><div class="market-profit-injected">1K/hr</div></div>';
    document.body.appendChild(el);
    addVolumeCapChip(el);
    return el;
};
const chip = () => document.querySelector('.mwi-volume-cap-chip');

beforeEach(() => {
    state.settings = { market_pooledHistory: true };
    state.writes = [];
});
afterEach(() => {
    uninstallVolumeCapKey();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('V cycles the volume cap', () => {
    test('key and chip walk the three states, one redraw each, writes in a safe order', () => {
        const redraw = vi.fn(async () => {});
        installVolumeCapKey(redraw);
        const el = tooltipWithLine();
        expect(chip().textContent).toBe('Volume cap: on (V)');

        press();
        expect(chip().textContent).toBe('Volume cap: selling only (V)');
        chip().click();
        expect(chip().textContent).toBe('Volume cap: off (V)');
        press();
        expect(chip().textContent).toBe('Volume cap: on (V)');

        expect(state.writes).toEqual([
            [BUYING, false],
            [CAP, false],
            [BUYING, true],
            [CAP, true],
        ]);
        expect(redraw.mock.calls).toEqual([[el], [el], [el]]);
    });

    test('a field being typed into, a modifier, a held key and no chip are all left alone', () => {
        installVolumeCapKey(vi.fn());
        press();
        tooltipWithLine();
        const input = document.body.appendChild(document.createElement('input'));
        press(input);
        press(document.body, { ctrlKey: true });
        press(document.body, { repeat: true });
        expect(state.writes).toEqual([]);
    });

    // [state, what holds the rate when buying is the slow side, and when selling is]
    test.each([
        ['on', {}, 'buying', 'volume'],
        ['selling only', { [BUYING]: false }, undefined, 'volume'],
        ['off', { [CAP]: false }, undefined, undefined],
    ])('%s', (_name, settings, buyBound, sellBound) => {
        Object.assign(state.settings, settings);
        const volumes = { '/items/slow': 24, '/items/busy': 1e9 };
        vi.spyOn(marketLiquidity, 'cachedDailyVolume').mockImplementation((itemHrid) => ({
            itemHrid,
            unitsPerDay: volumes[itemHrid],
            days: 30,
            known: true,
        }));
        const rate = (sold, bought) =>
            capProfitRateCached({
                goldPerHour: 1000,
                sells: [{ itemHrid: sold, unitsPerHour: 100 }],
                buys: [{ itemHrid: bought, unitsPerHour: 100 }],
            }).limit?.kind;

        expect(rate('/items/busy', '/items/slow')).toBe(buyBound);
        expect(rate('/items/slow', '/items/busy')).toBe(sellBound);
    });
});
