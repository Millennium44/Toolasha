/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    answers: new Map(),
    settings: {},
    settingHandlers: new Map(),
    setSetting: vi.fn(),
    inventory: [],
    actions: [],
    charId: 'char-1',
    categories: {},
    protectedList: null,
    evReady: true,
    evInit: vi.fn(),
    observerReady: [],
    gameMode: 'standard',
    estimated: new Set(),
    priceInfoCalls: [],
    valuation: 'market',
    sources: new Map(),
}));

const calculator = vi.hoisted(() => {
    const answer = (action, choice, item) => {
        const value = state.answers.get(`${action}:${choice || 'live'}:${item}`);
        if (value instanceof Error) throw value;
        return value ?? null;
    };
    return {
        calculateCoinifyProfit: vi.fn((item, _enh, _live, _a, _b, choice) => answer('coinify', choice, item)),
        calculateDecomposeProfit: vi.fn((item, _enh, _live, _a, _b, choice) => answer('decompose', choice, item)),
        calculateTransmuteProfit: vi.fn((item, _live, _tea, choice) => answer('transmute', choice, item)),
        calculateUnrefineProfit: vi.fn((item) => answer('unrefine', null, item)),
    };
});

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? false,
        getSettingValue: (key, fallback) => (key === 'profitCalc_ironCowValuation' ? state.valuation : fallback),
        setSetting: (key, value) => {
            state.setSetting(key, value);
            state.settings[key] = value;
            for (const handler of state.settingHandlers.get(key) || []) handler(value);
        },
        onSettingChange: (key, handler) => {
            const handlers = state.settingHandlers.get(key) || new Set();
            handlers.add(handler);
            state.settingHandlers.set(key, handlers);
            return () => handlers.delete(handler);
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => state.protectedList,
        tryGet: async () =>
            state.protectedList === null ? { found: false, value: null } : { found: true, value: state.protectedList },
        parseJSON: (raw) => raw,
        setJSON: async () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getCurrentCharacterId: () => state.charId,
        getCurrentCharacterGameMode: () => state.gameMode,
        getInventory: () => state.inventory,
        getCurrentActions: () => state.actions,
        getInitClientData: () => null,
        getItemDetails: (hrid) => ({
            name: hrid.split('/').pop().replace(/_/g, ' '),
            categoryHrid: state.categories[hrid] || '/item_categories/resource',
        }),
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { priceVersion: 0, on: () => {}, off: () => {} } }));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return state.evReady;
        },
        initialize: () => state.evInit(),
    },
}));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: calculator }));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid, options) => {
        state.priceInfoCalls.push([hrid, options]);
        const estimated = state.estimated.has(hrid);
        const source = state.sources.has(hrid) ? state.sources.get(hrid) : estimated ? 'value' : 'book';
        return { price: source === null ? null : 1000, source, estimated };
    },
}));
vi.mock('../actions/action-panel-sort.js', () => ({
    default: { isPinned: () => false, togglePin: async () => {} },
}));

const { default: check, LOSS_MIN_COINS } = await import('./alchemy-catalyst-check.js');
const { default: protection } = await import('./alchemy-action-protection.js');
const { settingsGroups } = await import('../../core/settings-schema.js');

const PRIME = '/items/prime_catalyst';
const CHARM = '/items/grandmaster_magic_charm';
const SHARD = '/items/magic_essence';
const TEA = '/items/catalytic_tea';

/** A calculator answer in the shape the real one returns, for the panel's own (live slot) call */
const data = (profitPerHour, extra = {}) => ({
    itemHrid: CHARM,
    enhancementLevel: 0,
    profitPerHour,
    profitPerAction: profitPerHour / 40,
    unpricedOutputs: [],
    estimatedOutputs: [],
    assumedCapes: [],
    catalystCost: { itemHrid: null },
    consumableCosts: [],
    dropRevenues: [{ itemHrid: SHARD, price: 1000 }],
    ...extra,
});
const live = (action, value, item = CHARM) => state.answers.set(`${action}:live:${item}`, value);
const forced = (action, choice, profitPerHour, item = CHARM) =>
    state.answers.set(`${action}:${choice}:${item}`, { profitPerHour, profitPerAction: profitPerHour / 40 });
/** Prime beats the empty slot by a mile, and still loses */
const betterCatalyst = (action = 'decompose') => {
    forced(action, 'none', -52_000_000);
    forced(action, 'typeSpecific', -30_000_000);
    forced(action, 'prime', -10_000_000);
};

const sprite = (hrid) => `<svg><use xlink:href="/items_sprite.svg#${hrid.replace('/items/', '')}"></use></svg>`;
const slotHtml = (catalyst) =>
    catalyst
        ? `<div class="ItemSelector_itemSelector__x"><div class="Item_itemContainer__x">${sprite(catalyst)}</div></div>`
        : '<div class="ItemSelector_emptySlot__x"></div>';
const requirementHtml = (item, level) =>
    `<div class="Item_itemContainer__x">${sprite(item)}${level ? `<div class="Item_enhancementLevel__x">+${level}</div>` : ''}</div>`;

const game = vi.fn();
function mountPanel({ tab = 'Decompose', item = CHARM, level = 0, catalyst = null, slot = true } = {}) {
    document.body.innerHTML = `
        <div id="game-root">
            <div class="AlchemyPanel_tabsComponentContainer__x"><div role="tablist">
                ${['Coinify', 'Decompose', 'Transmute', 'Unrefine', 'Current Action']
                    .map((name) => `<div role="tab" aria-selected="${name === tab}">${name}</div>`)
                    .join('')}
            </div></div>
            <div class="SkillActionDetail_skillActionDetail__x">
                <div class="SkillActionDetail_alchemyComponent__x">
                    ${slot ? `<div class="SkillActionDetail_catalystItemInputContainer__x">${slotHtml(catalyst)}</div>` : ''}
                    <div class="SkillActionDetail_itemRequirements__x">${requirementHtml(item, level)}</div>
                    <div class="SkillActionDetail_buttonsContainer__x">
                        <button id="start">Start Now</button>
                        <button id="queue">Add to Queue</button>
                    </div>
                </div>
            </div>
        </div>`;
    game.mockClear();
    document.getElementById('game-root').addEventListener('click', (event) => {
        if (event.target.closest('#start, #queue')) game();
    });
}

const start = () => document.getElementById('start');
const queue = () => document.getElementById('queue');
const press = (button = start()) =>
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
const pressKey = (button = start()) =>
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
const message = () => document.querySelector('.mwi-alchemy-catalyst-check');
const lines = () => [...message().children].filter((el) => !el.querySelector('button')).map((el) => el.textContent);
const controls = () => [...message().querySelectorAll('button')].map((b) => b.textContent);
const control = (name) => [...message().querySelectorAll('button')].find((b) => b.textContent === name);
const pause = () => vi.advanceTimersByTimeAsync(400);
const settle = () => vi.advanceTimersByTimeAsync(1);
const box = (width) => ({ left: 0, top: 0, width, height: width, right: width, bottom: width });
function layOut(width = 100) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => box(width));
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [box(width)]);
}
/** Switches as any UI would, telling the listeners */
function setSettings(catalyst, loss) {
    for (const [key, value] of [
        ['alchemyCatalystCheck', catalyst],
        ['alchemyLossCheck', loss],
    ]) {
        if (state.settings[key] === value) continue;
        state.settings[key] = value;
        for (const handler of state.settingHandlers.get(key) || []) handler(value);
    }
}
/** Start over with these switches, as a login would */
function restart(catalyst, loss) {
    check.disable();
    state.settings = { alchemyCatalystCheck: catalyst, alchemyLossCheck: loss, alchemy_actionProtection: false };
    check.initialize();
}
const expectHeld = () => {
    expect(press()).toBe(false);
    expect(game).not.toHaveBeenCalled();
    expect(message()).not.toBeNull();
};
const expectThrough = () => {
    press();
    expect(game).toHaveBeenCalledTimes(1);
    expect(message()).toBeNull();
};

beforeEach(() => {
    vi.useFakeTimers();
    state.answers.clear();
    state.settings = { alchemyCatalystCheck: false, alchemyLossCheck: true, alchemy_actionProtection: false };
    state.settingHandlers.clear();
    state.setSetting.mockClear();
    state.inventory = [];
    state.actions = [];
    state.charId = 'char-1';
    state.categories = {};
    state.protectedList = null;
    state.evReady = true;
    state.evInit.mockReset();
    state.gameMode = 'standard';
    state.valuation = 'market';
    state.sources = new Map();
    state.estimated = new Set();
    state.priceInfoCalls = [];
    for (const fn of Object.values(calculator)) fn.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    layOut();
    live('decompose', data(-52_000_000, { profitPerAction: -1_200_000 }));
    mountPanel();
    check.initialize();
});

afterEach(() => {
    const failures = console.error.mock.calls.map((c) => String(c[0]));
    check.disable();
    protection.disable();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    expect(failures.filter((m) => m.includes('AlchemyCatalyst'))).toEqual([]);
});

describe('a press that loses coins', () => {
    test('is held once, says what it loses, and the second press goes ahead', async () => {
        expectHeld();
        expect(lines()).toEqual([
            'Decompose grandmaster magic charm loses 52.00M/hr, 1.20M per action.',
            'Press again within 15 s to go ahead.',
        ]);
        expect(controls()).toEqual(['Skip until reload', 'Turn the loss check off']);

        await pause();
        press();

        expect(game).toHaveBeenCalledTimes(1);
        expect(message()).toBeNull();
    });

    test("asks the calculator exactly what the panel's Profitability line asks", () => {
        press();

        expect(calculator.calculateDecomposeProfit).toHaveBeenCalledWith(CHARM, 0, true, null, null, null, null, {
            honorExcludeSellTax: true,
        });
    });

    test.each([
        ['Coinify', 'calculateCoinifyProfit', [CHARM, 7, true, null, null, null, null]],
        ['Transmute', 'calculateTransmuteProfit', [CHARM, true, null, null, null, 7, null]],
        ['Unrefine', 'calculateUnrefineProfit', [CHARM, 7, true, null, null]],
    ])('%s of an enhanced item is priced at its level', (tab, method, args) => {
        live(tab.toLowerCase(), data(-52_000_000, { enhancementLevel: 7 }));
        mountPanel({ tab, level: 7, slot: tab !== 'Unrefine' });

        expectHeld();

        expect(calculator[method]).toHaveBeenCalledWith(...args, { honorExcludeSellTax: true });
        expect(lines()[0]).toContain(`${tab} grandmaster magic charm +7 loses 52.00M/hr`);
    });

    test('a double-click and a held Enter key stay one press', async () => {
        press();
        press();
        await vi.advanceTimersByTimeAsync(500);
        pressKey();
        pressKey();
        expect(game).not.toHaveBeenCalled();

        game.mockClear();
        await vi.advanceTimersByTimeAsync(61_000);
        pressKey();
        await vi.advanceTimersByTimeAsync(500);
        pressKey();
        expect(game).not.toHaveBeenCalled();
    });

    test('Queue after Start is the same answer', async () => {
        press();
        await pause();
        press(queue());

        expect(game).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['a profit', 5_000_000, false],
        ['break-even', 0, false],
        ['one coin short of the threshold', -9_999, false],
        ['exactly the threshold', -LOSS_MIN_COINS, true],
    ])('%s', (_name, profitPerHour, held) => {
        expect(LOSS_MIN_COINS).toBe(10_000);
        live('decompose', data(profitPerHour));

        if (held) expectHeld();
        else expectThrough();
    });

    test('no figure (an unpriced input or slotted catalyst) says nothing', () => {
        live('decompose', null);

        expectThrough();
    });

    test('expected values not ready says nothing', () => {
        state.evReady = false;

        expectThrough();
        expect(state.evInit).toHaveBeenCalled();
    });

    test('an unreadable catalyst slot says nothing', () => {
        mountPanel({ slot: false });

        expectThrough();
    });

    test('still speaks with unpriced outputs and tea, and names them', () => {
        live(
            'decompose',
            data(-52_000_000, {
                unpricedOutputs: [SHARD],
                dropRevenues: [{ itemHrid: SHARD, price: 0 }],
                consumableCosts: [{ itemHrid: TEA, missingPrice: true }],
            })
        );

        expectHeld();
        expect(lines()).toContain('Not counting magic essence, catalytic tea, which have no price.');
    });

    test('a container priced only in part is said to be partly counted', () => {
        const crate = '/items/large_artisans_crate';
        live(
            'decompose',
            data(-52_000_000, { unpricedOutputs: [crate], dropRevenues: [{ itemHrid: crate, price: 5, isRare: true }] })
        );

        expectHeld();
        expect(lines()).toContain('Not fully counting large artisans crate: some contents have no price.');
    });

    test.each([
        ['an estimated output', () => live('decompose', data(-52_000_000, { estimatedOutputs: [SHARD] }))],
        ['an estimated input', () => state.estimated.add(CHARM)],
        ['an assumed cape', () => live('decompose', data(-52_000_000, { assumedCapes: [{ itemHrid: CHARM }] }))],
    ])('still speaks with %s, and says prices are estimates', (_name, arrange) => {
        arrange();

        expectHeld();
        expect(lines()).toContain('Some prices are estimates.');
    });

    test('a message that cannot be seen lets the press through', () => {
        layOut(0);

        expectThrough();
    });

    test('the setup already running is not held', () => {
        state.actions = [
            {
                actionHrid: '/actions/alchemy/decompose',
                primaryItemHash: `char-1::/item_locations/inventory::${CHARM}::0`,
                secondaryItemHash: '',
                ordinal: 1,
                isDone: false,
            },
        ];

        expectThrough();
    });

    describe('in a protected category', () => {
        const warning = () => document.querySelector('.mwi-alchemy-protection-warning')?.textContent;

        beforeEach(async () => {
            state.settings.alchemy_actionProtection = true;
            state.categories[CHARM] = '/item_categories/equipment';
            state.protectedList = {
                coinify: [],
                decompose: ['/item_categories/equipment'],
                transmute: [],
                unrefine: [],
            };
            await protection.initialize();
        });

        test("the guard's own warning says the loss through both of its steps, with no press more", () => {
            press();
            expect(warning()).toMatch(/Unlocks in 3s.*Decompose grandmaster magic charm loses .*per action\./);
            expect(message()).toBeNull();

            vi.advanceTimersByTime(3100);
            expect(warning()).toMatch(/Click again to confirm\..*loses /);

            press();
            expect(game).toHaveBeenCalledTimes(1);
            expect(message()).toBeNull();
        });

        test('says what the figure leaves out', () => {
            live('decompose', data(-52_000_000, { unpricedOutputs: [SHARD], dropRevenues: [] }));
            press();
            expect(warning()).toContain('Not counting magic essence, which has no price.');
        });

        test.each([
            ['the action makes coins', () => live('decompose', data(5_000_000))],
            ['the loss check is off', () => (state.settings.alchemyLossCheck = false)],
            ['the loss check is skipped', () => check.skipped.add('alchemyLossCheck')],
            ['the module is stopped', () => check.disable()],
        ])('says only its own words when %s', (_name, change) => {
            change();
            press();
            expect(warning()).toBe('Protected category (Equipment)! Unlocks in 3s...');
        });

        test('still holds the press when the figure cannot be worked out', () => {
            live('decompose', new Error('no figure'));
            press();
            expect(game).not.toHaveBeenCalled();
            expect(warning()).toBe('Protected category (Equipment)! Unlocks in 3s...');
        });
    });

    test.each([
        ['the tab', () => mountPanel({ tab: 'Coinify' })],
        ['the item', () => mountPanel({ item: '/items/holy_cheese' })],
        ['the catalyst', () => (document.querySelector('[class*="catalystItemInput"]').innerHTML = slotHtml(PRIME))],
        ['the character', () => (state.charId = 'char-2')],
    ])('changing %s drops the held press, and the new setup is judged afresh', async (_name, change) => {
        live('coinify', data(-52_000_000));
        live('decompose', data(-52_000_000), '/items/holy_cheese');
        press();
        await pause();
        const held = message();

        change();
        await settle();
        game.mockClear();
        press();

        expect(game).not.toHaveBeenCalled();
        expect(message()).not.toBe(held);
        expect(document.querySelectorAll('.mwi-alchemy-catalyst-check')).toHaveLength(1);
    });
});

describe('an Iron Cow', () => {
    beforeEach(() => {
        state.gameMode = 'ironcow';
        state.valuation = 'vendor';
        state.sources = new Map([
            [CHARM, 'vendor'],
            [SHARD, 'coinify'],
            [TEA, 'vendor'],
        ]);
    });

    test('is warned when the input and outputs are all vendor or coinify values', () => {
        expectHeld();
    });

    test('valuing items at market is never warned', () => {
        state.valuation = 'market';

        expectThrough();
    });

    test.each([
        ['the input', () => state.sources.set(CHARM, 'book')],
        ['an output', () => state.sources.set(SHARD, 'value')],
        ['a tea', () => live('decompose', data(-52_000_000, { consumableCosts: [{ itemHrid: PRIME }] }))],
        ['a custom price', () => state.sources.set(CHARM, 'custom')],
        ['a shop-valued output', () => live('decompose', data(-52_000_000, { shopValuedOutputs: [{}] }))],
    ])('is not warned when %s rests on a market price', (_name, arrange) => {
        arrange();

        expectThrough();
    });
});

describe('the two settings', () => {
    const catalystAndLoss = () => betterCatalyst();

    test.each([
        [false, false, null],
        [true, false, ['Skip until reload', 'Turn this check off']],
        [false, true, ['Skip until reload', 'Turn the loss check off']],
        [true, true, ['Skip until reload', 'Turn both checks off']],
    ])('catalyst %s, loss %s', (catalyst, loss, expected) => {
        catalystAndLoss();
        restart(catalyst, loss);

        if (!expected) return expectThrough();
        expectHeld();
        expect(controls()).toEqual(expected);
        expect(lines()[0].startsWith(loss ? 'Decompose ' : 'Best: ')).toBe(true);
    });

    test('loss and a better catalyst are one message and one confirmation', async () => {
        catalystAndLoss();
        restart(true, true);

        expectHeld();
        expect(lines()).toEqual([
            'Decompose grandmaster magic charm loses 52.00M/hr, 1.20M per action.',
            'With prime catalyst instead it loses 10.00M/hr.',
            'You have none of the best one. Its figure counts buying it.',
            'Press again within 15 s to go ahead.',
        ]);
        await pause();
        press();
        expect(game).toHaveBeenCalledTimes(1);
    });

    test('with the catalyst check off no catalyst is compared', () => {
        catalystAndLoss();

        press();

        expect(lines().join(' ')).not.toContain('instead');
        expect(calculator.calculateDecomposeProfit).toHaveBeenCalledTimes(1);
    });

    test('with both on and no loss, the catalyst message is its own', () => {
        catalystAndLoss();
        live('decompose', data(5_000_000));
        restart(true, true);

        expectHeld();
        expect(lines()[0]).toBe('Best: prime catalyst, -10.0M/hr.');
        expect(controls()).toEqual(['Skip until reload', 'Turn the catalyst check off']);
    });

    test.each([
        [false, true],
        [true, false],
    ])('switched to catalyst %s, loss %s while a press is held, the other still works', (catalyst, loss) => {
        catalystAndLoss();
        restart(true, true);
        press();

        setSettings(catalyst, loss);

        expect(message()).toBeNull();
        expectHeld();
        expect(controls()[1]).toBe(loss ? 'Turn the loss check off' : 'Turn this check off');
    });

    test('both switched off while held removes the message and blocks nothing', () => {
        press();

        setSettings(false, false);

        expect(message()).toBeNull();
        expectThrough();
    });

    test('disable takes the listener and the held press with it', () => {
        press();
        check.disable();

        expect(message()).toBeNull();
        expectThrough();
    });

    test('Turn the loss check off clears only that setting', async () => {
        press();
        await pause();
        control('Turn the loss check off').click();

        expect(state.setSetting.mock.calls).toEqual([['alchemyLossCheck', false]]);
        expectThrough();
    });

    test('Turn both checks off clears both', async () => {
        catalystAndLoss();
        restart(true, true);
        press();
        await pause();
        control('Turn both checks off').click();

        expect(state.setSetting.mock.calls).toEqual([
            ['alchemyLossCheck', false],
            ['alchemyCatalystCheck', false],
        ]);
        expectThrough();
    });

    test('Skip until reload on a catalyst message leaves the loss check watching', async () => {
        catalystAndLoss();
        live('decompose', data(5_000_000));
        restart(true, true);
        press();
        await pause();
        control('Skip until reload').click();
        live('decompose', data(-52_000_000));

        expectHeld();
        expect(controls()[1]).toBe('Turn the loss check off');
    });

    test('Skip until reload on a loss message stays skipped', async () => {
        press();
        await pause();
        control('Skip until reload').click();

        expectThrough();
    });

    test('the loss setting is off by default, declares prices, and its help states the threshold', () => {
        const definition = Object.values(settingsGroups).find((group) => group.settings.alchemyLossCheck).settings
            .alchemyLossCheck;

        expect(definition.default).toBe(false);
        expect(definition.needsPrices).toBe(true);
        expect(definition.help.length).toBeLessThanOrEqual(300);
        expect(definition.help).toContain('10K coins an hour or more');
    });
});
