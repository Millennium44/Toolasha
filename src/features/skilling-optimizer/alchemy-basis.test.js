/** Which Alchemy item the Optimizer tab prices, and what it says when there is none. */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    character: 1,
    running: null,
    loaded: true,
    key: 'k1',
    shop: false,
    answer: { rows: [], pick: null },
    gate: null,
    calls: 0,
    held: 0,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({ effectiveInventory: () => world.held }));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => world.loaded } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.character,
        getInitClientData: () => ({ itemDetailMap: { '/items/gem': { name: 'Gem' }, '/items/ore': { name: 'Ore' } } }),
    },
}));
vi.mock('../../utils/tea-optimizer.js', () => ({
    isAlchemyContextApplicable: (context) => context.itemHrid !== '/items/ore' || context.actionType !== 'coinify',
    resolveActiveAlchemyItemContext: () => world.running,
}));
vi.mock('../alchemy/alchemy-rankings.js', () => ({ shopUnitPrice: () => 5 }));
vi.mock('../alchemy/alchemy-best-items.js', () => ({
    default: {
        loadPrefs: async () => {},
        shopPricesOn: () => world.shop,
        topItemsKey: () => world.key,
        topSellingItems: async (_count, { isCurrent }) => {
            world.calls++;
            if (world.gate) await world.gate;
            return isCurrent() ? world.answer : null;
        },
    },
}));

const { AlchemyBasis } = await import('./alchemy-basis.js');
const gem = (actionType = 'decompose') => ({ actionType, itemHrid: '/items/gem', enhancementLevel: 0 });
const only = (type) => new Set([`/actions/alchemy/${type}`]);
let basis;

beforeEach(() => {
    const row = { action: 'decompose', itemHrid: '/items/gem', profitPerHour: 9 };
    Object.assign(world, {
        character: 1,
        running: null,
        loaded: true,
        key: 'k1',
        shop: false,
        gate: null,
        calls: 0,
        held: 0,
    });
    world.answer = { rows: [{ ...row, itemHrid: '/items/ore' }, row], pick: row };
    basis = new AlchemyBasis();
});

describe('held stock the answer leaned on', () => {
    test('asks for a new ranking when it moves by a tenth of a day of use, not with every unit', async () => {
        world.answer.watch = [{ itemHrid: '/items/catalyst', level: 0, perDay: 1000, tenths: 0 }];
        await basis.rank(null);
        world.held = 99;
        expect(basis.top(null)).not.toBeNull();
        world.held = 10_000;
        expect(basis.top(null)).toBeNull();
        expect(basis.resolve(null, null).needsRanking).toBe(true);
    });
});

describe('the item priced', () => {
    test('is the chosen one, then the running one, then the best checked one', async () => {
        await basis.rank(null);
        world.running = gem('coinify');
        expect(basis.resolve(gem('transmute'), null)).toMatchObject({ source: 'selected', context: gem('transmute') });
        expect(basis.resolve(null, null)).toMatchObject({ source: 'running', context: gem('coinify') });
        world.running = null;
        expect(basis.resolve(null, null)).toMatchObject({ source: 'best', context: gem('decompose') });
        // A running action that is not ticked is passed over
        world.running = gem('coinify');
        await basis.rank(only('decompose'));
        expect(basis.resolve(null, only('decompose')).source).toBe('best');
    });

    test('is bought where Best Items buys it, but the running action keeps the market', async () => {
        world.shop = true;
        await basis.rank(null);
        expect(basis.resolve(null, null).context.inputBuyOverride()).toBe(5);
        expect(basis.resolve(gem(), null).context.inputBuyOverride()).toBe(5);
        world.running = gem();
        expect(basis.resolve(null, null).context.inputBuyOverride).toBeUndefined();
    });

    test('is none, with the reason', async () => {
        const reason = (chosen, selected) => {
            const answer = basis.resolve(chosen, selected);
            expect(answer.context).toBeNull();
            return answer.reason;
        };
        expect(reason({ ...gem('coinify'), itemHrid: '/items/ore' }, null)).toBe(
            'Coinify Ore is not possible in the game.'
        );
        expect(reason(gem(), only('coinify'))).toBe('Decompose is not ticked in Actions.');
        expect(reason(null, only('unrefine'))).toContain('Pick an item');
        expect(reason(null, null)).toBe('Still working out the best item.');
        world.answer = { rows: [], pick: null };
        await basis.rank(null);
        expect(reason(null, null)).toContain('No Alchemy item earns gold');
        world.loaded = false;
        expect(reason(null, null)).toBe('Market prices are not loaded yet.');
    });
});

describe('the ranking', () => {
    test('is shared by callers, kept while its inputs hold, and done again when they move', async () => {
        await Promise.all([basis.rank(null), basis.rank(null)]);
        await basis.rank(null);
        expect(world.calls).toBe(1);
        world.key = 'new prices';
        expect(basis.top(null)).toBeNull();
        expect(basis.resolve(null, null).needsRanking).toBe(true);
        await basis.rank(null);
        expect(world.calls).toBe(2);
        expect(basis.top(null)).toHaveLength(2);
    });

    test('of a character that left is dropped', async () => {
        let open;
        world.gate = new Promise((resolve) => (open = resolve));
        const pending = basis.rank(null);
        world.character = 2;
        open();
        expect(await pending).toBeNull();
        expect(basis.top(null)).toBeNull();
    });

    test('that fails says so instead of working for ever', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        world.gate = Promise.reject(new Error('no'));
        expect(await basis.rank(null)).toBeNull();
        expect(basis.resolve(null, null).reason).toContain('could not be worked out');
        error.mockRestore();
    });
});
