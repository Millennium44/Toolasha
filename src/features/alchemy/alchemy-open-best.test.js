/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOLY_MILK = '/items/holy_milk';
const CHAR = 4242;

const state = vi.hoisted(() => ({
    settings: {},
    character: 4242,
    listeners: {},
    inventory: [],
    items: {},
    level: 100,
    profits: {},
    profitCalls: [],
    evReady: true,
    book: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getItemDetails: (hrid) => state.items[hrid],
        getCurrentCharacterId: () => state.character,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: state.level }],
        getInitClientData: () => ({
            itemDetailMap: state.items,
            actionDetailMap: {
                '/actions/alchemy/transmute': { levelRequirement: { skillHrid: '/skills/alchemy', level: 1 } },
                '/actions/alchemy/decompose': { levelRequirement: { skillHrid: '/skills/alchemy', level: 1 } },
                '/actions/alchemy/coinify': { levelRequirement: { skillHrid: '/skills/alchemy', level: 1 } },
            },
        }),
        on: (name, fn) => (state.listeners[name] = fn),
        off: (name) => delete state.listeners[name],
    },
}));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateAllProfits: (hrid, level, options) => {
            state.profitCalls.push([hrid, level, options]);
            return state.profits;
        },
    },
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return state.evReady;
        },
    },
}));
vi.mock('./alchemy-catalyst-mark.js', () => ({ requestExpectedValue: vi.fn(async () => {}) }));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => state.book[hrid] ?? null, on: () => {}, off: () => {} },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));

const { default: openBest, SETTING, EXPECTED_VALUE_WAIT_MS, PANEL_WAIT_MS } = await import('./alchemy-open-best.js');
const { showToast } = await import('../../utils/toast.js');
const { openAlchemyOnItem } = await import('../../utils/alchemy-navigation.js');

const figure = (perHour, extra = {}) => ({ profitPerHour: perHour, unpricedOutputs: [], ...extra });
const unpriced = (perHour) => figure(perHour, { unpricedOutputs: ['/items/x'] });

const hashOf = (hrid, level = 0) => `${state.character}::/item_locations/inventory::${hrid}::${level}`;

let game;
let clicks;
/** The tab the game opens on */
let gameTab = 0;
/** Where the slot is drawn: the game puts it elsewhere on a tab that cannot take the item */
let slotArea = 'SkillActionDetail_itemRequirements__c';

/** The alchemy panel as the game draws it: a tab strip and the input slot */
function drawPanel(hash) {
    document.querySelector('.panel-host')?.remove();
    const [, , hrid, level] = hash.split('::');
    const host = document.createElement('div');
    host.className = 'panel-host';
    host.innerHTML =
        '<div class="AlchemyPanel_tabsComponentContainer__a"><div role="tablist">' +
        ['Coinify', 'Decompose', 'Transmute', 'Unrefine']
            .map((name, i) => `<button role="tab" aria-selected="${i === gameTab}">${name}</button>`)
            .join('') +
        '</div></div>' +
        `<div class="SkillActionDetail_alchemyComponent__b"><div class="${slotArea}">` +
        '<div class="Item_itemContainer__d"><svg><use></use></svg>' +
        `<div class="Item_enhancementLevel__e">${Number(level) ? `+${level}` : ''}</div></div></div></div>`;
    host.querySelector('use').setAttribute('href', `/static/items_sprite.svg#${hrid.split('/').pop()}`);
    document.body.appendChild(host);
    const tabs = [...host.querySelectorAll('[role="tab"]')];
    tabs.forEach((tab, i) =>
        tab.addEventListener('click', () => {
            clicks.push(i);
            tabs.forEach((other) => other.setAttribute('aria-selected', String(other === tab)));
        })
    );
}

/** The item popup with the game's button, in any language, wired as the game's handler is */
function pressAlchemize(hash, { label = '炼金', className = 'Button_button__1 Button_fullWidth__2' } = {}) {
    const menu = document.createElement('div');
    menu.className = 'Item_actionMenu__x';
    menu.innerHTML = `<div class="Item_name__y">圣牛奶</div><button class="${className}"><span>${label}</span></button>`;
    menu.querySelector('button').addEventListener('click', () => game.handleAlchemizeItem(hash));
    document.body.appendChild(menu);
    menu.querySelector('span').click();
    menu.remove();
}

const settle = () => vi.advanceTimersByTimeAsync(EXPECTED_VALUE_WAIT_MS + 500);

async function press(hrid = HOLY_MILK, level = 0, options) {
    pressAlchemize(hashOf(hrid, level), options);
    await settle();
}

beforeEach(() => {
    vi.useFakeTimers();
    clicks = [];
    gameTab = 0;
    slotArea = 'SkillActionDetail_itemRequirements__c';
    state.settings = { [SETTING]: true };
    state.character = CHAR;
    state.evReady = true;
    state.level = 100;
    state.profitCalls = [];
    state.items = {
        [HOLY_MILK]: {
            name: 'Holy Milk',
            itemLevel: 80,
            alchemyDetail: { isCoinifiable: true, decomposeItems: [{}], transmuteDropTable: [{}] },
        },
    };
    state.inventory = [
        { itemHrid: HOLY_MILK, count: 5000, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' },
    ];
    state.profits = { coinify: figure(-718000), decompose: figure(20000), transmute: figure(90000) };
    game = {
        state: { alchemyItemOverrideData: null },
        handleGoToMarketplace: () => {},
        handleGoToAction: vi.fn(),
        handleAlchemizeItem: vi.fn((itemHash) => {
            game.state.alchemyItemOverrideData = { itemHash };
            drawPanel(itemHash);
            setTimeout(() => (game.state.alchemyItemOverrideData = null));
        }),
    };
    document.body.innerHTML = '<div id="root"></div>';
    document.getElementById('root')._reactRootContainer = { current: { stateNode: game } };
    openBest.initialize();
});

afterEach(() => {
    openBest.disable();
    vi.useRealTimers();
});

describe('Alchemize opens the best action', () => {
    it.each([
        ['coinify', 0, { coinify: figure(500), decompose: figure(20), transmute: figure(90) }],
        ['decompose', 1, { coinify: figure(-718000), decompose: figure(200), transmute: figure(90) }],
        ['transmute', 2, { coinify: figure(-718000), decompose: figure(20), transmute: figure(90) }],
    ])('opens %s when it pays best', async (_name, index, profits) => {
        state.profits = profits;
        gameTab = index === 0 ? 2 : 0;
        await press();
        expect(clicks).toEqual([index]);
        expect(state.profitCalls[0]).toEqual([HOLY_MILK, 0, { honorExcludeSellTax: true }]);
    });

    // Measured in game (2026-12-28): the clear ran 55 ms after the press and a zero timer set before it at 83 ms
    it('leaves a tab that cannot take the item, where the game draws the slot in its other place', async () => {
        gameTab = 1;
        slotArea = 'SkillActionDetail_primaryItemSelectorContainer__c';
        await press();
        expect(clicks).toEqual([2]);
    });

    it('on such a tab too, another item or level in the slot is not the pressed one', async () => {
        gameTab = 1;
        slotArea = 'SkillActionDetail_primaryItemSelectorContainer__c';
        pressAlchemize(hashOf(HOLY_MILK));
        document.querySelector('.panel-host .Item_enhancementLevel__e').textContent = '+3';
        await settle();
        expect(clicks).toEqual([]);
    });

    it('still opens the best tab when the game clears the pressed item before any timer runs', async () => {
        game.handleAlchemizeItem.mockImplementation((itemHash) => {
            game.state.alchemyItemOverrideData = { itemHash };
            drawPanel(itemHash);
            queueMicrotask(() => (game.state.alchemyItemOverrideData = null));
        });
        await press();
        expect(clicks).toEqual([2]);
    });

    it('reads the item later when the click never reaches the window', async () => {
        const stop = (event) => event.stopPropagation();
        document.body.addEventListener('click', stop);
        await press();
        document.body.removeEventListener('click', stop);
        expect(clicks).toEqual([2]);
    });

    it('stops listening on the window when turned off', async () => {
        openBest.disable();
        await press();
        expect(clicks).toEqual([]);
    });

    it('breaks a tie in the walk order', async () => {
        state.profits = { coinify: figure(5), decompose: figure(90), transmute: figure(90) };
        await press();
        expect(clicks).toEqual([1]);
    });

    it('opens the least bad action when all lose', async () => {
        state.profits = { coinify: figure(-900), decompose: figure(-20), transmute: figure(-90) };
        await press();
        expect(clicks).toEqual([1]);
    });

    it('does not click a tab that is already the best', async () => {
        gameTab = 2;
        await press();
        expect(clicks).toEqual([]);
    });

    it('opens a floor that beats every complete figure', async () => {
        state.profits = { coinify: figure(10), decompose: figure(5), transmute: unpriced(90) };
        await press();
        expect(clicks).toEqual([2]);
    });

    it('counts a ceiling below the winner as beaten', async () => {
        state.profits = {
            coinify: figure(10),
            decompose: figure(50),
            transmute: figure(40, { hasMissingPrices: true }),
        };
        await press();
        expect(clicks).toEqual([1]);
    });

    it.each([
        ['nothing is priced', { coinify: unpriced(0), decompose: unpriced(5), transmute: unpriced(9) }],
        [
            'a floor below the winner may be higher',
            { coinify: figure(10), decompose: figure(5), transmute: unpriced(1) },
        ],
        [
            'the winner is a ceiling',
            { coinify: figure(1), decompose: figure(2), transmute: figure(9, { hasMissingPrices: true }) },
        ],
        ['one action has no figure', { coinify: figure(1), decompose: figure(2) }],
        ['there are no figures', {}],
    ])("keeps the game's tab when %s", async (_name, profits) => {
        state.profits = profits;
        // A tab no pick can be, so any pick at all would show as a click
        gameTab = 3;
        await press();
        expect(clicks).toEqual([]);
    });

    it('opens the only action an item has', async () => {
        state.items[HOLY_MILK].alchemyDetail = { decomposeItems: [{}] };
        state.profits = { decompose: figure(-5) };
        await press();
        expect(clicks).toEqual([1]);
    });

    it('leaves a refined item with Unrefine alone', async () => {
        state.items[HOLY_MILK].alchemyDetail.unrefineDetail = { baseItemHrid: '/items/milk' };
        await press();
        expect(clicks).toEqual([]);
    });

    it('does not pick an action the alchemy level cannot do', async () => {
        const data = (await import('../../core/data-manager.js')).default;
        const original = data.getInitClientData;
        data.getInitClientData = () => ({
            actionDetailMap: {
                '/actions/alchemy/transmute': { levelRequirement: { skillHrid: '/skills/alchemy', level: 101 } },
            },
        });
        await press();
        data.getInitClientData = original;
        expect(clicks).toEqual([1]);
    });

    it('prices an enhanced copy at its own level', async () => {
        state.inventory.push({ ...state.inventory[0], enhancementLevel: 3, count: 1 });
        await press(HOLY_MILK, 3);
        expect(state.profitCalls[0][1]).toBe(3);
        expect(clicks).toEqual([2]);
    });

    it("chooses after the game's own move off the tab it opened on", async () => {
        game.handleAlchemizeItem.mockImplementation((itemHash) => {
            game.state.alchemyItemOverrideData = { itemHash };
            drawPanel(itemHash);
            setTimeout(() => {
                game.state.alchemyItemOverrideData = null;
                const tabs = [...document.querySelectorAll('[role="tab"]')];
                tabs.forEach((tab, i) => tab.setAttribute('aria-selected', String(i === 1)));
            });
        });
        await press();
        expect(clicks).toEqual([2]);
    });

    it('clicks once for two quick presses', async () => {
        state.evReady = false;
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(300);
        pressAlchemize(hashOf(HOLY_MILK));
        state.evReady = true;
        await settle();
        expect(clicks).toEqual([2]);
    });

    it('leaves a player tab click made during the wait', async () => {
        state.evReady = false;
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(300);
        // The tab the game opened on: choosing it again is still the player's choice
        document.querySelector('[role="tab"]').click();
        state.evReady = true;
        await settle();
        expect(clicks).toEqual([0]);
    });

    it('waits a short time for expected values, then opens', async () => {
        state.evReady = false;
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(400);
        expect(clicks).toEqual([]);
        state.evReady = true;
        await settle();
        expect(clicks).toEqual([2]);
    });

    it('gives up when expected values stay unloaded, and does not move later', async () => {
        state.evReady = false;
        await press();
        state.evReady = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(clicks).toEqual([]);
    });

    it.each([
        ['the setting is turned off', () => (state.settings[SETTING] = false)],
        ['the character switches', () => (state.character = 7)],
        ['the switching event fires', () => state.listeners.character_switching()],
        ['the panel closes', () => document.querySelector('.panel-host').remove()],
        ['the item is gone', () => (state.inventory = [])],
        ['another item is put in the slot', () => document.querySelector('use').setAttribute('href', '#milk')],
        ['the feature is disabled', () => openBest.disable()],
    ])('does nothing when %s during the wait', async (_name, change) => {
        state.evReady = false;
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(300);
        change();
        state.evReady = true;
        await settle();
        expect(clicks).toEqual([]);
    });

    it('settles the wait a cancel cuts short', async () => {
        state.evReady = false;
        const wait = vi.spyOn(openBest, '_expectedValuesReady');
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(300);
        const settled = vi.fn();
        wait.mock.results[0].value.then(settled);
        openBest.disable();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledWith(false);
        wait.mockRestore();
    });

    /** The game's handler, drawing the panel its own way */
    const gameDraws = (draw) =>
        game.handleAlchemizeItem.mockImplementation((itemHash) => {
            game.state.alchemyItemOverrideData = { itemHash };
            draw(itemHash);
            setTimeout(() => (game.state.alchemyItemOverrideData = null));
        });

    it('waits for a panel that mounts late', async () => {
        gameDraws((hash) => setTimeout(() => drawPanel(hash), 200));
        await press();
        expect(clicks).toEqual([2]);
    });

    it('waits for a slot filled late', async () => {
        gameDraws((hash) => {
            drawPanel(hash);
            const use = document.querySelector('use');
            const icon = use.getAttribute('href');
            use.setAttribute('href', '#cheese');
            setTimeout(() => use.setAttribute('href', icon), 200);
        });
        await press();
        expect(clicks).toEqual([2]);
    });

    it.each([
        ['the panel never comes', () => {}],
        ['the panel comes too late', (hash) => setTimeout(() => drawPanel(hash), PANEL_WAIT_MS + 100)],
    ])('gives up when %s', async (_name, draw) => {
        gameDraws(draw);
        await press();
        expect(clicks).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        [
            'the player presses on the panel',
            () => document.querySelector('.SkillActionDetail_alchemyComponent__b').click(),
        ],
        ['the feature is turned off', () => openBest.disable()],
        ['the character switches', () => state.listeners.character_switching()],
    ])('stops waiting for the slot when %s', async (_name, change) => {
        let fill;
        gameDraws((hash) => {
            drawPanel(hash);
            const use = document.querySelector('use');
            const icon = use.getAttribute('href');
            use.setAttribute('href', '#cheese');
            fill = () => use.setAttribute('href', icon);
        });
        pressAlchemize(hashOf(HOLY_MILK));
        await vi.advanceTimersByTimeAsync(100);
        change();
        fill();
        await settle();
        expect(clicks).toEqual([]);
    });

    it('does not catch a toolasha- button inside the item menu', async () => {
        await press(HOLY_MILK, 0, { className: 'toolasha-alchemy-button' });
        expect(clicks).toEqual([]);
    });

    it('does not catch a trip Toolasha makes itself', async () => {
        openAlchemyOnItem(game, { itemHrid: HOLY_MILK, actionType: 'coinify' });
        await settle();
        expect(game.handleAlchemizeItem).toHaveBeenCalled();
        expect(clicks).toEqual([]);
    });

    it('does not catch a Toolasha button inside the item menu', async () => {
        await press(HOLY_MILK, 0, { className: 'mwi-view-action-popup-button' });
        expect(clicks).toEqual([]);
    });

    it('ignores another menu button', async () => {
        game.handleAlchemizeItem.mockImplementation(() => {});
        await press();
        expect(state.profitCalls).toEqual([]);
    });

    it.each([
        ['long after', 500],
        ['before any timer ran', null],
    ])("does not take another part's trip for a menu button pressed %s", async (_name, wait) => {
        const pressed = game.handleAlchemizeItem.getMockImplementation();
        // View Marketplace, say: a game button of the item menu that names no item to alchemize
        game.handleAlchemizeItem.mockImplementation(() => {});
        pressAlchemize(hashOf(HOLY_MILK, 0));
        if (wait) await vi.advanceTimersByTimeAsync(wait);
        game.handleAlchemizeItem.mockImplementation(pressed);

        const own = document.createElement('button');
        own.addEventListener('click', () => game.handleAlchemizeItem(hashOf(HOLY_MILK, 0)));
        document.body.appendChild(own);
        own.click();
        await settle();
        own.remove();
        expect(clicks).toEqual([]);
    });

    it('does nothing when the setting is off', async () => {
        openBest.disable();
        state.settings[SETTING] = false;
        openBest.initialize();
        await press();
        expect(clicks).toEqual([]);
    });
});

describe('Alchemize wants real buyers', () => {
    /** A figure whose one output lists at 1,000 and has this buy offer */
    const sells = (actionType, perHour, bid) => {
        state.book[`/items/${actionType}_out`] = { ask: 1000, bid };
        return figure(perHour, {
            actionType,
            itemHrid: HOLY_MILK,
            actionsPerHour: 100,
            requirementCosts: [{ itemHrid: HOLY_MILK, count: 1 }],
            dropRevenues: [
                { itemHrid: `/items/${actionType}_out`, dropsPerHour: 100, price: 1000, revenuePerHour: 96_000 },
            ],
        });
    };

    beforeEach(() => {
        state.book = {};
        showToast.mockClear();
    });

    it('opens the best action somebody buys from, over a richer one nobody does', async () => {
        state.profits = {
            coinify: sells('coinify', 5, 900),
            decompose: sells('decompose', 20, 900),
            transmute: sells('transmute', 9000, null),
        };
        await press();
        expect(clicks).toEqual([1]);
        expect(showToast).not.toHaveBeenCalled();
    });

    it('opens the best at the asking price when none has buyers, and says so where the panel cannot', async () => {
        state.profits = {
            coinify: figure(-900),
            decompose: sells('decompose', 20, null),
            transmute: sells('transmute', 9000, 300),
        };
        await press();
        expect(clicks).toEqual([2]);
        expect(showToast).toHaveBeenCalledWith('Transmute is best only at the asking price: buyers pay 300/unit.');
    });

    it('opens the action that earns sold to buyers where none with real buyers earns', async () => {
        state.profits = {
            coinify: figure(-5),
            // Loses 7,200 sold to buyers
            decompose: sells('decompose', 60_000, 300),
            // Earns 10,240 sold to buyers
            transmute: sells('transmute', 40_000, 690),
        };
        await press();
        expect(clicks).toEqual([2]);
        expect(showToast).not.toHaveBeenCalled();
    });

    it('leaves saying so to the panel when its profit is shown', async () => {
        state.settings.actionPanel_showProfitDetail = true;
        state.settings.alchemy_profitDisplay = true;
        state.profits = {
            coinify: figure(-900),
            decompose: figure(-5),
            transmute: sells('transmute', 9000, null),
        };
        await press();
        expect(clicks).toEqual([2]);
        expect(showToast).not.toHaveBeenCalled();
    });

    it('says so itself when the alchemy panel figure is turned off', async () => {
        state.settings.actionPanel_showProfitDetail = true;
        state.settings.alchemy_profitDisplay = false;
        state.profits = {
            coinify: figure(-900),
            decompose: figure(-5),
            transmute: sells('transmute', 9000, null),
        };
        await press();
        expect(showToast).toHaveBeenCalledWith('Transmute is best only at the asking price: no buy offers.');
    });

    it('opens the action that earns more even sold straight to buyers, and claims nothing about the asking price', async () => {
        // 69% of the ask: 96,000 of revenue falls to 66,200
        state.profits = {
            coinify: figure(-900),
            decompose: sells('decompose', 7600, 900),
            transmute: sells('transmute', 65_200, 690),
        };
        await press();
        expect(clicks).toEqual([2]);
        expect(showToast).not.toHaveBeenCalled();
        clicks.length = 0;
        // Now it would earn 5,400 sold to buyers, less than Decompose
        state.profits.transmute.profitPerHour = 35_200;
        await press();
        expect(clicks).toEqual([1]);
    });

    it('selling instantly: the richest action, as before', async () => {
        state.settings.profitCalc_pricingMode = 'conservative';
        state.profits = {
            coinify: figure(1),
            decompose: sells('decompose', 20, 900),
            transmute: sells('transmute', 9000, 100),
        };
        await press();
        expect(clicks).toEqual([2]);
    });
});
