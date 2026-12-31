/** @vitest-environment happy-dom */
/** The walk button, through the real window, plan and guided walk */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const game = vi.hoisted(() => ({
    actions: [],
    stored: new Map(),
    opened: [],
    events: new Map(),
    logs: 16,
    typed: [],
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
        [item('vise')]: { name: 'Vise' },
        [item('gem')]: { name: 'Gem' },
    },
    actionDetailMap: {
        '/actions/crafting/lumber': craft('lumber', { log: 2 }),
        '/actions/crafting/bench': craft('bench', { lumber: 4 }),
        '/actions/crafting/vise': { ...craft('vise', { lumber: 1 }), upgradeItemHrid: item('bench') },
        '/actions/woodcutting/tree': {
            name: 'Tree',
            type: '/action_types/woodcutting',
            levelRequirement: { skillHrid: '/skills/woodcutting', level: 1 },
            baseTimeCost: 6e9,
            dropTable: [{ itemHrid: item('log'), dropRate: 1, minCount: 1, maxCount: 1 }],
        },
    },
    houseRoomDetailMap: {},
    skillDetailMap: {},
};

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {},
        getCurrentCharacterId: () => game.character || 'c1',
        getInitClientData: () => GAME,
        getInventory: () =>
            ['log', 'lumber'].map((name) => ({
                itemHrid: item(name),
                count: name === 'log' ? game.logs : game.lumber,
                enhancementLevel: 0,
            })),
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => GAME.actionDetailMap[hrid],
        getItemDetails: (hrid) => GAME.itemDetailMap[hrid],
        getMarketListings: () => game.listings,
        getHouseRoomLevel: () => 0,
        getBuffStateVersion: () => 1,
        getEquipment: () => new Map(),
        getPersonalBuffFlatBoost: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getCommunityBuffLevel: () => 0,
        getHouseRooms: () => new Map(),
        getActionDrinkSlots: () => [],
        getSkills: () => ['crafting', 'woodcutting'].map((name) => ({ skillHrid: `/skills/${name}`, level: 1 })),
        // Every listener of an event, as the game's: the walk must not take the planner's place
        on: (event, handler) => game.events.set(event, (game.events.get(event) || new Set()).add(handler)),
        off: (event, handler) => game.events.get(event)?.delete(handler),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key] ?? true,
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        Z_FLOATING_PANEL: 100,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => game.loaded, on: () => {}, off: () => {}, getPrice: () => null },
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid) => ({ price: hrid === item('lumber') ? 100 : null, estimated: game.estimated }),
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
            if (game.writeFails) return { written: false };
            game.beforeWrite?.(key);
            const next = mutate(structuredClone(game.stored.get(key)));
            if (next !== undefined) game.stored.set(key, next);
            return { written: true };
        },
        onWrite: (listener) => {
            game.onWrite = listener;
            return () => {};
        },
        onBeforeTeardown: () => () => {},
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => null } }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: (hrid) => game.opened.push(hrid) > 0,
    navigateToAlchemyItem: () => ({ opened: false }),
}));
// The game's redrawn panel: the box is the opened action's
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    findActionInput: (panel) => panel.querySelector('input'),
    resolveDetailPanel: () => ({ actionHrid: game.opened.at(-1) }),
}));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        input.value = String(value);
        game.typed.push(value);
    },
}));
vi.mock('./craft-planner-buttons.js', () => ({ startPlanButtons: () => () => {} }));

const { default: craftPlanner, craftPlannerHandoff: hook } = await import('./craft-planner-ui.js');
const { walkSteps } = await import('./craft-planner-walk.js');
const { default: craftingPlanWalk } = await import('../crafting-plan/crafting-plan-walk.js');
const { addTarget, mergeCraftTargets } = await import('./craft-targets-store.js');

const button = (start) => [...document.querySelectorAll('button')].find((node) => node.textContent.startsWith(start));
const strip = () =>
    document.getElementById('mwi-crafting-walk-strip')?.querySelector('[data-role="label"]').textContent;
const press = (label) => button(label).click();
const settle = () => vi.advanceTimersByTimeAsync(0);
const emit = (event, data) => [...(game.events.get(event) || [])].forEach((handler) => handler(data));

/** The player's press on the game's own button: the row lands, data-manager first */
async function queue(actionHrid, maxCount) {
    const row = { id: game.actions.length + 1, ordinal: game.actions.length, actionHrid };
    Object.assign(row, { hasMaxCount: maxCount !== null, maxCount: maxCount ?? 0, currentCount: 0 });
    game.actions.push(row);
    emit('actions_updated', { endCharacterActions: [row] });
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
    Object.assign(game, {
        character: null,
        bills: [],
        loaded: true,
        settings: {},
        logs: 16,
        typed: [],
        lumber: 0,
        estimated: false,
    });
});
afterEach(() => {
    craftPlanner.disable();
    craftingPlanWalk.stop('');
    craftingPlanWalk.disable();
    document.body.replaceChildren();
    vi.useRealTimers();
});

describe('the window on a phone, hidden for the walk', () => {
    const shown = () => Boolean(craftPlanner.panel.panel?.isConnected) && craftPlanner.panel.isOpen();

    it.each([
        ['comes back when the walk is stopped', () => craftingPlanWalk.stop(''), true],
        ['comes back after a walk another script started', () => {}, true, () => hook.walkItem(item('lumber'), 4)],
        ['comes back under the end line', () => [press('Skip'), press('Skip')], true],
        [
            'stays closed once the player has closed it',
            () => [craftPlanner.panel.show(), craftPlanner.panel.hide()],
            false,
        ],
        ['stays closed for another character', () => (game.character = 'c2'), false],
    ])('%s', async (_case, act, back, start = () => press('▶ Walk')) => {
        game.settings = { mobileMode: 'on' };
        await open();
        start();
        expect(shown()).toBe(false);

        act();
        craftingPlanWalk.stop('');
        await settle();

        expect(shown()).toBe(back);
    });
});

describe('the hook for another script', () => {
    const record = () => JSON.stringify(game.stored.get('craftPlannerTargets_c1'));
    const saved = () => Object.values(game.stored.get('craftPlannerTargets_c1').targets);
    const lumber = item('lumber');

    it.each([
        ['walkItem', () => hook.walkItem(lumber, 4)],
        ['walkTargets', () => hook.walkTargets(['a'])],
    ])('%s walks its own craft and leaves the saved record as it was', async (_name, walk) => {
        // 4 lumber held already: a walk of 4 more still crafts 4
        game.lumber = 4;
        await open();
        const before = record();

        expect(walk()).toEqual({ started: true, why: null });
        await settle();
        expect(strip()).toContain('craft 4 Lumber');
        await queue('/actions/crafting/lumber', 4);
        await vi.advanceTimersByTimeAsync(120_000);

        expect(record()).toBe(before);
    });

    it.each([
        ['finished', () => [press('Skip'), press('Skip')], 'Nothing queued'],
        ['stopped', () => press('Stop'), ''],
        ['a character change', () => emit('character_switching'), 'Character switched'],
        ['the planner switched off', () => craftPlanner.disable(), ''],
        ['another walk', () => craftingPlanWalk.start([{ key: 'x', kind: 'craft', actionHrid: '/a', label: 'x' }]), ''],
    ])('tells the caller once how its walk ended: %s', async (_case, end, line) => {
        const ends = [];
        await open();
        hook.walkItem(item('bench'), 2, { onEnd: (result) => ends.push(result) });

        end();
        await settle();
        expect(ends).toHaveLength(1);
        craftingPlanWalk.stop('');
        await settle();

        expect(ends).toHaveLength(1);
        expect(ends[0].line.slice(0, line.length || undefined)).toBe(line);
    });

    it('saves nothing for a character no longer on screen once the targets have loaded', async () => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        craftPlanner.initialize();

        const saving = hook.planItem(lumber, 4);
        game.character = 'c2';

        expect(await saving).toBeNull();
        expect(
            [...game.stored.keys()].filter((key) => key.startsWith('craftPlannerTargets') && game.stored.get(key))
        ).toEqual([]);
    });

    it('says what was queued', async () => {
        const ends = [];
        await open();
        hook.walkItem(lumber, 4, { onEnd: (result) => ends.push(result) });

        await queue('/actions/crafting/lumber', 4);
        await settle();

        expect(ends[0].queued).toEqual([
            { itemHrid: lumber, actionHrid: '/actions/crafting/lumber', count: 4, gather: false },
        ]);
    });

    it('saves one "more" for two presses at once and none over one saved already', async () => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        craftPlanner.initialize();
        await settle();
        // Left open by an earlier test, it comes back by itself
        craftPlanner.panel.hide();

        const [first, second] = await Promise.all([hook.planItem(lumber, 4), hook.planItem(lumber, 4)]);
        const third = await hook.planItem(lumber, 9);

        expect(saved()).toHaveLength(1);
        expect(first).toEqual({ id: saved()[0].id, added: true, count: 4 });
        expect(second).toEqual(first);
        expect(third).toEqual({ ...first, added: false });
        expect(craftPlanner.panel.isOpen()).toBe(false);
        expect(hook.targetsState([first.id, 'gone'])).toEqual([
            { id: first.id, itemHrid: lumber, count: 4, done: false, paused: false },
        ]);
    });

    /** The bag changes, the window closed all along */
    async function bag(counts) {
        Object.assign(game, counts);
        emit('items_updated', {});
        await vi.advanceTimersByTimeAsync(5000);
    }

    it.each([
        ['made and then used', 0, [{ lumber: 4 }, { lumber: 0 }]],
        ['made after the copies held at the add were used', 10, [{ lumber: 0 }, { lumber: 4 }]],
    ])('remembers a target done with the window closed: %s', async (_case, held, changes) => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        game.lumber = held;
        craftPlanner.initialize();
        await settle();
        craftPlanner.panel.hide();
        const { id } = await hook.planItem(lumber, 4);

        for (const change of changes) await bag(change);

        expect(saved()[0].doneAt).toBeDefined();
        expect(hook.targetsState([id])[0].done).toBe(true);
        expect(hook.walkTargets([id])).toEqual({ started: false, why: 'nothing' });
    });

    it.each([
        ['closed', (window) => window.hide()],
        ['open', () => {}],
    ])('takes nothing as used between the two messages of a listing, the window %s', async (_case, put) => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        game.lumber = 10;
        craftPlanner.initialize();
        craftPlanner.panel.show();
        await settle();
        put(craftPlanner.panel);
        await hook.planItem(lumber, 4);
        await vi.advanceTimersByTimeAsync(10_000);
        const listed = {
            isSell: true,
            itemHrid: lumber,
            orderQuantity: 10,
            status: '/market_listing_status/active',
        };

        // An earlier change is being waited out when the listing's bag message arrives
        emit('items_updated', {});
        await vi.advanceTimersByTimeAsync(200);
        game.lumber = 0;
        emit('items_updated', {});
        await vi.advanceTimersByTimeAsync(100);
        game.listings = [listed];
        emit('market_listings_updated', {});
        await vi.advanceTimersByTimeAsync(5000);
        // Taken back
        Object.assign(game, { lumber: 10, listings: [] });
        emit('items_updated', {});
        emit('market_listings_updated', {});
        await vi.advanceTimersByTimeAsync(5000);

        expect(saved()[0].doneAt).toBeUndefined();
    });

    it('answers the target another tab saved meanwhile, after a character switch too', async () => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        craftPlanner.initialize();
        await settle();
        const theirs = { id: 'theirs', type: 'item', itemHrid: lumber, count: 9, mode: 'more', start: 0, addedAt: 5 };
        game.beforeWrite = (key) => {
            if (key !== 'craftPlannerTargets_c1') return;
            game.beforeWrite = null;
            const next = mergeCraftTargets(null, null);
            addTarget(theirs)(next);
            game.stored.set(key, next);
            game.character = 'c2';
        };

        expect(await hook.planItem(lumber, 4)).toEqual({ id: 'theirs', added: false, count: 9 });
    });

    it('saves on the next call after a write that failed, and keeps nothing for later meanwhile', async () => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        craftPlanner.initialize();

        game.writeFails = true;
        expect(await hook.planItem(lumber, 4)).toBeNull();
        game.writeFails = false;

        expect(await hook.planItem(lumber, 4)).toMatchObject({ added: true });
        expect(saved()).toHaveLength(1);
    });

    it('waits for the Plan press saving the same item and answers its target', async () => {
        game.stored.set('craftPlannerTargets_c1', undefined);
        craftPlanner.initialize();

        const pressed = craftPlanner.planTarget({ type: 'item', itemHrid: lumber, count: 4 });
        const asked = hook.planItem(lumber, 4);
        await pressed;

        expect(await asked).toEqual({ id: saved()[0].id, added: false, count: 4 });
        expect(saved()).toHaveLength(1);
    });

    it('says why nothing is walked, and previews without changing anything', async () => {
        expect(hook.walkItem(lumber, 4)).toEqual({ started: false, why: 'off' });
        await open();
        const before = record();

        game.logs = 0;
        expect(hook.previewItem(lumber, 4)).toEqual({ steps: 2, why: null, buy: [] });
        game.logs = 16;
        expect(hook.walkItem(lumber, 4)).toEqual({ started: true, why: null });
        expect(hook.walkItem(lumber, 4)).toEqual({ started: false, why: 'busy' });
        expect(record()).toBe(before);
    });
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
        expect(game.bills).toEqual([
            [[{ itemHrid: item('lumber'), count: 12 }], { ownerId: 'craft-planner', recount: expect.any(Function) }],
        ]);

        press('Set all cheapest');
        await settle();
        // The logs can be gathered, which is free with no time counted, so the lumber is made. They have no price
        expect(document.querySelector('[data-craft-cheapest]').textContent).toBe(
            '0 on Buy, 1 on Make, 1 without a price left as it was'
        );
    });

    it('asks the open list for as much once queued lumber is in the bag, and for what the plan needs since', async () => {
        game.settings = { ...canBuy, inventoryReservations: false };
        game.actions = [{ id: 1, ordinal: 0, actionHrid: '/actions/crafting/lumber', hasMaxCount: true, maxCount: 6 }];
        game.actions[0].currentCount = 0;
        await open(5);
        press('▸ Lumber');
        press('Buy');
        await settle();
        press('Shop for these');
        await settle();
        const [[lines, { recount }]] = game.bills;
        // 20 for 5 benches, 6 of them being made; the list takes what is in the bag off by itself
        expect(lines).toEqual([{ itemHrid: item('lumber'), count: 14 }]);

        Object.assign(game, { actions: [], lumber: 6, logs: 4 });
        expect(recount()).toEqual([{ itemHrid: item('lumber'), count: 20 }]);

        press('Make');
        await settle();
        expect(recount()).toEqual([]);
    });

    it('says a total rests on an estimate, names it on a press, and compares nothing by it', async () => {
        Object.assign(game, { settings: canBuy, estimated: true });
        await open(3);
        press('▸ Lumber');
        press('Buy');
        await settle();

        expect(button('TO BUY').textContent).toBe('TO BUY: ⚠ about 1.2K');
        expect(document.querySelector('[data-craft-switch]').textContent).toContain('to buy: ⚠ about 1.2K');
        expect(document.querySelector('[data-craft-time]').textContent).not.toContain('no listing');
        press('TO BUY');
        expect(document.querySelector('[data-craft-time]').textContent).toContain('no listing: Lumber');

        press('Set all cheapest');
        await settle();
        expect(document.querySelector('[data-craft-cheapest]').textContent).toContain(
            '0 on Make, 1 that could not be compared left as it was'
        );
        expect(text('BUY')).toContain('Lumber');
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

describe('buy or make in a walk that gathers', () => {
    const TREE = '/actions/woodcutting/tree';
    const LUMBER = '/actions/crafting/lumber';
    const BENCH = '/actions/crafting/bench';
    const canBuy = { ironCow_enabled: false, pricing_testerShop: false, actionPanel_craftingPlanGoldPerHour: 0 };
    const row = (id) => document.querySelector(`[data-craft-amount="${id}"]`);

    /** Put an opened item on Buy, as the player does */
    async function buy(name) {
        press(`▸ ${name}`);
        press('Buy');
        await settle();
    }

    async function openWith(logs, count = 2) {
        Object.assign(game, { logs, settings: { ...canBuy, inventoryReservations: false } });
        await open(count);
    }

    /** From nothing held, with one "have" target an entry, in order */
    async function openTargets(...targets) {
        const next = mergeCraftTargets(null, null);
        for (const [at, [name, count]] of targets.entries()) {
            addTarget({ id: name, type: 'item', itemHrid: item(name), count, mode: 'have', addedAt: at + 1 })(next);
        }
        Object.assign(game, { logs: 0, settings: canBuy });
        game.stored.set('craftPlannerTargets_c1', next);
        craftPlanner.initialize();
        craftPlanner.panel.show();
        await settle();
    }

    it('gathers nothing for an item on Buy, also after a replan and after going back', async () => {
        await openWith(8);
        expect(button('▶ Walk gathering and crafts (3)')).toBeDefined();
        await buy('Log');

        press('▶ Walk what can start (2)');
        expect(strip()).toContain('Step 1 of 2: craft 4 Lumber');
        press('›');
        press('‹');
        expect(strip()).toContain('Step 1 of 2: craft 4 Lumber');
        await queue(LUMBER, 4);
        press('Next');
        expect(strip()).toContain('Step 2 of 2: craft 1 Bench');
        await queue(BENCH, 1);

        expect(strip()).toContain(
            'Queued ✓ 4 Lumber, 1 Bench. Lumber waits for Log (to buy); Bench can be queued once you have Lumber.'
        );
        expect(game.opened).not.toContain(TREE);
    });

    it('drops the steps behind an item switched to Buy during the walk, and names it at the end', async () => {
        await openWith(0);
        press('▶ Walk gathering and crafts (3)');
        await buy('Lumber');
        await queue(TREE, 17);

        expect(craftingPlanWalk.active).toBe(false);
        expect(strip()).toBe('Queued ✓ about 17 Log. Bench waits for Lumber (to buy).');
        expect(button('Nothing can start yet').disabled).toBe(true);
        expect(game.opened).toEqual([TREE]);
    });

    it('offers no count for a step gone back to once its item is on Buy', async () => {
        await openWith(8);
        press('▶ Walk gathering and crafts (3)');
        press('Skip');
        expect(strip()).toContain('craft 4 Lumber');
        await buy('Lumber');

        press('‹');
        expect(strip()).toContain('gather Log: nothing more of it can be queued now');
        press('›');
        expect(strip()).toContain('Lumber is on Buy now: skip this step');
        press('Skip');
        expect(strip()).toContain('Bench waits for Lumber (to buy).');
    });

    it('names a bought item a target asks for itself, which no craft waits for', async () => {
        await openTargets(['lumber', 2], ['log', 5]);
        await buy('Lumber');
        press('▶ Walk gathering (1)');
        await queue(TREE, 6);

        expect(strip()).toBe('Queued ✓ about 6 Log. Lumber is still to buy.');
    });

    it('leaves a paused target out of the gathering, and follows an amount edited during the walk', async () => {
        await openTargets(['bench', 2], ['lumber', 2]);
        document.querySelector('[data-craft-key="on-bench"]').click();
        await settle();

        press('▶ Walk gathering and crafts (2)');
        // 4 logs for the 2 lumber, none for the benches
        expect(strip()).toContain('Step 1 of 2: gather at Tree, count 5 ');
        const box = row('lumber');
        box.value = '1';
        box.dispatchEvent(new Event('blur'));
        await settle();
        await queue(TREE, 5);
        press('Next');

        expect(strip()).toContain('Step 2 of 2: craft 1 Lumber');
    });

    /** The game's panel for the action the walk opened, and its count box */
    async function countBox() {
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="SkillActionDetail_skillActionDetail__a"><input value="1" /></div>'
        );
        await vi.advanceTimersByTimeAsync(2000);
        return document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input');
    }

    async function edit(id, count) {
        const field = row(id);
        field.value = String(count);
        field.dispatchEvent(new Event('blur'));
        await vi.advanceTimersByTimeAsync(2000);
    }

    it('works the shown step out again when a target or a switch changes', async () => {
        await openWith(16);
        press('▶ Walk what can start (2)');
        const box = await countBox();
        expect(box.value).toBe('8');

        await edit('a', 1);
        expect(strip()).toContain('Step 1 of 2: craft 4 Lumber');
        expect(box.value).toBe('4');

        await buy('Lumber');
        expect(strip()).toBe('Step 1 of 1: Lumber is on Buy now: skip this step');
        press('Make');
        await vi.advanceTimersByTimeAsync(2000);
        expect(strip()).toContain('Step 1 of 2: craft 4 Lumber — count 4 filled');

        document.querySelector('[data-craft-key="on-a"]').click();
        await settle();
        expect(strip()).toBe('Step 1 of 1: craft Lumber: nothing more of it can be queued now');
    });

    it.each([
        ['while the step had a count', false],
        ['while its item was on Buy', true],
    ])('never types over a number the player typed %s', async (_case, bought) => {
        await openWith(16);
        press('▶ Walk what can start (2)');
        const box = await countBox();
        if (bought) await buy('Lumber');
        box.value = '3';
        await vi.advanceTimersByTimeAsync(2000);
        if (bought) press('Make');
        await edit('a', 1);

        expect(strip()).toContain('craft 4 Lumber');
        expect(box.value).toBe('3');
    });

    it('counts a shown craft on no gathering that would only be queued after it', async () => {
        await openWith(16);
        press('▶ Walk what can start (2)');

        await edit('a', 3);

        // 12 lumber are asked and 16 logs held: the 8 logs still to gather come behind this step
        expect(strip()).toContain('Step 1 of 3: craft 8 Lumber');
        await queue(LUMBER, 8);
        press('Next');
        expect(strip()).toContain('gather at Tree, count 9');
    });

    it('follows a change made in another tab, the window closed or not', async () => {
        await openWith(16);
        press('▶ Walk what can start (2)');
        craftPlanner.panel.hide({ remember: false });
        const key = 'craftPlannerTargets_c1';
        const record = structuredClone(game.stored.get(key));
        record.buys = { [item('lumber')]: { on: true, at: Date.now() } };
        game.stored.set(key, record);
        game.onWrite({ storeName: 'settings', keys: [key], origin: 'remote' });
        await settle();

        expect(strip()).toBe('Step 1 of 1: Lumber is on Buy now: skip this step');
    });

    it('says the gathering the walk queued is still to run in TIME LEFT', async () => {
        await openWith(0);
        const time = () => document.querySelector('[data-craft-time]').textContent;
        expect(time()).toMatch(/gather .*[ms]/);
        expect(time()).not.toContain('what is queued');
        press('▶ Walk gathering and crafts (3)');
        await queue(TREE, 17);

        expect(time()).toContain('what is queued');
        expect(time()).not.toContain('gather ');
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
            'Queued ✓ 4 Lumber, 1 Bench. More Lumber can be queued; Bench can be queued once you have Lumber.',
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

    // 2 benches from nothing: 16 logs, and a tree that always gives one is asked for 17
    it.each([
        ['as typed', 17, ['craft 8 Lumber', 'craft 2 Bench'], 'Queued ✓ about 17 Log, 8 Lumber, 2 Bench.'],
        [
            'with fewer, which is all that is counted on',
            8,
            ['craft 4 Lumber', 'craft 1 Bench'],
            'Queued ✓ about 8 Log, 4 Lumber, 1 Bench. Lumber can be queued once you have Log; Bench can be queued once you have Lumber; more Log can',
        ],
        ['with no count, which ends the walk', null, [], 'Queued ✓ Log with no count.'],
        ['not at all', 'skip', [], 'Nothing queued. Skipped: Log. Lumber waits for Log; Bench waits for Lumber.'],
    ])('gathers first, the gathering queued %s', async (_case, logs, crafts, end) => {
        game.logs = 0;
        await open();
        press('▶ Walk gathering and crafts (3)');
        expect(strip()).toContain('Step 1 of 3: gather at Tree, count 17 (about 17 Log)');

        if (logs === 'skip') press('Skip');
        else await queue('/actions/woodcutting/tree', logs);
        for (const [index, label] of crafts.entries()) {
            press('Next');
            expect(strip()).toContain(label);
            const count = Number(label.split(' ')[1]);
            await queue(index ? '/actions/crafting/bench' : '/actions/crafting/lumber', count);
        }

        expect(craftingPlanWalk.active).toBe(false);
        expect(strip()).toContain(end);
    });

    /** What is typed into the box of the action the walk just opened */
    async function box() {
        document.querySelector('[class*="SkillActionDetail_skillActionDetail"]')?.remove();
        document.body.insertAdjacentHTML(
            'beforeend',
            '<div class="SkillActionDetail_skillActionDetail__a"><input value="1" /></div>'
        );
        await vi.advanceTimersByTimeAsync(2000);
        return document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input').value;
    }
    const TREE = '/actions/woodcutting/tree';
    const LUMBER = '/actions/crafting/lumber';

    /** 2 benches from 8 logs: gather 9, then 8 lumber, then the benches */
    async function walkFromEight() {
        game.logs = 8;
        await open();
        press('▶ Walk gathering and crafts (3)');
    }

    it('shows a queued gathering step as queued, types no count and offers every craft once', async () => {
        await walkFromEight();
        expect(await box()).toBe('9');
        await queue(TREE, 9);
        press('Next');
        expect(strip()).toContain('Step 2 of 3: craft 8 Lumber');

        press('‹');

        expect(strip()).toBe('Step 1 of 3: Queued ✓ gather at Tree, count 9 (about 9 Log)');
        expect(await box()).toBe('1');
        press('›');
        await queue(LUMBER, 8);
        press('Next');
        expect(strip()).toContain('Step 3 of 3: craft 2 Bench');
    });

    it('types a skipped gathering count again, and offers the crafts it feeds once it is queued', async () => {
        await walkFromEight();
        press('Skip');
        expect(strip()).toContain('craft 4 Lumber');

        press('‹');

        expect(await box()).toBe('9');
        await queue(TREE, 9);
        press('Next');
        expect(strip()).toContain('craft 8 Lumber');
        await queue(LUMBER, 8);
        press('Next');
        expect(strip()).toContain('craft 2 Bench');
    });

    it('counts no craft on a gathering step left open, and returns to it', async () => {
        game.logs = 0;
        await open();
        press('▶ Walk gathering and crafts (3)');

        press('›');

        expect(strip()).toContain('craft Lumber: nothing more of it can be queued now');
        expect(await box()).toBe('1');
        press('Skip');
        expect(strip()).toContain('gather at Tree, count 17');
        expect(await box()).toBe('17');
    });

    it('works the shown step out again when the reply for the one left behind arrives late', async () => {
        await open();
        press('▶ Walk what can start (2)');
        press('›');
        expect(strip()).toContain('craft Bench: nothing more of it can be queued now');
        expect(await box()).toBe('1');

        await queue(LUMBER, 8);
        await vi.advanceTimersByTimeAsync(2000);

        expect(strip()).toContain('Step 2 of 2: craft 2 Bench');
        expect(document.querySelector('[class*="SkillActionDetail_skillActionDetail"] input').value).toBe('2');
    });

    it('counts an open gathering step again after crafts were queued', async () => {
        await walkFromEight();
        press('›');
        expect(strip()).toContain('craft 4 Lumber');
        await queue(LUMBER, 4);
        // 4 more logs came in: 4 are still short instead of 8
        game.logs = 12;

        press('‹');

        expect(strip()).toContain('gather at Tree, count 5 (about 5 Log)');
        expect(await box()).toBe('5');
    });

    it('keeps a craft that uses up an item it does not hold waiting, gathering or not', () => {
        game.logs = 0;
        const steps = walkSteps([{ type: 'item', itemHrid: item('vise'), count: 1, mode: 'have' }]);

        expect(steps.map((step) => step.actionHrid.split('/').pop())).toEqual(['tree', 'lumber', 'bench']);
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

    it('offers no gathering step for what is already gathered with no count', async () => {
        game.logs = 0;
        game.actions = [{ id: 99, ordinal: -1, actionHrid: '/actions/woodcutting/tree', hasMaxCount: false }];

        await open();

        expect(button('Nothing can start yet').previousSibling.textContent).toContain('Tree never ends');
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

describe('keeping stock from outside', () => {
    const lumber = item('lumber');
    const saved = () => Object.values(game.stored.get('craftPlannerTargets_c1')?.targets || {});
    const fields = () => saved().map(({ itemHrid, mode, count }) => [itemHrid, mode, count]);
    const existing = (mode, count, extra = {}) => ({
        id: 'old',
        type: 'item',
        itemHrid: lumber,
        count,
        mode,
        start: 3,
        addedAt: 1,
        ...extra,
    });
    const ok = { added: false, raised: false, covers: true, paused: false };

    // 3 lumber held, 5 short: "have 8"
    it.each([
        ['nothing saved', null, { ...ok, added: true }, [[lumber, 'have', 8]]],
        ['a "have" for as many', existing('have', 8), ok, [[lumber, 'have', 8]]],
        ['a "have" for fewer', existing('have', 4), { ...ok, raised: true }, [[lumber, 'have', 8]]],
        [
            'a paused "have"',
            existing('have', 4, { pause: { on: true, at: 2 } }),
            { ...ok, covers: false, paused: true },
            [[lumber, 'have', 4]],
        ],
        ['an open "more"', existing('more', 6), ok, [[lumber, 'more', 6]]],
        [
            'a finished "more"',
            existing('more', 1, { doneAt: 2, reached: 4 }),
            { ...ok, added: true },
            [
                [lumber, 'more', 1],
                [lumber, 'have', 8],
            ],
        ],
    ])('%s', async (_name, before, answer, after) => {
        const next = mergeCraftTargets(null, null);
        if (before) addTarget(before)(next);
        game.stored.set('craftPlannerTargets_c1', next);
        game.lumber = 3;
        craftPlanner.initialize();

        const first = await hook.planStock(lumber, 5);
        const second = await hook.planStock(lumber, 5);

        expect(first).toEqual(answer);
        expect(second).toEqual({ ...answer, added: false, raised: false });
        expect(fields()).toEqual(after);
    });

    it.each([
        ['a higher need raises it', 9, null, { raised: true }, 12],
        ['a lower need leaves it', 2, null, { raised: false }, 8],
        ['one another tab raised higher is left', 9, { count: 20 }, { raised: false }, 20],
        ['one another tab lowered is raised', 5, { count: 4 }, { raised: true }, 8],
        // 3 held over a start of 0: "6 more" still asks for 3
        ['an open "more" short of it is not enough', 5, { mode: 'more', count: 6, start: 0 }, { covers: false }, 6],
    ])('on a later press %s', async (_name, short, elsewhere, answer, count) => {
        game.stored.clear();
        game.lumber = 3;
        craftPlanner.initialize();
        await hook.planStock(lumber, 5);
        const [{ id, pos }] = saved();
        // Written by another tab: this one still holds the 8
        if (elsewhere) {
            const next = structuredClone(game.stored.get('craftPlannerTargets_c1'));
            Object.assign(next.targets[id], elsewhere);
            game.stored.set('craftPlannerTargets_c1', next);
        }

        expect(await hook.planStock(lumber, short)).toEqual({ ...ok, ...answer });
        expect(saved()).toEqual([expect.objectContaining({ id, pos, mode: elsewhere?.mode || 'have', count })]);
    });

    it("shows a caller's line as text until the window is closed or the character changes", async () => {
        const shown = () => document.body.textContent.includes('<b>2 left out</b>');
        craftPlanner.initialize();
        hook.open('<b>2 left out</b>');
        await settle();
        expect(shown()).toBe(true);

        craftPlanner.panel.hide();
        craftPlanner.panel.show();
        expect(shown()).toBe(false);

        hook.open('<b>2 left out</b>');
        game.character = 'c2';
        hook.open();
        expect(shown()).toBe(false);
    });

    it('saves nothing for an item nothing makes, and nothing for a character that left', async () => {
        game.stored.clear();
        craftPlanner.initialize();
        expect(await hook.planStock(item('gem'), 5)).toEqual({ unmade: true });

        const saving = hook.planStock(lumber, 5);
        game.character = 'c2';

        expect(await saving).toBeNull();
        expect(game.stored.size).toBe(0);
    });
});
