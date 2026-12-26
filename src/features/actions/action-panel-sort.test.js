/**
 * @vitest-environment happy-dom
 *
 * Whose pins the panel is sorting by.
 *
 * The pins and the sort mode are two separate per-character keys, and this
 * module reloads them from its own `character_initialized` listener — a
 * deferred macrotask the feature registry's switch chain does not serialise.
 * So a read can answer for a character the player has already left, and
 * `togglePin()` writes the pin list back whole and immediately: adopting a
 * stale read means the next pin click files it under the wrong character.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const store = vi.hoisted(() => ({
    characterId: 'char1',
    data: {},
    writes: [],
    /** Fired inside every read, so a test can land a switch in one */
    onRead: null,
    settingListeners: {},
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key, _store, fallback) => {
            store.onRead?.();
            return store.data[key] ?? fallback;
        },
        get: async (key, _store, fallback) => {
            store.onRead?.();
            return store.data[key] ?? fallback;
        },
        setJSON: async (key, value) => {
            store.writes.push({ key, value });
            store.data[key] = value;
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => store.characterId,
        getActionDetails: () => null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/dom.js', () => ({ dismissTooltips: () => {} }));
vi.mock('../../core/config.js', () => ({
    default: {
        onSettingChange: (key, cb) => {
            (store.settingListeners[key] ??= []).push(cb);
            return () => {
                store.settingListeners[key] = (store.settingListeners[key] || []).filter((c) => c !== cb);
            };
        },
    },
}));

/** A pricing setting written from outside this module (Settings panel, a dropdown) */
function writePricingSetting(key) {
    for (const cb of store.settingListeners[key] || []) cb();
}

const { default: actionPanelSort } = await import('./action-panel-sort.js');

beforeEach(() => {
    store.characterId = 'char1';
    store.data = {};
    store.writes = [];
    store.onRead = null;
    actionPanelSort.onCharacterSwitching();
    // onCharacterSwitching clears the pins but not the mode, which is a panel
    // preference rather than character data until the next load replaces it
    actionPanelSort.sortMode = 'default';
});

describe('cachedStats and a pricing-setting change', () => {
    beforeEach(async () => {
        actionPanelSort.disable();
        store.settingListeners = {};
        await actionPanelSort.initialize();
    });

    /** Put something in the profit/xp cache, as registerPanel + updateProfit/updateExpPerHour do */
    function cacheSomething() {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.updateProfit(panel, 4000);
        actionPanelSort.updateExpPerHour(panel, 1000);
    }

    test('a pricing-mode change from outside drops the cache — the old figures were priced under it', () => {
        cacheSomething();
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({
            profitPerHour: 4000,
            expPerHour: 1000,
        });

        writePricingSetting('profitCalc_pricingMode');

        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();
    });

    test('so does a new share of traded volume: the pinned page holds rates capped at the old one', () => {
        cacheSomething();
        writePricingSetting('profitCalc_liquidityShare');
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();
    });

    test('so does switching Craft, which prices an upgrade item at its crafting cost', () => {
        cacheSomething();
        writePricingSetting('profitCalc_craftUpgradeItems');
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();
    });

    test('a tile figure drops the liquidity verdict the pinned page left on the same entry', () => {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.cachedStats['/actions/milking/cow'] = {
            profitPerHour: 1000,
            liquidityLimit: { kind: 'volume' },
            liquidityChecked: true,
        };

        actionPanelSort.updateProfit(panel, 4000);

        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({ profitPerHour: 4000 });
    });

    test('an untaxed (sell-tax-excluded) figure sorts the panel and never caches an untaxed rate', () => {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.updateProfit(panel, 4000);

        actionPanelSort.updateProfit(panel, 5000, { excludeSellTax: true });

        // The sort reads the panel's own figure; task cards and the pinned page read the cache
        expect(actionPanelSort.panels.get(panel).profitPerHour).toBe(5000);
        // No taxed twin: the earlier taxed rate is stale, so it is dropped rather than kept
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({});

        const fresh = document.createElement('div');
        actionPanelSort.registerPanel(fresh, '/actions/milking/fresh');
        actionPanelSort.updateProfit(fresh, 700, { excludeSellTax: true });
        expect(actionPanelSort.getCachedStats('/actions/milking/fresh')).toBeNull();
    });

    test('a scroll-assuming figure sorts the panel and never caches itself; the real twin is cached', () => {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.updateProfit(panel, 4000);
        actionPanelSort.updateExpPerHour(panel, 1000);

        actionPanelSort.updateProfit(panel, 5000, { simulated: true, taxedProfitPerHour: 4000 });
        actionPanelSort.updateExpPerHour(panel, 1300, { cachedExpPerHour: 1000 });
        expect(actionPanelSort.panels.get(panel).profitPerHour).toBe(5000);
        expect(actionPanelSort.panels.get(panel).expPerHour).toBe(1300);
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({
            profitPerHour: 4000,
            expPerHour: 1000,
        });

        // No real twin to give: the earlier real rate is stale and goes, a simulated one is never stored
        actionPanelSort.updateProfit(panel, 5200, { simulated: true });
        expect(actionPanelSort.getCachedStats('/actions/milking/cow').profitPerHour).toBeUndefined();

        const fresh = document.createElement('div');
        actionPanelSort.registerPanel(fresh, '/actions/milking/fresh');
        actionPanelSort.updateProfit(fresh, 700, { simulated: true });
        expect(actionPanelSort.getCachedStats('/actions/milking/fresh')).toBeNull();
    });

    test('an untaxed figure caches the taxed twin when one is given', () => {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.updateExpPerHour(panel, 1000);

        actionPanelSort.updateProfit(panel, 5000, { excludeSellTax: true, taxedProfitPerHour: 4200 });

        expect(actionPanelSort.panels.get(panel).profitPerHour).toBe(5000);
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({
            profitPerHour: 4200,
            expPerHour: 1000,
        });
    });

    test('an untaxed figure with no taxed twin drops the stale cached rate but keeps the XP', () => {
        const panel = document.createElement('div');
        actionPanelSort.registerPanel(panel, '/actions/milking/cow');
        actionPanelSort.updateExpPerHour(panel, 1000);
        actionPanelSort.updateProfit(panel, 5000, { excludeSellTax: true, taxedProfitPerHour: 4200 });

        actionPanelSort.updateProfit(panel, 5100, { excludeSellTax: true, taxedProfitPerHour: null });

        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toEqual({ expPerHour: 1000 });
        expect(actionPanelSort.panels.get(panel).profitPerHour).toBe(5100);
    });

    test('either patient tick changing from outside drops the cache too', () => {
        cacheSomething();
        writePricingSetting('profitCalc_patientTickBuy');
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();

        cacheSomething();
        writePricingSetting('profitCalc_patientTickSell');
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();
    });

    test('the Iron Cow valuation option changing from outside drops the cache too', () => {
        cacheSomething();
        writePricingSetting('profitCalc_ironCowValuation');
        expect(actionPanelSort.getCachedStats('/actions/milking/cow')).toBeNull();
    });

    test('disable() unregisters the listeners, so a stray write after teardown touches nothing', () => {
        expect(store.settingListeners.profitCalc_pricingMode.length).toBeGreaterThan(0);

        actionPanelSort.disable();

        expect(store.settingListeners.profitCalc_pricingMode).toHaveLength(0);
        expect(store.settingListeners.profitCalc_patientTickBuy).toHaveLength(0);
        expect(store.settingListeners.profitCalc_patientTickSell).toHaveLength(0);
        expect(store.settingListeners.profitCalc_ironCowValuation).toHaveLength(0);
    });

    test('a character-switch cycle (disable + initialize, as panel-observer.js does) does not stack listeners', async () => {
        for (let i = 0; i < 3; i++) {
            actionPanelSort.disable();
            await actionPanelSort.initialize();
        }

        expect(store.settingListeners.profitCalc_pricingMode).toHaveLength(1);
        expect(store.settingListeners.profitCalc_patientTickBuy).toHaveLength(1);
        expect(store.settingListeners.profitCalc_patientTickSell).toHaveLength(1);
        expect(store.settingListeners.profitCalc_ironCowValuation).toHaveLength(1);
    });
});

describe('a character switch inside the pin read', () => {
    test('the departing character’s pins are not adopted', async () => {
        store.data.pinnedActions_char1 = ['/actions/milking/cow'];
        store.data.actionSortMode_char1 = 'profit';
        store.data.pinnedActions_char2 = ['/actions/brewing/tea'];

        // The reads were issued for char1; the player is on char2 by the time
        // the first one answers
        store.onRead = () => {
            store.characterId = 'char2';
            store.onRead = null;
        };

        await actionPanelSort.initialize();

        // char1's pins in memory would be written over char2's stored list by
        // the very next pin click
        expect([...actionPanelSort.pinnedActions]).toEqual([]);
        expect(actionPanelSort.sortMode).toBe('default');
    });

    test('the arriving character’s own reload still lands', async () => {
        store.data.pinnedActions_char2 = ['/actions/brewing/tea'];
        store.data.actionSortMode_char2 = 'profit';
        store.characterId = 'char2';

        await actionPanelSort.onCharacterInitialized();

        expect([...actionPanelSort.pinnedActions]).toEqual(['/actions/brewing/tea']);
        expect(actionPanelSort.sortMode).toBe('profit');
    });

    test('the pins and the sort mode always come from the same character', async () => {
        store.data.pinnedActions_char1 = ['/actions/milking/cow'];
        store.data.actionSortMode_char2 = 'profit';

        // The switch lands between the two reads, which used to resolve their
        // keys independently — char1's pins beside char2's sort mode
        let reads = 0;
        store.onRead = () => {
            reads += 1;
            if (reads === 1) store.characterId = 'char2';
        };

        await actionPanelSort.initialize();

        expect([...actionPanelSort.pinnedActions]).toEqual([]);
        expect(actionPanelSort.sortMode).toBe('default');
    });
});

describe('Craftable sort mode', () => {
    function makePanels(counts) {
        const container = document.createElement('div');
        const panels = Object.entries(counts).map(([hrid, count]) => {
            const panel = document.createElement('div');
            panel.dataset.hrid = hrid;
            container.appendChild(panel);
            actionPanelSort.registerPanel(panel, hrid);
            if (count !== undefined) actionPanelSort.updateMaxProduceable(panel, count);
            return panel;
        });
        return { container, panels };
    }

    test('orders by max produceable, most first, with uncounted panels last', () => {
        const { container } = makePanels({
            '/actions/a': 3,
            '/actions/gather': undefined,
            '/actions/b': 40,
            '/actions/c': 0,
        });
        actionPanelSort.sortMode = 'craftable';
        actionPanelSort.sortPanelsByProfit();
        expect([...container.children].map((el) => el.dataset.hrid)).toEqual([
            '/actions/b',
            '/actions/a',
            '/actions/c',
            '/actions/gather',
        ]);
    });

    test('unpinning the last pinned action puts its tile back, with the default sort', async () => {
        vi.useFakeTimers();
        try {
            const { container } = makePanels({ '/actions/a': 1, '/actions/b': 2, '/actions/c': 3 });
            const shown = () => [...container.children].map((el) => el.dataset.hrid);

            await actionPanelSort.togglePin('/actions/c');
            actionPanelSort.triggerSort();
            vi.advanceTimersByTime(300);
            expect(shown()).toEqual(['/actions/c', '/actions/a', '/actions/b']);

            await actionPanelSort.togglePin('/actions/c');
            actionPanelSort.triggerSort();
            vi.advanceTimersByTime(300);
            expect(shown()).toEqual(['/actions/a', '/actions/b', '/actions/c']);
        } finally {
            vi.useRealTimers();
        }
    });

    test('does not re-attach panels that are already in sorted order', () => {
        const { container } = makePanels({ '/actions/low': 3, '/actions/high': 50 });
        actionPanelSort.sortMode = 'craftable';
        actionPanelSort.sortPanelsByProfit();
        expect([...container.children].map((el) => el.dataset.hrid)).toEqual(['/actions/high', '/actions/low']);

        const appendSpy = vi.spyOn(container, 'appendChild');
        actionPanelSort.sortPanelsByProfit();

        expect(appendSpy).not.toHaveBeenCalled();
        expect([...container.children].map((el) => el.dataset.hrid)).toEqual(['/actions/high', '/actions/low']);
    });

    test('still reorders when an unregistered element trails the sorted panels', () => {
        const { container } = makePanels({ '/actions/low': 3, '/actions/high': 50 });
        const trailer = document.createElement('div');
        container.appendChild(trailer);
        actionPanelSort.sortMode = 'craftable';
        actionPanelSort.sortPanelsByProfit();

        expect([...container.children].map((el) => el.dataset.hrid)).toEqual([
            undefined,
            '/actions/high',
            '/actions/low',
        ]);
        expect(container.firstElementChild).toBe(trailer);
    });

    test('a stored craftable mode is adopted and an unknown one falls back to default', async () => {
        store.data.actionSortMode_char1 = 'craftable';
        await actionPanelSort.initialize();
        expect(actionPanelSort.sortMode).toBe('craftable');

        actionPanelSort.onCharacterSwitching();
        store.data.actionSortMode_char1 = 'bogus';
        await actionPanelSort.initialize();
        expect(actionPanelSort.sortMode).toBe('default');
    });
});
