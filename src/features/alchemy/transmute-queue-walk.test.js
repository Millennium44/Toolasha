/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 7,
    inventory: [],
    actions: [],
    details: {},
    dmHandlers: new Map(),
    wsHandlers: new Map(),
    answer: null,
    protectedCategory: null,
    successRate: 0.6,
    bulk: 1,
    ev: null,
    conservation: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_k, fallback) => fallback, onSettingChange: () => () => {} },
}));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, set: async () => {} } }));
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
        getInventory: () => state.inventory,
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
vi.mock('../../api/marketplace.js', () => ({ default: { priceVersion: 0, on: () => {}, off: () => {} } }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: true, initialize: () => {} } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        baseSuccessRateFor: (_type, details) => details?.alchemyDetail?.transmuteSuccessRate || 0,
        getUnderLevelPenalty: (itemLevel) => (itemLevel > 100 ? -2 : 0),
        calculateSuccessRateBreakdown: (base, _c, _t, penalty) => ({ total: Math.max(0, base * (1 + penalty)) }),
        calculateTransmuteAttemptTerms: () => ({ successRate: state.successRate, bulkMultiplier: state.bulk }),
    },
}));
vi.mock('./alchemy-action-protection.js', () => ({
    default: { protectedCategoryFor: () => state.protectedCategory },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map([['talisman', 'stub']]), drinks: [] }),
}));
vi.mock('../../utils/talisman-bonuses.js', async (importOriginal) => ({
    ...(await importOriginal()),
    talismanStat: (equipment, stat) =>
        equipment?.get?.('talisman') === 'stub' && stat === 'conservation' ? state.conservation : 0,
}));
vi.mock('../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));
vi.mock('./alchemy-catalyst-mark.js', async (importOriginal) => ({
    ...(await importOriginal()),
    computeCatalystAnswer: () => state.answer,
    requestExpectedValue: () => state.ev?.promise,
}));
vi.mock('./alchemy-tabs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    readAlchemyTabType: () => 'transmute',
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
    PROTECT_LOCK_MS,
} = await import('./transmute-queue-walk.js');
const { classifyTransmuteEntries } = await import('../../utils/transmute-queue-items.js');
const { clickThroughReact } = await import('../../utils/react-click.js');
const { navigateToMarketplace } = await import('../../utils/marketplace-tabs.js');
const { rankCatalystOptions } = await import('./alchemy-catalyst-mark.js');

const INV = '/item_locations/inventory';
const CRYSTAL = '/items/crystal_shard';
const GEM = '/items/star_gem';
const CHEESE = '/items/cheese';
const SWORD = '/items/iron_sword';
const TYPE = '/items/catalyst_of_transmutation';
const PRIME = '/items/prime_catalyst';
const TRANSMUTE = '/actions/alchemy/transmute';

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

function drawPanel(queueHeader = 'Queued Actions (1/3)', buttons = null) {
    document.body.innerHTML = `
        <div class="Header_queue__x"><div>${queueHeader}</div></div>
        <div class="SkillActionDetail_alchemyComponent__a">
            <div class="SkillActionDetail_itemRequirements__b" data-test="item">
                <div class="Item_itemContainer__c"><svg><use href="/s.svg#nothing"></use></svg></div>
            </div>
            <div class="SkillActionDetail_maxActionCountInput__d"><input value="1" /></div>
            <div class="SkillActionDetail_catalystItemInputContainer__e"><div class="ItemSelector_emptySlot__f"></div></div>
            <div class="SkillActionDetail_buttonsContainer__g">${
                buttons ??
                '<button class="Button_button__h Button_success__6d6kU">Start Now</button>' +
                    '<button class="Button_button__h">Add Queue</button>'
            }</div>
        </div>`;
}

const walkPanel = () => document.getElementById('mwi-transmute-queue-walk');
const text = () => walkPanel()?.textContent || '';
const press = (role) => walkPanel().querySelector(`[data-role="${role}"]`).click();
const emitWs = (event, data) => [...(state.wsHandlers.get(event) || [])].forEach((fn) => fn(data));
const emitDm = (event, data) => [...(state.dmHandlers.get(event) || [])].forEach((fn) => fn(data));
const row = (id, itemHrid, catalyst = null) => ({
    id,
    actionHrid: TRANSMUTE,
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
    state.actions = [];
    state.protectedCategory = null;
    state.successRate = 0.6;
    state.bulk = 1;
    state.ev = null;
    state.conservation = 0;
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
        [TYPE]: { name: 'Catalyst of Transmutation' },
        [PRIME]: { name: 'Prime Catalyst' },
    };
    state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(CHEESE, 3), stack(SWORD, 1, 3), stack(PRIME, 4)];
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
            { hrid: CHEESE, name: 'Cheese', reason: 'cannot be transmuted' },
            { hrid: SWORD, name: 'Iron Sword +3', reason: 'enhanced — only +0 stacks are transmuted' },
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
    test('a step opens Transmute on the item with ∞ and the best held catalyst, and Queue it presses Add Queue once', async () => {
        await startWalk();
        expect(text()).toContain('Step 1 of 2: Crystal Shard ×20');
        expect(text()).toContain('Transmute · ∞ · catalyst: Prime Catalyst (best)');
        expect(text()).toContain('queue slots: 1 of 3 used');
        expect(document.querySelector('[class*="maxActionCountInput"] input').value).toBe('∞');

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        const [button, options] = clickThroughReact.mock.calls[0];
        expect(button.textContent).toBe('Add Queue');
        expect(options).toEqual({ reactFirst: true });

        state.actions = [row(101, CRYSTAL, PRIME)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(text()).toContain('Step 2 of 2: Star Gem ×5');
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
        await vi.advanceTimersByTimeAsync(600);
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        state.actions = [row(1, CRYSTAL), row(2, GEM)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(walk.active).toBe(false);
        expect(text()).toContain('Done — queued 2, skipped 1.');
        expect(text()).toContain('Skipped Cheese: cannot be transmuted');
    });

    test('a best catalyst not held is named with a count and a market link', async () => {
        state.inventory = [stack(CRYSTAL, 20), stack(GEM, 5), stack(TYPE, 3)];
        await startWalk();
        expect(text()).toContain('catalyst: Catalyst of Transmutation (best held)');
        expect(text()).toContain('Best catalyst is Prime Catalyst — you hold none; buy ~13');
        expect(document.querySelector('[class*="catalystItemInputContainer"] use').getAttribute('href')).toContain(
            'catalyst_of_transmutation'
        );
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

    test('no new row in time says the game did not queue it; a late row then counts without a second press', async () => {
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(ACCEPT_TIMEOUT_MS);
        expect(text()).toContain("The game didn't queue it — try Queue it again.");

        state.actions = [row(9, CRYSTAL)];
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        expect(text()).toContain('Step 2 of 2: Star Gem');
    });

    test('a row for another item, or one that was already queued, is not this step', async () => {
        state.actions = [row(1, CRYSTAL)];
        await startWalk();
        emitWs('actions_updated', { endCharacterActions: [row(1, CRYSTAL), row(2, GEM)] });
        expect(text()).toContain('Step 1 of 2: Crystal Shard');
    });

    test('Skip moves on and Stop ends with what is left', async () => {
        await startWalk([CRYSTAL, GEM]);
        press('skip');
        expect(text()).toContain('Step 2 of 2: Star Gem');
        press('stop');
        expect(walk.active).toBe(false);
        expect(text()).toContain('Stopped — queued 0; not queued: Star Gem');
        expect(text()).toContain('Skipped Crystal Shard: skipped');
        press('stop');
        expect(walkPanel()).toBeNull();
    });

    test('an item that leaves the bag before it is queued is skipped with a reason', async () => {
        await startWalk();
        state.inventory = [stack(GEM, 5), stack(PRIME, 4)];
        emitDm('items_updated');
        expect(text()).toContain('Step 2 of 2: Star Gem');
        expect(text()).toContain('Skipped Crystal Shard: left the inventory');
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
        expect(text()).toContain('Nothing in Junk can be transmuted now.');
        expect(text()).toContain('Skipped Cheese: cannot be transmuted');
    });

    test('an item the alchemy level cannot succeed on is skipped before the walk starts', async () => {
        state.details[GEM].itemLevel = 150;
        await startWalk();
        expect(text()).toContain('Step 1 of 1: Crystal Shard');
        expect(text()).toContain('Skipped Star Gem: alchemy level too low to succeed');
    });

    test('a protected category takes two presses: the first arms and sends nothing, the second queues once', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('Protected category (Resource)! Unlocks in 3s...');
        // Pressed again while locked: still nothing
        press('queue');
        await vi.advanceTimersByTimeAsync(PROTECT_LOCK_MS);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('Protected category — press Queue it again to confirm.');

        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).toHaveBeenCalledTimes(1);
        expect(clickThroughReact.mock.calls[0][0].textContent).toBe('Add Queue');
        expect(text()).not.toContain('Skipped Crystal Shard');
        state.actions = [row(3, CRYSTAL)];
        emitWs('actions_updated', { endCharacterActions: state.actions });
        expect(text()).toContain('Step 2 of 2: Star Gem');
    });

    test('the buttons keep their place between idle, locked and confirm: the status line is always there', async () => {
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
        expect(text()).toContain('Unlocks in 3s');
        expect(layout()).toEqual(idle);
        await vi.advanceTimersByTimeAsync(PROTECT_LOCK_MS);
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
        expect(text()).toContain('catalyst: Prime Catalyst (best)');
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
        expect(text()).toContain('catalyst: none (no catalyst changes profit)');
        state.answer = priced(100, 200, 300);
        resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(text()).toContain('catalyst: Prime Catalyst (best)');
    });

    test('an items_updated that changes nothing leaves an armed protection confirm alone', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        emitDm('items_updated');
        expect(text()).toContain('Unlocks in 3s');
        await vi.advanceTimersByTimeAsync(PROTECT_LOCK_MS);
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
        await vi.advanceTimersByTimeAsync(PROTECT_LOCK_MS);
        press('skip');
        await vi.advanceTimersByTimeAsync(600);
        expect(text()).toContain('Step 2 of 2: Star Gem');
        expect(text()).not.toContain('press Queue it again');
        press('queue');
        await vi.advanceTimersByTimeAsync(0);
        expect(clickThroughReact).not.toHaveBeenCalled();
        expect(text()).toContain('Unlocks in 3s');
    });

    test('the arming lapses after the confirm window', async () => {
        state.protectedCategory = '/item_categories/resource';
        await startWalk();
        press('queue');
        await vi.advanceTimersByTimeAsync(PROTECT_LOCK_MS * 2 + 10);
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
        expect(text()).toContain('queue slots: unknown');
        expect(walk.active).toBe(true);
    });
});
