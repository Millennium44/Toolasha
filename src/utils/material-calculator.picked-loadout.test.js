import { describe, expect, test, vi } from 'vitest';

const LOG = '/items/log';

vi.mock('../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => ({ type: '/action_types/crafting', inputItems: [{ itemHrid: LOG, count: 4 }] }),
        getItemDetails: () => ({ name: 'Log', isTradable: true }),
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: { [LOG]: { name: 'Log' } }, actionDetailMap: {} }),
        getCurrentActions: () => [],
        getActionDrinkSlots: () => [],
    },
}));
vi.mock('../core/config.js', () => ({ default: { getSetting: () => false, getSettingValue: (_k, f) => f } }));
vi.mock('./tea-parser.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getDrinkConcentration: () => 0,
    parseArtisanBonus: (drinks) => (drinks.length ? 0.1 : 0),
}));
vi.mock('./artisan-bonus.js', () => ({ artisanBonusFor: ({ drinks }) => (drinks.length ? 0.5 : 0) }));
vi.mock('./action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    loadoutDrinks: (_type, id) => (id === 8 ? ['artisan'] : []),
    resolveLoadoutContext: (_type, id) => ({ equipment: new Map(), drinks: id === 7 ? ['artisan'] : [] }),
}));

const { calculateMaterialRequirements, isArtisanTeaOutOfStock } = await import('./material-calculator.js');

describe("materials follow the panel's picked loadout", () => {
    test("the picked loadout's tea sizes the inputs; no pick and No Loadout do not borrow it", () => {
        const required = (options) =>
            calculateMaterialRequirements('/actions/crafting/x', 10, false, options)[0].required;
        expect(required({ loadoutId: 7 })).toBe(20);
        expect(required({ loadoutId: 0 })).toBe(40);
        expect(required()).toBe(40);
    });

    test("the out-of-stock warning is about the picked loadout's tea", () => {
        // Loadout 8 names a tea with none in stock; the skill's own slots are empty
        expect(isArtisanTeaOutOfStock('/actions/crafting/x', 8)).toBe(true);
        expect(isArtisanTeaOutOfStock('/actions/crafting/x', 0)).toBe(false);
        expect(isArtisanTeaOutOfStock('/actions/crafting/x')).toBe(false);
    });
});
