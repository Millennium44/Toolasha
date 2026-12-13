/**
 * The enhancement bill reads the player's own enhancing figures, through the real Markov calculator:
 * a Conservation talisman keeps part of the protection, and Blessed Tea jumps at the game's own chance.
 * The enhancing panel and the E button already count both, so the bill must agree with them.
 */
import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as mathjs from 'mathjs';

const state = vi.hoisted(() => ({ params: {} }));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/sword': { itemLevel: 80, enhancementCosts: [{ itemHrid: '/items/nail', count: 1 }] },
                '/items/nail': { name: 'Nail', isTradable: true },
                '/items/guard': { name: 'Guard', isTradable: true },
            },
        }),
        getInventory: () => [],
        getMarketListings: () => [],
    },
}));
vi.mock('./enhancement-config.js', () => ({ getEnhancingParams: () => state.params }));
vi.mock('./inventory-reservations.js', () => ({
    INVENTORY_LOCATION: '/item_locations/inventory',
    effectiveInventory: () => 0,
    reservedElsewhere: () => 0,
    shortfallNote: () => '',
}));

const { calculateEnhancementMaterialRequirements } = await import('./material-calculator.js');

const bill = () => {
    const lines = calculateEnhancementMaterialRequirements('/items/sword', 0, 8, '/items/guard', 4, null);
    return Object.fromEntries(lines.map((line) => [line.itemHrid, line.missing]));
};

beforeAll(() => {
    globalThis.math = mathjs;
});

beforeEach(() => {
    state.params = {
        enhancingLevel: 100,
        houseLevel: 5,
        toolBonus: 5,
        speedBonus: 0,
        teas: { blessed: true },
        guzzlingBonus: 1.1,
        blessedTeaBonus: 0.01,
        conservation: 0,
    };
});

describe('the enhancement bill counts the talisman and the tea', () => {
    test('Conservation takes its share off the protection, and nothing off the materials', () => {
        const plain = bill();
        state.params.conservation = 0.5;
        const kept = bill();
        expect(plain['/items/guard']).toBeGreaterThan(4);
        expect(Math.abs(kept['/items/guard'] - plain['/items/guard'] / 2)).toBeLessThanOrEqual(1);
        expect(kept['/items/nail']).toBe(plain['/items/nail']);
    });

    test("Blessed Tea's chance comes from the item, not a fixed 1%", () => {
        const plain = bill();
        state.params.blessedTeaBonus = 0.2;
        expect(bill()['/items/nail']).toBeLessThan(plain['/items/nail']);
    });
});
