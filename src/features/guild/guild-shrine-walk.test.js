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
    characterData: undefined,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => game.inventory,
        getCurrentCharacterId: () => game.charId,
        getCurrentCharacterGameMode: () => game.gameMode,
        getInitClientData: () => game.clientData,
        get characterData() {
            return game.characterData;
        },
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
    BUY_ARM_MS,
    BUY_OPEN_DELAY_MS,
    BUY_FORM_WAIT_MS,
    BUY_RESULT_WINDOW_MS,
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

/** A held Enter clicks again on every repeat unless the keydown is prevented. @returns {boolean} */
const heldEnterStopped = (el) =>
    !el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));

describe('buildWalkSteps', () => {
    test.each([
        ['standard', [`buy:${CHEESE}`, `exchange:${BLUE}:${CHEESE}`, `exchange:${PURPLE}:${CHEESE}`]],
        ['ironcow', [`get:${BLUE}`, `get:${PURPLE}`, `exchange:${BLUE}:${CHEESE}`]],
    ])('%s character: materials are bought or only named as credits to get', (mode, ids) => {
        game.gameMode = mode;
        const steps = buildWalkSteps(plan(), [stack(CHEESE, 150)]);
        game.gameMode = undefined;
        expect(steps.map((s) => s.id)).toEqual(ids);
    });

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

    test('an Iron Cow character: the press goes to the held exchange and opens no marketplace', async () => {
        game.gameMode = 'ironcow';
        const win = openWindow(BLUE, itemMap([['h-cheese-0', { itemHrid: CHEESE, count: 150, enhancementLevel: 0 }]]));
        game.inventory = [stack(CHEESE, 150)];
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [], steps: [] }));
        nextButton(el).click();
        await vi.waitFor(() => expect(win.confirms.length).toBe(1));
        expect(shopping.calls).toEqual([]);
        expect(el.textContent).not.toMatch(/buy|marketplace/i);
        game.gameMode = undefined;
    });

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

    test('a held Enter on Next step exchanges nothing', async () => {
        const win = openWindow(BLUE, itemMap([['h-cheese-0', { itemHrid: CHEESE, count: 300, enhancementLevel: 0 }]]));
        game.inventory = [stack(CHEESE, 300)];
        const el = host();
        walker.mount('modal', el, plan({ missingMats: [] }));
        expect(heldEnterStopped(nextButton(el))).toBe(true);
        nextButton(el).click();
        await vi.waitFor(() => expect(win.confirms.length).toBe(1));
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
        expect(statusOf(el)).toContain('Next: open the Guild Shop, then exchange');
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

    test('no window at all offers the Guild Shop; another color with no way to close it says which to open', async () => {
        const el = host();
        game.inventory = [stack(CHEESE, 300)];
        const onlyBlue = plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } });
        walker.mount('popout', el, onlyBlue);
        expect(nextButton(el).disabled).toBe(false);
        expect(statusOf(el)).toBe('Next: open the Guild Shop, then exchange 200 Cheese → 20 Blue');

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

// ---------------------------------------------------------------------------------------------------------------
// The buy press: the game's marketplace buy form (Buy Now or New Buy Listing), opened through the market bundle's
// shortcuts and confirmed through its own button's React handler

describe('ShrineWalker buy press', () => {
    let walker;
    let market;
    let form;

    /** The game's buy form for `itemSlug`, its confirm button a React host whose onClick is the game's handler */
    function buyForm(kind, itemSlug, quantity) {
        document.querySelector('[class*="Modal_modalContainer"]')?.remove();
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__x';
        modal.innerHTML =
            `<div class="MarketplacePanel_header__x">${kind === 'order' ? 'New Buy Listing' : 'Buy Now'}</div>` +
            `<svg><use href="/sprites/items.svg#${itemSlug}"></use></svg>` +
            `<div class="MarketplacePanel_quantityInputs__x"><input value="${quantity}"></div>` +
            `<button class="Button_button__x Button_success__x">${kind === 'order' ? 'Post Buy Listing' : 'Buy Now'}</button>`;
        document.body.appendChild(modal);
        const button = modal.querySelector('button');
        const state = { presses: 0, modal, button, kind };
        const root = document.getElementById('root');
        root._reactRootContainer = {
            current: link(fiber(null), [
                fiber(button, {
                    onClick: () => {
                        state.presses += 1;
                        form.onConfirm?.(state);
                    },
                }),
            ]),
        };
        return state;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        game.inventory = [stack(CHEESE, 150)];
        game.charId = 'char1';
        game.listeners = {};
        game.clientData = { itemDetailMap: ITEMS };
        shopping.calls = [];
        document.body.innerHTML = '<div id="root"></div>';
        form = { current: null, onConfirm: null, quantity: null, notices: [], listings: [] };
        market = {
            allowed: true,
            available: () => market.allowed,
            pressAllowed: () => market.allowed,
            navigations: [],
            navigate: (itemHrid) => market.navigations.push(itemHrid),
            autofill: { setQuantity: (n) => (form.quantity = n) },
            prices: () => ({ ask: 100, bid: 99 }),
            settingValue: (key, fallback) => fallback,
            fillSeconds: () => 60,
            listings: () => form.listings,
            onNotice: (handler) => {
                form.notices.push(handler);
                return () => (form.notices = form.notices.filter((fn) => fn !== handler));
            },
            refusalKeys: ['errorNotification.orderNotFulfilled'],
            shortcuts: () => ({
                clickInstantActionButton: async () => {
                    form.current = buyForm('instant', 'cheese', form.quantity);
                },
                clickListingButton: async () => {
                    form.current = buyForm('order', 'cheese', form.quantity);
                },
            }),
        };
        walker = new ShrineWalker({ market, onBuyOpen: (slot) => (market.opened = slot) });
    });
    afterEach(() => {
        walker.reset();
        vi.useRealTimers();
    });

    /** Press Next step, letting its next-task hop run under the fake clock */
    async function press(slot = 'popout') {
        const pressed = walker.pressNext(slot);
        await vi.advanceTimersByTimeAsync(1);
        return pressed;
    }

    /** Press Next step and let the form open and arm */
    async function openForm(el, slot = 'popout') {
        walker.mount(slot, el, plan());
        expect(await walker.pressNext(slot)).toBe('buy');
        await vi.advanceTimersByTimeAsync(BUY_OPEN_DELAY_MS + 250);
    }

    test('a press the price check holds presses nothing and can be pressed again', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        const hold = (event) => event.preventDefault();
        window.addEventListener('toolasha:before-walk-post', hold, true);
        await press();
        expect(form.current.presses).toBe(0);

        window.removeEventListener('toolasha:before-walk-post', hold, true);
        expect(await press()).toBe('sent');
        expect(form.current.presses).toBe(1);
    });

    test('never presses the confirm by a click: with no handler of its own it says to press by hand', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        document.getElementById('root')._reactRootContainer = null;
        expect(await press()).toBe('failed');
        expect(walker.buyStep.phase).toBe('ready');
    });

    test('press one opens the Buy Now form with the count; press two confirms it once; the ✓ line is what arrived', async () => {
        const el = host();
        await openForm(el);
        expect(market.navigations).toEqual([CHEESE]);
        expect(form.quantity).toBe(150);
        expect(shopping.calls).toEqual([]);
        expect(nextButton(el).textContent).toBe('Buy Cheese ×150');
        // Inside the arm delay the button is still off, and a press does nothing
        expect(nextButton(el).disabled).toBe(true);
        expect(await walker.pressNext('popout')).toBe('busy');
        expect(form.current.presses).toBe(0);

        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        expect(nextButton(el).disabled).toBe(false);
        form.onConfirm = () => {
            // The game bought 140 of the 150 (the rest was not for sale at the price)
            game.inventory = [stack(CHEESE, 290)];
        };
        expect(await press()).toBe('sent');
        expect(form.current.presses).toBe(1);
        // A second press after the confirm presses nothing
        expect(await walker.pressNext('popout')).toBe('busy');
        await vi.advanceTimersByTimeAsync(250);
        expect(form.current.presses).toBe(1);
        expect(walker.buyStep).toBeNull();
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Bought 140 Cheese');
    });

    test('the form says another quantity: refused with the reason, nothing pressed', async () => {
        const el = host();
        await openForm(el);
        form.current.modal.querySelector('input').value = '15';
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(form.current.presses).toBe(0);
        expect(statusOf(el)).toContain('the form says 15, not 150');
    });

    test('a form for another item, or a disabled confirm: refused', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        form.current.button.disabled = true;
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(statusOf(el)).toContain("the game's confirm is disabled");
        form.current.button.disabled = false;
        form.current.modal.querySelector('use').setAttribute('href', '#milk');
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(statusOf(el)).toContain('the modal is buying milk, not Cheese');
        expect(form.current.presses).toBe(0);
    });

    test('the setting turned off, or another character, between the two presses: nothing pressed', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        market.allowed = false;
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(statusOf(el)).toContain('setting is off');
        market.allowed = true;
        game.charId = 'char2';
        expect(await walker.pressNext('popout')).toBe('aborted');
        expect(form.current.presses).toBe(0);
        expect(walker.buyStep).toBeNull();
    });

    test('the form closed without buying ends the step and says so', async () => {
        const el = host();
        await openForm(el);
        form.current.modal.remove();
        await vi.advanceTimersByTimeAsync(250);
        expect(walker.buyStep).toBeNull();
        expect(statusOf(el)).toBe('The Cheese form was closed without buying.');
        expect(nextButton(el).textContent).toBe('Next step');
    });

    test('a form that never opens times out with a message', async () => {
        const el = host();
        market.shortcuts = () => ({ clickInstantActionButton: async () => {}, clickListingButton: async () => {} });
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_FORM_WAIT_MS + 300);
        expect(walker.buyStep).toBeNull();
        expect(statusOf(el)).toContain('The buy form for Cheese did not open');
    });

    test("the game's refusal ends the step with its text", async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        expect(await press()).toBe('sent');
        for (const handler of [...form.notices])
            handler({ level: 'error', key: 'errorNotification.orderNotFulfilled' });
        expect(walker.buyStep).toBeNull();
        expect(statusOf(el)).toContain('answered Cheese with an error (orderNotFulfilled)');
        expect(form.notices).toEqual([]);
    });

    test('stock gained between the two presses is not a purchase; a refusal after the confirm still lands', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        // A running action made 10 Cheese while the form stood open
        game.inventory = [stack(CHEESE, 160)];
        expect(await press()).toBe('sent');
        await vi.advanceTimersByTimeAsync(250);
        expect(walker.buyStep).not.toBeNull();
        for (const handler of [...form.notices])
            handler({ level: 'error', key: 'errorNotification.orderNotFulfilled' });
        expect(statusOf(el)).toContain('answered Cheese with an error (orderNotFulfilled)');
        expect(el.querySelectorAll('.mwi-shrine-walk-done')).toHaveLength(0);
    });

    test('nothing seen within the window: says to check, rather than waiting forever', async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        await press();
        await vi.advanceTimersByTimeAsync(BUY_RESULT_WINDOW_MS + 300);
        expect(walker.buyStep).toBeNull();
        expect(statusOf(el)).toContain('No purchase or order seen for Cheese');
    });

    test('a wide spread posts a buy order; the order is credited, and the buy is not offered again', async () => {
        market.prices = () => ({ ask: 20, bid: 10 });
        const el = host();
        await openForm(el);
        expect(nextButton(el).textContent).toBe('Post buy order Cheese ×150');
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        form.onConfirm = () => {
            form.listings = [
                {
                    itemHrid: CHEESE,
                    isSell: false,
                    enhancementLevel: 0,
                    status: '/market_listing_status/active',
                    orderQuantity: 150,
                    filledQuantity: 0,
                },
            ];
        };
        expect(await press()).toBe('sent');
        await vi.advanceTimersByTimeAsync(250);
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Posted a buy order for 150 Cheese');
        const buyRow = el.querySelector(`[data-step-id="buy:${CHEESE}"]`);
        expect(buyRow.dataset.state).toBe('blocked');
        expect(buyRow.textContent).toContain('150 on a buy order');
        expect(el.querySelector('[data-state="next"]')?.dataset.stepId).not.toBe(`buy:${CHEESE}`);
    });

    test("the player's own confirm counts as the press: ours never follows", async () => {
        const el = host();
        await openForm(el);
        await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
        form.current.button.click();
        expect(walker.buyStep.phase).toBe('sent');
        expect(await walker.pressNext('popout')).toBe('busy');
        expect(form.current.presses).toBe(0);
    });

    test.each(['price', 'quantity'])(
        'Enter in the %s box marks nothing sent; the game button still does',
        async (box) => {
            const el = host();
            await openForm(el);
            await vi.advanceTimersByTimeAsync(BUY_ARM_MS + 20);
            const row = document.createElement('div');
            row.className = 'MarketplacePanel_priceInputs__x';
            row.innerHTML = '<input value="100">';
            form.current.modal.appendChild(row);
            const parent = box === 'price' ? row : form.current.modal.querySelector('[class*="quantityInputs"]');
            parent.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            expect(walker.buyStep.phase).toBe('ready');
            expect(walker.buyStep.pressed).toBe(false);
            form.current.button.click();
            expect(walker.buyStep.phase).toBe('sent');
        }
    );

    test('pressed from the exchange window: the pop-out is asked for, since the marketplace closes the window', async () => {
        await openForm(host(), 'modal');
        expect(market.opened).toBe('modal');
    });

    test('with the buy press unavailable (setting off, Iron Cow, no market bundle): the shopping list, as before', async () => {
        market.allowed = false;
        const el = host();
        walker.mount('popout', el, plan());
        expect(await walker.pressNext('popout')).toBe('buy');
        expect(shopping.calls).toHaveLength(1);
        expect(walker.buyStep).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Shrine levels: the buff window a shrine tile opens (renderGuildBuffModal), its Upgrade a game Button whose
// onClick is the panel's buyGuildBuffClicked, its Refund another handler that must never be pressed

describe('ShrineWalker shrine levels', () => {
    const FORCE_C = '/guild_buffs/force_combat';
    const TEMPO_S = '/guild_buffs/tempo_skilling';
    let walker;

    const levelCost = (tokens, blue) => ({ guildTokenCost: tokens, creditCosts: [{ itemHrid: BLUE, count: blue }] });
    const BUFFS = {
        [FORCE_C]: { levelCosts: { 15: levelCost(100, 50), 16: levelCost(200, 60) } },
        [TEMPO_S]: { levelCosts: { 3: levelCost(10, 5) } },
    };

    function levelPlan(levels) {
        return plan({ missingMats: [], steps: [], shoppingOwed: {}, levels, guildBuffDetailMap: BUFFS });
    }
    const forcePlan = (overrides = {}) =>
        levelPlan([
            { buffHrid: FORCE_C, fromLevel: 14, toLevel: 16, builtLevel: 20, label: 'Force Combat', ...overrides },
        ]);

    /** The shop tab with the shrine tiles, and the buff window of `open` when one is open */
    function openBuffShop(levels, open = null) {
        document.body.innerHTML = '<div id="root"></div>';
        const shop = { upgrades: 0, refunds: 0, tileClicks: [], closes: 0, onUpgrade: null, disabled: false };
        const instance = {
            state: { selectedGuildBuffHrid: open },
            props: {
                characterGuildBuffDict: Object.fromEntries(Object.entries(levels).map(([h, l]) => [h, { level: l }])),
            },
        };
        shop.instance = instance;
        instance.guildBuffTileClicked = (hrid) => {
            instance.state = { ...instance.state, selectedGuildBuffHrid: hrid };
            render();
        };
        instance.closeGuildBuffModal = () => {
            shop.closes += 1;
            instance.state = { ...instance.state, selectedGuildBuffHrid: null };
            render();
        };
        instance.buyGuildBuffClicked = () => {
            shop.upgrades += 1;
            if (shop.onUpgrade) shop.onUpgrade();
            else {
                const hrid = instance.state.selectedGuildBuffHrid;
                const level = instance.props.characterGuildBuffDict[hrid]?.level || 0;
                instance.props = {
                    characterGuildBuffDict: { ...instance.props.characterGuildBuffDict, [hrid]: { level: level + 1 } },
                };
            }
            render();
        };
        instance.refundBuffClicked = () => {
            shop.refunds += 1;
        };
        const render = () => {
            document.querySelector('[class*="GuildPanel_guildModalContent"]')?.remove();
            document.querySelector('[class*="GuildPanel_shopTab"]')?.remove();
            const children = [];
            const selected = instance.state.selectedGuildBuffHrid;
            if (selected) {
                const level = instance.props.characterGuildBuffDict[selected]?.level || 0;
                const modal = document.createElement('div');
                modal.className = 'GuildPanel_guildModalContent__x';
                modal.innerHTML =
                    `<div class="GuildPanel_level__x">Level ${level} → Level ${level + 1}</div>` +
                    '<button class="Button_button__x Button_success__x">Upgrade</button>' +
                    '<button class="Button_button__x Button_warning__x">Refund</button>';
                document.body.appendChild(modal);
                const [upgrade, refund] = modal.querySelectorAll('button');
                upgrade.disabled = shop.disabled;
                shop.modal = modal;
                children.push(
                    link(fiber(modal), [
                        link(fiber(null, { onClick: instance.buyGuildBuffClicked }), [
                            fiber(upgrade, { onClick: () => instance.buyGuildBuffClicked() }),
                        ]),
                        link(fiber(null, { onClick: instance.refundBuffClicked }), [
                            fiber(refund, { onClick: () => instance.refundBuffClicked() }),
                        ]),
                    ])
                );
            }
            const tab = document.createElement('div');
            tab.className = 'GuildPanel_shopTab__x';
            const tileFibers = [];
            for (const hrid of [FORCE_C, TEMPO_S]) {
                const tile = document.createElement('div');
                tile.className = 'GuildPanel_guildTile__x';
                tab.appendChild(tile);
                const onClick = () => {
                    shop.tileClicks.push(hrid);
                    instance.guildBuffTileClicked(hrid);
                };
                tileFibers.push({ ...fiber(tile, { onClick }), key: hrid });
            }
            document.body.appendChild(tab);
            children.push(link(fiber(tab), tileFibers));
            document.getElementById('root')._reactRootContainer = {
                current: link(fiber(null), [link(fiber(instance), children)]),
            };
        };
        render();
        return shop;
    }

    beforeEach(() => {
        game.inventory = [stack(TOKEN, 1000), stack(BLUE, 500)];
        game.charId = 'char1';
        game.listeners = {};
        game.clientData = { itemDetailMap: ITEMS };
        walker = new ShrineWalker();
        walker.confirmTimeoutMs = 300;
    });
    afterEach(() => walker.reset());

    /** A host kept in the body across the fake window's re-renders */
    function hostAfter() {
        const el = document.createElement('div');
        document.body.appendChild(el);
        return el;
    }

    test('one press opens the shrine, each later press buys one level, until the target', async () => {
        const shop = openBuffShop({ [FORCE_C]: 14 });
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(statusOf(el)).toBe(
            'Next: open the Force Combat shrine, then upgrade Force Combat to level 15 (target 16)'
        );

        expect(await walker.pressNext('popout')).toBe('opened');
        expect(shop.tileClicks).toEqual([FORCE_C]);
        expect(shop.upgrades).toBe(0);
        expect(statusOf(el)).toBe('Opened the Force Combat shrine: press Next step to upgrade it to level 15.');

        expect(await walker.pressNext('popout')).toBe('sent');
        expect(shop.upgrades).toBe(1);
        // A second press while the level is unconfirmed does nothing
        expect(await walker.pressNext('popout')).toBe('busy');
        await vi.waitFor(() => expect(walker.pendingLevel).toBeNull());
        expect(el.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Upgraded Force Combat to level 15');
        expect(walker.levelOf(FORCE_C, 14)).toBe(15);

        // The stored map still says 14 (it lags): the walker's confirmed level carries the plan on to 16
        walker.mount('popout', el, forcePlan());
        expect(el.querySelector('[data-state="next"]').textContent).toContain('upgrade Force Combat to level 16');
        expect(await walker.pressNext('popout')).toBe('sent');
        await vi.waitFor(() => expect(walker.pendingLevel).toBeNull());
        expect(shop.upgrades).toBe(2);
        walker.mount('popout', el, forcePlan());
        expect(el.querySelector(`[data-step-id="level:${FORCE_C}"]`)).toBeNull();
        expect(shop.refunds).toBe(0);
    });

    test('costs not held: blocked with what is short, nothing pressed', async () => {
        openBuffShop({ [FORCE_C]: 14 }, FORCE_C);
        game.inventory = [stack(TOKEN, 1000), stack(BLUE, 20)];
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(statusOf(el)).toContain('still short: 30 Blue');
        expect(await walker.pressNext('popout')).toBe('blocked');
    });

    test("past the guild's built shrine level: blocked", async () => {
        openBuffShop({ [FORCE_C]: 14 }, FORCE_C);
        const el = hostAfter();
        walker.mount('popout', el, forcePlan({ builtLevel: 14 }));
        expect(statusOf(el)).toContain("the guild's shrine is built to level 14");
    });

    test("another shrine's window open: one press closes it", async () => {
        const shop = openBuffShop({ [FORCE_C]: 14, [TEMPO_S]: 2 }, TEMPO_S);
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(statusOf(el)).toContain('Next: close the other shrine window, then upgrade Force Combat');
        expect(await walker.pressNext('popout')).toBe('closed');
        expect(shop.closes).toBe(1);
        expect(shop.upgrades).toBe(0);
        expect(await walker.pressNext('popout')).toBe('opened');
        expect(shop.tileClicks).toEqual([FORCE_C]);
    });

    test('the window already shows the planned level: no press, the plan moves on', async () => {
        const shop = openBuffShop({ [FORCE_C]: 15 }, FORCE_C);
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(shop.upgrades).toBe(0);
        expect(statusOf(el)).toBe('Force Combat is already at level 15; the plan is redrawn.');
        expect(walker.levelOf(FORCE_C, 14)).toBe(15);
    });

    test('the window at a lower level than planned (a refund): refused, never bought blind', async () => {
        const shop = openBuffShop({ [FORCE_C]: 12 }, FORCE_C);
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(shop.upgrades).toBe(0);
        expect(statusOf(el)).toContain('the window shows level 12, not 14');
    });

    test("the game's Upgrade disabled: refused", async () => {
        const shop = openBuffShop({ [FORCE_C]: 14 });
        shop.disabled = true;
        shop.instance.guildBuffTileClicked(FORCE_C);
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(shop.upgrades).toBe(0);
        expect(statusOf(el)).toContain("the game's Upgrade is disabled");
    });

    test('no level change seen: says to check before pressing again', async () => {
        const shop = openBuffShop({ [FORCE_C]: 14 }, FORCE_C);
        shop.onUpgrade = () => {};
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(await walker.pressNext('popout')).toBe('sent');
        await vi.waitFor(() => expect(walker.pendingLevel).toBeNull(), { timeout: 2000 });
        expect(statusOf(el)).toContain('No level change seen for Force Combat');
        expect(el.querySelectorAll('.mwi-shrine-walk-done')).toHaveLength(0);
    });

    test('no shop on screen: offers to open it', () => {
        document.body.innerHTML = '';
        const el = hostAfter();
        walker.mount('popout', el, forcePlan());
        expect(nextButton(el).disabled).toBe(false);
        expect(statusOf(el)).toBe('Next: open the Guild Shop, then upgrade Force Combat to level 15 (target 16)');
    });

    test('a confirmed level is dropped once the stored map catches up, and kept while it lags', () => {
        walker._confirmLevel(FORCE_C, 15);
        walker.forgetConfirmedLevels(() => 14);
        expect(walker.levelOf(FORCE_C, 14)).toBe(15);
        walker.forgetConfirmedLevels(() => 15);
        expect(walker.confirmedLevels.size).toBe(0);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Getting to the Guild Shop first: the game's root component (handleGoToNavTarget), the guild panel component
// (tabChanged by key, selectedTabKey) and what each renders, a beat after it is asked, as the game does

const BEAT = 20;

describe('ShrineWalker going to the Guild Shop', () => {
    const FORCE_C = '/guild_buffs/force_combat';
    const BUFFS = { [FORCE_C]: { levelCosts: { 1: { guildTokenCost: 10, creditCosts: [] } } } };
    let walker;
    let world;
    let timers;

    const exchangePlan = () => plan({ missingMats: [], steps: [plan().steps[0]], shoppingOwed: { [BLUE]: 20 } });
    const shrinePlan = () =>
        plan({
            missingMats: [],
            steps: [],
            shoppingOwed: {},
            levels: [{ buffHrid: FORCE_C, fromLevel: 0, toLevel: 1, builtLevel: 20, label: 'Force Combat' }],
            guildBuffDetailMap: BUFFS,
        });

    function openWorld({
        page = 'marketplace',
        tab = 'overview',
        tiles = [BLUE, PURPLE, FORCE_C],
        covered = false,
    } = {}) {
        document.body.innerHTML = '<div id="root"></div>';
        const characterItemMap = itemMap([['h0', { itemHrid: CHEESE, count: 300 }]]);
        const made = { nav: [], tabs: [], tileClicks: [], confirms: 0, upgrades: 0, stuck: {}, tiles, covered };
        let navTarget = page;
        let tilesDrawn = true;
        const later = (fn) => timers.push(setTimeout(fn, BEAT));
        const panel = {
            props: { characterItemMap, characterGuildBuffDict: {} },
            state: { selectedTabKey: tab, exchangeCreditTypeHrid: null, selectedGuildBuffHrid: null },
        };
        panel.tabChanged = (key) => {
            made.tabs.push(key);
            if (made.stuck.tab) return;
            later(() => {
                panel.state = { ...panel.state, selectedTabKey: key };
                tilesDrawn = false;
                render();
                later(() => {
                    tilesDrawn = true;
                    render();
                });
            });
        };
        panel.creditTileClicked = (hrid) => {
            panel.state = { ...panel.state, exchangeCreditTypeHrid: hrid };
            render();
        };
        panel.guildBuffTileClicked = (hrid) => {
            panel.state = { ...panel.state, selectedGuildBuffHrid: hrid };
            render();
        };
        panel.exchangeItemSelected = (hash) => {
            panel.state = { ...panel.state, exchangeItemHash: hash };
        };
        panel.exchangeItemsInputChanged = () => {};
        panel.confirmExchangeClicked = () => {
            made.confirms += 1;
        };
        panel.buyGuildBuffClicked = () => {
            made.upgrades += 1;
        };
        const gameRoot = {
            handleGoToMarketplace: () => {},
            handleGoToNavTarget: (target) => {
                made.nav.push(target);
                if (made.stuck.page) return;
                later(() => {
                    navTarget = target;
                    render();
                });
            },
        };
        made.panel = panel;
        made.gameRoot = gameRoot;

        const div = (className, parent) => {
            const node = document.createElement('div');
            node.className = className;
            parent.appendChild(node);
            return node;
        };
        function render() {
            const root = document.getElementById('root');
            root.innerHTML = '';
            const children = [];
            if (navTarget === 'guild') {
                const bar = div('GuildPanel_tabsComponentContainer__x', root);
                const tabButton = (label, selected) => {
                    const button = document.createElement('button');
                    button.setAttribute('role', 'tab');
                    button.setAttribute('aria-selected', String(selected));
                    button.textContent = label;
                    bar.appendChild(button);
                    return button;
                };
                // Another script's tab reads as selected beside the game's, and leaves on a click on a game tab
                if (made.covered) tabButton('Other script', true).addEventListener('click', () => made.foreignClicks++);
                const gameTabs = ['overview', 'shop'].map((key) => {
                    const button = tabButton(key, panel.state.selectedTabKey === key);
                    button.addEventListener('click', () => {
                        if (made.stuck.cover) return;
                        made.covered = false;
                        render();
                    });
                    return fiber(button);
                });
                children.push(link(fiber(bar), gameTabs));
                if (panel.state.selectedTabKey === 'shop') {
                    const page = div('TabPanel_tabPanel__x', root);
                    if (made.covered) page.style.display = 'none';
                    const shopEl = div('GuildPanel_shopTab__x', page);
                    const tileFibers = (tilesDrawn ? made.tiles : []).map((hrid) => {
                        const tile = div('GuildPanel_guildTile__x', shopEl);
                        const onClick = () => {
                            made.tileClicks.push(hrid);
                            if (hrid.startsWith('/guild_buffs/')) panel.guildBuffTileClicked(hrid);
                            else panel.creditTileClicked(hrid);
                        };
                        return { ...fiber(tile, { onClick }), key: hrid };
                    });
                    children.push(link(fiber(shopEl), tileFibers));
                }
                const credit = panel.state.exchangeCreditTypeHrid;
                if (credit) {
                    const modal = div('GuildPanel_exchangeModalContent__x', root);
                    div('GuildPanel_header__x', modal).textContent = ITEMS[credit].name;
                    children.push(fiber(modal));
                }
                if (panel.state.selectedGuildBuffHrid) {
                    children.push(fiber(div('GuildPanel_guildModalContent__x', root)));
                }
            }
            const panelFiber = link(fiber(made.stuck.panel ? {} : panel), children);
            root._reactRootContainer = { current: link(fiber(gameRoot), [panelFiber]) };
        }
        made.render = render;
        render();
        return made;
    }

    beforeEach(() => {
        timers = [];
        game.inventory = [stack(CHEESE, 300), stack(TOKEN, 100)];
        game.charId = 'char1';
        game.listeners = {};
        game.clientData = { itemDetailMap: ITEMS };
        game.characterData = { guild: { id: 7, name: 'Guild' } };
        walker = new ShrineWalker();
        walker.shopWaitMs = 200;
    });
    afterEach(() => {
        walker.reset();
        timers.forEach(clearTimeout);
        game.characterData = undefined;
    });

    const mounted = (walkPlan) => {
        const el = host();
        walker.mount('popout', el, walkPlan);
        return el;
    };
    const settled = () => vi.waitFor(() => expect(walker.busy).toBe(false), { timeout: 3000 });

    test('an exchange: one real press goes to the Guild page, its Shop tab and the Blue exchange', async () => {
        world = openWorld();
        const el = mounted(exchangePlan());
        expect(nextButton(el).disabled).toBe(false);
        expect(statusOf(el)).toBe('Next: open the Guild Shop, then exchange 200 Cheese → 20 Blue');

        nextButton(el).click();
        await settled();
        expect(world.nav).toEqual(['guild']);
        expect(world.tabs).toEqual(['shop']);
        expect(world.tileClicks).toEqual([BLUE]);
        expect(world.panel.state.exchangeCreditTypeHrid).toBe(BLUE);
        expect(world.confirms).toBe(0);
        expect(statusOf(el)).toBe('Opened the Blue exchange: press Next step to exchange.');
    });

    test('a shrine level: one press goes there and opens the shrine, and buys nothing', async () => {
        world = openWorld();
        const el = mounted(shrinePlan());
        expect(nextButton(el).disabled).toBe(false);
        expect(statusOf(el)).toBe('Next: open the Guild Shop, then upgrade Force Combat to level 1 (target 1)');

        nextButton(el).click();
        await settled();
        expect(world.nav).toEqual(['guild']);
        expect(world.tileClicks).toEqual([FORCE_C]);
        expect(world.upgrades).toBe(0);
        expect(statusOf(el)).toBe('Opened the Force Combat shrine: press Next step to upgrade it to level 1.');
    });

    test('on the Guild page with another tab picked: only the tab and the tile', async () => {
        world = openWorld({ page: 'guild' });
        mounted(exchangePlan());
        expect(await walker.pressNext('popout')).toBe('opened');
        expect(world.nav).toEqual([]);
        expect(world.tabs).toEqual(['shop']);
        expect(world.tileClicks).toEqual([BLUE]);
    });

    test('already on the Shop tab: the tile is clicked, nothing is navigated', async () => {
        world = openWorld({ page: 'guild', tab: 'shop' });
        const el = mounted(exchangePlan());
        expect(statusOf(el)).toBe('Next: open the Blue exchange, then exchange 200 Cheese → 20 Blue');
        expect(await walker.pressNext('popout')).toBe('opened');
        expect(world.nav).toEqual([]);
        expect(world.tabs).toEqual([]);
    });

    test.each([
        ['shop', []],
        ['overview', ['shop']],
    ])(
        "another script's tab over the game's %s tab: the shop is uncovered before a tile is clicked",
        async (tab, tabs) => {
            for (const [walkPlan, hrid] of [
                [exchangePlan(), BLUE],
                [shrinePlan(), FORCE_C],
            ]) {
                world = openWorld({ page: 'guild', tab, covered: true });
                world.foreignClicks = 0;
                const el = mounted(walkPlan);
                expect(statusOf(el)).toContain('Next: open the Guild Shop, then ');
                expect(await walker.pressNext('popout')).toBe('opened');
                expect(world.covered).toBe(false);
                expect(world.foreignClicks).toBe(0);
                expect(world.tabs).toEqual(tabs);
                expect(world.tileClicks).toEqual([hrid]);
                walker.reset();
            }
        }
    );

    test('a tab that does not step aside: says so and clicks no tile', async () => {
        world = openWorld({ page: 'guild', tab: 'shop', covered: true });
        world.stuck.cover = true;
        const el = mounted(exchangePlan());
        expect(await walker.pressNext('popout')).toBe('failed');
        expect(world.tileClicks).toEqual([]);
        expect(statusOf(el)).toContain('Another tab covers the Guild Shop; open Guild → Shop yourself.');
    });

    test.each([[null], [{}]])('no guild (%j): says so instead of offering the press', async (guild) => {
        world = openWorld();
        game.characterData = { guild };
        for (const walkPlan of [exchangePlan(), shrinePlan()]) {
            const el = mounted(walkPlan);
            expect(nextButton(el).disabled).toBe(true);
            expect(statusOf(el)).toContain('(you are not in a guild, so there is no Guild Shop)');
        }
        expect(await walker.pressNext('popout')).toBe('blocked');
        expect(world.nav).toEqual([]);
    });

    test('leaving the guild while the page is coming up: nothing fails silently', async () => {
        world = openWorld();
        world.gameRoot.handleGoToNavTarget = () => {
            game.characterData = { guild: null };
        };
        const el = mounted(exchangePlan());
        expect(await walker.pressNext('popout')).toBe('failed');
        expect(statusOf(el)).toBe('The Guild page did not open; open Guild → Shop yourself.');
    });

    test.each([
        ['page', 'The Guild page did not open; open Guild → Shop yourself.'],
        ['panel', 'The Shop tab could not be picked; open Guild → Shop yourself.'],
        ['tab', 'The Guild Shop did not open; open Guild → Shop yourself.'],
    ])('a %s that does not come: says what to do, and the next press carries on', async (part, message) => {
        world = openWorld();
        world.stuck[part] = true;
        world.render();
        const el = mounted(exchangePlan());
        expect(await walker.pressNext('popout')).toBe('failed');
        expect(statusOf(el)).toBe(message);
        expect(world.tileClicks).toEqual([]);

        world.stuck[part] = false;
        world.render();
        expect(await walker.pressNext('popout')).toBe('opened');
        expect(world.tileClicks).toEqual([BLUE]);
    });

    test('no game navigation to call: says to open it', async () => {
        world = openWorld();
        delete world.gameRoot.handleGoToNavTarget;
        const el = mounted(exchangePlan());
        expect(await walker.pressNext('popout')).toBe('failed');
        expect(statusOf(el)).toBe('The Guild page could not be opened; open Guild → Shop yourself.');
    });

    test.each([
        ['exchange', exchangePlan, 'Open Guild → Shop: the Blue credit tile is not on screen.'],
        ['level', shrinePlan, 'Open Guild → Shop: the Force Combat shrine tile is not on screen.'],
    ])('a tile the shop does not show (%s): named, nothing else clicked', async (_kind, walkPlan, message) => {
        world = openWorld({ tiles: [] });
        const el = mounted(walkPlan());
        expect(await walker.pressNext('popout')).toBe('failed');
        expect(statusOf(el)).toBe(message);
        expect(world.tileClicks).toEqual([]);
    });

    test.each([
        ['character', () => (game.charId = 'char2')],
        ['setting', () => (walker.isAllowed = () => false)],
    ])('a %s change while the page is coming up stands the press down', async (_what, change) => {
        world = openWorld();
        mounted(exchangePlan());
        const go = world.gameRoot.handleGoToNavTarget;
        world.gameRoot.handleGoToNavTarget = (target) => {
            go(target);
            change();
        };
        expect(await walker.pressNext('popout')).toBe('aborted');
        expect(world.nav).toEqual(['guild']);
        await new Promise((resolve) => setTimeout(resolve, BEAT * 4));
        expect(world.tabs).toEqual([]);
        expect(world.tileClicks).toEqual([]);
    });

    test('a character switch while the tiles are coming: nothing is clicked', async () => {
        world = openWorld({ page: 'guild' });
        mounted(exchangePlan());
        const pick = world.panel.tabChanged;
        world.panel.tabChanged = (key) => {
            pick(key);
            game.charId = 'char2';
        };
        expect(await walker.pressNext('popout')).toBe('aborted');
        expect(world.tabs).toEqual(['shop']);
        expect(world.tileClicks).toEqual([]);
    });

    test('pressed twice: one trip, one tile', async () => {
        world = openWorld();
        const el = mounted(exchangePlan());
        nextButton(el).click();
        expect(nextButton(el).disabled).toBe(true);
        expect(await walker.pressNext('popout')).toBe('busy');
        await settled();
        expect(world.nav).toEqual(['guild']);
        expect(world.tileClicks).toEqual([BLUE]);
    });

    test('the copy it was pressed in redrawn somewhere else mid-way: the press still finishes', async () => {
        world = openWorld();
        const el = mounted(exchangePlan());
        const pressed = walker.pressNext('popout');
        el.remove();
        const redrawn = mounted(exchangePlan());
        expect(await pressed).toBe('opened');
        expect(statusOf(redrawn)).toBe('Opened the Blue exchange: press Next step to exchange.');
    });

    test('with the shop on screen and one tile missing, the step whose tile is there goes first', () => {
        world = openWorld({ page: 'guild', tab: 'shop', tiles: [PURPLE] });
        const el = mounted(plan({ missingMats: [] }));
        const next = el.querySelector('[data-state="next"]');
        expect(next.dataset.stepId).toBe(`exchange:${PURPLE}:${CHEESE}`);
        expect(el.querySelector('[data-state="blocked"]').textContent).toContain(
            'open Guild → Shop for the Blue exchange'
        );
    });

    test('a window to close on this page goes before leaving for the shop', () => {
        world = openWorld({ page: 'guild' });
        world.panel.state.selectedGuildBuffHrid = '/guild_buffs/tempo_skilling';
        world.render();
        const el = mounted({ ...exchangePlan(), levels: shrinePlan().levels, guildBuffDetailMap: BUFFS });
        expect(statusOf(el)).toContain('Next: close the other shrine window, then upgrade Force Combat');
    });
});
