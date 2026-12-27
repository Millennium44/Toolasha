/** @vitest-environment happy-dom */

/**
 * A scroll chip's Plan button against the real Scroll Planner: what an earlier, closed plan leaves behind.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const GOURMET = '/items/seal_of_gourmet';
const EFFICIENCY = '/items/seal_of_efficiency';

const game = vi.hoisted(() => ({ planner: null, saved: {} }));

const scroll = (hrid, name, sortIndex) => ({
    hrid,
    name,
    categoryHrid: '/item_categories/scroll',
    isOpenable: true,
    sortIndex,
});
const itemDetailMap = {
    [EFFICIENCY]: scroll(EFFICIENCY, 'Scroll Of Efficiency', 1),
    [GOURMET]: scroll(GOURMET, 'Scroll Of Gourmet', 2),
};
const personalBuffTypeDetailMap = {
    '/personal_buff_types/efficiency': {
        usableInActionTypeMap: { '/action_types/brewing': true },
        buff: { typeHrid: '/buff_types/efficiency', flatBoost: 0.14 },
    },
    '/personal_buff_types/gourmet': {
        usableInActionTypeMap: { '/action_types/brewing': true },
        buff: { typeHrid: '/buff_types/gourmet', flatBoost: 0.1 },
    },
};
const characterItems = [EFFICIENCY, GOURMET].map((itemHrid) => ({
    itemHrid,
    count: 9,
    enhancementLevel: 0,
    itemLocationHrid: '/item_locations/inventory',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'scrollPlanner' || key === 'simulateScrollEffects',
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getInitClientData: () => ({ itemDetailMap, personalBuffTypeDetailMap }),
        getItemDetails: (hrid) => itemDetailMap[hrid] ?? null,
        characterItems,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => game.saved[key] ?? fallback,
        getJSON: async (key, store, fallback) => game.saved[key] ?? fallback,
        setJSON: async (key, value) => {
            game.saved[key] = value;
            return true;
        },
        delete: async (key) => {
            delete game.saved[key];
            return true;
        },
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: { getSnapshotInfoForSkill: () => null } }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    scrollSimulator: () => null,
    scrollPlannerInstance: () => game.planner,
}));

const { ScrollPlanner } = await import('../inventory/scroll-planner/scroll-planner.js');
const { buildScrollChips } = await import('./scroll-chips.js');

const modal = () => document.querySelector('.toolasha-scroll-planner-modal');
const quantity = (hrid) => modal().querySelector(`.toolasha-scroll-planner-row[data-item-hrid="${hrid}"] input`);
const type = (hrid, value) => {
    quantity(hrid).value = value;
    quantity(hrid).dispatchEvent(new Event('input'));
};

let chips;
const pressPlan = (hrid) => chips.element.querySelector(`button[data-plan="${hrid}"]`).click();

beforeEach(async () => {
    game.saved = {};
    game.planner = new ScrollPlanner();
    await game.planner.initialize();
    chips = buildScrollChips({ actionTypeHrid: '/action_types/brewing', onChange: () => {} });
    document.body.appendChild(chips.element);
});

afterEach(() => {
    chips.dispose();
    game.planner.cleanup();
    document.body.innerHTML = '';
});

describe('Plan on a scroll chip after an earlier plan was closed', () => {
    test('the window starts with no quantities, the pressed scroll selected', () => {
        game.planner.openModal();
        type(EFFICIENCY, '4');
        type(GOURMET, '2');
        game.planner.closeModal();

        pressPlan(GOURMET);

        expect(quantity(EFFICIENCY).value).toBe('');
        expect(quantity(GOURMET).value).toBe('');
        expect(modal().textContent).toContain('Total: 0');
        expect(game.planner.quickSelected).toEqual(new Set([GOURMET]));
    });

    test('opened any other way, the window still shows the earlier quantities', () => {
        game.planner.openModal();
        type(EFFICIENCY, '4');
        game.planner.closeModal();

        game.planner.openModal();

        expect(quantity(EFFICIENCY).value).toBe('4');
    });

    test('with the window already open, the quantities in it stay', () => {
        game.planner.openModal();
        type(EFFICIENCY, '4');

        pressPlan(GOURMET);

        expect(quantity(EFFICIENCY).value).toBe('4');
    });
});
