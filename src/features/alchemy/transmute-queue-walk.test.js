/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 7,
    gameMode: 'standard',
    inventory: [],
    actions: [],
    details: {},
    dmHandlers: new Map(),
    wsHandlers: new Map(),
    answer: null,
    answers: {},
    protectedCategory: null,
    successRate: 0.6,
    bulk: 1,
    ev: null,
    conservation: 0,
    profits: {},
    characterData: null,
    tabs: [],
    geometry: {},
    asks: {},
    book: {},
    priceListeners: new Set(),
    buyPanel: null,
    settings: {},
    coinifyResult: { successRate: 0.5, requirementCosts: [{ count: 1 }] },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        setSettingValue: (key, value) => {
            state.settings[key] = value;
        },
        onSettingChange: () => () => {},
        Z_FLOATING_PANEL: 1100,
    },
}));
// Geometry kept in memory: what a drag saves is what the next restore reads
vi.mock('../../utils/panel-geometry.js', async (importOriginal) => ({
    ...(await importOriginal()),
    saveGeometry: async (key, geometry) => {
        state.geometry[key] = { ...state.geometry[key], ...geometry };
    },
    saveCollapsed: async (key, collapsed) => {
        state.geometry[key] = { ...state.geometry[key], collapsed };
    },
    wasCollapsed: async (key) => Boolean(state.geometry[key]?.collapsed),
    restoreGeometry: async (panel, key) => {
        const saved = state.geometry[key];
        if (!saved || !panel.isConnected) return;
        panel.style.left = `${saved.left}px`;
        panel.style.top = `${saved.top}px`;
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { get: async () => null, set: async () => {}, tryGet: async () => ({ found: false, value: null }) },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => {
            const set = state.dmHandlers.get(event) || new Set();
            set.add(fn);
            state.dmHandlers.set(event, set);
        },
        off: (event, fn) => state.dmHandlers.get(event)?.delete(fn),
        getCurrentCharacterId: () => state.charId,
        getCurrentCharacterGameMode: () => state.gameMode,
        getInventory: () => state.inventory,
        get characterData() {
            return state.characterData;
        },
        getCurrentActions: () => state.actions,
        getItemDetails: (hrid) => state.details[hrid] || null,
        getInitClientData: () => ({
            actionDetailMap: {
                '/actions/alchemy/transmute': { levelRequirement: { skillHrid: '/skills/alchemy', level: 1 } },
            },
        }),
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 50 }],
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, fn) => {
            const set = state.wsHandlers.get(event) || new Set();
            set.add(fn);
            state.wsHandlers.set(event, set);
        },
        off: (event, fn) => state.wsHandlers.get(event)?.delete(fn),
    },
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPrices: (hrid) => (state.asks[hrid] ? { ask: state.asks[hrid], bid: 1 } : null),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    consumablesPanel: () => state.buyPanel,
}));
vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        priceVersion: 0,
        getPrice: (hrid) => state.book[hrid] ?? null,
        on: (cb) => state.priceListeners.add(cb),
        off: (cb) => state.priceListeners.delete(cb),
    },
}));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: true, initialize: () => {} } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        baseSuccessRateFor: (_type, details) => details?.alchemyDetail?.transmuteSuccessRate || 0,
        getUnderLevelPenalty: (itemLevel) => (itemLevel > 100 ? -2 : 0),
        calculateSuccessRateBreakdown: (base, _c, _t, penalty) => ({ total: Math.max(0, base * (1 + penalty)) }),
        calculateTransmuteAttemptTerms: (_hrid, setup) => ({
            successRate: setup?.actionContext?.rate ?? state.successRate,
            bulkMultiplier: state.bulk,
        }),
        calculateCoinifyProfit: () => state.coinifyResult,
        calculateDecomposeProfit: () => state.coinifyResult,
        // The tooltip's own figures; an item with none listed is a plain winning transmute
        calculateAllProfits: (hrid) =>
            state.profits[hrid] || { transmute: { actionType: 'transmute', profitPerHour: 100, profitPerAction: 10 } },
    },
}));
vi.mock('./alchemy-action-protection.js', () => ({
    default: { protectedCategoryFor: () => state.protectedCategory },
}));
vi.mock('../../utils/action-context.js', () => ({
    // A queued row's saved loadout 5 succeeds less often than the setup new rows are queued with
    resolveLoadoutContext: (_type, id) => ({
        equipment: new Map([['talisman', 'stub']]),
        drinks: [],
        rate: id === 5 ? 0.2 : undefined,
    }),
}));
vi.mock('../actions/panel-loadout-context.js', () => ({ pickedPanelContext: () => null }));
vi.mock('../../utils/talisman-bonuses.js', async (importOriginal) => ({
    ...(await importOriginal()),
    talismanStat: (equipment, stat) =>
        equipment?.get?.('talisman') === 'stub' && stat === 'conservation' ? state.conservation : 0,
}));
vi.mock('../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));
vi.mock('./alchemy-catalyst-mark.js', async (importOriginal) => ({
    ...(await importOriginal()),
    computeCatalystAnswer: (action, selection) => {
        const answer = state.answers[selection.itemHrid] || state.answer;
        return typeof answer === 'function' ? answer(action) : answer;
    },
    requestExpectedValue: () => state.ev?.promise,
}));
vi.mock('./alchemy-tabs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    readAlchemyTabType: () => state.tabs.at(-1) || 'transmute',
}));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAlchemyItem: vi.fn((hrid) => {
        // The game puts the item in the slot
        document.querySelector('[data-test="item"] use')?.setAttribute('href', `/s.svg#${hrid.split('/').pop()}`);
        return { opened: true, selected: true };
    }),
}));
vi.mock('../../utils/alchemy-navigation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    selectAlchemyTab: vi.fn(async () => {}),
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn(() => true) }));
vi.mock('../../utils/react-click.js', async (importOriginal) => ({
    ...(await importOriginal()),
    clickThroughReact: vi.fn(() => 'react'),
}));
vi.mock('./transmute-queue-game.js', async (importOriginal) => ({
    ...(await importOriginal()),
    // The picker's handler is a React prop; here the game draws the chosen catalyst in the slot
    selectCatalyst: vi.fn((_panel, hrid) => {
        const slot = document.querySelector('[class*="catalystItemInputContainer"]');
        slot.innerHTML = `<div class="Item_itemContainer__c"><svg><use href="/s.svg#${hrid.split('/').pop()}"></use></svg></div>`;
        return true;
    }),
}));

const {
    default: walk,
    chooseCatalyst,
    expectedCatalysts,
    ACCEPT_TIMEOUT_MS,
    PROTECT_CONFIRM_MS,
    planCatalystBuys,
    catalystSafeOrder,
} = await import('./transmute-queue-walk.js');
const { classifyTransmuteEntries } = await import('../../utils/transmute-queue-items.js');
const { clickThroughReact } = await import('../../utils/react-click.js');
const { showToast } = await import('../../utils/toast.js');
const { selectCatalyst } = await import('./transmute-queue-game.js');
const { navigateToMarketplace } = await import('../../utils/marketplace-tabs.js');
const { navigateToAlchemyItem } = await import('../../utils/item-navigation.js');
const { selectAlchemyTab } = await import('../../utils/alchemy-navigation.js');
const { default: config } = await import('../../core/config.js');
const { rankCatalystOptions } = await import('./alchemy-catalyst-mark.js');

const INV = '/item_locations/inventory';
const CRYSTAL = '/items/crystal_shard';
const GEM = '/items/star_gem';
const CHEESE = '/items/cheese';
const SWORD = '/items/iron_sword';
const TYPE = '/items/catalyst_of_transmutation';
const PRIME = '/items/prime_catalyst';
const TRANSMUTE = '/actions/alchemy/transmute';
const COINIFY = '/actions/alchemy/coinify';
const CHARM = '/items/basic_ranged_charm';
const profit = (actionType, profitPerHour, extra = {}) => ({ actionType, profitPerHour, profitPerAction: 1, ...extra });

const table = (...drops) => drops.map(([itemHrid, dropRate]) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 }));
const stack = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    itemLocationHrid: INV,
    enhancementLevel,
    count,
    hash: `7::${INV}::${itemHrid}::${enhancementLevel}`,
});
const priced = (none, type, prime) => ({
    options: [
        { key: 'none', hrid: null, profitPerHour: none },
        { key: 'typeSpecific', hrid: TYPE, profitPerHour: type },
        { key: 'prime', hrid: PRIME, profitPerHour: prime },
    ],
    skipped: [],
    missingOutput: false,
    missingTea: false,
});

/** What the game's catalyst slot holds in a drawn panel: by default the player has put the best held catalyst in */
let slotHolds = 'prime_catalyst';

function drawPanel(queueHeader = 'Queued Actions (1/3)', buttons = null) {
    document.body.innerHTML = `
        <div class="Header_queue__x"><div>${queueHeader}</div></div>
        <div class="SkillActionDetail_alchemyComponent__a">
            <div class="SkillActionDetail_itemRequirements__b" data-test="item">
                <div class="Item_itemContainer__c"><svg><use href="/s.svg#nothing"></use></svg></div>
            </div>
            <div class="SkillActionDetail_maxActionCountInput__d"><input value="1" /></div>
            <div class="SkillActionDetail_catalystItemInputContainer__e">${
                slotHolds
                    ? `<div class="Item_itemContainer__c"><svg><use href="/s.svg#${slotHolds}"></use></svg></div>`
                    : '<div class="ItemSelector_emptySlot__f"></div>'
            }</div>
            <div class="SkillActionDetail_buttonsContainer__g">${
                buttons ??
                '<button class="Button_button__h Button_success__6d6kU">Start Now</button>' +
                    '<button class="Button_button__h">Add Queue</button>'
            }</div>
        </div>`;
}

/** The player has the game's catalyst slot hold this item (or nothing) */
const holdInSlot = (name) => {
    document.querySelector('[class*="catalystItemInputContainer"]').innerHTML = name
        ? `<div class="Item_itemContainer__c"><svg><use href="/s.svg#${name}"></use></svg></div>`
        : '<div class="ItemSelector_emptySlot__f"></div>';
};

const walkPanel = () => document.getElementById('mwi-transmute-queue-walk');
const text = () => walkPanel()?.textContent || '';
const press = (role, detail = 1) =>
    walkPanel()
        .querySelector(`[data-role="${role}"]`)
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
const queueLabel = () => walkPanel().querySelector('[data-role="queue"]').textContent;
const skipHidden = () => walkPanel().querySelector('[data-role="skip"]').hidden;
const emitWs = (event, data) => [...(state.wsHandlers.get(event) || [])].forEach((fn) => fn(data));
const emitDm = (event, data) => [...(state.dmHandlers.get(event) || [])].forEach((fn) => fn(data));
const row = (id, itemHrid, catalyst = PRIME, actionHrid = TRANSMUTE) => ({
    id,
    actionHrid,
    primaryItemHash: `7::${INV}::${itemHrid}::0`,
    secondaryItemHash: catalyst ? `7::${INV}::${catalyst}::0` : '',
    hasMaxCount: false,
    maxCount: 0,
});

/** Start a walk and let the step set itself up */
async function startWalk(entries = [CRYSTAL, GEM]) {
    const result = walk.start({ tabName: 'Transmute', entries });
    await vi.advanceTimersByTimeAsync(600);
    return result;
}

beforeEach(() => {
    vi.useFakeTimers();
    state.charId = 7;
    state.gameMode = 'standard';
    state.actions = [];
    state.protectedCategory = null;
    state.successRate = 0.6;
    state.bulk = 1;
    state.ev = null;
    state.conservation = 0;
    state.profits = {};
    state.characterData = null;
    state.tabs = [];
    state.geometry = {};
    slotHolds = 'prime_catalyst';
    walk.collapsed = false;
    state.asks = {};
    state.book = {};
    // Further rounds are on by default in the game; the tests of them turn it on
    state.settings = { inventoryTabs_alchemyQueueRepeat: false };
    state.answers = {};
    state.buyPanel = { startBuyWalk: vi.fn(() => true), dropBuyWalk: vi.fn(() => true) };
    state.answer = priced(100, 200, 300);
    state.details = {
        [CRYSTAL]: {
            name: 'Crystal Shard',
            itemLevel: 10,
            // Transmutes back into itself 10% of the time
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: table([CRYSTAL, 0.1], [GEM, 0.9]),
            },
        },
        [GEM]: {
            name: 'Star Gem',
            itemLevel: 20,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.4, transmuteDropTable: table([CRYSTAL, 1]) },
        },
        [CHEESE]: { name: 'Cheese', itemLevel: 1, alchemyDetail: { bulkMultiplier: 1 } },
        [SWORD]: {
            name: 'Iron Sword',
            itemLevel: 5,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: table([GEM, 1]) },
        },
        [CHARM]: {
            name: 'Basic Ranged Charm',
            itemLevel: 5,
            alchemyDetail: {
                bulkMultiplier: 1,
                isCoinifiable: true,
                decomposeItems: [{ itemHrid: GEM, count: 1 }],
                transmuteSuccessRate: 0.5,
                transmuteDropTable: table([GEM, 1]),
            },
        },
        [TYPE]: { name: 'Catalyst of Transmutation' },
        '/items/catalyst_of_coinification': { name: 'Catalyst of Coinification' },
        [PRIME]: { name: 'Prime Catalyst' },
    };
    state.inventory = [
        stack(CRYSTAL, 20),
        stack(GEM, 5),
        stack(CHEESE, 3),
        stack(SWORD, 1, 3),
        stack(PRIME, 4),
        stack(CHARM, 6),
    ];
    clickThroughReact.mockClear();
    navigateToMarketplace.mockClear();
    drawPanel();
});

afterEach(() => {
    walk.reset();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('which entries a tab offers', () => {
    test('duplicates, enhanced entries, untransmutable items and enhanced-only stacks are sorted out', () => {
        const { items, skipped } = classifyTransmuteEntries(
            [CRYSTAL, CRYSTAL, CHEESE, `${SWORD}+3`, '__linebreak__', SWORD, GEM],
            state.inventory
        );
        expect(items.map((item) => [item.hrid, item.held])).toEqual([
            [CRYSTAL, 20],
            [GEM, 5],
        ]);
        expect(skipped).toEqual([
            { hrid: CHEESE, name: 'Cheese', reason: 'has no alchemy action' },
            { hrid: SWORD, name: 'Iron Sword +3', reason: 'enhanced — only +0 stacks are queued' },
            { hrid: SWORD, name: 'Iron Sword', reason: 'only enhanced copies are held' },
        ]);
    });
});

describe('catalyst choice', () => {
    const owned = (counts) => (hrid) => counts[hrid] || 0;

    test('a held best is put in the slot', () => {
        expect(chooseCatalyst(priced(100, 200, 300), owned({ [PRIME]: 1 }))).toMatchObject({
            pick: PRIME,
            buyHrid: null,
            label: 'Prime Catalyst (best)',
        });
    });

    test('a best not held is named to buy and the best held one goes in', () => {
        expect(chooseCatalyst(priced(100, 200, 300), owned({ [TYPE]: 2 }))).toMatchObject({
            pick: TYPE,
            buyHrid: PRIME,
            label: 'Catalyst of Transmutation (best held)',
        });
        expect(chooseCatalyst(priced(100, 200, 300), owned({}))).toMatchObject({ pick: null, buyHrid: PRIME });
    });

    test('ties, all-ties and unpriced answers never claim a best', () => {
        expect(chooseCatalyst(priced(100, 300, 300), owned({ [TYPE]: 1 })).label).toBe(
            'Catalyst of Transmutation (tied best)'
        );
        expect(chooseCatalyst(priced(100, 100, 100), owned({})).label).toBe('none (no catalyst changes profit)');
        expect(chooseCatalyst({ ...priced(100, 200, 300), options: [] }, owned({})).pick).toBeNull();
        expect(chooseCatalyst({ ...priced(100, 200, 300), missingTea: true }, owned({ [PRIME]: 1 })).label).toBe(
            'Prime Catalyst (best by known prices)'
        );
        expect(rankCatalystOptions(priced(100, 200, 300).options).state).toBe('best');
    });

    test('expected catalysts count the self-returns of an endless row', () => {
        // 20 held, one per action, 10% of successes hand one back: 20 / 0.94 actions × 0.6
        expect(expectedCatalysts({ held: 20, bulk: 1, successRate: 0.6, selfReturn: 0.1 })).toBe(13);
        expect(expectedCatalysts({ held: 20, bulk: 1, successRate: 0 })).toBeNull();
    });
});

describe('the walk', () => {
    test('does not start while the Open loot walk is running', () => {
        const other = document.createElement('div');
        other.id = 'mwi-open-loot-walk';
        other.dataset.active = 'true';
        document.body.appendChild(other);
        expect(walk.start({ tabName: 'Transmute', entries: [] })).toEqual({
            started: false,
            message: 'Stop the Open loot walk first.',
        });
        other.dataset.kind = 'books';
        expect(walk.start({ tabName: 'Transmute', entries: [] }).message).toBe('Stop the Read books walk first.');
        other.dataset.active = 'false';
        expect(walk.start({ tabName: 'Transmute', entries: [] }).message).not.toContain('Open loot');
        other.remove();
    });

    test('a step opens Transmute on the item with ∞ and the best held catalyst, and Queue it presses Add Queue once', async () => {
        await startWalk();
        expect(text()).toContain('Step 1 of 2 · Crystal Shard ×20');
        expect(text()).toContain('Transmute · ∞ · Prime Catalyst (best)');
        expect(text()).toContain('Queue slots: 1 of 3 used');
        expect(document.querySelector('[class*="maxActionCountInput"] input').value).toBe('∞');

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        const [button, options] = clickThroughReact.mock.calls[0];
        expect(button.textContent).toBe('Add Queue');
        expect(options).toEqual({ reactFirst: true });

        state.actions = [row(101, CRYSTAL, PRIME)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        // The next item waits for a press: the alchemy panel still shows the queued one, and nothing more is sent
        expect(text()).toContain('Queued Crystal Shard (Transmute)');
        expect(text()).toContain('Next, step 2 of 2: Star Gem');
        expect(queueLabel()).toBe('Next');
        expect(skipHidden()).toBe(true);
        const { navigateToAlchemyItem } = await import('../../utils/item-navigation.js');
        navigateToAlchemyItem.mockClear();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(navigateToAlchemyItem).not.toHaveBeenCalled();

        press('queue');
        expect(navigateToAlchemyItem).toHaveBeenCalledWith(GEM, 'transmute');
        expect(text()).toContain('Step 2 of 2 · Star Gem ×5');
        expect(queueLabel()).not.toBe('Next');
        expect(skipHidden()).toBe(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a second Queue it while the first waits does not press again', async () => {
        await startWalk();
        press('queue');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('all queued ends Done with the skipped ones listed', async () => {
        await startWalk([CRYSTAL, CHEESE, GEM]);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        state.actions = [row(1, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        press('queue');
        await vi.advanceTimersByTimeAsync(600);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        state.actions = [row(1, CRYSTAL), row(2, GEM)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(walk.active).toBe(false);
        expect(text()).toContain('Done — queued 2, skipped 1.');
        expect(text()).toContain('Skipped Cheese: has no alchemy action');
    });

    describe("another tab's rows", () => {
        test('a matching row that arrives before the press is not this step; the press then adds nothing and says so', async () => {
            await startWalk([CRYSTAL, GEM]);
            // Another tab queued the same item while this step was open and nobody here pressed anything
            state.actions = [row(50, CRYSTAL, PRIME)];
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(text()).toContain('Step 1 of 2 · Crystal Shard');
            expect(walk.queued).toHaveLength(0);

            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).not.toHaveBeenCalled();
            expect(text()).toContain('Crystal Shard was added to the queue since this step opened, not by this walk');
            expect(walk.queued).toHaveLength(0);

            // The next press is the player's own: one press, one row
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
            state.actions = [row(50, CRYSTAL, PRIME), row(51, CRYSTAL, PRIME)];
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(walk.queued.map((item) => item.hrid)).toEqual([CRYSTAL]);
        });

        test('two new rows of the same item after the press cannot be told apart: nothing is counted, no second press', async () => {
            await startWalk([CRYSTAL, GEM]);
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
            state.actions = [row(60, CRYSTAL, PRIME), row(61, CRYSTAL, PRIME)];
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(walk.queued).toHaveLength(0);
            expect(text()).toContain('cannot tell from another tab');
            await vi.advanceTimersByTimeAsync(10_000);
            expect(text()).not.toContain("The game didn't queue it");
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
            expect(walk.queued).toHaveLength(0);
            expect(walk.skipped).toHaveLength(0);
            // Skip is the way on
            press('skip');
            expect(text()).toContain('Step 2 of 2 · Star Gem');
        });

        test('a new row with another level, catalyst or a count is not the row this press asked for', async () => {
            for (const wrong of [
                { ...row(70, CRYSTAL, PRIME), primaryItemHash: `7::${INV}::${CRYSTAL}::3` },
                row(71, CRYSTAL, null),
                { ...row(72, CRYSTAL, PRIME), hasMaxCount: true, maxCount: 40 },
            ]) {
                walk.reset();
                clickThroughReact.mockClear();
                state.actions = [];
                await startWalk([CRYSTAL, GEM]);
                press('queue');
                await vi.advanceTimersByTimeAsync(0);
                emitWs('actions_updated', { endCharacterActions: [wrong] });
                expect(walk.queued).toHaveLength(0);
                expect(text()).toContain('cannot tell from another tab');
            }
        });

        test("another tab's row for a different item or action is ignored while this step waits", async () => {
            await startWalk([CRYSTAL, GEM]);
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            emitWs('actions_updated', { endCharacterActions: [row(80, GEM, PRIME), row(81, CRYSTAL, null, COINIFY)] });
            expect(walk.queued).toHaveLength(0);
            emitWs('actions_updated', { endCharacterActions: [row(80, GEM, PRIME), row(82, CRYSTAL, PRIME)] });
            expect(walk.queued.map((item) => item.hrid)).toEqual([CRYSTAL]);
        });
    });

    test('a best catalyst not held is named with a count and a market link', async () => {
        state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3)];
        await startWalk();
        expect(text()).toContain('∞ · Catalyst of Transmutation (best held)');
        expect(text()).toContain('Best catalyst is Prime Catalyst — you hold none; buy ~13');
        walkPanel().querySelector('[data-role="market"]').click();
        expect(navigateToMarketplace).toHaveBeenCalledWith(PRIME);
    });

    test('a full queue after one row ends the walk with what was not queued', async () => {
        await startWalk([CRYSTAL, GEM]);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        document.querySelector('.Header_queue__x div').textContent = 'Queued Actions (3/3)';
        state.actions = [row(5, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(walk.active).toBe(false);
        expect(text()).toContain('Queue is full — 1 item not queued: Star Gem');
    });

    const header = (value) => (document.querySelector('.Header_queue__x div').textContent = value);
    const queueRow = async (rows) => {
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        state.actions = rows;
        emitWs('actions_updated', { endCharacterActions: rows });
    };
    /** With rounds on, queue both first rounds so the step on screen is Crystal Shard's second */
    const reachRound = async () => {
        state.settings.inventoryTabs_alchemyQueueRepeat = true;
        state.characterData = { characterInfo: { actionQueueCap: 3 } };
        await startWalk();
        await queueRow([row(1, CRYSTAL)]);
        press('queue');
        await vi.advanceTimersByTimeAsync(600);
        await queueRow([row(1, CRYSTAL), row(2, GEM)]);
        press('queue');
        await vi.advanceTimersByTimeAsync(600);
    };
    const fullAtStart = (rows) => async () => {
        header('Queued Actions (3/3)');
        state.actions = rows;
        await startWalk([CRYSTAL, GEM]);
    };

    test.each([
        [
            'reopened while full: an item with a row is not named',
            fullAtStart([row(1, CRYSTAL)]),
            { message: 'Queue is full — 1 item not queued: Star Gem' },
        ],
        ['reopened while full, all queued', fullAtStart([row(1, CRYSTAL), row(2, GEM)]), { message: 'Queue is full.' }],
        [
            'full before a further round',
            async () => {
                await reachRound();
                // The queue has shrunk to the two rows already in it
                state.characterData = { characterInfo: { actionQueueCap: 2 } };
                press('queue');
            },
            { message: 'Queue is full.\n1 repeat round did not fit: Crystal Shard' },
        ],
        [
            'stopped before a further round',
            async () => {
                await reachRound();
                press('stop');
            },
            { message: 'Stopped — queued 2.\n1 repeat round left: Crystal Shard' },
        ],
        [
            'stopped with an item that already has a row',
            async () => {
                state.actions = [row(1, GEM)];
                await startWalk([CRYSTAL, GEM]);
                press('stop');
            },
            { message: 'Stopped — queued 0; not queued: Crystal Shard' },
        ],
        [
            'done, all skipped, one item not held',
            async () => {
                state.inventory = state.inventory.filter((item) => item.itemHrid !== GEM);
                await startWalk([CRYSTAL, CHEESE, GEM]);
                press('skip');
            },
            {
                message: 'Done — queued 0, skipped 2.',
                skipped: ['Skipped Cheese: has no alchemy action', 'Skipped Crystal Shard'],
                fold: '▸ 1 marked item not in your inventory',
                names: 'Star Gem',
            },
        ],
        [
            'done, one item shown in another tab',
            async () => {
                const elsewhere = [
                    { entry: GEM, tabName: 'Test Tab 1' },
                    { entry: CHEESE, tabName: 'Test Tab 1' },
                ];
                walk.start({ tabName: 'Transmute', entries: [CRYSTAL], elsewhere });
                await vi.advanceTimersByTimeAsync(600);
                press('skip');
            },
            {
                message: 'Done — queued 0, skipped 1.',
                skipped: ['Skipped Crystal Shard'],
                fold: '▸ 1 item shown in another tab',
                names: 'Star Gem: shown in Test Tab 1',
            },
        ],
    ])('the ending says exactly what happened: %s', async (_label, run, expected) => {
        await run();
        const all = (role) => [...walkPanel().querySelectorAll(`[data-role="${role}"]`)].map((el) => el.textContent);
        expect(walk.active).toBe(false);
        expect(all('status')).toEqual([expected.message]);
        expect(all('skipped')).toEqual(expected.skipped || []);
        const fold = walkPanel().querySelector('[data-role="missing-toggle"]');
        expect(fold.hidden ? undefined : fold.textContent).toBe(expected.fold);
        if (!expected.fold) return;
        fold.click();
        expect(all('missing-names')).toEqual([expected.names]);
    });

    test('no new row in time says the game did not queue it; a late row then counts without a second press', async () => {
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(ACCEPT_TIMEOUT_MS);
        expect(text()).toContain("The game didn't queue it — try Queue it again.");

        state.actions = [row(9, CRYSTAL)];
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        expect(text()).toContain('Next, step 2 of 2: Star Gem');
    });

    test('a row for another item is not this step', async () => {
        await startWalk();
        emitWs('actions_updated', { endCharacterActions: [row(2, GEM)] });
        expect(text()).toContain('Step 1 of 2 · Crystal Shard');
    });

    test('an item already queued for the same action is skipped as already queued; another action does not skip it', async () => {
        state.actions = [row(1, CRYSTAL), row(2, GEM, null, COINIFY)];
        await startWalk();
        expect(text()).toContain('Step 2 of 2 · Star Gem');
        expect(text()).toContain('Skipped Crystal Shard: already queued');
        walk.reset();
        // The same item under a different action: not skipped
        state.actions = [row(1, CRYSTAL, null, COINIFY)];
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Step 1 of 1 · Crystal Shard');
        expect(walk.skipped).toHaveLength(0);
    });

    test('a row the player queues by hand while an earlier step is open skips that step when it is reached', async () => {
        await startWalk([CRYSTAL, GEM]);
        state.actions = [row(5, GEM)];
        press('skip');
        await vi.advanceTimersByTimeAsync(0);
        expect(text()).toContain('Skipped Star Gem: already queued');
        expect(walk.active).toBe(false);
        expect(text()).toContain('skipped 2');
    });

    test('a row present at login but gone from the current queue does not skip the item', async () => {
        // characterData.characterActions is the login snapshot and never updates
        state.characterData = { characterActions: [row(5, CRYSTAL)], characterInfo: { actionQueueCap: 5 } };
        state.actions = [];
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Step 1 of 1 · Crystal Shard');
        expect(walk.skipped).toHaveLength(0);
    });

    test('Skip moves on and Stop ends with what is left', async () => {
        await startWalk([CRYSTAL, GEM]);
        press('skip');
        expect(text()).toContain('Step 2 of 2 · Star Gem');
        press('stop');
        expect(walk.active).toBe(false);
        expect(text()).toContain('Stopped — queued 0; not queued: Star Gem');
        expect(text()).toContain('Skipped Crystal Shard');
        press('stop');
        expect(walkPanel()).toBeNull();
    });

    test('an item that leaves the bag before it is queued is skipped with a reason', async () => {
        await startWalk();
        state.inventory = [stack(GEM, 5), stack(PRIME, 4)];
        emitDm('items_updated');
        expect(text()).toContain('Crystal Shard: left the inventory');
        expect(text()).toContain('Next, step 2 of 2: Star Gem');
        press('queue');
        expect(text()).toContain('Step 2 of 2 · Star Gem ×5');
        expect(text()).toContain('Skipped Crystal Shard: left the inventory');
    });

    test('Stop and a character switch both end the walk while it waits for Next', async () => {
        const queueFirst = async () => {
            state.actions = [];
            await startWalk();
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            state.actions = [row(1, CRYSTAL)];
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(queueLabel()).toBe('Next');
        };
        await queueFirst();
        press('stop');
        expect(text()).toContain('Stopped — queued 1; not queued: Star Gem');
        expect(text()).toContain('Queued: Crystal Shard (Transmute)');

        walk.reset();
        await queueFirst();
        emitDm('character_switching');
        expect(walk.active).toBe(false);
        expect(text()).toContain('Character switched — the walk ended.');
    });

    test('Next keeps the height the step had, so it sits where Queue it was', async () => {
        await startWalk();
        const body = walkPanel().querySelector('[data-role="body"]');
        Object.defineProperty(body, 'offsetHeight', { configurable: true, value: 96 });
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(body.style.minHeight).toBe('');
        state.actions = [row(1, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(body.style.minHeight).toBe('96px');
        press('queue');
        expect(body.style.minHeight).toBe('');
    });

    test('the next item is checked when Next is pressed: one gone meanwhile is skipped', async () => {
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        state.actions = [row(1, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        state.inventory = [stack(PRIME, 4)];
        emitDm('items_updated');
        expect(queueLabel()).toBe('Next');
        press('queue');
        expect(walk.active).toBe(false);
        expect(text()).toContain('Done — queued 1, skipped 1.');
    });

    test('a character switch ends the walk and drops its listeners', async () => {
        await startWalk();
        emitDm('character_switching');
        expect(walk.active).toBe(false);
        expect(text()).toContain('Character switched — the walk ended.');
        expect(state.wsHandlers.get('actions_updated')?.size || 0).toBe(0);
    });

    test('a tab with nothing transmutable says so and does not start', () => {
        const result = walk.start({ tabName: 'Junk', entries: [CHEESE, `${SWORD}+3`] });
        expect(result).toMatchObject({ started: false, shown: true });
        expect(text()).toContain('Nothing in Junk can be queued for alchemy now.');
        expect(text()).toContain('Skipped Cheese: has no alchemy action');
    });

    test('an item the alchemy level cannot succeed on is skipped before the walk starts', async () => {
        state.details[GEM].itemLevel = 150;
        await startWalk();
        expect(text()).toContain('Step 1 of 1 · Crystal Shard');
        expect(text()).toContain('Skipped Star Gem: alchemy level too low to succeed');
    });

    test('a protected category takes two presses: the first arms and sends nothing, the second queues once', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('Protected category (Resource)! Press Queue it again to confirm.');

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        expect(clickThroughReact.mock.calls[0][0].textContent).toBe('Add Queue');
        expect(text()).not.toContain('Skipped Crystal Shard');
        state.actions = [row(3, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(text()).toContain('Next, step 2 of 2: Star Gem');
    });

    test('the buttons keep their place between idle and confirm: the status line is always there', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        const layout = () => {
            const body = walkPanel().querySelector('[data-role="body"]');
            const roles = [...body.children].map((el) => el.dataset.role);
            const status = body.querySelector('[data-role="status"]');
            const buttons = walkPanel().querySelector('[data-role="buttons"]');
            return {
                roles,
                minHeight: status?.style.minHeight,
                buttonsAfterBody: buttons.previousElementSibling === body,
                buttons: [...buttons.children].map((b) => `${b.dataset.role}:${b.hidden}`),
            };
        };
        const idle = layout();
        expect(idle.roles).toContain('status');
        expect(idle.minHeight).toBe('2.8em');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(text()).toContain('to confirm');
        expect(layout()).toEqual(idle);
    });

    test('the buy count scales the self-return by the bulk multiplier, as the profit calculator does', async () => {
        // 100 held, 10 per action, 60% success, half of successes hand back one copy per bulk item:
        // 100 / (10 - 0.6 * 0.5 * 10) actions = 14.29, × 0.6 = 8.57 → 9 (7 when the return was not scaled)
        state.bulk = 10;
        state.details[CRYSTAL].alchemyDetail = {
            bulkMultiplier: 10,
            transmuteSuccessRate: 0.5,
            transmuteDropTable: table([CRYSTAL, 0.5], [GEM, 0.5]),
        };
        state.inventory = [stack(CRYSTAL, 100), stack(TYPE, 3)];
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Best catalyst is Prime Catalyst — you hold none; buy ~9');
    });

    test('a catalyst bought mid-step is taken up on items_updated: the hint goes and the slot gets it', async () => {
        state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3)];
        await startWalk();
        expect(text()).toContain('you hold none');
        state.inventory = [...state.inventory, stack(PRIME, 13)];
        emitDm('items_updated');
        expect(text()).toContain('∞ · Prime Catalyst (best)');
        expect(text()).not.toContain('you hold none');
        await vi.advanceTimersByTimeAsync(600);
        expect(document.querySelector('[class*="catalystItemInputContainer"] use').getAttribute('href')).toContain(
            'prime_catalyst'
        );
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('the ranking is worked out again once the expected-value calculator has run', async () => {
        let resolve;
        state.ev = { promise: new Promise((r) => (resolve = r)) };
        // Before: essence drops unpriced, every option earns the same
        state.answer = priced(100, 100, 100);
        await startWalk();
        expect(text()).toContain('∞ · no catalyst');
        state.answer = priced(100, 200, 300);
        resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(text()).toContain('∞ · Prime Catalyst (best)');
    });

    test('an items_updated that changes nothing leaves an armed protection confirm alone', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        emitDm('items_updated');
        expect(text()).toContain('to confirm');
        await vi.advanceTimersByTimeAsync(100);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test("the buy count leaves out the catalysts the talisman's Conservation keeps", async () => {
        // 1,000 held, one per action, 60% success, no self-return, 25% Conservation: 600 × 0.75 = 450
        state.details[CRYSTAL].alchemyDetail = {
            bulkMultiplier: 1,
            transmuteSuccessRate: 0.5,
            transmuteDropTable: table([GEM, 1]),
        };
        state.inventory = [stack(CRYSTAL, 1000), stack(TYPE, 3)];
        state.conservation = 0.25;
        await startWalk([CRYSTAL]);
        expect(text()).toContain('you hold none; buy ~450');
        expect(expectedCatalysts({ held: 1000, bulk: 1, successRate: 0.6, conservation: 0.25 })).toBe(450);
    });

    test('an unprotected item queues on the first press', async () => {
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        expect(text()).not.toContain('Protected category');
    });

    test('Skip resets the arming: the next item starts unarmed', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(100);
        press('skip');
        await vi.advanceTimersByTimeAsync(600);
        expect(text()).toContain('Step 2 of 2 · Star Gem');
        expect(text()).not.toContain('press Queue it again');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('to confirm');
    });

    test('Enter held on Queue it is one press; let go and pressed again it queues', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue', 0);
        await vi.advanceTimersByTimeAsync(500);
        press('queue', 0);
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1100);
        press('queue', 0);
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('the arming lapses after the confirm window', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(PROTECT_CONFIRM_MS + 10);
        expect(text()).not.toContain('to confirm');
        expect(text()).toContain('Confirm window passed — press Queue it again');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
    });

    test('a strip whose Add Queue cannot be told from Start Now is never pressed', async () => {
        drawPanel('Queued Actions (0/3)', '<button class="Button_button__h Button_success__6d6kU">Start Now</button>');
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('press Add Queue yourself');
    });

    test('an unreadable queue header reads unknown, never full', async () => {
        drawPanel('Queue');
        await startWalk();
        expect(text()).toContain('Queue slots: unknown');
        expect(walk.active).toBe(true);
    });
    test('a charm-like item queues Coinify: its tab, its catalyst, its row', async () => {
        state.profits[CHARM] = {
            coinify: profit('coinify', 5_000_000),
            transmute: profit('transmute', -376_100_000),
        };
        const { selectAlchemyTab } = await import('../../utils/alchemy-navigation.js');
        const { navigateToAlchemyItem } = await import('../../utils/item-navigation.js');
        selectAlchemyTab.mockClear();
        navigateToAlchemyItem.mockClear();
        state.answer = {
            options: [
                { key: 'none', hrid: null, profitPerHour: 1 },
                { key: 'typeSpecific', hrid: '/items/catalyst_of_coinification', profitPerHour: 5 },
                { key: 'prime', hrid: PRIME, profitPerHour: 2 },
            ],
            skipped: [],
            missingOutput: false,
            missingTea: false,
        };
        state.inventory = [stack(CHARM, 6), stack('/items/catalyst_of_coinification', 2)];
        holdInSlot('catalyst_of_coinification');
        await startWalk([CHARM]);
        expect(text()).toContain('Step 1 of 1 · Basic Ranged Charm ×6');
        expect(text()).toContain('Coinify · ∞ · Catalyst of Coinification (best)');
        expect(text()).not.toContain('lose here');
        expect(navigateToAlchemyItem).toHaveBeenCalledWith(CHARM, 'coinify');
        expect(selectAlchemyTab.mock.calls[0][0]).toBe('coinify');

        // The panel still shows another tab: the walk says which one to open
        state.tabs = ['transmute'];
        await vi.advanceTimersByTimeAsync(300);
        expect(text()).toContain('Open the Coinify tab.');
        state.tabs = ['coinify'];
        await vi.advanceTimersByTimeAsync(300);

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        // A transmute row for the item is not this step's; the coinify row is
        emitWs('actions_updated', { endCharacterActions: [row(1, CHARM, null, TRANSMUTE)] });
        expect(walk.active).toBe(true);
        emitWs('actions_updated', {
            endCharacterActions: [row(2, CHARM, '/items/catalyst_of_coinification', COINIFY)],
        });
        expect(walk.active).toBe(false);
        expect(text()).toContain('Queued: Basic Ranged Charm (Coinify)');
    });

    test('an item whose best action is Transmute still transmutes, and the summary names the action', async () => {
        state.profits[CHARM] = { coinify: profit('coinify', 10), transmute: profit('transmute', 900) };
        await startWalk([CHARM, CRYSTAL]);
        expect(text()).toContain('Transmute · ∞ · Prime Catalyst (best)');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        emitWs('actions_updated', { endCharacterActions: [row(1, CHARM)] });
        await vi.advanceTimersByTimeAsync(600);
        // Crystal Shard has no listed figures beyond the default winning transmute
        press('queue');
        await vi.advanceTimersByTimeAsync(600);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        emitWs('actions_updated', { endCharacterActions: [row(1, CHARM), row(2, CRYSTAL)] });
        expect(text()).toContain('Queued: Basic Ranged Charm (Transmute), Crystal Shard (Transmute)');
    });

    test('a partial floor that beats the complete figure ranks first; one below it, or a tea ceiling, ranks after', async () => {
        const partial = { unpricedOutputs: ['/items/x'] };
        state.tabs = ['transmute'];
        state.profits[CHARM] = {
            coinify: profit('coinify', -2_000),
            transmute: profit('transmute', 9_000, partial),
        };
        await startWalk([CHARM]);
        // The Codex example: Transmute's floor is already a gain, so there is no loss claim
        expect(text()).toContain('Transmute · ∞');
        expect(text()).not.toContain('lose here');
        expect(text()).toContain('Profit not fully priced (≥ 9.0K/hr)');
        walk.reset();

        state.profits[CHARM] = { coinify: profit('coinify', 5_000), transmute: profit('transmute', 2_000, partial) };
        await startWalk([CHARM]);
        expect(text()).toContain('Coinify · ∞');
        walk.reset();

        // A tea ceiling is no lower bound: it never outranks a complete figure
        state.profits[CHARM] = {
            coinify: profit('coinify', 50),
            transmute: profit('transmute', 9_000, { hasMissingPrices: true }),
        };
        await startWalk([CHARM]);
        expect(text()).toContain('Coinify · ∞');
    });

    test('ties between complete figures keep Coinify, Decompose, Transmute order', async () => {
        state.profits[CHARM] = { decompose: profit('decompose', 50), transmute: profit('transmute', 50) };
        await startWalk([CHARM]);
        expect(text()).toContain('Decompose · ∞');
    });

    test('a complete loss next to a partial negative floor makes no loss claim', async () => {
        const partial = { unpricedOutputs: ['/items/x'] };
        state.profits[CHARM] = {
            coinify: profit('coinify', -2_000),
            decompose: profit('decompose', -9_000),
            transmute: profit('transmute', -500, partial),
        };
        await startWalk([CHARM]);
        expect(text()).not.toContain('lose here');
        expect(walkPanel().querySelector('[data-role="skip"]').dataset.variant).toBe('quiet');
    });

    test('when every action loses the step warns, Skip is the highlighted button, and Queue it still works', async () => {
        state.profits[CHARM] = {
            coinify: profit('coinify', -2_000),
            decompose: profit('decompose', -9_000),
            transmute: profit('transmute', -376_100_000),
        };
        state.tabs = ['coinify'];
        await startWalk([CHARM]);
        expect(text()).toContain('All alchemy actions lose here (best: Coinify -2.0K/hr)');
        expect(text()).toContain('Coinify · ∞');
        const skipBg = walkPanel().querySelector('[data-role="skip"]').style.background;
        const queueBg = walkPanel().querySelector('[data-role="queue"]').style.background;
        expect(skipBg).not.toBe(queueBg);
        expect(walkPanel().querySelector('[data-role="skip"]').dataset.variant).toBe('primary');
        expect(walkPanel().querySelector('[data-role="queue"]').dataset.variant).toBe('quiet');

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test("the buy count of a Coinify step has no self-return and uses that action's own success rate", async () => {
        state.profits[CHARM] = { coinify: profit('coinify', 5) };
        state.coinifyResult = { successRate: 0.5, requirementCosts: [{ count: 2 }] };
        state.answer = {
            options: [
                { key: 'none', hrid: null, profitPerHour: 1 },
                { key: 'typeSpecific', hrid: '/items/catalyst_of_coinification', profitPerHour: 5 },
                { key: 'prime', hrid: PRIME, profitPerHour: 2 },
            ],
            skipped: [],
            missingOutput: false,
            missingTea: false,
        };
        state.inventory = [stack(CHARM, 100)];
        await startWalk([CHARM]);
        // 100 held, two per action: 50 actions at 50% success
        expect(text()).toContain('Best catalyst is Catalyst of Coinification — you hold none; buy ~25');
    });

    test('the walk panel and a Coinify-only item: Decompose or Coinify items without a transmute table are taken', () => {
        state.details[CHEESE] = { name: 'Cheese', alchemyDetail: { isCoinifiable: true } };
        const { items } = classifyTransmuteEntries([CHEESE], state.inventory);
        expect(items.map((item) => [item.hrid, item.actions])).toEqual([[CHEESE, ['coinify']]]);
    });

    test('the queue slots come from the character data when the header is not drawn', async () => {
        drawPanel('');
        state.characterData = { characterInfo: { actionQueueCap: 611 } };
        state.actions = [{ id: 1, actionHrid: '/actions/combat/fly', partyID: 0 }];
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Queue slots: 1 of 611 used');
    });

    test('a party row is not counted, and a missing cap falls back to the header, then unknown', async () => {
        state.characterData = { characterInfo: { actionQueueCap: 5 } };
        state.actions = [
            { id: 1, actionHrid: '/actions/combat/fly', partyID: 9 },
            { id: 2, actionHrid: '/actions/combat/fly', partyID: 0 },
        ];
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Queue slots: 1 of 5 used');
        walk.reset();
        state.characterData = { characterInfo: {} };
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Queue slots: 1 of 3 used');
        walk.reset();
        drawPanel('Queue');
        await startWalk([CRYSTAL]);
        expect(text()).toContain('Queue slots: unknown');
    });

    test('a full queue by the character data ends the walk', async () => {
        drawPanel('');
        state.characterData = { characterInfo: { actionQueueCap: 2 } };
        state.actions = [row(1, GEM), row(2, GEM)];
        await startWalk([CRYSTAL]);
        expect(walk.active).toBe(false);
        expect(text()).toContain('Queue is full');
    });

    describe('the walk panel', () => {
        const drag = (to) => {
            const handle = walkPanel().querySelector('[data-role="handle"]');
            // makeDraggable listens for pointer events; happy-dom's MouseEvent carries pointerId as undefined
            const pointer = (target, type, x, y) => {
                const event = new Event(type, { bubbles: true });
                Object.assign(event, { clientX: x, clientY: y, button: 0, pointerId: 1 });
                target.dispatchEvent(event);
            };
            pointer(handle, 'pointerdown', 10, 10);
            pointer(document, 'pointermove', to.left + 10, to.top + 10);
            pointer(document, 'pointerup', to.left + 10, to.top + 10);
        };

        test('sits in the floating-panel band, above the game text', async () => {
            await startWalk([CRYSTAL]);
            expect(Number(walkPanel().style.zIndex)).toBeGreaterThanOrEqual(1100);
        });

        test('nothing saved: centered', async () => {
            await startWalk([CRYSTAL]);
            expect(walkPanel().style.left).toMatch(/px$/);
            expect(state.geometry['transmute-queue-walk']).toBeUndefined();
        });

        test('a drag holds through a step change and the next walk opens where it was left', async () => {
            await startWalk([CRYSTAL, GEM]);
            drag({ left: 300, top: 200 });
            await vi.advanceTimersByTimeAsync(0);
            expect(walkPanel().style.left).toBe('300px');
            expect(walkPanel().style.top).toBe('200px');
            expect(state.geometry['transmute-queue-walk']).toEqual({ left: 300, top: 200 });
            press('skip');
            await vi.advanceTimersByTimeAsync(600);
            expect(walkPanel().style.left).toBe('300px');
            expect(walkPanel().style.top).toBe('200px');
            walk.reset();
            await startWalk([CRYSTAL]);
            await vi.advanceTimersByTimeAsync(0);
            expect(walkPanel().style.left).toBe('300px');
            expect(walkPanel().style.top).toBe('200px');
        });
    });

    describe('a stack smaller than one action takes', () => {
        test('is skipped, with no step and no catalysts to buy for an action the game cannot run', async () => {
            state.details[CRYSTAL].alchemyDetail.bulkMultiplier = 10;
            state.inventory = [stack(CRYSTAL, 5), stack(GEM, 5), stack(TYPE, 3)];
            state.asks[PRIME] = 1000;
            const count = () =>
                Number(/×(\d+)/.exec(walkPanel().querySelector('[data-role="buy-item"]').textContent)[1]);
            await startWalk([CRYSTAL, GEM]);
            const both = count();
            walk.reset();
            await startWalk([GEM]);
            expect(both).toBe(count());
            walk.reset();
            state.asks = {};
            await startWalk([CRYSTAL, GEM]);
            expect(walk.skipped.some((item) => item.hrid === CRYSTAL)).toBe(true);
            expect(walk.currentStep().hrid).toBe(GEM);
        });

        test('expectedCatalysts counts whole actions only', () => {
            expect(expectedCatalysts({ held: 5, bulk: 10, successRate: 0.5 })).toBe(0);
            expect(expectedCatalysts({ held: 25, bulk: 10, successRate: 1 })).toBe(2);
        });
    });

    describe('the catalyst buy step', () => {
        const heldTypeOnly = () => {
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3)];
        };

        test('two steps wanting one catalyst are summed into one line with its cost, before step 1', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            expect(text()).toContain('Before step 1 of 2: buy catalysts for this walk');
            const lines = [...walkPanel().querySelectorAll('[data-role="buy-item"]')];
            expect(lines).toHaveLength(1);
            const count = Number(/×(\d+)/.exec(lines[0].textContent)[1]);
            // 13 for the crystal stack alone (see the buy-count test above); the gem stack adds its own
            expect(count).toBeGreaterThan(13);
            expect(lines[0].textContent).toContain('Prime Catalyst');
            expect(text()).toContain('Total ~');
            expect(walk.steps.every((step) => step.status === 'pending')).toBe(true);
            expect(walk.skipped).toHaveLength(0);
        });

        describe('the queue rows free now', () => {
            const crystalOnly = () =>
                Number(/×(\d+)/.exec(walkPanel().querySelector('[data-role="buy-item"]').textContent)[1]);

            test('steps past the free rows are left out of the offer, and the panel says so', async () => {
                heldTypeOnly();
                state.asks[PRIME] = 1000;
                drawPanel('');
                state.characterData = { characterInfo: { actionQueueCap: 3 } };
                // Two rows used by other items: one row free, so only the first step can be queued
                state.actions = [row(1, SWORD), row(2, CHEESE)];
                await startWalk([CRYSTAL, GEM]);
                expect(crystalOnly()).toBe(13);
                expect(text()).toContain('Left out: catalysts for the last 1 step. Only 1 queue row is free');
            });

            test('with room for every step nothing is left out, and an unknown queue size is not bounded', async () => {
                heldTypeOnly();
                state.asks[PRIME] = 1000;
                drawPanel('');
                state.characterData = { characterInfo: { actionQueueCap: 5 } };
                state.actions = [];
                await startWalk([CRYSTAL, GEM]);
                expect(crystalOnly()).toBeGreaterThan(13);
                expect(text()).not.toContain('Left out');
                walk.reset();

                // Character data not loaded and no header on the page: unknown, never read as zero free rows
                state.characterData = null;
                await startWalk([CRYSTAL, GEM]);
                expect(crystalOnly()).toBeGreaterThan(13);
                expect(text()).not.toContain('Left out');
            });

            test('a step already queued takes no row; rows queued elsewhere shrink the offer while it is open', async () => {
                heldTypeOnly();
                state.asks[PRIME] = 1000;
                drawPanel('');
                state.characterData = { characterInfo: { actionQueueCap: 4 } };
                state.actions = [row(1, GEM, null, COINIFY)];
                await startWalk([CRYSTAL, GEM]);
                const both = crystalOnly();
                expect(text()).not.toContain('Left out');
                // Another tab fills the queue down to one free row
                state.actions = [row(1, GEM, null, COINIFY), row(2, SWORD), row(3, CHEESE)];
                emitWs('actions_updated', { endCharacterActions: state.actions });
                expect(crystalOnly()).toBe(13);
                expect(crystalOnly()).toBeLessThan(both);
                expect(text()).toContain('Left out: catalysts for the last 1 step');
            });
        });

        test('holding one copy of the best catalyst still offers the rest, and a partial purchase still shows what is left', async () => {
            state.inventory = [stack(CRYSTAL, 20), stack(PRIME, 1)];
            state.asks[PRIME] = 1000;
            await startWalk([CRYSTAL]);
            // 13 are needed for the 20 crystal shards (see the buy-count test); 1 is held
            expect(walkPanel().querySelector('[data-role="buy-item"]').textContent).toContain('×12');
            state.inventory = [stack(CRYSTAL, 20), stack(PRIME, 8)];
            emitDm('items_updated', {});
            expect(walkPanel().querySelector('[data-role="buy-item"]').textContent).toContain('×5');
            expect(text()).toContain('Before step 1');
        });

        test('a stack that halves during the buy step shrinks the offer; one that empties is left out', async () => {
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 20), stack(TYPE, 3)];
            state.asks[PRIME] = 1000;
            await startWalk([CRYSTAL, GEM]);
            const count = () =>
                Number(/×(\d+)/.exec(walkPanel().querySelector('[data-role="buy-item"]').textContent)[1]);
            const before = count();
            state.inventory = [stack(CRYSTAL, 10), stack(GEM, 20), stack(TYPE, 3)];
            emitDm('items_updated', {});
            const halved = count();
            expect(halved).toBeLessThan(before);
            state.inventory = [stack(CRYSTAL, 0), stack(GEM, 20), stack(TYPE, 3)];
            emitDm('items_updated', {});
            const without = count();
            expect(without).toBeLessThan(halved);
            // Only the gem stack is left in the plan: the same figure a walk over the gems alone offers
            walk.reset();
            await startWalk([GEM]);
            expect(count()).toBe(without);
        });

        test('an Iron Cow character is offered no catalyst to buy and no market link', async () => {
            state.gameMode = 'ironcow';
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            expect(text()).toContain('Step 1 of 2');
            expect(text()).not.toContain('buy catalysts for this walk');
            expect(walkPanel().querySelector('[data-role="market"]')).toBeNull();
            expect(walk.currentStep().catalyst.buyHrid).toBeNull();
        });

        test('a total that leaves out a catalyst with no seller is marked a minimum', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            expect(text()).not.toContain('≥');
            walk.buy.items.push({ hrid: TYPE, count: 2, ask: null, cost: null });
            walk._render();
            expect(walkPanel().querySelector('[data-role="buy-total"]').textContent).toContain('≥ ~');
        });

        test('nothing short goes straight to step 1, and so does a catalyst with no seller', async () => {
            heldTypeOnly();
            await startWalk();
            expect(text()).toContain('Step 1 of 2');
            expect(text()).not.toContain('buy catalysts for this walk');
            walk.reset();
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3), stack(PRIME, 1000)];
            state.asks[PRIME] = 1000;
            await startWalk();
            expect(text()).toContain('Step 1 of 2');
        });

        test('held copies are subtracted and an unsold catalyst is listed as no seller, not summed', () => {
            const owned = (hrid) => ({ a: 4, b: 0 })[hrid] || 0;
            const ask = (hrid) => ({ a: 10, b: null })[hrid] ?? null;
            const plan = planCatalystBuys(
                [
                    { hrid: 'a', count: 5 },
                    { hrid: 'a', count: 3 },
                    { hrid: 'b', count: 2 },
                    { hrid: 'c', count: 1 },
                ],
                (hrid) => (hrid === 'c' ? 9 : owned(hrid)),
                ask
            );
            expect(plan).toEqual([
                { hrid: 'a', count: 4, ask: 10, cost: 40 },
                { hrid: 'b', count: 2, ask: null, cost: null },
            ]);
        });

        test('Skip goes to step 1 without counting a skipped item', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            press('skip');
            await vi.advanceTimersByTimeAsync(600);
            expect(text()).toContain('Step 1 of 2');
            expect(walk.skipped).toHaveLength(0);
        });

        test('Buy hands the list to the buy walk; Continue then starts step 1', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            press('queue');
            expect(state.buyPanel.startBuyWalk).toHaveBeenCalledTimes(1);
            const [queue] = state.buyPanel.startBuyWalk.mock.calls[0];
            expect(queue).toHaveLength(1);
            expect(queue[0].itemHrid).toBe(PRIME);
            expect(text()).toContain('Buying');
            expect(walkPanel().querySelector('[data-role="queue"]').textContent).toBe('Continue');
            press('queue');
            await vi.advanceTimersByTimeAsync(600);
            expect(text()).toContain('Step 1 of 2');
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test('buying everything moves on by itself', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            press('queue');
            state.inventory = [...state.inventory, stack(PRIME, 1000)];
            emitDm('items_updated', {});
            await vi.advanceTimersByTimeAsync(600);
            expect(text()).toContain('Step 1 of 2');
            expect(text()).toContain('∞ · Prime Catalyst');
        });

        test('no buy walk in the page: a toast, and the walk goes on', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            state.buyPanel = null;
            await startWalk();
            press('queue');
            await vi.advanceTimersByTimeAsync(600);
            expect(showToast).toHaveBeenCalledTimes(1);
            expect(text()).toContain('Step 1 of 2');
        });

        test('Stop in the buy step ends the walk with nothing queued', async () => {
            heldTypeOnly();
            state.asks[PRIME] = 1000;
            await startWalk();
            press('stop');
            expect(walk.active).toBe(false);
            expect(text()).toContain('Stopped — queued 0');
        });
    });

    describe('the alchemy panel gone or on another item', () => {
        const navigated = async () => (await import('../../utils/item-navigation.js')).navigateToAlchemyItem;

        test('panel gone: Queue it asks the game to open it again, and queues only on the next press', async () => {
            await startWalk([CRYSTAL, GEM]);
            const navigate = await navigated();
            // The player went to the Shop: the alchemy panel left the page
            const gamePage = [...document.body.children].filter((el) => el.id !== 'mwi-transmute-queue-walk');
            gamePage.forEach((el) => el.remove());
            await vi.advanceTimersByTimeAsync(9000);
            navigate.mockClear();
            walk.steps[0].openedAt = Date.now() - 20000;
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(navigate).toHaveBeenCalledWith(CRYSTAL, 'transmute');
            expect(clickThroughReact).not.toHaveBeenCalled();
            document.body.append(...gamePage);
            await vi.advanceTimersByTimeAsync(600);
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
        });

        test('panel on a different item: Queue it selects the step item again and does not press', async () => {
            await startWalk([CRYSTAL, GEM]);
            const navigate = await navigated();
            document.querySelector('[data-test="item"] use').setAttribute('href', '/s.svg#other');
            walk.steps[0].openedAt = Date.now() - 20000;
            navigate.mockClear();
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(navigate).toHaveBeenCalledWith(CRYSTAL, 'transmute');
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test('it never opens: after the window the panel says so and offers Open Alchemy again', async () => {
            await startWalk([CRYSTAL, GEM]);
            const navigate = await navigated();
            [...document.body.children]
                .filter((el) => el.id !== 'mwi-transmute-queue-walk')
                .forEach((el) => el.remove());
            await vi.advanceTimersByTimeAsync(9000);
            expect(text()).toContain('Alchemy did not open');
            const again = walkPanel().querySelector('[data-role="reopen"]');
            expect(again).not.toBeNull();
            navigate.mockClear();
            again.click();
            expect(navigate).toHaveBeenCalledWith(CRYSTAL, 'transmute');
            expect(text()).toContain('Opening Alchemy');
        });
    });

    const MILK = '/items/milk';
    test.each([
        ['none missing', [CRYSTAL, CHEESE], [], null, ['Cheese: has no alchemy action']],
        ['one missing', [CRYSTAL, GEM], [GEM], '▸ 1 marked item not in your inventory', []],
        [
            'several missing among other reasons',
            [CRYSTAL, GEM, MILK, CHEESE],
            [GEM, MILK],
            '▸ 2 marked items not in your inventory',
            ['Cheese: has no alchemy action'],
        ],
    ])('items not in the inventory fold into one line: %s', async (_label, entries, gone, folded, lines) => {
        state.details[MILK] = { ...state.details[GEM], name: 'Milk' };
        state.inventory = state.inventory.filter((item) => !gone.includes(item.itemHrid));
        await startWalk(entries);
        const fold = walkPanel().querySelector('[data-role="missing-toggle"]');
        expect(fold.hidden ? null : fold.textContent).toBe(folded);
        expect([...walkPanel().querySelectorAll('[data-role="skipped"]')].map((el) => el.textContent)).toEqual(
            lines.map((line) => `Skipped ${line}`)
        );
        expect(text()).not.toContain('Star Gem');
    });

    test('the fold opens under the buttons, stays open over a redraw and starts closed in a new walk', async () => {
        state.inventory = [stack(CRYSTAL, 20), stack(PRIME, 4)];
        await startWalk();
        const fold = () => walkPanel().querySelector('[data-role="missing-toggle"]');
        const button = fold();
        button.click();
        state.inventory = [stack(CRYSTAL, 19), stack(PRIME, 4)];
        emitDm('items_updated');
        expect(fold()).toBe(button);
        expect(button.getAttribute('aria-expanded')).toBe('true');
        expect(text()).toContain('Star Gem');
        const buttons = walkPanel().querySelector('[data-role="buttons"]');
        expect(buttons.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        press('collapse');
        expect(text()).not.toContain('not in your inventory');
        press('collapse');
        button.click();
        expect(text()).not.toContain('Star Gem');
        button.click();
        walk.reset();
        await startWalk();
        expect(fold().getAttribute('aria-expanded')).toBe('false');
    });

    describe('Queue again what comes back', () => {
        const extras = () => walk.steps.filter((step) => step.extra).map((step) => `${step.hrid} ${step.round}`);
        const start = async (cap = 8) => {
            state.settings.inventoryTabs_alchemyQueueRepeat = true;
            state.characterData = { characterInfo: { actionQueueCap: cap } };
            await startWalk();
        };

        test('the second row of an item is taken by its new row, not the first one', async () => {
            await start(3);
            expect(extras()).toEqual([`${CRYSTAL} 2`]);
            const queue = async (rows) => {
                press('queue');
                await vi.advanceTimersByTimeAsync(0);
                state.actions = rows;
                emitWs('actions_updated', { endCharacterActions: rows });
                press('queue');
                await vi.advanceTimersByTimeAsync(600);
            };
            const first = [row(1, CRYSTAL, PRIME)];
            await queue(first);
            await queue([...first, row(2, GEM, PRIME)]);
            expect(text()).toContain('Step 3 of 3 · Crystal Shard, round 2');
            expect(text()).toContain('expected back by then');
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            // The item's first row is still in the queue and is not the answer
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(walk.queued).toHaveLength(2);
            state.actions = [...state.actions, row(3, CRYSTAL, PRIME)];
            emitWs('actions_updated', { endCharacterActions: state.actions });
            expect(walk.queued).toHaveLength(3);
            expect(text()).toContain('Done — queued 3, skipped 0.');
        });

        test('the tick drops and adds only the rounds after the step on screen, and is saved', async () => {
            await start();
            const both = [`${CRYSTAL} 2`, `${GEM} 2`];
            const tick = walkPanel().querySelector('[data-role="repeat"]');
            tick.click();
            expect(state.settings.inventoryTabs_alchemyQueueRepeat).toBe(false);
            expect(extras()).toEqual([]);
            expect(text()).toContain('Step 1 of 2 · Crystal Shard');
            expect(text()).not.toContain('After the last step');
            tick.click();
            expect(extras()).toEqual(both);
            expect(text()).toContain('After the last step: about');
        });

        test('names what should come back but has none to queue, without opening the fold', async () => {
            state.inventory = [stack(CRYSTAL, 40), stack(PRIME, 4)];
            await start();
            const line = walkPanel().querySelector('[data-role="coming-back"]');
            expect(line.textContent).toBe('Should come back, but you have none to queue: Star Gem');
        });

        test("a row already queued is counted at its own loadout's rate", async () => {
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 50), stack(PRIME, 4)];
            state.actions = [{ ...row(9, GEM, PRIME), characterLoadoutID: 5 }];
            await start(2);
            // 50 gems at 0.2 make 10 crystals, so 30 are transmuted, not 50
            expect(Math.round(walk.leftAfter)).toBe(17);
        });

        test('steps the queue has no room for are not counted', async () => {
            await start(1);
            expect(text()).toContain('After the last step that fits: about 16 marked left');
        });

        test('no further round for an item that has left its tab', async () => {
            state.settings.inventoryTabs_alchemyQueueRepeat = true;
            state.characterData = { characterInfo: { actionQueueCap: 8 } };
            let gone = false;
            walk.start({ tabName: 'T', entries: [CRYSTAL, GEM], allows: (hrid) => !(gone && hrid === CRYSTAL) });
            await vi.advanceTimersByTimeAsync(600);
            expect(extras()).toContain(`${CRYSTAL} 2`);
            gone = true;
            press('skip');
            expect(extras().filter((entry) => entry.startsWith(CRYSTAL))).toEqual([]);
        });

        test('no further round without a free slot, and one once a slot frees up', async () => {
            await start(2);
            expect(extras()).toEqual([]);
            state.characterData = { characterInfo: { actionQueueCap: 3 } };
            emitWs('actions_updated', { endCharacterActions: [] });
            expect(extras()).toEqual([`${CRYSTAL} 2`]);
            expect(text()).toContain('Step 1 of 3');
        });
    });

    describe('folding the panel', () => {
        test('the toggle folds the panel to the title and step line and unfolds it again; the choice is saved', async () => {
            await startWalk([CRYSTAL, GEM]);
            const toggle = () => walkPanel().querySelector('[data-role="collapse"]');
            expect(text()).toContain('· ∞ ·');
            toggle().click();
            await vi.advanceTimersByTimeAsync(0);
            expect(text()).toContain('Step 1 of 2 · Crystal Shard ×20');
            expect(text()).not.toContain('· ∞ ·');
            // Folded, only Stop is left, so a folded walk can still be stopped
            const role = (r) => walkPanel().querySelector(`[data-role="${r}"]`);
            expect(role('queue').hidden).toBe(true);
            expect(role('skip').hidden).toBe(true);
            expect(role('stop').hidden).toBe(false);
            expect(state.geometry['transmute-queue-walk'].collapsed).toBe(true);
            toggle().click();
            await vi.advanceTimersByTimeAsync(0);
            expect(text()).toContain('· ∞ ·');
            expect(walkPanel().querySelector('[data-role="buttons"]').style.display).toBe('flex');
            expect(walkPanel().querySelector('[data-role="queue"]').hidden).toBe(false);
            expect(state.geometry['transmute-queue-walk'].collapsed).toBe(false);
        });

        test('a fold survives a new start()', async () => {
            await startWalk([CRYSTAL, GEM]);
            walkPanel().querySelector('[data-role="collapse"]').click();
            walk.reset();
            await startWalk([CRYSTAL]);
            await vi.advanceTimersByTimeAsync(0);
            expect(text()).not.toContain('· ∞ ·');
            expect(text()).toContain('Step 1 of 1');
        });
    });

    describe('Take catalyst out', () => {
        const slotFiber = () => document.querySelector('[class*="catalystItemInputContainer"]');
        const mainButton = () => walkPanel().querySelector('[data-role="queue"]');
        let removeCatalystItem;
        let removeInputItem;

        /**
         * The React tree as measured in game: three fibers under the catalyst slot hold both handlers, and the item
         * slot has its own, different remove handler outside that subtree.
         */
        const mountFibers = () => {
            const nest = (props) => ({
                memoizedProps: props,
                child: { memoizedProps: props, child: { memoizedProps: props } },
            });
            const select = () => {};
            const catalystSlot = {
                stateNode: slotFiber(),
                child: nest({ selectItemHandler: select, removeItemHandler: removeCatalystItem }),
            };
            const itemSlot = {
                stateNode: document.querySelector('[data-test="item"]'),
                child: nest({ selectItemHandler: select, removeItemHandler: removeInputItem }),
                sibling: catalystSlot,
            };
            const root = document.createElement('div');
            root.id = 'root';
            root._reactRootContainer = { current: { child: itemSlot } };
            document.body.appendChild(root);
        };

        const noneBest = () => priced(300, 200, 100);
        const startWithCatalystIn = async (answer = noneBest()) => {
            state.answer = answer;
            state.profits = {};
            await startWalk([CRYSTAL, GEM]);
        };

        beforeEach(() => {
            removeCatalystItem = vi.fn(() => holdInSlot(''));
            removeInputItem = vi.fn();
            mountFibers();
        });

        test('one press empties the catalyst slot and queues nothing; the next press queues', async () => {
            await startWithCatalystIn();
            expect(mainButton().textContent).toBe('Take catalyst out');
            expect(text()).toContain('press Take catalyst out');

            press('queue');
            await vi.advanceTimersByTimeAsync(400);
            expect(removeCatalystItem).toHaveBeenCalledTimes(1);
            expect(removeCatalystItem).toHaveBeenCalledWith();
            expect(removeInputItem).not.toHaveBeenCalled();
            expect(clickThroughReact).not.toHaveBeenCalled();
            expect(text()).toContain('Catalyst out — press Queue it');
            expect(mainButton().textContent).toBe('Queue it');

            press('queue');
            await vi.advanceTimersByTimeAsync(10);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
        });

        test('a slot that does not empty is reported after a bounded wait', async () => {
            removeCatalystItem = vi.fn();
            document.getElementById('root').remove();
            mountFibers();
            await startWithCatalystIn();
            press('queue');
            expect(mainButton().disabled).toBe(true);
            await vi.advanceTimersByTimeAsync(2000);
            expect(text()).toContain('The catalyst slot did not empty — remove Prime Catalyst yourself.');
            expect(mainButton().disabled).toBe(false);
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test('a handler that throws is reported and nothing waits', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            removeCatalystItem = vi.fn(() => {
                throw new Error('gone');
            });
            document.getElementById('root').remove();
            mountFibers();
            await startWithCatalystIn();
            press('queue');
            expect(text()).toContain('Could not take Prime Catalyst out — remove it yourself.');
            expect(mainButton().disabled).toBe(false);
            expect(clickThroughReact).not.toHaveBeenCalled();
            error.mockRestore();
        });

        test('the React tree is searched once for the slotted catalyst, not every tick', async () => {
            await startWithCatalystIn();
            const rootEl = document.getElementById('root');
            const container = rootEl._reactRootContainer;
            const read = vi.fn(() => container);
            Object.defineProperty(rootEl, '_reactRootContainer', { get: read, configurable: true });
            await vi.advanceTimersByTimeAsync(3000);
            expect(read).not.toHaveBeenCalled();
        });

        test('no handler (a game update): the old message, and Queue it presses nothing', async () => {
            document.getElementById('root').remove();
            await startWithCatalystIn();
            expect(mainButton().textContent).toBe('Queue it');
            expect(text()).toContain('remove it for no catalyst.');
            press('queue');
            await vi.advanceTimersByTimeAsync(10);
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test.each([
            ['missing prices', { ...priced(300, 200, 100), missingTea: true }, 'some prices are missing'],
            ['an unpriced output', { ...priced(300, 200, 100), missingOutput: true }, 'some prices are missing'],
            ['no figures', null, 'the catalyst figures are not loaded'],
            ['nothing to compare', { ...priced(1, 2, 3), options: [] }, 'there are no prices to compare'],
        ])('%s: removal is not offered and the step says why it waits', async (_name, answer, why) => {
            await startWithCatalystIn(answer);
            expect(mainButton().textContent).toBe('Queue it');
            expect(text()).toContain(`Not taking it out: ${why}.`);
            press('queue');
            expect(removeCatalystItem).not.toHaveBeenCalled();
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test.each([
            ['no catalyst changes profit', priced(100, 100, 100)],
            ['none ties for best', priced(300, 300, 100)],
        ])('%s: removal is offered', async (_name, answer) => {
            await startWithCatalystIn(answer);
            expect(mainButton().textContent).toBe('Take catalyst out');
        });

        test('a best catalyst not held, with none the next best, offers removal of the one in the slot', async () => {
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 2)];
            slotHolds = 'catalyst_of_transmutation';
            drawPanel();
            mountFibers();
            await startWithCatalystIn(priced(200, 100, 300));
            expect(mainButton().textContent).toBe('Take catalyst out');
        });

        test('the best changing to and from none while the step is open changes the button', async () => {
            await startWithCatalystIn();
            state.answer = priced(100, 200, 300);
            emitDm('items_updated', {});
            expect(mainButton().textContent).toBe('Queue it');
            state.answer = noneBest();
            emitDm('items_updated', {});
            expect(mainButton().textContent).toBe('Take catalyst out');
        });

        test('the best changing while waiting is taken up when the wait ends', async () => {
            await startWithCatalystIn();
            press('queue');
            state.answer = priced(100, 200, 300);
            emitDm('items_updated', {});
            await vi.advanceTimersByTimeAsync(400);
            expect(text()).toContain('Catalyst out — press Put catalyst in');
            expect(mainButton().textContent).toBe('Put catalyst in');
        });

        test.each(['skip', 'stop'])('%s while waiting ends the wait, and a later press sends nothing', async (role) => {
            removeCatalystItem = vi.fn();
            document.getElementById('root').remove();
            mountFibers();
            await startWithCatalystIn();
            press('queue');
            press(role);
            await vi.advanceTimersByTimeAsync(2000);
            expect(removeCatalystItem).toHaveBeenCalledTimes(1);
            expect(text()).not.toContain('did not empty');
            if (role === 'stop') {
                expect(walk.queueIt()).toBe(false);
                expect(removeCatalystItem).toHaveBeenCalledTimes(1);
            }
            expect(clickThroughReact).not.toHaveBeenCalled();
        });

        test('a slot emptied by hand just before the press does not turn it into a queue press', async () => {
            await startWithCatalystIn();
            holdInSlot('');
            press('queue');
            await vi.advanceTimersByTimeAsync(10);
            expect(removeCatalystItem).not.toHaveBeenCalled();
            expect(clickThroughReact).not.toHaveBeenCalled();
            expect(mainButton().textContent).toBe('Queue it');
        });
    });

    describe("the catalyst slot changes only on the player's own press", () => {
        const slotHref = () =>
            document.querySelector('[class*="catalystItemInputContainer"] use')?.getAttribute('href') ?? null;
        const mainButton = () => walkPanel().querySelector('[data-role="queue"]');

        test('arrival, the ticks and a later re-rank leave the slot alone', async () => {
            holdInSlot(null);
            selectCatalyst.mockClear();
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3)];
            await startWalk([CRYSTAL]);
            await vi.advanceTimersByTimeAsync(9000);
            state.inventory = [...state.inventory, stack(PRIME, 4)];
            emitDm('items_updated', {});
            await vi.advanceTimersByTimeAsync(600);
            expect(selectCatalyst).not.toHaveBeenCalled();
            expect(slotHref()).toBeNull();
        });

        test('Put catalyst in fills the slot and presses nothing; the next press queues', async () => {
            holdInSlot(null);
            selectCatalyst.mockClear();
            clickThroughReact.mockClear();
            await startWalk([CRYSTAL]);
            expect(mainButton().textContent).toBe('Put catalyst in');
            press('queue');
            await vi.advanceTimersByTimeAsync(300);
            expect(selectCatalyst).toHaveBeenCalledWith(expect.anything(), PRIME);
            expect(clickThroughReact).not.toHaveBeenCalled();
            expect(text()).toContain('Catalyst in — press Queue it');
            expect(mainButton().textContent).toBe('Queue it');
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
            expect(selectCatalyst).toHaveBeenCalledTimes(1);
        });

        test('already in the slot: a single Queue it', async () => {
            selectCatalyst.mockClear();
            await startWalk([CRYSTAL]);
            expect(mainButton().textContent).toBe('Queue it');
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(selectCatalyst).not.toHaveBeenCalled();
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
        });

        test('no catalyst chosen or none held: a single Queue it', async () => {
            holdInSlot(null);
            state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5)];
            selectCatalyst.mockClear();
            await startWalk([CRYSTAL]);
            expect(mainButton().textContent).toBe('Queue it');
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(selectCatalyst).not.toHaveBeenCalled();
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
        });

        test('a slot that never takes it: a message and still no Add Queue', async () => {
            holdInSlot(null);
            await startWalk([CRYSTAL]);
            selectCatalyst.mockImplementationOnce(() => true);
            clickThroughReact.mockClear();
            press('queue');
            await vi.advanceTimersByTimeAsync(2000);
            expect(text()).toContain('The catalyst slot did not take Prime Catalyst');
            expect(clickThroughReact).not.toHaveBeenCalled();
        });
    });
});

describe('the order of the walk', () => {
    const LOSS = '/items/loss_ore';
    const FLOOR = '/items/floor_ore';
    const CEIL = '/items/ceil_ore';
    const NOFIG = '/items/nofig_ore';
    const TIE = '/items/tie_ore';
    const figure = (perHour, extra) => ({ transmute: profit('transmute', perHour, extra) });
    const floorFlags = { unpricedOutputs: ['/items/x'] };
    const ceilFlags = { hasMissingPrices: true };
    const addItem = (hrid, name, figures) => {
        state.details[hrid] = {
            name,
            itemLevel: 1,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: table([GEM, 1]) },
        };
        state.inventory.push(stack(hrid, 5));
        state.profits[hrid] = figures;
    };
    const names = () => walk.steps.map((step) => step.name);
    const choose = (value) => {
        const select = walkPanel().querySelector('[data-role="order"]');
        select.value = value;
        select.dispatchEvent(new Event('change'));
    };
    const ENTRIES = [NOFIG, CEIL, LOSS, CRYSTAL, TIE, FLOOR, GEM, CRYSTAL];

    beforeEach(() => {
        state.profits[CRYSTAL] = figure(100);
        state.profits[GEM] = figure(500);
        addItem(LOSS, 'Loss Ore', figure(-50));
        addItem(TIE, 'Tie Ore', figure(100));
        addItem(FLOOR, 'Floor Ore', figure(300, floorFlags));
        addItem(CEIL, 'Ceil Ore', figure(900, ceilFlags));
        addItem(NOFIG, 'No Figure Ore', {});
    });

    test('most profit first: complete figures and losses, then partials, then no figure; ties keep tab order', async () => {
        await startWalk(ENTRIES);
        expect(names()).toEqual([
            'Star Gem',
            'Crystal Shard',
            'Tie Ore',
            'Loss Ore',
            'Ceil Ore',
            'Floor Ore',
            'No Figure Ore',
        ]);
        expect(text()).toContain('Step 1 of 7 · Star Gem');
        expect(walkPanel().querySelector('[data-role="order"]').value).toBe('profit');
    });

    test('a floor above the best complete figure goes first; a loss-only floor never passes a complete loss', async () => {
        state.profits[FLOOR] = figure(800, floorFlags);
        await startWalk([CRYSTAL, FLOOR, GEM]);
        expect(names()).toEqual(['Floor Ore', 'Star Gem', 'Crystal Shard']);
        walk.reset();
        state.profits[FLOOR] = figure(-500, floorFlags);
        await startWalk([FLOOR, LOSS]);
        expect(names()).toEqual(['Loss Ore', 'Floor Ore']);
    });

    test('an item with no figure says it is last', async () => {
        await startWalk([NOFIG]);
        expect(text()).toContain('No profit figure, so it is listed last');
    });

    test('a remembered Tab order is used from the start', async () => {
        state.settings.inventoryTabs_alchemyQueueOrder = 'tab';
        await startWalk(ENTRIES);
        expect(names()).toEqual([
            'No Figure Ore',
            'Ceil Ore',
            'Loss Ore',
            'Crystal Shard',
            'Tie Ore',
            'Floor Ore',
            'Star Gem',
        ]);
        expect(walkPanel().querySelector('[data-role="order"]').value).toBe('tab');
    });

    test('changing it mid-walk keeps the step and reorders only the rest, pressing and opening nothing', async () => {
        await startWalk(ENTRIES);
        const current = walk.currentStep();
        navigateToAlchemyItem.mockClear();
        choose('tab');
        expect(walk.currentStep()).toBe(current);
        expect(names()).toEqual([
            'Star Gem',
            'No Figure Ore',
            'Ceil Ore',
            'Loss Ore',
            'Crystal Shard',
            'Tie Ore',
            'Floor Ore',
        ]);
        choose('profit');
        expect(names()[1]).toBe('Crystal Shard');
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(navigateToAlchemyItem).not.toHaveBeenCalled();
        expect(state.settings.inventoryTabs_alchemyQueueOrder).toBe('profit');
    });

    test('between steps the change renames Next, and Next opens what it names', async () => {
        await startWalk([CRYSTAL, TIE, GEM]);
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Tie Ore']);
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        state.actions = [row(1, GEM)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(text()).toContain('Next, step 2 of 3: Crystal Shard');
        state.profits[TIE] = figure(400);
        choose('tab');
        choose('profit');
        expect(text()).toContain('Next, step 2 of 3: Tie Ore');
        press('queue');
        expect(walk.currentStep().name).toBe('Tie Ore');
    });

    test('later figure changes move nothing', async () => {
        await startWalk([CRYSTAL, TIE, GEM]);
        state.profits[TIE] = figure(9000);
        state.inventory = [...state.inventory, stack(PRIME, 9)];
        emitDm('items_updated');
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Tie Ore']);
    });

    const choices = () => [...walkPanel().querySelectorAll('[data-role="order"] option')].map((o) => o.value);
    const given = async (entries, order = 'given') => {
        const result = walk.start({ tabName: 'Transmute', entries, order });
        await vi.advanceTimersByTimeAsync(600);
        return result;
    };
    const saved = () => state.settings.inventoryTabs_alchemyQueueOrder;

    test('a given order is kept for that walk, shown in the control, and leaves the saved choice alone', async () => {
        state.settings.inventoryTabs_alchemyQueueOrder = 'profit';
        // A duplicate and an entry that cannot be queued drop out as ever
        await given([CRYSTAL, '/items/nothing', TIE, CRYSTAL, GEM]);
        expect(names()).toEqual(['Crystal Shard', 'Tie Ore', 'Star Gem']);
        expect(walkPanel().querySelector('[data-role="order"]').value).toBe('given');
        expect(choices()).toEqual(['profit', 'tab', 'given']);
        expect(saved()).toBe('profit');
        expect(clickThroughReact).not.toHaveBeenCalled();

        walk.reset();
        await startWalk([CRYSTAL, TIE, GEM]);
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Tie Ore']);
        expect(choices()).toEqual(['profit', 'tab']);
    });

    test('the player can switch away from a given order and back, saving only their own choice', async () => {
        await given([CRYSTAL, TIE, GEM, FLOOR]);
        choose('profit');
        expect(names()).toEqual(['Crystal Shard', 'Star Gem', 'Tie Ore', 'Floor Ore']);
        expect(saved()).toBe('profit');
        choose('given');
        expect(names()).toEqual(['Crystal Shard', 'Tie Ore', 'Star Gem', 'Floor Ore']);
        expect(walkPanel().querySelector('[data-role="order"]').value).toBe('given');
        expect(saved()).toBe('profit');
    });

    test('expected values arriving late leave a given order as it is', async () => {
        let done;
        state.ev = { promise: new Promise((resolve) => (done = resolve)) };
        await given([CRYSTAL, TIE, GEM]);
        state.profits[TIE] = figure(9000);
        done();
        await vi.advanceTimersByTimeAsync(10);
        expect(names()).toEqual(['Crystal Shard', 'Tie Ore', 'Star Gem']);
    });

    test('any other order value is ignored, and an empty list behaves as ever', async () => {
        await given([CRYSTAL, TIE, GEM], 'tab');
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Tie Ore']);
        expect(choices()).toEqual(['profit', 'tab']);
        walk.reset();
        const plain = await startWalk([]);
        walk.reset();
        expect(await given([])).toEqual(plain);
    });

    test('expected values arriving late reorder only the steps not yet shown', async () => {
        let done;
        state.ev = { promise: new Promise((resolve) => (done = resolve)) };
        await startWalk([CRYSTAL, TIE, GEM]);
        state.profits[TIE] = figure(9000);
        done();
        await vi.advanceTimersByTimeAsync(10);
        expect(names()).toEqual(['Star Gem', 'Tie Ore', 'Crystal Shard']);
    });

    test('expected values arriving between steps keep the item Next names', async () => {
        let done;
        state.ev = { promise: new Promise((resolve) => (done = resolve)) };
        addItem('/items/last_ore', 'Last Ore', figure(10));
        await startWalk([CRYSTAL, TIE, GEM, '/items/last_ore']);
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        state.actions = [row(1, GEM)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        state.profits['/items/last_ore'] = figure(9000);
        done();
        await vi.advanceTimersByTimeAsync(10);
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Last Ore', 'Tie Ore']);
    });

    test('the buy step offers catalysts for the steps that fit the free rows in walk order, and follows a change', async () => {
        state.asks = { [PRIME]: 1000 };
        state.inventory = state.inventory.filter((item) => item.itemHrid !== PRIME);
        drawPanel('Queued Actions (2/3)');
        await startWalk([CRYSTAL, GEM]);
        expect(walk.steps.map((step) => step.name)).toEqual(['Star Gem', 'Crystal Shard']);
        const gemOffer = text().match(/Prime Catalyst ×\d+/)[0];
        choose('tab');
        expect(walk.steps.map((step) => step.name)).toEqual(['Crystal Shard', 'Star Gem']);
        expect(text().match(/Prime Catalyst ×\d+/)[0]).not.toBe(gemOffer);
        expect(clickThroughReact).not.toHaveBeenCalled();
    });

    test('a change that leaves nothing to buy goes on to step 1 without pressing anything', async () => {
        state.asks = { [PRIME]: 1000 };
        state.inventory = state.inventory.filter((item) => item.itemHrid !== PRIME);
        // Only Star Gem wants a catalyst, and one queue row is free
        state.answers = { [CRYSTAL]: priced(300, 200, 100) };
        drawPanel('Queued Actions (2/3)');
        await startWalk([CRYSTAL, GEM]);
        expect(walk.buy).not.toBeNull();
        choose('tab');
        expect(walk.buy).toBeNull();
        expect(text()).toContain('Step 1 of 2 · Crystal Shard');
        expect(clickThroughReact).not.toHaveBeenCalled();
    });

    test('a setting changed elsewhere mid-walk moves nothing; the next walk uses it', async () => {
        await startWalk([CRYSTAL, TIE, GEM]);
        config.setSettingValue('inventoryTabs_alchemyQueueOrder', 'tab');
        emitDm('items_updated');
        expect(names()).toEqual(['Star Gem', 'Crystal Shard', 'Tie Ore']);
        walk.reset();
        await startWalk([CRYSTAL, TIE, GEM]);
        expect(names()).toEqual(['Crystal Shard', 'Tie Ore', 'Star Gem']);
    });

    test('the control is off while the buy walk runs', async () => {
        state.asks = { [PRIME]: 1000 };
        state.inventory = state.inventory.filter((item) => item.itemHrid !== PRIME);
        await startWalk([CRYSTAL, GEM]);
        const select = () => walkPanel().querySelector('[data-role="order"]');
        expect(select().disabled).toBe(false);
        press('queue');
        expect(walk.buy.phase).toBe('buying');
        expect(select().disabled).toBe(true);
    });

    test('on a touch screen the control and the buttons are at least 28px tall', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        try {
            await startWalk([CRYSTAL]);
            for (const role of ['order', 'queue', 'skip', 'stop', 'collapse']) {
                const height = parseFloat(walkPanel().querySelector(`[data-role="${role}"]`).style.minHeight);
                expect(height).toBeGreaterThanOrEqual(28);
            }
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('the control is hidden when the panel is folded or the walk has ended', async () => {
        await startWalk([CRYSTAL]);
        const orderRow = () => walkPanel().querySelector('[data-role="order-row"]');
        expect(orderRow().style.display).toBe('flex');
        press('collapse');
        expect(orderRow().style.display).toBe('none');
        press('collapse');
        press('stop');
        expect(orderRow().style.display).toBe('none');
    });
});

/** A held Enter clicks again on every repeat unless the keydown is prevented. @returns {boolean} */
const heldEnterStopped = (el) =>
    !el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));

describe('a catalyst one step uses up and another needs', () => {
    const DECOMP = '/items/catalyst_of_decomposition';
    const COINCAT = '/items/catalyst_of_coinification';
    const EYE = '/items/eye_of_the_watcher';
    const PRECISION = '/items/precision';
    const boost = (catalyst) => ({
        options: [
            { key: 'none', hrid: null, profitPerHour: 1 },
            { key: 'typeSpecific', hrid: catalyst, profitPerHour: 2 },
        ],
        skipped: [],
        missingOutput: false,
        missingTea: false,
    });
    const noCatalyst = () => priced(100, 100, 100);
    const needed = () => walkPanel().querySelector('[data-role="needed"]')?.textContent ?? null;
    const movedLine = () => walkPanel().querySelector('[data-role="moved"]')?.textContent ?? null;
    const order = () => walk.steps.map((step) => step.hrid);

    /** The player's six rows, ranked in the order given by their profit */
    const SIX = [EYE, PRECISION, DECOMP, TYPE, COINCAT, CHARM];

    beforeEach(() => {
        const plain = (name) => ({
            name,
            itemLevel: 5,
            alchemyDetail: { bulkMultiplier: 1, transmuteSuccessRate: 0.5, transmuteDropTable: table([GEM, 1]) },
        });
        state.details[EYE] = plain('Eye Of The Watcher');
        state.details[PRECISION] = plain('Precision');
        state.details[DECOMP] = plain('Catalyst Of Decomposition');
        state.details[TYPE] = plain('Catalyst Of Transmutation');
        state.details[COINCAT] = plain('Catalyst Of Coinification');
        state.details[PRIME] = plain('Prime Catalyst');
        state.inventory = [...SIX, GEM, CRYSTAL, PRIME].map((hrid) => stack(hrid, 9));
        state.answers = {
            [EYE]: boost(TYPE),
            [PRECISION]: boost(TYPE),
            [DECOMP]: noCatalyst(),
            [TYPE]: noCatalyst(),
            [COINCAT]: noCatalyst(),
            [CHARM]: boost(COINCAT),
            [GEM]: noCatalyst(),
            [CRYSTAL]: noCatalyst(),
            [PRIME]: noCatalyst(),
        };
        state.settings.inventoryTabs_alchemyQueueOrder = 'tab';
        // A charm's Coinify is the action its catalyst belongs to
        state.profits = { [CHARM]: { coinify: profit('coinify', 500), transmute: profit('transmute', 10) } };
        holdInSlot('');
    });

    test('the pure order: only the consuming step moves back, and a good order is left alone', () => {
        const roles = {
            eye: { input: 'eye', catalyst: 't' },
            prec: { input: 'prec', catalyst: 't' },
            d: { input: 'd' },
            t: { input: 't' },
            c: { input: 'c' },
            charm: { input: 'charm', catalyst: 'c' },
        };
        const sort = (list) => catalystSafeOrder(list, (step) => roles[step]);
        const bad = sort(['eye', 'prec', 'd', 't', 'c', 'charm']);
        expect(bad.steps).toEqual(['eye', 'prec', 'd', 't', 'charm', 'c']);
        expect([...bad.movedAfter]).toEqual([['c', ['charm']]]);
        const good = sort(bad.steps);
        expect(good.steps).toEqual(bad.steps);
        expect(good.movedAfter.size).toBe(0);
    });

    test('the pure order: a chain unwinds, and a cycle keeps its order without breaking what follows it', () => {
        const roles = {
            a: { input: 'a', catalyst: 'b' },
            b: { input: 'b', catalyst: 'a' },
            c: { input: 'c', catalyst: 'd' },
            d: { input: 'd', catalyst: 'e' },
            e: { input: 'e' },
            z: { input: 'z' },
            y: { input: 'y', catalyst: 'z' },
            self: { input: 'self', catalyst: 'self' },
        };
        const sort = (list) => catalystSafeOrder(list, (step) => roles[step]).steps;
        expect(sort(['e', 'd', 'c'])).toEqual(['c', 'd', 'e']);
        expect(sort(['a', 'b'])).toEqual(['a', 'b']);
        // y needs what z uses up: z still follows y with a cycle between them
        expect(sort(['z', 'a', 'b', 'y'])).toEqual(['a', 'b', 'y', 'z']);
        expect(sort(['self', 'z'])).toEqual(['self', 'z']);
    });

    test('the six rows: the step that uses up a needed catalyst moves behind the step needing it, and says so', async () => {
        await startWalk(SIX);
        expect(order()).toEqual([EYE, PRECISION, DECOMP, TYPE, CHARM, COINCAT]);
        expect(walk.steps.map((step) => step.movedAfter ?? null)).toEqual([
            null,
            null,
            null,
            null,
            null,
            ['Basic Ranged Charm'],
        ]);
        // Step 4 uses up the Transmutation catalyst only after both steps needing it are queued: no warning
        for (let i = 0; i < 5; i++) press('skip');
        expect(text()).toContain('Step 6 of 6 · Catalyst Of Coinification');
        expect(movedLine()).toBe('Moved after Basic Ranged Charm, which needs this catalyst.');
        expect(needed()).toBeNull();
    });

    test('the moved step still says so once the step it follows is the current one and the rest is ordered again', async () => {
        await startWalk([COINCAT, CHARM]);
        await vi.advanceTimersByTimeAsync(10);
        expect(order()).toEqual([CHARM, COINCAT]);
        // What the expected-value calculator's arrival and a change of order both do: only the steps ahead are placed
        walk._orderFrom(1);
        expect(walk.steps[1].movedAfter).toEqual(['Basic Ranged Charm']);
        press('skip');
        expect(movedLine()).toBe('Moved after Basic Ranged Charm, which needs this catalyst.');
    });

    test('the moved line goes once the step it followed no longer wants that catalyst', async () => {
        await startWalk([COINCAT, CHARM]);
        await vi.advanceTimersByTimeAsync(10);
        walk.steps[0].catalyst = { ...walk.steps[0].catalyst, pick: null };
        walk._orderFrom(1);
        expect(walk.steps[1].movedAfter).toBeUndefined();
    });

    test('a given order still places a catalyst after its users, and says so', async () => {
        walk.start({ tabName: 'Transmute', entries: [COINCAT, CHARM], order: 'given' });
        await vi.advanceTimersByTimeAsync(600);
        expect(order()).toEqual([CHARM, COINCAT]);
        press('skip');
        expect(movedLine()).toBe('Moved after Basic Ranged Charm, which needs this catalyst.');
    });

    test('the six rows already in a good order: nothing moves and no step says it did', async () => {
        const good = [EYE, PRECISION, DECOMP, TYPE, CHARM, COINCAT];
        await startWalk(good);
        expect(order()).toEqual(good);
        expect(walk.steps.every((step) => !step.movedAfter)).toBe(true);
    });

    test('a walk with no shared catalyst keeps its order and says nothing', async () => {
        await startWalk([DECOMP, CRYSTAL, GEM]);
        expect(order()).toEqual([DECOMP, CRYSTAL, GEM]);
        expect(needed()).toBeNull();
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a step that uses its own catalyst neither moves nor warns about itself', async () => {
        state.answers[TYPE] = boost(TYPE);
        holdInSlot('catalyst_of_transmutation');
        await startWalk([TYPE, CRYSTAL]);
        expect(order()).toEqual([TYPE, CRYSTAL]);
        expect(needed()).toBeNull();
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a cycle cannot be ordered: the first step names the step and the count, and takes two presses', async () => {
        // The Transmutation catalyst is transmuted with a Prime, and the Prime with a Transmutation catalyst
        state.answers[TYPE] = boost(PRIME);
        state.answers[PRIME] = boost(TYPE);
        holdInSlot('prime_catalyst');
        await startWalk([TYPE, PRIME]);
        expect(needed()).toBe('Catalyst for Prime Catalyst (step 2); you hold 9, and this step uses them up.');
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('This uses up a catalyst a later step needs. Press Queue it again to confirm.');
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a best catalyst that changes after the steps are set warns, also with a protected category', async () => {
        state.protectedCategory = '/item_categories/resource';
        state.answers[CHARM] = noCatalyst();
        await startWalk([COINCAT, CHARM]);
        expect(needed()).toBeNull();
        state.answers[CHARM] = boost(COINCAT);
        press('queue');
        expect(text()).toContain(
            'Protected category (Resource), and this uses up a needed catalyst! Press Queue it again to confirm.'
        );
        expect(needed()).toContain('Basic Ranged Charm (step 2)');
        expect(order()).toEqual([COINCAT, CHARM]);
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a new reason after the first press arms again instead of passing', async () => {
        state.protectedCategory = '/item_categories/resource';
        state.answers[CHARM] = noCatalyst();
        await startWalk([COINCAT, CHARM]);
        press('queue');
        expect(text()).toContain('Protected category (Resource)!');
        state.answers[CHARM] = boost(COINCAT);
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('this uses up a needed catalyst');
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a later step already queued or skipped is not warned about', async () => {
        state.answers[TYPE] = boost(PRIME);
        state.answers[PRIME] = boost(TYPE);
        holdInSlot('prime_catalyst');
        state.actions = [row(1, PRIME, TYPE)];
        await startWalk([TYPE, PRIME]);
        expect(needed()).toBeNull();
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('a step this walk already queued is ahead in the queue, so the consuming step is not warned', async () => {
        holdInSlot('catalyst_of_coinification');
        state.tabs = ['coinify'];
        await startWalk([COINCAT, CHARM]);
        expect(order()).toEqual([CHARM, COINCAT]);
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        state.actions = [row(5, CHARM, COINCAT, COINIFY)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        press('queue');
        state.tabs = ['transmute'];
        holdInSlot('');
        await vi.advanceTimersByTimeAsync(600);
        expect(text()).toContain('Step 2 of 2 · Catalyst Of Coinification');
        expect(needed()).toBeNull();
        clickThroughReact.mockClear();
        press('queue');
        await vi.advanceTimersByTimeAsync(10);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });

    test('changing the order keeps the current step and orders the rest safely again', async () => {
        const at = (perHour) => ({ transmute: profit('transmute', perHour) });
        state.profits = { [CRYSTAL]: at(900), [COINCAT]: at(500), [CHARM]: at(100) };
        state.settings.inventoryTabs_alchemyQueueOrder = 'profit';
        await startWalk([CRYSTAL, COINCAT, CHARM]);
        expect(order()).toEqual([CRYSTAL, CHARM, COINCAT]);
        const select = walkPanel().querySelector('[data-role="order"]');
        select.value = 'tab';
        select.dispatchEvent(new Event('change'));
        expect(order()).toEqual([CRYSTAL, CHARM, COINCAT]);
        expect(walk.currentStep().hrid).toBe(CRYSTAL);
    });

    test('the buy step offers the catalysts for the steps in their safe order', async () => {
        state.inventory = [COINCAT, CHARM].map((hrid) => stack(hrid, 9));
        state.answers[CHARM] = priced(1, 2, 3);
        state.asks = { [PRIME]: 10 };
        await startWalk([COINCAT, CHARM]);
        expect(text()).toContain('buy catalysts for this walk');
        state.inventory = [...state.inventory, stack(PRIME, 90)];
        state.answers[CHARM] = boost(COINCAT);
        emitDm('items_updated', {});
        expect(order()).toEqual([CHARM, COINCAT]);
    });
});

describe('one press, one game action', () => {
    test('a held Enter queues nothing more, and Skip still repeats', async () => {
        await startWalk();
        const queue = walkPanel().querySelector('[data-role="queue"]');
        expect(heldEnterStopped(queue)).toBe(true);
        expect(heldEnterStopped(walkPanel().querySelector('[data-role="skip"]'))).toBe(false);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
    });
});

describe('real buyers', () => {
    /** A figure whose one output lists at 1,000 and has this buy offer */
    const sells = (hrid, actionType, perHour, bid) => {
        const out = `${hrid}_${actionType}_out`;
        state.book[out] = { ask: 1000, bid };
        return profit(actionType, perHour, {
            itemHrid: hrid,
            actionsPerHour: 100,
            requirementCosts: [{ itemHrid: hrid, count: 1 }],
            dropRevenues: [{ itemHrid: out, dropsPerHour: 100, price: 1000, revenuePerHour: 96_000 }],
        });
    };
    const steps = () => walk.steps.map((step) => step.hrid);
    const note = () => walkPanel().querySelector('[data-role="buyers"]');
    const marketMoved = (key) =>
        [...state.priceListeners].forEach((cb) => cb({ full: false, keys: new Set([`${key}:0`]) }));

    beforeEach(() => {
        state.inventory = [stack(CRYSTAL, 50), stack(GEM, 50), stack(CHARM, 50), stack(PRIME, 5)];
    });

    test('items nobody buys from are queued last, the richest of them first', async () => {
        state.profits = {
            [CRYSTAL]: { transmute: sells(CRYSTAL, 'transmute', 9000, null) },
            [GEM]: { transmute: sells(GEM, 'transmute', 50_000, 300) },
            [CHARM]: { transmute: sells(CHARM, 'transmute', 20, 900) },
        };
        await startWalk([CRYSTAL, GEM, CHARM]);
        expect(steps()).toEqual([CHARM, GEM, CRYSTAL]);
        expect(note()).toBeNull();
    });

    test('an order the caller gave is kept, and the step still says so', async () => {
        state.profits = {
            [CRYSTAL]: { transmute: sells(CRYSTAL, 'transmute', 9000, null) },
            [GEM]: { transmute: sells(GEM, 'transmute', 20, 900) },
        };
        walk.start({ tabName: 'T', entries: [CRYSTAL, GEM], order: 'given' });
        await vi.advanceTimersByTimeAsync(600);
        expect(steps()).toEqual([CRYSTAL, GEM]);
        expect(note().textContent).toBe('At the asking price (9.0K/hr), no buy offers');
    });

    test('an item takes its best action somebody buys from', async () => {
        state.profits = {
            [CHARM]: {
                coinify: profit('coinify', -5),
                decompose: sells(CHARM, 'decompose', 40, 900),
                transmute: sells(CHARM, 'transmute', 9000, null),
            },
        };
        await startWalk([CHARM]);
        expect(walk.currentStep().action).toBe('decompose');
        expect(note()).toBeNull();
    });

    test('an action just short of enough buyers stays the pick while it earns more sold straight to them', async () => {
        state.profits = {
            [CHARM]: {
                decompose: sells(CHARM, 'decompose', 7600, 900),
                transmute: sells(CHARM, 'transmute', 65_200, 695),
            },
        };
        await startWalk([CHARM]);
        expect(walk.currentStep().action).toBe('transmute');
        expect(note().textContent).toBe('At the asking price (65.2K/hr), buyers pay 695/unit');
    });

    test('what surely loses is queued last, with buyers or without', async () => {
        state.profits = {
            [CRYSTAL]: { transmute: sells(CRYSTAL, 'transmute', -50, 900) },
            [GEM]: { transmute: sells(GEM, 'transmute', 40, null) },
            [CHARM]: { transmute: sells(CHARM, 'transmute', 20, 900) },
        };
        await startWalk([CRYSTAL, GEM, CHARM]);
        expect(steps()).toEqual([CHARM, GEM, CRYSTAL]);
    });

    test('an action that becomes the pick while the queue already holds it is not queued twice', async () => {
        state.profits = {
            [CHARM]: {
                decompose: sells(CHARM, 'decompose', 40, 900),
                transmute: sells(CHARM, 'transmute', 9000, null),
            },
        };
        state.actions = [row(1, CHARM)];
        await startWalk([CHARM]);
        expect(walk.currentStep().action).toBe('decompose');
        state.book[`${CHARM}_transmute_out`].bid = 900;
        marketMoved(`${CHARM}_transmute_out`);
        expect(walk.skipped).toEqual([expect.objectContaining({ hrid: CHARM, reason: 'already queued' })]);
        expect(walk.currentStep()).toBeNull();
    });

    describe('the catalyst buy step', () => {
        const DECOMP = '/items/catalyst_of_decomposition';
        const bought = () => walk.buy.items.map((item) => item.hrid);
        const flip = () => (state.book[`${CHARM}_transmute_out`].bid = 900);
        beforeEach(async () => {
            state.inventory = [stack(CHARM, 50)];
            state.asks = { [PRIME]: 1000, [DECOMP]: 1000 };
            state.answers[CHARM] = (action) => {
                const [key, hrid] = action === 'decompose' ? ['typeSpecific', DECOMP] : ['prime', PRIME];
                return {
                    options: [
                        { key: 'none', hrid: null, profitPerHour: 1 },
                        { key, hrid, profitPerHour: 2 },
                    ],
                    skipped: [],
                    missingOutput: false,
                    missingTea: false,
                };
            };
            state.profits = {
                [CHARM]: {
                    decompose: sells(CHARM, 'decompose', 40, 900),
                    transmute: sells(CHARM, 'transmute', 9000, null),
                },
            };
            await startWalk([CHARM]);
            expect(bought()).toEqual([DECOMP]);
        });

        test('a buy offer that changes the action changes the list on screen', () => {
            flip();
            marketMoved(`${CHARM}_transmute_out`);
            expect(bought()).toEqual([PRIME]);
            expect(text()).toContain('Prices moved and changed this list');
        });

        test('Buy never buys for an action that is no longer the pick: it shows the new list first', () => {
            // No event told the walk
            flip();
            press('queue');
            expect(state.buyPanel.startBuyWalk).not.toHaveBeenCalled();
            expect(bought()).toEqual([PRIME]);
            press('queue');
            expect(state.buyPanel.startBuyWalk.mock.calls[0][0][0].itemHrid).toBe(PRIME);
        });

        test('a change while the old list is being bought offers the new one', () => {
            press('queue');
            expect(walk.buy.phase).toBe('buying');
            flip();
            marketMoved(`${CHARM}_transmute_out`);
            expect(walk.buy.phase).toBe('offer');
            press('queue');
            expect(state.buyPanel.startBuyWalk.mock.calls[1][0][0].itemHrid).toBe(PRIME);
        });

        test('the buy walk for the old action is taken back, and only when the action changed', () => {
            press('queue');
            const [, { owner }] = state.buyPanel.startBuyWalk.mock.calls[0];
            // One catalyst bought: the list is shorter, for the same action
            state.inventory = [stack(CHARM, 50), stack(DECOMP, 1)];
            emitDm('items_updated', {});
            expect(state.buyPanel.dropBuyWalk).not.toHaveBeenCalled();
            flip();
            marketMoved(`${CHARM}_transmute_out`);
            expect(state.buyPanel.dropBuyWalk.mock.calls).toEqual([[owner, []]]);
            expect(owner).toBeTruthy();
        });

        test('after Continue, a changed action takes back the catalysts no step wants any more', async () => {
            press('queue');
            press('queue');
            await vi.advanceTimersByTimeAsync(600);
            expect(walk.currentStep().action).toBe('decompose');
            flip();
            marketMoved(`${CHARM}_transmute_out`);
            expect(walk.currentStep().action).toBe('transmute');
            expect(state.buyPanel.dropBuyWalk.mock.calls).toEqual([[expect.any(String), [PRIME]]]);
        });

        test('a later step whose action changed by the time it opens takes its old catalyst back too', async () => {
            walk.reset();
            state.inventory = [stack(CRYSTAL, 50), stack(CHARM, 50)];
            state.profits[CRYSTAL] = { transmute: sells(CRYSTAL, 'transmute', 90_000, 900) };
            await startWalk([CRYSTAL, CHARM]);
            expect(steps()).toEqual([CRYSTAL, CHARM]);
            press('queue');
            press('queue');
            flip();
            marketMoved(`${CHARM}_transmute_out`);
            expect(state.buyPanel.dropBuyWalk).not.toHaveBeenCalled();
            press('skip');
            expect(walk.currentStep().action).toBe('transmute');
            expect(state.buyPanel.dropBuyWalk.mock.calls).toEqual([[expect.any(String), [PRIME]]]);
        });

        test('a price that leaves nothing to buy does not open Alchemy: Continue does', async () => {
            press('queue');
            navigateToAlchemyItem.mockClear();
            state.asks = {};
            marketMoved(DECOMP);
            // Any later message finds the list as empty
            emitDm('items_updated', {});
            await vi.advanceTimersByTimeAsync(600);
            expect(walk.buy).not.toBeNull();
            expect(queueLabel()).toBe('Continue');
            expect(navigateToAlchemyItem).not.toHaveBeenCalled();
            press('queue');
            expect(walk.buy).toBeNull();
            expect(navigateToAlchemyItem).toHaveBeenCalledWith(CHARM, 'decompose');
        });

        test('the same before anything was bought: the line says so', () => {
            state.asks = {};
            marketMoved(DECOMP);
            expect(text()).toContain('no catalyst needs buying now');
            expect(queueLabel()).toBe('Continue');
            press('queue');
            expect(walk.currentStep().action).toBe('decompose');
            expect(state.buyPanel.startBuyWalk).not.toHaveBeenCalled();
        });
    });

    describe('a price that changes the best action of the step on screen', () => {
        const OUT = `${CHARM}_transmute_out`;
        const gamePage = () => document.querySelector('[class*="alchemyComponent"]');
        const flip = () => {
            state.book[OUT].bid = 900;
            marketMoved(OUT);
        };
        beforeEach(async () => {
            state.tabs = ['decompose'];
            state.profits = {
                [CHARM]: {
                    decompose: sells(CHARM, 'decompose', 40, 900),
                    transmute: sells(CHARM, 'transmute', 9000, null),
                },
            };
            await startWalk([CHARM]);
            expect(walk.currentStep().action).toBe('decompose');
            navigateToAlchemyItem.mockClear();
            selectAlchemyTab.mockClear();
        });
        const opened = () => navigateToAlchemyItem.mock.calls.length + selectAlchemyTab.mock.calls.length;

        test.each([600, 9000])(
            'never opens Alchemy while the player is elsewhere (%i ms in); their return does',
            async (ms) => {
                const page = gamePage();
                await vi.advanceTimersByTimeAsync(ms);
                page.remove();
                navigateToAlchemyItem.mockClear();
                flip();
                await vi.advanceTimersByTimeAsync(9000);
                expect(walk.currentStep().action).toBe('transmute');
                expect(opened()).toBe(0);
                expect(text()).toContain('Transmute is the best action now');
                document.body.append(page);
                await vi.advanceTimersByTimeAsync(600);
                expect(navigateToAlchemyItem).toHaveBeenCalledWith(CHARM, 'transmute');
                expect(selectAlchemyTab.mock.calls[0][0]).toBe('transmute');
                expect(clickThroughReact).not.toHaveBeenCalled();
            }
        );

        test('on the Alchemy page the open tab stays until the press, which only opens the other', async () => {
            flip();
            await vi.advanceTimersByTimeAsync(3000);
            expect(opened()).toBe(0);
            expect(text()).toContain('Transmute is the best action now');
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(navigateToAlchemyItem).toHaveBeenCalledWith(CHARM, 'transmute');
            expect(clickThroughReact).not.toHaveBeenCalled();
            state.tabs = ['transmute'];
            await vi.advanceTimersByTimeAsync(600);
            press('queue');
            await vi.advanceTimersByTimeAsync(0);
            expect(clickThroughReact).toHaveBeenCalledTimes(1);
        });

        test('a tab the player opens by hand is taken as the step', async () => {
            flip();
            state.tabs = ['transmute'];
            await vi.advanceTimersByTimeAsync(600);
            expect(text()).not.toContain('is the best action now');
            expect(opened()).toBe(0);
        });

        test('an item message that finds the change first opens nothing either', async () => {
            await vi.advanceTimersByTimeAsync(9000);
            state.book[OUT].bid = 900;
            state.inventory = [stack(CHARM, 49), stack(PRIME, 5)];
            emitDm('items_updated', {});
            await vi.advanceTimersByTimeAsync(3000);
            expect(walk.currentStep().action).toBe('transmute');
            expect(opened()).toBe(0);
        });
    });

    test('small moves do not change the action; more than 2%, or its buyers gone, do', async () => {
        const figure = (action, perHour, bid = 900) =>
            (state.profits[CHARM] = { ...state.profits[CHARM], [action]: sells(CHARM, action, perHour, bid) });
        state.profits = {};
        figure('decompose', 1000);
        figure('transmute', 990);
        await startWalk([CHARM]);
        const after = (...change) => {
            figure(...change);
            marketMoved(`${CHARM}_x`);
            return walk.currentStep().action;
        };
        expect(after('transmute', 1020)).toBe('decompose');
        expect(walk.currentStep().perHour).toBe(1000);
        expect(after('transmute', 1021)).toBe('transmute');
        expect(after('decompose', 1030)).toBe('transmute');
        expect(after('transmute', 1021, null)).toBe('decompose');
        // A loss is never kept over a profit
        expect(after('transmute', 5)).toBe('decompose');
        expect(after('decompose', -0.01)).toBe('transmute');
    });

    test('with no covered action earning, the one that earns sold straight to buyers', async () => {
        state.profits = {
            [CHARM]: {
                coinify: profit('coinify', -5),
                // Loses 7,200 sold to buyers
                decompose: sells(CHARM, 'decompose', 60_000, 300),
                // Earns 10,240 sold to buyers
                transmute: sells(CHARM, 'transmute', 40_000, 690),
            },
        };
        await startWalk([CHARM]);
        expect(walk.currentStep().action).toBe('transmute');
        expect(note().textContent).toBe('At the asking price (40.0K/hr), buyers pay 690/unit');
        expect(walkPanel().querySelector('[data-role="queue"]').dataset.variant).toBe('primary');
    });

    test('losing where buyers are not needed is no answer: the best at the asking price, said so in gray', async () => {
        state.profits = {
            [CHARM]: {
                coinify: profit('coinify', -5),
                decompose: sells(CHARM, 'decompose', 40, null),
                transmute: sells(CHARM, 'transmute', 9000, 300),
            },
        };
        await startWalk([CHARM]);
        expect(walk.currentStep().action).toBe('transmute');
        expect(note().textContent).toBe('At the asking price (9.0K/hr), buyers pay 300/unit');
        expect(note().title).toContain('70%');
        // As for a loss, and without claiming one
        expect(walkPanel().querySelector('[data-role="skip"]').dataset.variant).toBe('primary');
        expect(walkPanel().querySelector('[data-role="queue"]').dataset.variant).toBe('quiet');
        expect(text()).not.toContain('All alchemy actions lose');
    });

    test('selling instantly: no rule', async () => {
        state.settings.profitCalc_pricingMode = 'conservative';
        state.profits = {
            [CRYSTAL]: { transmute: sells(CRYSTAL, 'transmute', 9000, 100) },
            [GEM]: { transmute: sells(GEM, 'transmute', 20, 900) },
        };
        await startWalk([GEM, CRYSTAL]);
        expect(steps()).toEqual([CRYSTAL, GEM]);
        expect(note()).toBeNull();
    });

    test('a buy offer that comes later redraws the step on screen, and an ended walk stops listening', async () => {
        const others = state.priceListeners.size;
        state.profits = { [CRYSTAL]: { transmute: sells(CRYSTAL, 'transmute', 9000, null) } };
        await startWalk([CRYSTAL]);
        expect(note()).not.toBeNull();
        state.book[`${CRYSTAL}_transmute_out`].bid = 900;
        marketMoved(`${CRYSTAL}_transmute_out`);
        expect(note()).toBeNull();
        walk.reset();
        expect(state.priceListeners.size).toBe(others);
    });
});

describe('a walk told what its tab still holds', () => {
    test('an item that left the tab while its step was up is not queued', async () => {
        let held = true;
        walk.start({ tabName: 'Transmute', entries: [CRYSTAL], allows: () => held });
        await vi.advanceTimersByTimeAsync(600);
        held = false;
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
    });
});
