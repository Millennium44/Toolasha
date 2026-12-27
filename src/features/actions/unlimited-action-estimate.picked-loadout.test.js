import { describe, expect, test, vi } from 'vitest';

const runs = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => ({ type: '/action_types/cooking' }),
        getBuffStateVersion: () => 1,
        getInventory: () => [],
    },
}));
vi.mock('./action-time-display.js', () => ({
    default: {
        buildInventoryLookup: () => ({}),
        calculateSingleQueueActionTime: () => ({ run: ++runs.count }),
    },
}));

const { estimateUnlimitedAction } = await import('./unlimited-action-estimate.js');
const { attachTalismanBonuses, emptyTalismanBonuses } = await import('../../utils/talisman-bonuses.js');

const contextWith = (speed) => {
    const equipment = new Map();
    const bonuses = emptyTalismanBonuses();
    bonuses.noncombat.cookingSpeed = speed;
    attachTalismanBonuses(equipment, bonuses);
    return { equipment, drinks: [] };
};

describe('the unlimited estimate is keyed on the pick and its talismans', () => {
    test('the same gear with other talismans, or another pick, is worked out again', () => {
        const spec = { actionHrid: '/actions/cooking/pie', loadoutId: 7, actionContext: contextWith(0.1) };
        const first = estimateUnlimitedAction(spec);
        expect(estimateUnlimitedAction(spec)).toBe(first);
        expect(estimateUnlimitedAction({ ...spec, actionContext: contextWith(0.2) })).not.toBe(first);
        const again = estimateUnlimitedAction(spec);
        expect(estimateUnlimitedAction({ ...spec, loadoutId: 0 })).not.toBe(again);
    });
});
