/**
 * @vitest-environment happy-dom
 *
 * A guild shrine upgrade row's "Shrine walk" button, from the generated candidate through the sims' row markup and
 * click wiring into the real planner. The bridge is not mocked: the planner's hand-off is published on
 * window.Toolasha.Guild as the guild library does it.
 *
 * The mocks are guild-credit-value.walk.test.js's.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../profile/build-score-row.js', () => ({
    readOwnScore: () => null,
    ensureOwnScore: async () => null,
    ownProfileData: () => null,
    buildFingerprint: () => null,
    scorePricingStamp: () => '',
}));
vi.mock('../profile/score-calculator.js', () => ({ calculateCombatScore: async () => null }));
const game = vi.hoisted(() => ({
    settings: {},
    clientData: null,
    prices: {},
    /** Custom price overrides by hrid and transaction side, which beat the book like the real resolver */
    custom: {},
    /** hrid -> { ask?: true, bid?: true }: sides priced off the value map, with no listing behind them */
    estimated: {},
    observers: {},
    buildingLevels: {},
    buffLevels: {},
    inventory: [],
    rates: {},
    storage: {},
    writes: 0,
    listeners: {},
    // Which character the scoped-storage mocks key against. Only the
    // character-switch reset test moves this off 'char1' — every other test
    // in this file relies on the '_char1' suffix it has always had.
    currentCharId: 'char1',
    // itemHrid -> { asks, bids }, the cached order book the advisor walks
    books: {},
    settingCallbacks: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        // Setting-change callbacks, by key, so a test can turn the planner off the way the settings panel does
        onSettingChange: (key, callback) => {
            (game.settingCallbacks[key] ||= []).push(callback);
            return () => {
                game.settingCallbacks[key] = (game.settingCallbacks[key] || []).filter((fn) => fn !== callback);
            };
        },
    },
}));
/**
 * The client data with the Guild Shop's rates published the way the game does: on the guild token item's
 * `guildCreditConversions`. `game.rates` is what the shop says, one entry per credit color; a color missing
 * from it is one the game does not publish.
 */
function withPublishedRates(clientData) {
    const rates = Object.values(game.rates || {});
    if (!clientData || rates.length === 0) return clientData;
    return {
        ...clientData,
        itemDetailMap: {
            ...clientData.itemDetailMap,
            '/items/guild_token': {
                name: 'Guild Token',
                guildCreditConversions: rates.map((rate) => {
                    const itemCount = rate.tokensPerExchange ?? 1;
                    return {
                        creditItemHrid: rate.creditItemHrid,
                        itemCount,
                        creditCount: rate.creditsPerExchange ?? rate.creditsPerToken * itemCount,
                    };
                }),
            },
        },
    };
}
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => withPublishedRates(game.clientData),
        getInventory: () => game.inventory,
        getGuildBuildingLevel: (hrid) => game.buildingLevels[hrid] ?? 0,
        getCharacterGuildBuffLevel: (hrid) => game.buffLevels[hrid] ?? 0,
        getCurrentCharacterId: () => game.currentCharId,
        get isCharacterSwitching() {
            return Boolean(game.switching);
        },
        getItemDetails: () => null,
        getCurrentCharacterGameMode: () => game.gameMode ?? 'standard',
        // The event side, for the shrine block's `items_updated` hook: a real
        // listener list, so a test can both fire it and check it was released.
        on: (event, handler) => {
            (game.listeners[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            game.listeners[event] = (game.listeners[event] || []).filter((fn) => fn !== handler);
        },
    },
}));
// An in-memory stand-in for IndexedDB: the shrine planner's saved plan is the
// only thing this file reads or writes through it, and a round-trip needs a
// store that survives the record being reset between "modal openings".
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key, store = 'settings') => {
            const k = `${store}:${key}`;
            return { found: k in game.storage, value: game.storage[k] };
        },
        get: async (key, store = 'settings', fallback = null) => {
            const k = `${store}:${key}`;
            return k in game.storage ? game.storage[k] : fallback;
        },
        // A write's fold runs against what is stored, as IndexedDB does inside the write's own transaction
        set: async (key, value, store = 'settings', _immediate = false, options = {}) => {
            game.writes += 1;
            const k = `${store}:${key}`;
            const stored = k in game.storage ? JSON.parse(JSON.stringify(game.storage[k])) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            game.storage[k] = JSON.parse(JSON.stringify(next ?? value));
            return true;
        },
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_${game.currentCharId}`,
    readScoped: async (base, store = 'settings', fallback = null) => {
        const k = `${store}:${base}_${game.currentCharId}`;
        return k in game.storage ? game.storage[k] : fallback;
    },
    writeScoped: async (base, value, store = 'settings') => {
        game.writes += 1;
        game.storage[`${store}:${base}_${game.currentCharId}`] = JSON.parse(JSON.stringify(value));
        return true;
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, callback) => {
            game.observers[className] = callback;
            return () => delete game.observers[className];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // The walker's buy press reads both sides at once
    getItemPrices: (itemHrid) => game.prices[itemHrid] || null,
    // `game.prices` holds the level-0 price under the bare hrid, the way every
    // pre-existing test already sets it up. A level > 0 looks under
    // `${itemHrid}:${enhancementLevel}` instead of falling back to the base
    // price — a level with nothing stored there is a level the market has no
    // data for, and must read as unpriced rather than quietly inherit the
    // +0 figure the picker-level-pricing tests exist to prove it does not.
    getItemPrice: (itemHrid, { mode, side, enhancementLevel = 0 } = {}) => {
        const custom = game.custom[itemHrid]?.[side ?? 'sell'];
        if (custom !== undefined && enhancementLevel === 0) return custom;
        if (enhancementLevel > 0) return game.prices[`${itemHrid}:${enhancementLevel}`]?.[mode] ?? 0;
        return game.prices[itemHrid]?.[mode] ?? 0;
    },
    // The same answer as getItemPrice, with where it came from: `game.estimated[hrid][mode]` marks a side whose
    // book is empty, priced off the official value map the way the real resolver prices it
    getItemPriceInfo: (itemHrid, { mode, side, enhancementLevel = 0 } = {}) => {
        const custom = game.custom[itemHrid]?.[side ?? 'sell'];
        if (custom !== undefined && enhancementLevel === 0) return { price: custom, estimated: false };
        const key = enhancementLevel > 0 ? `${itemHrid}:${enhancementLevel}` : itemHrid;
        return { price: game.prices[key]?.[mode] ?? 0, estimated: game.estimated[key]?.[mode] === true };
    },
}));
// `tabsContainer` is a mutable hook rather than a fixed `null`: the poll tests
// need to make the marketplace tablist "appear" partway through the handler's
// polling loop, the way a slow marketplace mount does in the real game.
const marketplaceTabs = vi.hoisted(() => ({
    tabsContainer: null,
    createdTabs: [],
    removeShrineCalls: 0,
    removeMaterialCalls: 0,
    navigateToMarketListingsCalls: 0,
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    insertTabInOrder: (container, tab) => container.appendChild(tab),
    navigateToMarketplace: (itemHrid) => (game.navigations ||= []).push(itemHrid),
    createMaterialTab: (mat, referenceTab, onClick) => {
        marketplaceTabs.createdTabs.push(mat);
        const btn = document.createElement('button');
        btn.addEventListener('click', (e) => onClick(e, mat));
        return btn;
    },
    // Mirrors the real control closely enough to exercise the shrine "clear
    // all" wiring: tagged the same way, clicking it fires `onClearAll`.
    createClearAllTabsControl: (referenceTab, onClearAll) => {
        const control = document.createElement('button');
        control.setAttribute('data-mwi-clear-all-tab', 'true');
        control.addEventListener('click', () => onClearAll());
        return control;
    },
    // Tracked, not just stubbed: the point of the test below is that this is
    // never called from the shrine block — shrine tabs opt out of the owner
    // system entirely, so an owner-scoped sweep can never match any of them.
    removeMaterialTabs: () => {
        marketplaceTabs.removeMaterialCalls += 1;
    },
    removeShrineMarketTabs: () => {
        marketplaceTabs.removeShrineCalls += 1;
    },
    navigateToMarketListingsTab: () => {
        marketplaceTabs.navigateToMarketListingsCalls += 1;
    },
    updateTabBadge: () => {},
    visibleTabsContainer: () => marketplaceTabs.tabsContainer,
}));
const autofill = vi.hoisted(() => ({ cleanup: vi.fn(), clearQuantity: vi.fn() }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: () => {},
        setPendingCalculation: () => {},
        clearQuantity: autofill.clearQuantity,
        cleanup: autofill.cleanup,
    }),
}));
// The marketplace hand-off. What matters here is which items the planner sends
// and under what heading, not what the marketplace does when it gets them —
// the shared list has its own tests for that.
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ items, options }),
    clearShoppingList: () => {},
}));
const geometry = vi.hoisted(() => ({ saved: [], cleared: [], clearedSize: [], restored: [] }));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: async (key, value) => geometry.saved.push({ key, value }),
    clearGeometry: async (key) => geometry.cleared.push(key),
    clearSize: async (key) => geometry.clearedSize.push(key),
    restoreGeometry: async (panel, key) => geometry.restored.push(key),
    markPanelInteracted: () => {},
    clampPanelToViewport: () => {},
}));
const creditValueModule = await import('../guild/guild-credit-value.js');
const guildCreditValue = creditValueModule.default;
const { shrinePlanRecord, shrinePlanner } = creditValueModule;
const { upgradeRowActionsHtml, wireUpgradeRowActions } = await import('./combat-sim-ui.js');
const { rowActionsInlineHtml, rowActionsDetailHtml } = await import('./sim-phone-layout.js');
const { generateCandidates, generateGuildShrineCandidates } = await import('./upgrade-advisor.js');
const { registeredCommands } = await import('../../utils/command-registry.js');

const FORCE = '/guild_buffs/force_combat';
const TEMPO = '/guild_buffs/tempo_combat';
const FORCE_SKILLING = '/guild_buffs/force_skilling';
const PLAN_KEY = 'settings:guildShrinePlan_char1';

function costs(max) {
    const out = {};
    for (let lvl = 1; lvl <= max; lvl++) out[String(lvl)] = { guildTokenCost: 1000, creditCosts: [] };
    return out;
}

function clientData() {
    const buff = (shrine, isCombat, max = 20) => ({
        shrineHrid: `/guild_shrines/${shrine}`,
        isCombat,
        buffs: [{ typeHrid: isCombat ? '/buff_types/damage' : '/buff_types/efficiency' }],
        levelCosts: costs(max),
    });
    return {
        itemDetailMap: {},
        guildBuffDetailMap: {
            [FORCE]: buff('force', true),
            [TEMPO]: buff('tempo', true),
            [FORCE_SKILLING]: buff('force', false),
        },
    };
}

/** The candidate the advisor generates for one buff, from the live character's DTO unless said otherwise */
function candidate(buffHrid, level, { isSelf = true } = {}) {
    return generateCandidates(
        { guildShrineLevels: { ...game.buffLevels } },
        clientData(),
        'guild_shrine',
        0,
        'increment',
        false,
        null,
        null,
        0,
        null,
        null,
        0,
        { guildShrineTargets: { [buffHrid]: level }, isSelf }
    )[0];
}

/** Draw one row's actions the way every table does, and wire them */
function draw(row) {
    const container = document.createElement('div');
    container.innerHTML = upgradeRowActionsHtml({ candidate: row, cost: 1000 });
    document.body.appendChild(container);
    wireUpgradeRowActions(container);
    return container.querySelector('button');
}

const popout = () => document.querySelector('.mwi-shrine-planner-popout');
const inputOf = (scope, buffHrid) => scope.querySelector(`input[data-buff-hrid="${buffHrid}"]`);
const storedTargets = async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await shrinePlanRecord.flushed();
    return game.storage[PLAN_KEY]?.targets;
};

describe("guild shrine row's Shrine walk button", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '';
        game.settings = { guildCreditValue: true, guildCreditExchangeAdvisor: false, guildShrineUpgradePlanner: true };
        game.observers = {};
        game.settingCallbacks = {};
        game.currentCharId = 'char1';
        game.switching = false;
        game.buildingLevels = { '/guild_shrines/force': 20, '/guild_shrines/tempo': 20 };
        game.buffLevels = { [FORCE]: 2, [TEMPO]: 5, [FORCE_SKILLING]: 1 };
        game.inventory = [];
        game.rates = {};
        game.storage = {};
        game.clientData = clientData();
        window.Toolasha = { Guild: { shrinePlanner } };
        shrinePlanRecord.reset();
        guildCreditValue.cleanup();
        guildCreditValue.initialize();
    });

    afterEach(async () => {
        guildCreditValue.cleanup();
        await shrinePlanRecord.flushed();
        vi.useRealTimers();
        shrinePlanRecord.reset();
        game.storage = {};
        delete window.Toolasha;
    });

    test('offers one button that names the shrine and level', () => {
        const button = draw(candidate(TEMPO, 6));

        expect(button.textContent).toBe('Shrine walk');
        expect(button.title).toContain('Tempo Shrine (combat) set to Lv6');
        expect(document.querySelectorAll('[data-buy-action]')).toHaveLength(1);
    });

    test('the button survives the remembered results, with a numeric character id', () => {
        game.currentCharId = 603281;
        const remembered = JSON.parse(JSON.stringify(candidate(TEMPO, 6)));

        const button = draw(remembered);
        button.click();

        expect(button.textContent).toBe('Opened ✓');
    });

    test('the copy in the expanded row (shown on a phone) is wired too', () => {
        const actions = upgradeRowActionsHtml({ candidate: candidate(TEMPO, 6) });
        const container = document.createElement('div');
        container.innerHTML = rowActionsInlineHtml(actions) + rowActionsDetailHtml(actions);
        document.body.appendChild(container);
        wireUpgradeRowActions(container);

        const copy = container.querySelector('.mwi-ract-detail button');
        copy.click();

        expect(copy.textContent).toBe('Opened ✓');
        expect(popout()).not.toBeNull();
    });

    test('a table drawn before the planner has started keeps its button, which fails until it has', () => {
        const row = candidate(TEMPO, 6);
        guildCreditValue.cleanup();
        const button = draw(row);

        button.click();
        expect(button.textContent).toBe('Failed');
        expect(popout()).toBeNull();

        guildCreditValue.initialize();
        button.click();
        expect(button.textContent).toBe('Opened ✓');
    });

    test('sets that target, keeps the others and opens the planner, with a press before the plan is read', async () => {
        game.storage[PLAN_KEY] = { targets: { [FORCE]: 7, [TEMPO]: 12, [FORCE_SKILLING]: 3 }, spendMode: 'gold' };
        // Nothing of the stored plan has been read into memory yet
        shrinePlanRecord.reset();
        const button = draw(candidate(TEMPO, 6));

        button.click();

        expect(button.textContent).toBe('Opened ✓');
        expect(popout()).not.toBeNull();
        expect(await storedTargets()).toEqual({ [FORCE]: 7, [TEMPO]: 6, [FORCE_SKILLING]: 3 });
        expect(game.storage[PLAN_KEY].spendMode).toBe('gold');
        expect(inputOf(popout(), TEMPO).value).toBe('6');
        expect(inputOf(popout(), FORCE).value).toBe('7');
        // The walk drew the new target
        expect(popout().querySelector('.mwi-shrine-walk-status').textContent).not.toBe('');
    });

    test('a pop-out already open is redrawn with the target, a higher one lowered, and raised', async () => {
        registeredCommands()
            .find((command) => command.name === 'Shrine Upgrade Planner')
            .run();
        await vi.advanceTimersByTimeAsync(10);
        const input = inputOf(popout(), TEMPO);
        input.value = '15';
        input.dispatchEvent(new Event('input'));
        const other = inputOf(popout(), FORCE);
        other.value = '4';
        other.dispatchEvent(new Event('input'));
        const panel = popout();

        draw(candidate(TEMPO, 6)).click();

        expect(document.querySelectorAll('.mwi-shrine-planner-popout')).toHaveLength(1);
        expect(popout()).toBe(panel);
        expect(inputOf(panel, TEMPO).value).toBe('6');
        expect(await storedTargets()).toEqual({ [FORCE]: 4, [TEMPO]: 6 });
    });

    test('a level past the cap is clamped as the planner input clamps it', async () => {
        game.clientData.guildBuffDetailMap[TEMPO].levelCosts = costs(8);
        const row = { ...candidate(TEMPO, 8), upgradeLevel: 11 };

        draw(row).click();

        expect((await storedTargets())[TEMPO]).toBe(8);
    });

    test('a shrine the guild has not built that far still opens, and says what is built', () => {
        game.buildingLevels['/guild_shrines/tempo'] = 5;

        draw(candidate(TEMPO, 9)).click();

        expect(popout().textContent).toContain('is built to 5');
    });

    test('a live level already at the target touches nothing', async () => {
        const button = draw(candidate(TEMPO, 6));
        game.buffLevels[TEMPO] = 6;

        button.click();

        expect(button.textContent).toBe('Already Lv6');
        expect(popout()).toBeNull();
        expect(await storedTargets()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2000);
        expect(button.textContent).toBe('Shrine walk');
    });

    test("a party member's row has no button", () => {
        const row = candidate(TEMPO, 6, { isSelf: false });

        expect(row).toBeTruthy();
        expect(upgradeRowActionsHtml({ candidate: row })).toBe('');
    });

    test('a row stamped for another character, or not at all, has no button', () => {
        const row = candidate(TEMPO, 6);
        game.currentCharId = 'char2';
        expect(upgradeRowActionsHtml({ candidate: row })).toBe('');

        const unstamped = generateGuildShrineCandidates({ guildShrineLevels: { [TEMPO]: 5 } })[0];
        expect(unstamped).toBeTruthy();
        game.currentCharId = 'char1';
        expect(upgradeRowActionsHtml({ candidate: unstamped })).toBe('');
    });

    test('a character switch between drawing and pressing writes nothing', async () => {
        const button = draw(candidate(TEMPO, 6));
        game.currentCharId = 'char2';

        button.click();

        expect(button.textContent).toBe('Switched, retry');
        expect(popout()).toBeNull();
        await vi.advanceTimersByTimeAsync(2000);
        expect(Object.keys(game.storage)).toEqual([]);
    });

    test('a press while a switch is in flight writes nothing', () => {
        const button = draw(candidate(TEMPO, 6));
        game.switching = true;

        button.click();

        expect(button.textContent).toBe('Switched, retry');
        expect(popout()).toBeNull();
    });

    test.each(['guildCreditValue', 'guildShrineUpgradePlanner'])('with %s off there is no button', (key) => {
        const row = candidate(TEMPO, 6);
        game.settings[key] = false;

        expect(upgradeRowActionsHtml({ candidate: row })).toBe('');
    });

    test('a setting turned off after drawing fails the press and leaves the targets', async () => {
        const button = draw(candidate(TEMPO, 6));
        game.settings.guildShrineUpgradePlanner = false;

        button.click();

        expect(button.textContent).toBe('Failed');
        expect(popout()).toBeNull();
        expect(await storedTargets()).toBeUndefined();
    });

    test('with the guild bundle absent there is no button', () => {
        const row = candidate(TEMPO, 6);
        delete window.Toolasha;

        expect(upgradeRowActionsHtml({ candidate: row })).toBe('');
    });

    test('a buff missing from the live game data has no button', () => {
        const row = candidate(TEMPO, 6);
        delete game.clientData.guildBuffDetailMap[TEMPO];

        expect(upgradeRowActionsHtml({ candidate: row })).toBe('');
    });
});
