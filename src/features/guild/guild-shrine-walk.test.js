/**
 * @vitest-environment happy-dom
 *
 * The shrine plan walker: the step list it builds from the planner's plan, and one press of "Next step" against a
 * stand-in of the game's guild exchange window (its React tree shaped the way the game's renderExchangeModal is:
 * the guild panel component holding exchangeItemSelected / exchangeItemsInputChanged / confirmExchangeClicked, an
 * input whose onChange is the second and a game Button whose onClick is the third).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    inventory: [],
    charId: 'char1',
    listeners: {},
    clientData: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => game.inventory,
        getCurrentCharacterId: () => game.charId,
        getInitClientData: () => game.clientData,
        on: (event, handler) => {
            (game.listeners[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            game.listeners[event] = (game.listeners[event] || []).filter((fn) => fn !== handler);
        },
    },
}));
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ items, options }),
    clearShoppingList: () => {},
}));

const {
    buildWalkSteps,
    contextBlock,
    heldAtLevelZero,
    ShrineWalker,
    findExchangeControls,
    exchangeStackFor,
    describeStep,
    MAX_EXCHANGE_BATCHES,
} = await import('./guild-shrine-walk.js');

const BLUE = '/items/blue_guild_credit';
const PURPLE = '/items/purple_guild_credit';
const GOLD = '/items/gold_guild_credit';
const TOKEN = '/items/guild_token';
const CHEESE = '/items/cheese';
const MILK = '/items/milk';

const ITEMS = {
    [BLUE]: { name: 'Blue Guild Credit' },
    [PURPLE]: { name: 'Purple Guild Credit' },
    [GOLD]: { name: 'Gold Guild Credit' },
    [CHEESE]: { name: 'Cheese' },
    [MILK]: { name: 'Milk' },
    [TOKEN]: { name: 'Guild Token', guildCreditConversions: [{ creditItemHrid: BLUE, itemCount: 1, creditCount: 10 }] },
};

// One item (Cheese) is the cheapest route to two credits; Milk has no ask
const TOP = {
    [BLUE]: [{ hrid: CHEESE, name: 'Cheese', itemCount: 10, creditCount: 1, askPrice: 5 }],
    [PURPLE]: [{ hrid: CHEESE, name: 'Cheese', itemCount: 20, creditCount: 1, askPrice: 5 }],
    [GOLD]: [{ hrid: MILK, name: 'Milk', itemCount: 5, creditCount: 1, askPrice: null, bidPrice: 3 }],
};

function stack(itemHrid, count, enhancementLevel = 0) {
    return { itemHrid, count, enhancementLevel, itemLocationHrid: '/item_locations/inventory' };
}

/** A plan in the shapes creditShortfallMaterials / creditConversionPlan / tokenConversionPlan return */
function plan(overrides = {}) {
    return {
        missingMats: [{ itemHrid: CHEESE, name: 'Cheese', count: 150 }],
        steps: [
            {
                creditItemHrid: BLUE,
                creditName: 'Blue Guild Credit',
                itemHrid: CHEESE,
                itemName: 'Cheese',
                itemCount: 200,
                creditCount: 20,
                owed: 20,
            },
            {
                creditItemHrid: PURPLE,
                creditName: 'Purple Guild Credit',
                itemHrid: CHEESE,
                itemName: 'Cheese',
                itemCount: 100,
                creditCount: 5,
                owed: 5,
            },
        ],
        tokenSteps: [],
        topConversions: TOP,
        shoppingOwed: { [BLUE]: 20, [PURPLE]: 5 },
        levelTokens: 0,
        tokenHrid: TOKEN,
        itemDetailMap: ITEMS,
        ...overrides,
    };
}

describe('buildWalkSteps', () => {
    test('buys come first, then exchanges, and a stack shared by two exchanges is not counted twice', () => {
        // 250 Cheese held (+0), plus a +3 stack that must not count
        const steps = buildWalkSteps(plan(), [stack(CHEESE, 250), stack(CHEESE, 1000, 3)]);
        expect(steps.map((s) => s.id)).toEqual([
            `buy:${CHEESE}`,
            `exchange:${BLUE}:${CHEESE}`,
            `exchange:${PURPLE}:${CHEESE}`,
        ]);
        const [buy, blue, purple] = steps;
        // 50 left after Blue's 200: two whole Purple exchanges of 20, and the three still owed bought (60 Cheese,
        // less the 10 left over)
        expect(buy).toMatchObject({ count: 50, blocked: null });
        expect(blue).toMatchObject({ batches: 20, pressBatches: 20, blocked: null });
        expect(purple).toMatchObject({ batches: 5, pressBatches: 2, blocked: null });
    });

    test('a material already partly held: the exchange presses what is held, the rest waits on the buy', () => {
        const steps = buildWalkSteps(plan(), [stack(CHEESE, 150)]);
        const blue = steps.find((s) => s.creditHrid === BLUE);
        const purple = steps.find((s) => s.creditHrid === PURPLE);
        expect(blue).toMatchObject({ pressBatches: 15, blocked: null });
        expect(purple.pressBatches).toBe(0);
        expect(purple.blocked.code).toBe('short');
        expect(purple.blocked.text).toContain('buy them first');
    });

    test('an unpriced material is blocked, and an owed credit nothing converts into is listed as unpriced', () => {
        const steps = buildWalkSteps(
            plan({
                missingMats: [{ itemHrid: MILK, name: 'Milk', count: 50 }],
                steps: [],
                shoppingOwed: { [GOLD]: 10, '/items/red_guild_credit': 3 },
                itemDetailMap: { ...ITEMS, '/items/red_guild_credit': { name: 'Red Guild Credit' } },
            }),
            []
        );
        expect(steps[0]).toMatchObject({ kind: 'buy', itemHrid: MILK });
        expect(steps[0].blocked.code).toBe('unpriced');
        const red = steps.find((s) => s.kind === 'unpriced');
        expect(red).toMatchObject({ creditHrid: '/items/red_guild_credit', owed: 3 });
        expect(red.blocked.text).toContain('Red');
    });

    test('token exchanges spend only the tokens the levels do not need', () => {
        const tokenSteps = [
            { creditItemHrid: BLUE, creditName: 'Blue Guild Credit', tokens: 3, credits: 30, owed: 25 },
        ];
        const spare = buildWalkSteps(plan({ shoppingOwed: {}, tokenSteps, levelTokens: 80 }), [stack(TOKEN, 82)]);
        expect(spare[0]).toMatchObject({ kind: 'exchange', viaTokens: true, batches: 3, pressBatches: 2 });

        const none = buildWalkSteps(plan({ shoppingOwed: {}, tokenSteps, levelTokens: 100 }), [stack(TOKEN, 100)]);
        expect(none[0].pressBatches).toBe(0);
        expect(none[0].blocked.code).toBe('short');
    });

    test('only enhanced copies held: the exchange says to give those by hand', () => {
        const steps = buildWalkSteps(plan({ missingMats: [] }), [stack(CHEESE, 1000, 3)]);
        const blue = steps.find((s) => s.creditHrid === BLUE);
        expect(blue.pressBatches).toBe(0);
        expect(blue.blocked.text).toContain('1,000 enhanced ones are held: exchange those by hand');
    });

    test('a token-path color with no exchange to make is listed, not dropped', () => {
        const steps = buildWalkSteps(
            plan({ missingMats: [], steps: [], shoppingOwed: {}, tokenSteps: [], tokenOwed: { [GOLD]: 4 } }),
            []
        );
        expect(steps).toHaveLength(1);
        expect(steps[0]).toMatchObject({ kind: 'unpriced', creditHrid: GOLD, owed: 4 });
        expect(steps[0].blocked.code).toBe('norate');
    });

    test('held stock of another source goes before buying the cheapest one', () => {
        const FORAGING = '/items/foraging_essence';
        const ALCHEMY = '/items/alchemy_essence';
        const conversions = {
            [BLUE]: [
                { hrid: ALCHEMY, name: 'Alchemy Essence', itemCount: 10, creditCount: 1, askPrice: 1, askGPC: 10 },
                {
                    hrid: FORAGING,
                    name: 'Foraging Essence',
                    itemCount: 10,
                    creditCount: 1,
                    askPrice: 1.1,
                    askGPC: 11,
                    bidGPC: 9,
                },
            ],
        };
        const steps = buildWalkSteps(plan({ conversions, shoppingOwed: { [BLUE]: 30 } }), [stack(FORAGING, 200)]);
        // 20 Blue from the 200 Foraging held; only the other 10 are bought, as Alchemy
        expect(steps.map((s) => s.id)).toEqual([
            `buy:${ALCHEMY}`,
            `exchange:${BLUE}:${ALCHEMY}`,
            `exchange:${BLUE}:${FORAGING}`,
        ]);
        expect(steps[0].count).toBe(100);
        expect(steps[2]).toMatchObject({ pressBatches: 20, heldSource: true, blocked: null });
        expect(describeStep(steps[2])).toBe('exchange 200 Foraging Essence (from held stock) → 20 Blue');

        // Worth more sold than the plan's source costs: kept, and bought instead
        conversions[BLUE][1].bidGPC = 12;
        const kept = buildWalkSteps(plan({ conversions, shoppingOwed: { [BLUE]: 30 } }), [stack(FORAGING, 200)]);
        expect(kept.map((s) => s.id)).toEqual([`buy:${ALCHEMY}`, `exchange:${BLUE}:${ALCHEMY}`]);
        expect(kept[0].count).toBe(300);
    });

    test('a step bigger than one press allows is capped, and says how many presses', () => {
        const conversions = { [BLUE]: [{ hrid: CHEESE, name: 'Cheese', itemCount: 10, creditCount: 1, askPrice: 5 }] };
        const [step] = buildWalkSteps(plan({ conversions, shoppingOwed: { [BLUE]: 3_408_000 } }), [
            stack(CHEESE, 34_080_000),
        ]);
        expect(step).toMatchObject({ batches: 3_408_000, pressBatches: MAX_EXCHANGE_BATCHES });
        expect(describeStep(step)).toContain('exchange 10,000,000 Cheese → 1,000,000 Blue (3,408,000 owed');
        expect(describeStep(step)).toContain('4 presses');
    });

    test('nothing missing and nothing to convert is an empty walk', () => {
        expect(buildWalkSteps(plan({ missingMats: [], steps: [], shoppingOwed: {} }), [])).toEqual([]);
        expect(buildWalkSteps(null, [])).toEqual([]);
    });

    test('held counts leave enhanced copies and other locations out', () => {
        const inv = [stack(CHEESE, 5), stack(CHEESE, 7, 2), { itemHrid: CHEESE, count: 9, itemLocationHrid: '/x' }];
        expect(heldAtLevelZero(inv, CHEESE)).toBe(5);
    });
});

describe('contextBlock', () => {
    const step = { kind: 'exchange', creditHrid: BLUE, creditName: 'Blue Guild Credit' };
    test('says which window to open', () => {
        expect(contextBlock(step, { open: false }, ITEMS).text).toContain('open Guild → Shop for the Blue exchange');
        expect(contextBlock(step, { open: true, creditHrid: PURPLE }, ITEMS).text).toBe(
            'open the Blue exchange; this one is Purple'
        );
        expect(contextBlock(step, { open: true, creditHrid: BLUE }, ITEMS)).toBeNull();
        expect(contextBlock({ kind: 'buy' }, { open: false }, ITEMS)).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The game's exchange window, as far as the walker reaches into it

function link(parent, children) {
    parent.child = children[0] || null;
    children.forEach((c, i) => {
        c.return = parent;
        c.sibling = children[i + 1] || null;
    });
    return parent;
}
const fiber = (stateNode, memoizedProps = {}) => ({
    stateNode,
    memoizedProps,
    child: null,
    sibling: null,
    return: null,
});

/**
 * Build an exchange window for `creditHrid` holding the character's `characterItemMap`.
 * @returns {Object} The window: {modal, instance, button, input, confirms, onExchange}
 */
function openWindow(creditHrid, characterItemMap, { keepBody = false } = {}) {
    if (keepBody) {
        document.getElementById('root')?.remove();
        document.querySelector('[class*="GuildPanel_exchangeModalContent"]')?.remove();
    } else {
        document.body.innerHTML = '';
    }
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);

    const modal = document.createElement('div');
    modal.className = 'GuildPanel_exchangeModalContent__x';
    const header = document.createElement('div');
    header.className = 'GuildPanel_header__x';
    header.textContent = ITEMS[creditHrid].name;
    modal.appendChild(header);
    const input = document.createElement('input');
    modal.appendChild(input);
    const button = document.createElement('button');
    button.textContent = 'Exchange';
    modal.appendChild(button);
    document.body.appendChild(modal);

    const win = { modal, input, button, confirms: [], selects: [], onExchange: null, onSelect: null };
    const conversionOf = (itemHrid) => {
        if (itemHrid === TOKEN) return ITEMS[TOKEN].guildCreditConversions.find((c) => c.creditItemHrid === creditHrid);
        return TOP[creditHrid]?.find((o) => o.hrid === itemHrid) ? TOP[creditHrid][0] : null;
    };
    const instance = {
        props: { characterItemMap },
        state: {
            exchangeCreditTypeHrid: creditHrid,
            exchangeItemHash: null,
            exchangeBatchCount: 1,
            exchangeEditingField: null,
            exchangeDraft: '',
        },
        sync() {
            const item = characterItemMap.get(instance.state.exchangeItemHash);
            const conv = item ? conversionOf(item.itemHrid) : null;
            const max = conv ? Math.floor(item.count / conv.itemCount) : 0;
            let count = instance.state.exchangeBatchCount;
            if (instance.state.exchangeEditingField && conv) {
                count = Math.min(Math.max(Math.round(Number(instance.state.exchangeDraft) / conv.itemCount), 1), max);
            }
            button.disabled = !(count >= 1 && count <= max);
        },
    };
    instance.exchangeItemSelected = (hash) => {
        win.selects.push(hash);
        instance.state = { ...instance.state, exchangeItemHash: hash, exchangeBatchCount: 1, exchangeDraft: '' };
        instance.sync();
        win.onSelect?.();
    };
    instance.exchangeItemsInputChanged = (event) => {
        instance.state = { ...instance.state, exchangeEditingField: 'items', exchangeDraft: event.target.value };
        instance.sync();
    };
    instance.confirmExchangeClicked = () => {
        win.confirms.push({ hash: instance.state.exchangeItemHash, draft: instance.state.exchangeDraft });
        modal.remove();
        win.onExchange?.();
    };
    input.addEventListener('input', () => instance.exchangeItemsInputChanged({ target: input }));
    instance.sync();

    const handleClick = () => instance.confirmExchangeClicked();
    const tree = link(fiber(null), [
        link(fiber(instance), [
            link(fiber(modal), [
                link(fiber(null, { onChange: instance.exchangeItemsInputChanged }), [fiber(input)]),
                link(fiber(null, { onClick: instance.confirmExchangeClicked }), [
                    fiber(button, { onClick: handleClick }),
                ]),
            ]),
        ]),
    ]);
    root._reactRootContainer = { current: tree };
    win.instance = instance;
    return win;
}

/**
 * The Guild Shop tab with its credit tiles, and the exchange window of `openCredit` when one is open. A tile is the
 * game's guildTile div keyed by the credit's hrid, its onClick `creditTileClicked.bind(null, hrid)`; opening and
 * closing re-render the window the way the panel's setState does (synchronously, outside a React event).
 */
function openShop(characterItemMap, openCredit = null) {
    const shop = { clicks: [], closes: 0, win: null, el: null, instance: null };
    const render = (credit) => {
        document.querySelector('[class*="GuildPanel_shopTab"]')?.remove();
        let instanceFiber;
        if (credit) {
            shop.win = openWindow(credit, characterItemMap, { keepBody: true });
            shop.instance = shop.win.instance;
            instanceFiber = document.getElementById('root')._reactRootContainer.current.child;
        } else {
            document.getElementById('root')?.remove();
            document.querySelector('[class*="GuildPanel_exchangeModalContent"]')?.remove();
            const root = document.createElement('div');
            root.id = 'root';
            document.body.prepend(root);
            shop.win = null;
            shop.instance = { state: { exchangeCreditTypeHrid: null } };
            instanceFiber = fiber(shop.instance);
            root._reactRootContainer = { current: link(fiber(null), [instanceFiber]) };
        }
        shop.instance.creditTileClicked = (hrid) => render(hrid);
        shop.instance.closeExchangeModal = () => {
            shop.closes += 1;
            render(null);
        };
        const el = document.createElement('div');
        el.className = 'GuildPanel_shopTab__x';
        const grid = document.createElement('div');
        grid.className = 'GuildPanel_tileGrid__x';
        const header = document.createElement('div');
        header.className = 'GuildPanel_sectionHeader__x';
        const labelRow = document.createElement('div');
        labelRow.className = 'GuildPanel_sectionLabelRow__x';
        labelRow.textContent = 'Guild Credits';
        header.appendChild(labelRow);
        grid.appendChild(header);
        const tileFibers = [];
        for (const hrid of [BLUE, PURPLE, GOLD]) {
            const tile = document.createElement('div');
            tile.className = 'GuildPanel_guildTile__x';
            tile.textContent = ITEMS[hrid].name;
            grid.appendChild(tile);
            const onClick = () => {
                shop.clicks.push(hrid);
                shop.instance.creditTileClicked(hrid);
            };
            tileFibers.push({ ...fiber(tile, { onClick }), key: hrid });
        }
        el.appendChild(grid);
        document.body.appendChild(el);
        shop.el = el;
        const shopFiber = link(fiber(el), [link(fiber(grid), [fiber(header), ...tileFibers])]);
        // The shop tab sits beside the window under the panel component
        const children = [];
        for (let child = instanceFiber.child; child; child = child.sibling) children.push(child);
        link(instanceFiber, [...children, shopFiber]);
    };
    render(openCredit);
    return shop;
}

function itemMap(entries) {
    const map = new Map();
    for (const [hash, item] of entries) map.set(hash, { ...item, itemLocationHrid: '/item_locations/inventory' });
    return map;
}

function fire(event) {
    for (const handler of [...(game.listeners[event] || [])]) handler();
}

function host() {
    const el = document.createElement('div');
    document.body.appendChild(el);
    return el;
}

const nextButton = (el) => el.querySelector('.mwi-shrine-walk-next');
const statusOf = (el) => el.querySelector('.mwi-shrine-walk-status').textContent;

describe('ShrineWalker', () => {
    let walker;
    beforeEach(() => {
        game.inventory = [];
        game.charId = 'char1';
        game.listeners = {};
        game.clientData = { itemDetailMap: ITEMS };
        shopping.calls = [];
        document.body.innerHTML = '';
        walker = new ShrineWalker();
        walker.confirmTimeoutMs = 60;
    });
    afterEach(() => walker.reset());

    test('a buy step opens the marketplace on that one item, and is ticked once the inventory covers it', async () => {
        const el = host();
        game.inventory = [stack(CHEESE, 150)];
        walker.mount('popout', el, plan());
        expect(el.querySelector('[data-state="next"]').dataset.stepId).toBe(`buy:${CHEESE}`);

        await walker.pressNext('popout');
        expect(shopping.calls).toEqual([
            { items: [{ itemHrid: CHEESE, name: 'Cheese', count: 150 }], options: { heading: 'Shrine plan' } },
        ]);

        // Bought less than needed: the step stays, and says so
        game.inventory = [stack(CHEESE, 200)];
        walker.mount('popout', el, plan({ missingMats: [{ itemHrid: CHEESE, name: 'Cheese', count: 100 }] }));
        expect(el.querySelector(`[data-step-id="buy:${CHEESE}"]`).textContent).toContain('bought 50 so far');

        // The rest arrives: the buy is gone from the plan and ticked
        game.inventory = [stack(CHEESE, 300)];
        walker.mount('popout', el, plan({ missingMats: [] }));
        expect([...el.querySelectorAll('.mwi-shrine-walk-done')].map((r) => r.textContent)).toEqual([
            '✓ Bought 150 Cheese',
        ]);
    });

    test('an exchange: selects the +0 stack, fills the count and presses Exchange once', async () => {
        const map = itemMap([
            ['h-cheese-3', { itemHrid: CHEESE, count: 1000, enhancementLevel: 3 }],
            ['h-cheese-0', { itemHrid: CHEESE, count: 300, enhancementLevel: 0 }],
        ]);
        const win = openWindow(BLUE, map);
        game.inventory = [stack(CHEESE, 300), stack(CHEESE, 1000, 3)];
        win.onExchange = () => {
            game.inventory = [stack(CHEESE, 100), stack(CHEESE, 1000, 3), stack(BLUE, 20)];
        };
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(el.querySelector('[data-state="next"]').dataset.stepId).toBe(`exchange:${BLUE}:${CHEESE}`);

        nextButton(el).click();
        await vi.waitFor(() => expect(win.confirms.length).toBe(1));
        expect(win.selects).toEqual(['h-cheese-0']);
        expect(win.confirms[0]).toEqual({ hash: 'h-cheese-0', draft: '200' });
        expect(statusOf(el)).toContain('Exchange sent');
        expect(nextButton(el).disabled).toBe(true);

        fire('items_updated');
        expect(walker.pending).toBeNull();
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Exchanged 200 Cheese → 20 Blue');
        // Nothing chained: the window closed with the exchange, and Purple waits for the next press (the planner
        // redraws with the new holdings, which leaves only Purple owed)
        walker.mount('modal', el, plan({ missingMats: [], steps: [plan().steps[1]], shoppingOwed: { [PURPLE]: 5 } }));
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Exchanged 200 Cheese → 20 Blue');
        expect(win.confirms.length).toBe(1);
        expect(statusOf(el)).toContain('open Guild → Shop for the Purple exchange');
    });

    test('the done line says what went through, and a part-filled exchange says so', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        // The game took 100 of the 200 asked for
        win.onExchange = () => {
            game.inventory = [stack(CHEESE, 200), stack(BLUE, 10)];
        };
        const el = host();
        walker.mount('modal', el, plan({ shoppingOwed: { [BLUE]: 20 } }));
        expect(await walker.pressNext('modal')).toBe('sent');
        fire('items_updated');
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe(
            '✓ Exchanged 100 Cheese → 10 Blue (partly: 100 of 200; press Next step for the rest)'
        );
    });

    test('a plan change clears the last outcome line; a redraw of the same plan keeps it', async () => {
        const el = host();
        walker.mount('popout', el, plan({ shoppingOwed: { [BLUE]: 20 } }));
        await walker.pressNext('popout');
        expect(statusOf(el)).toContain('Opened the marketplace on Cheese');
        walker.mount('popout', el, plan({ shoppingOwed: { [BLUE]: 20 } }));
        expect(statusOf(el)).toContain('Opened the marketplace on Cheese');
        walker.mount('popout', el, plan({ shoppingOwed: { [BLUE]: 40 } }));
        expect(statusOf(el)).toBe('Next: buy 400 Cheese on the marketplace');
    });

    test('a part-filled buy the plan no longer lists keeps its shortfall line', async () => {
        const el = host();
        game.inventory = [];
        walker.mount('popout', el, plan({ shoppingOwed: { [BLUE]: 20 } }));
        await walker.pressNext('popout'); // buy 200 Cheese
        game.inventory = [stack(CHEESE, 80)];
        // Re-planned onto tokens: no buy step for Cheese any more
        walker.mount('popout', el, plan({ shoppingOwed: {} }));
        const note = el.querySelector(`[data-step-id="bought:${CHEESE}"]`);
        expect(note.textContent).toContain('Cheese: bought 80 of 200 so far, 120 still short');
        expect(el.querySelectorAll('.mwi-shrine-walk-done')).toHaveLength(0);
    });

    test('an exchange the game never answers times out with a message and nothing more is pressed', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(await walker.pressNext('modal')).toBe('sent');
        await vi.waitFor(() => expect(walker.pending).toBeNull());
        expect(statusOf(el)).toContain('may have refused');
        expect(win.confirms.length).toBe(1);
        expect(game.listeners.items_updated || []).toEqual([]);
    });

    test('the window closing before the press: nothing is exchanged', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        win.onSelect = () => win.modal.remove();
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(await walker.pressNext('modal')).toBe('failed');
        expect(win.confirms).toEqual([]);
        expect(statusOf(el)).toContain('closed before the press');
    });

    test('a character switch mid-press stands the press down', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        win.onSelect = () => {
            game.charId = 'char2';
        };
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(await walker.pressNext('modal')).toBe('aborted');
        expect(win.confirms).toEqual([]);
        expect(walker.pending).toBeNull();
    });

    test('the setting turned off mid-press stands the press down', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        let allowed = true;
        const guarded = new ShrineWalker({ isAllowed: () => allowed });
        win.onSelect = () => {
            allowed = false;
        };
        guarded.mount('modal', host(), plan({ missingMats: [] }));
        expect(await guarded.pressNext('modal')).toBe('aborted');
        expect(win.confirms).toEqual([]);
        expect(guarded.pending).toBeNull();
        guarded.reset();
    });

    test('with the setting off a press does nothing', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        const guarded = new ShrineWalker({ isAllowed: () => false });
        guarded.mount('modal', host(), plan({ missingMats: [] }));
        expect(await guarded.pressNext('modal')).toBe('aborted');
        expect(win.selects).toEqual([]);
        expect(win.confirms).toEqual([]);
        guarded.reset();
    });

    test('a character switch clears the done lines and any pending exchange', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        await walker.pressNext('modal');
        expect(walker.pending).not.toBeNull();
        expect(win.confirms.length).toBe(1);
        game.charId = 'char2';
        walker.mount('popout', host(), plan({ missingMats: [] }));
        expect(walker.pending).toBeNull();
        expect(walker.log).toEqual([]);
        expect(game.listeners.items_updated || []).toEqual([]);
    });

    test('another color open, or no window at all: the exchange step says which to open and nothing presses', async () => {
        const el = host();
        game.inventory = [stack(CHEESE, 300)];
        const onlyBlue = plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } });
        walker.mount('popout', el, onlyBlue);
        expect(nextButton(el).disabled).toBe(true);
        expect(statusOf(el)).toBe('Blocked: exchange 200 Cheese → 20 Blue (open Guild → Shop for the Blue exchange)');

        const win = openWindow(PURPLE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        document.body.appendChild(el);
        walker.rerender();
        expect(statusOf(el)).toContain('open the Blue exchange; this one is Purple');
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(win.confirms).toEqual([]);
    });

    test('with the Guild Shop on screen, a press opens the needed color and stops there', async () => {
        const map = itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]);
        const shop = openShop(map);
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        const onlyBlue = plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } });
        walker.mount('popout', el, onlyBlue);
        expect(nextButton(el).disabled).toBe(false);
        expect(statusOf(el)).toBe('Next: open the Blue exchange, then exchange 200 Cheese → 20 Blue');

        expect(await walker.pressNext('popout')).toBe('opened');
        expect(shop.clicks).toEqual([BLUE]);
        expect(shop.instance.state.exchangeCreditTypeHrid).toBe(BLUE);
        expect(shop.win.selects).toEqual([]);
        expect(shop.win.confirms).toEqual([]);
        expect(statusOf(el)).toBe('Opened the Blue exchange: press Next step to exchange.');

        // The next press exchanges, as with a window the player opened
        expect(await walker.pressNext('popout')).toBe('sent');
        expect(shop.win.confirms).toEqual([{ hash: 'h0', draft: '200' }]);
        expect(shop.clicks).toEqual([BLUE]);
    });

    test('another color open with the shop on screen: one press closes it, the next opens the right one', async () => {
        const map = itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]);
        const shop = openShop(map, PURPLE);
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        const onlyBlue = plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } });
        walker.mount('popout', el, onlyBlue);
        expect(statusOf(el)).toContain('Next: close the open exchange window, then exchange 200 Cheese');

        const purple = shop.win;
        expect(await walker.pressNext('popout')).toBe('closed');
        expect(shop.closes).toBe(1);
        expect(shop.clicks).toEqual([]);
        expect(purple.confirms).toEqual([]);
        expect(statusOf(el)).toBe('Closed the Purple exchange: press Next step to open the Blue one.');

        expect(await walker.pressNext('popout')).toBe('opened');
        expect(shop.clicks).toEqual([BLUE]);
        expect(shop.win.confirms).toEqual([]);
    });

    test('a tile that does not open its window is reported, and nothing else is pressed', async () => {
        const shop = openShop(itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        shop.instance.creditTileClicked = () => {};
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        walker.mount('popout', el, plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } }));
        const pressed = walker.pressNext('popout');
        await vi.waitFor(() => expect(shop.clicks).toEqual([BLUE]), { timeout: 3000 });
        expect(await pressed).toBe('failed');
        expect(statusOf(el)).toContain('The Blue exchange did not open');
    });

    test('controls the walker cannot find are reported, not guessed at', async () => {
        const win = openWindow(BLUE, itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]));
        document.getElementById('root')._reactRootContainer = null;
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(await walker.pressNext('modal')).toBe('failed');
        expect(statusOf(el)).toContain("Could not find the game's exchange controls");
        expect(win.confirms).toEqual([]);
    });

    test('a buy step that leaves the plan with nothing bought is dropped, not ticked', async () => {
        const el = host();
        game.inventory = [stack(CHEESE, 150)];
        walker.mount('popout', el, plan());
        await walker.pressNext('popout');
        walker.mount('popout', el, plan({ shoppingOwed: {} }));
        expect(el.querySelectorAll('.mwi-shrine-walk-done')).toHaveLength(0);
        expect(walker.pendingBuy).toBeNull();
    });

    test('nothing to buy or convert but the levels short of tokens: not covered', () => {
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [], steps: [], shoppingOwed: {}, levelTokensShort: 300 }));
        expect(statusOf(el)).toContain('need 300 more guild tokens');
    });

    test('everything covered: nothing to press, and the status says the plan is covered', () => {
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [], steps: [], shoppingOwed: {} }));
        expect(nextButton(el).disabled).toBe(true);
        expect(statusOf(el)).toContain('the plan is covered');
    });

    test('findExchangeControls and exchangeStackFor read the window by handler identity', () => {
        const win = openWindow(BLUE, itemMap([['hx', { itemHrid: CHEESE, count: 3, hash: 'real-hash' }]]));
        const controls = findExchangeControls();
        expect(controls.instance).toBe(win.instance);
        expect(controls.button).toBe(win.button);
        expect(controls.giveInput).toBe(win.input);
        expect(exchangeStackFor(win.instance, CHEESE)).toEqual({ hash: 'real-hash', count: 3 });
        expect(exchangeStackFor(win.instance, MILK)).toBeNull();
    });
});
