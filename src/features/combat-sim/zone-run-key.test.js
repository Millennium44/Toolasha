import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ inventory: [], details: {}, abilities: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.details, levelExperienceTable: [0, 0, 1000] }),
        get characterData() {
            return { characterAbilities: game.abilities };
        },
    },
}));
vi.mock('../guild/guild-token-value.js', () => ({
    readTokenCreditExchange: () => ({ exchanges: [] }),
    hydrateTokenExchangeCaptures: async () => {},
}));
vi.mock('../../utils/ability-cost-calculator.js', () => ({ isStarterAbility: () => false }));

const { abilityBookKeys } = await import('./zone-run-key.js');

const row = (itemHrid, count, itemLocationHrid = '/item_locations/inventory') => ({
    itemHrid,
    count,
    itemLocationHrid,
});

beforeEach(() => {
    game.details = { '/items/poke': { abilityBookDetail: {} }, '/items/sword': {} };
    game.abilities = [{ abilityHrid: '/abilities/poke', level: 2, experience: 1000 }];
    game.inventory = [];
});

describe('the ability part of a Compare zones reuse key', () => {
    test('moves when ability books are bought or read, because every row of that ability nets them off', () => {
        const none = abilityBookKeys().join();
        game.inventory = [row('/items/poke', 3)];
        const three = abilityBookKeys().join();
        game.inventory = [row('/items/poke', 4)];

        expect(three).not.toBe(none);
        expect(abilityBookKeys().join()).not.toBe(three);
    });

    test('covers a book for an ability not learned yet, and ignores listed copies and other items', () => {
        const none = abilityBookKeys().join();
        game.inventory = [row('/items/poke', 5, '/item_locations/market_listing'), row('/items/sword', 9)];
        expect(abilityBookKeys().join()).toBe(none);

        game.abilities = [];
        game.inventory = [row('/items/poke', 1)];
        expect(abilityBookKeys()).toEqual(['held|/items/poke|1']);
    });
});
