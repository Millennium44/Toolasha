/** @vitest-environment happy-dom */
/** The walk button, through the real window, plan and guided walk */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    actions: [],
    stored: new Map(),
    opened: [],
    events: new Map(),
    socket: new Map(),
    settings: {},
    bills: [],
    loaded: true,
}));

const item = (name) => `/items/${name}`;
const craft = (output, inputs, count = 1) => ({
    type: '/action_types/crafting',
    levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
    inputItems: Object.entries(inputs).map(([name, units]) => ({ itemHrid: item(name), count: units })),
    outputItems: [{ itemHrid: item(output), count }],
    upgradeItemHrid: '',
});
const GAME = {
    itemDetailMap: {
        [item('log')]: { name: 'Log', isTradable: true },
        [item('lumber')]: { name: 'Lumber', isTradable: true },
        [item('bench')]: { name: 'Bench' },
    },
    actionDetailMap: {
        '/actions/crafting/lumber': craft('lumber', { log: 2 }),
        '/actions/crafting/bench': craft('bench', { lumber: 4 }),
        '/actions/woodcutting/tree': { name: 'Tree', type: '/action_types/woodcutting', dropTable: [] },
    },
    houseRoomDetailMap: {},
    skillDetailMap: {},
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {},
        getCurrentCharacterId: () => 'c1',
        getInitClientData: () => GAME,
        getInventory: () => [{ itemHrid: item('log'), count: 16, enhancementLevel: 0 }],
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => GAME.actionDetailMap[hrid],
        getItemDetails: (hrid) => GAME.itemDetailMap[hrid],
        getMarketListings: () => [],
        getHouseRoomLevel: () => 0,
        getBuffStateVersion: () => 1,
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => [],
        on: (event, handler) => game.events.set(event, handler),
        off: (event) => game.events.delete(event),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key] ?? true,
        getSettingValue: (_key, fallback) => fallback,
        Z_FLOATING_PANEL: 100,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => game.loaded, on: () => {}, off: () => {}, getPrice: () => null },
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid) => ({ price: hrid === item('lumber') ? 100 : null, estimated: false }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    missingMaterialsButton: () => ({ openMaterialsList: async (...bill) => game.bills.push(bill) > 0 }),
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => game.socket.set(type, handler),
        off: (type) => game.socket.delete(type),
        onSocketEvent: () => () => {},
        offSocketEvent: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        tryGet: async (key) => ({ found: game.stored.has(key), value: structuredClone(game.stored.get(key)) }),
        update: async (key, mutate) => {
            const next = mutate(structuredClone(game.stored.get(key)));
            if (next !== undefined) game.stored.set(key, next);
            return { written: true };
        },
        onWrite: () => () => {},
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => null } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: (hrid) => game.opened.push(hrid) > 0,
    navigateToAlchemyItem: () => ({ opened: false }),
}));
vi.mock('./craft-planner-buttons.js', () => ({ startPlanButtons: () => () => {} }));

const { default: craftPlanner } = await import('./craft-planner-ui.js');
const { default: craftingPlanWalk } = await import('../crafting-plan/crafting-plan-walk.js');
const { addTarget, mergeCraftTargets } = await import('./craft-targets-store.js');

const button = (start) => [...document.querySelectorAll('button')].find((node) => node.textContent.startsWith(start));
const strip = () =>
    document.getElementById('mwi-crafting-walk-strip')?.querySelector('[data-role="label"]').textContent;
const press = (label) => button(label).click();
const settle = () => vi.advanceTimersByTimeAsync(0);

/** The player's press on the game's own button: the row lands, data-manager first */
async function queue(actionHrid, maxCount) {
    const row = { id: game.actions.length + 1, ordinal: game.actions.length, actionHrid };
    Object.assign(row, { hasMaxCount: true, maxCount, currentCount: 0 });
    game.actions.push(row);
    game.events.get('actions_updated')?.({ endCharacterActions: [row] });
    game.socket.get('actions_updated')?.({ endCharacterActions: [row] });
    await settle();
}

async function open(count = 2) {
    const next = mergeCraftTargets(null, null);
    addTarget({ id: 'a', type: 'item', itemHrid: item('bench'), count, mode: 'have', addedAt: 1 })(next);
    game.stored.set('craftPlannerTargets_c1', next);
    craftPlanner.initialize();
    craftPlanner.panel.show();
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    game.actions = [];
    game.opened = [];
    Object.assign(game, { bills: [], loaded: true, settings: {} });
});
afterEach(() => {
    craftPlanner.disable();
    craftingPlanWalk.stop('');
    craftingPlanWalk.disable();
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('buy or make', () => {
    const canBuy = { ironCow_enabled: false, pricing_testerShop: false, actionPanel_craftingPlanGoldPerHour: 0 };
    const text = (part) => document.querySelector(`[data-craft-section^="${part}"]`)?.textContent || '';

    it('moves an opened item to the BUY list, out of the walk, and shops for it', async () => {
        game.settings = { ...canBuy, inventoryReservations: false };
        await open(3);
        expect(button('▶ Walk')).toBeDefined();

        press('▸ Lumber');
        press('Buy');
        await settle();

        // 12 lumber for 3 benches, none held; the 16 logs are no longer asked for
        expect(text('BUY')).toContain('Lumber0 / 121.2K');
        expect(text('CRAFT')).toContain('waiting for items to buy');
        expect(document.body.textContent).toContain('TO BUY: 1.2K');
        expect(document.body.textContent).toContain('set "Your gold rate (gold/hr)"');
        expect(button('Nothing can start yet').disabled).toBe(true);
        expect(game.stored.get('craftPlannerTargets_c1').buys[item('lumber')].on).toBe(true);

        press('Shop for these');
        await settle();
        expect(game.bills).toEqual([[[{ itemHrid: item('lumber'), count: 12 }], { ownerId: 'craft-planner' }]]);

        press('Set all cheapest');
        await settle();
        // The 24 logs have no price: they stay where they are, and the lumber cannot be compared
        expect(document.querySelector('[data-craft-cheapest]').textContent).toBe(
            '0 on Buy, 0 on Make, 1 that could not be compared left as it was'
        );
    });

    it('says prices are not loaded, with no total', async () => {
        Object.assign(game, { settings: canBuy, loaded: false });
        await open(3);
        press('▸ Lumber');
        press('Buy');
        await settle();

        expect(document.body.textContent).toContain('TO BUY: prices are not loaded yet');
        expect(text('BUY')).toContain('price not loaded yet');
        expect(button('Set all cheapest').disabled).toBe(true);
    });

    it('shows none of it to an Iron Cow, whose saved choices are not followed', async () => {
        const saved = mergeCraftTargets({ buys: { [item('lumber')]: { on: true, at: 1 } } }, null);
        addTarget({ id: 'a', type: 'item', itemHrid: item('bench'), count: 3, mode: 'have', addedAt: 1 })(saved);
        game.stored.set('craftPlannerTargets_c1', saved);
        craftPlanner.initialize();
        craftPlanner.panel.show();
        await settle();

        expect(text('BUY')).toBe('');
        expect(text('CRAFT')).toContain('Lumber');
        expect([button('▸'), button('Set all cheapest')]).toEqual([undefined, undefined]);
        expect(document.body.textContent).not.toContain('TO BUY');
    });
});

describe('walk what can start', () => {
    it.each([
        [
            'the count asked',
            8,
            'Step 2 of 2: craft 2 Bench',
            'Queued ✓ 8 Lumber, 2 Bench.',
            ['/actions/crafting/lumber', '/actions/crafting/bench'],
        ],
        [
            // 4 lumber make one bench, not the two the first plan counted on
            'fewer than asked',
            4,
            'Step 2 of 2: craft 1 Bench',
            'Queued ✓ 4 Lumber, 1 Bench. More Lumber can be queued; Bench waits for Lumber.',
            ['/actions/crafting/lumber', '/actions/crafting/bench'],
        ],
        [
            'a skipped step, which nothing later counts on',
            0,
            null,
            'Nothing queued. Skipped: Lumber. Bench waits for Lumber.',
            ['/actions/crafting/lumber'],
        ],
    ])('offers the next step from the real queue after %s', async (_case, lumber, second, end, opened) => {
        await open();
        press('▶ Walk what can start (2)');
        expect(strip()).toContain('Step 1 of 2: craft 8 Lumber');

        if (lumber) {
            await queue('/actions/crafting/lumber', lumber);
            press('Next');
            expect(strip()).toContain(second);
            await queue('/actions/crafting/bench', lumber / 4);
        } else press('Skip');

        expect(strip()).toContain(end);
        expect(game.opened).toEqual(opened);
    });

    it('does not offer again what is queued behind an endless action', async () => {
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];
        await open();
        press('▶ Walk what can start');

        await queue('/actions/crafting/lumber', 8);

        expect(strip()).toContain('Lumber is queued behind an endless action, so it will not start');
        expect(document.body.textContent).toContain('queued behind an endless action');
        await vi.advanceTimersByTimeAsync(3000);
        expect(button('Nothing can start yet').disabled).toBe(true);
    });

    it('says on the window and the bar that an endless action holds back what is added', async () => {
        const line = 'Tree never ends, so what you add waits behind it.';
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];
        await open();
        expect(button('▶ Walk what can start').previousSibling.textContent).toContain(line);

        press('▶ Walk what can start');
        expect(strip()).toContain(line);

        game.actions = [];
        game.socket.get('actions_updated')?.({ endCharacterActions: [] });
        expect(strip()).not.toContain('never ends');
    });

    it('is gray with nothing to start', async () => {
        await open(0);

        expect(button('Nothing to craft').disabled).toBe(true);
    });

    it("ends its own walk when the setting goes off, and leaves another surface's", async () => {
        await open();
        press('▶ Walk what can start');
        craftPlanner.disable();
        expect(strip()).toBeUndefined();

        await open();
        craftingPlanWalk.start([{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/x', actions: 1, count: 1 }]);
        craftPlanner.disable();
        expect(craftingPlanWalk.active).toBe(true);
    });
});
