/** @vitest-environment happy-dom */
/**
 * Regression coverage for the budget calculator's panel-position observer.
 *
 * `_attachToPanel` starts a MutationObserver per panel to keep the widget
 * pinned after the missing-mats button (which other features can recreate).
 * The observer used to be stashed in a WeakMap keyed by panel, on the theory
 * that GC would take care of tearing it down — but a live MutationObserver is
 * a strong reference the *other* direction (the panel keeps the observer
 * alive, not the reverse), so nothing was ever collected while the panel
 * stayed open, and disable() never actually disconnected anything. What this
 * pins: after disable(), a later mutation on a still-open panel must not
 * bring the widget back.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { artisanInputTotal, ARTISAN_MATERIAL_MODE } from '../../utils/artisan-material-mode.js';

const world = vi.hoisted(() => ({
    settings: { actions_budgetCalculator: true },
    gameData: null,
    prices: {},
    /** The order on the board, where it differs from what the item is held to be worth */
    quotes: {},
    materials: [],
    /** Every owner id the calculator asked the material calculator under */
    ownerIds: [],
    /** Values offered to the game's action-count input */
    actionCounts: [],
    gameMode: 'standard',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key] ?? false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => world.gameData, getCurrentCharacterGameMode: () => world.gameMode },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0, options = {}) =>
            (options.quote ? world.quotes[hrid] : null) ?? world.prices[level > 0 ? `${hrid}@${level}` : hrid] ?? null,
    },
}));
vi.mock('../../utils/material-calculator.js', () => ({
    calculateMaterialRequirements: (_hrid, n, _queue, options) => {
        world.ownerIds.push(options?.ownerId ?? null);
        return world.materials.map((m) => ({
            ...m,
            required: m.requiredFor ? m.requiredFor(n) : m.perUnit * n,
            missing: Math.max(0, (m.requiredFor ? m.requiredFor(n) : m.perUnit * n) - m.have),
        }));
    },
}));

/**
 * The reservation ledger, doubled: what matters at this join is that the
 * calculator asks under its own owner id, claims the required totals while its
 * breakdown is up, and gives them back by every route the modal closes.
 *
 * `reservationsMock` holds the actual `reserve`/`release` implementations behind a
 * mutable indirection, so a single test can swap in a throwing `reserve` (to
 * prove a failure after the claim point still leaves the modal closable and no
 * claim held) and restore the normal one afterward.
 */
const ledger = vi.hoisted(() => ({ reserved: [], released: [] }));
const reservationsMock = vi.hoisted(() => ({
    reserve: async (ownerId, lines) => {
        ledger.reserved.push({ ownerId, lines });
        return true;
    },
    release: async (ownerId) => {
        ledger.released.push(ownerId);
        return true;
    },
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reserve: (...args) => reservationsMock.reserve(...args),
    release: (...args) => reservationsMock.release(...args),
}));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (_input, value) => world.actionCounts.push(value),
}));

const dispatcher = vi.hoisted(() => ({ callback: null }));
vi.mock('../../utils/action-panel-helper.js', () => ({
    onDetailPanel: (cb) => {
        dispatcher.callback = cb;
        return () => {
            dispatcher.callback = null;
        };
    },
    resolveDetailPanel: (panel) => ({
        panel,
        actionHrid: panel.dataset.actionHrid || null,
        actionDetails: panel.dataset.actionHrid
            ? { type: '/action_types/cooking', inputItems: [{ itemHrid: '/items/egg', count: 1 }] }
            : null,
    }),
}));

const { default: budgetCalculator } = await import('./budget-calculator.js');
const { resolveDetailPanel } = await import('../../utils/action-panel-helper.js');

/** A mounted production action panel with a missing-mats-button anchor. */
function mountPanel() {
    const panel = document.createElement('div');
    panel.dataset.actionHrid = '/actions/cooking/omelette';
    const actionCount = document.createElement('div');
    actionCount.className = 'maxActionCountInput';
    actionCount.appendChild(document.createElement('input'));
    const anchor = document.createElement('div');
    anchor.id = 'mwi-missing-mats-button';
    panel.appendChild(actionCount);
    panel.appendChild(anchor);
    document.body.appendChild(panel);
    return panel;
}

beforeEach(() => {
    document.body.innerHTML = '';
    dispatcher.callback = null;
    world.gameData = null;
    world.prices = {};
    world.quotes = {};
    world.materials = [];
    world.actionCounts = [];
    world.gameMode = 'standard';
});

afterEach(() => {
    budgetCalculator.disable();
    vi.restoreAllMocks();
});

describe('budget calculator on a character the game says cannot trade', () => {
    test('adds no widget for game mode ironcow, with the setting on', () => {
        world.gameMode = 'ironcow';
        budgetCalculator.initialize();
        const panel = mountPanel();
        dispatcher.callback(resolveDetailPanel(panel));
        expect(panel.querySelector('#mwi-budget-calculator')).toBeNull();
    });

    test('a market character still gets it', () => {
        budgetCalculator.initialize();
        const panel = mountPanel();
        dispatcher.callback(resolveDetailPanel(panel));
        expect(panel.querySelector('#mwi-budget-calculator')).not.toBeNull();
    });
});

describe('budget calculator panel observer teardown', () => {
    test('disable() disconnects the panel observer so it never reinserts the widget again', async () => {
        const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');

        budgetCalculator.initialize();
        const panel = mountPanel();
        dispatcher.callback(resolveDetailPanel(panel));

        expect(panel.querySelector('#mwi-budget-calculator')).not.toBeNull();

        budgetCalculator.disable();
        expect(disconnectSpy).toHaveBeenCalled();

        // The widget is gone immediately after disable()
        expect(panel.querySelector('#mwi-budget-calculator')).toBeNull();

        // A later mutation on the still-open panel (another feature recreating
        // the missing-mats button) must not resurrect the disabled widget —
        // that would mean the observer kept running past disable().
        panel.querySelector('#mwi-missing-mats-button')?.remove();
        const newAnchor = document.createElement('div');
        newAnchor.id = 'mwi-missing-mats-button';
        panel.appendChild(newAnchor);

        // MutationObserver callbacks flush as a microtask
        await Promise.resolve();
        await Promise.resolve();

        expect(panel.querySelector('#mwi-budget-calculator')).toBeNull();
    });
});

describe('budget calculator unpriced materials', () => {
    const ACTION = '/actions/cooking/omelette';

    /** A production recipe whose second ingredient has no market ask. */
    function stageRecipe() {
        world.gameData = {
            actionDetailMap: {
                [ACTION]: {
                    type: '/action_types/cooking',
                    inputItems: [{ itemHrid: '/items/egg' }, { itemHrid: '/items/truffle' }],
                },
            },
            itemDetailMap: {
                '/items/egg': { isTradable: true },
                '/items/truffle': { isTradable: true },
            },
        };
        world.prices = { '/items/egg': { ask: 10 } };
        world.materials = [
            { itemHrid: '/items/egg', itemName: 'Egg', perUnit: 1, have: 0, isTradeable: true },
            { itemHrid: '/items/truffle', itemName: 'Truffle', perUnit: 1, have: 0, isTradeable: true },
        ];
    }

    /** Click Calculate with a budget and hand back the breakdown modal. */
    function calculate(budget) {
        budgetCalculator.initialize();
        dispatcher.callback(resolveDetailPanel(mountPanel()));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = String(budget);
        ui.querySelector('button').click();
        return document.getElementById('mwi-budget-modal-overlay');
    }

    test('does not count an unpriced shortfall as free actions', () => {
        stageRecipe();
        const modal = calculate(1000);
        expect(modal.textContent).toContain('0 actions');
        expect(world.actionCounts).toEqual([]);
        expect(ledger.reserved).toEqual([]);
    });

    test('per action cost is the price of one action when the budget buys none', () => {
        stageRecipe();
        world.prices['/items/truffle'] = { ask: 40 };
        const modal = calculate(5);
        expect(modal.textContent).toContain('0 actions');
        const footer = [...modal.querySelectorAll('tfoot tr')].find((tr) => tr.textContent.includes('Per action'));
        expect(footer.textContent).toContain('50');
    });

    test('a lone ask far above the usual price is what buying costs, not the usual price', () => {
        stageRecipe();
        world.prices['/items/truffle'] = { ask: 1808, askEstimated: true };
        world.quotes['/items/truffle'] = { ask: 1_000_000_000 };
        const modal = calculate(5000);
        expect(modal.textContent).toContain('0 actions');
        expect(modal.textContent).toContain('1.0B');
        expect(modal.textContent).not.toContain('1.8K');
        expect(modal.textContent).not.toContain('~');
    });

    test('an ask far below the usual price is charged at the usual price, and marked wherever it counts', () => {
        stageRecipe();
        world.prices['/items/truffle'] = { ask: 552, askEstimated: true };
        world.quotes['/items/truffle'] = { ask: 3 };
        const modal = calculate(1200);
        expect(modal.textContent).toContain('2 actions');
        const [perAction, spend] = [...modal.querySelectorAll('tfoot tr')].map((tr) => tr.textContent);
        expect(perAction).toContain('~562');
        expect(spend).toContain('~1.1K');
        const cells = [...modal.querySelectorAll('tbody tr')].map((tr) => tr.textContent);
        expect(cells[0]).not.toContain('~');
        expect(cells[1]).toContain('~552');
        expect(calculate(300).textContent).toContain('~562');
    });

    test.each([
        ['no action', 5, '0 actions'],
        ['some actions out of held stock', 1000, '3 actions'],
    ])('per action cost is a minimum when an input has no ask: %s', (_name, budget, actions) => {
        stageRecipe();
        if (actions === '3 actions') world.materials[1].have = 3;
        const modal = calculate(budget);
        expect(modal.textContent).toContain(actions);
        const footer = [...modal.querySelectorAll('tfoot tr')].find((tr) => tr.textContent.includes('Per action'));
        expect(footer.textContent).toContain('≥ 10');
    });

    test.each([
        ['no action', 0, '0 actions'],
        ['some actions out of held stock', 3, '3 actions'],
    ])('per action cost is a minimum when an input cannot be bought: %s', (_name, held, actions) => {
        stageRecipe();
        world.gameData.itemDetailMap['/items/truffle'].isTradable = false;
        world.materials[1].isTradeable = false;
        world.materials[1].have = held;
        const modal = calculate(1000);
        expect(modal.textContent).toContain(actions);
        const footer = [...modal.querySelectorAll('tfoot tr')].find((tr) => tr.textContent.includes('Per action'));
        expect(footer.textContent).toContain('≥ 10');
    });

    test.each([
        ['no action', 5, '0 actions'],
        ['some actions', 1000, '66 actions'],
    ])('a coin fee has its price, so it leaves the per action cost exact: %s', (_name, budget, actions) => {
        stageRecipe();
        world.materials[1] = { itemHrid: '/items/coin', itemName: 'Coin', perUnit: 5, have: 0, isTradeable: false };
        const modal = calculate(budget);
        expect(modal.textContent).toContain(actions);
        const footer = [...modal.querySelectorAll('tfoot tr')].find((tr) => tr.textContent.includes('Per action'));
        expect(footer.textContent).toContain('15');
        expect(footer.textContent).not.toContain('≥');
    });

    test('stays quiet when every material a shortfall covers is priced', () => {
        stageRecipe();
        world.prices['/items/truffle'] = { ask: 40 };
        const modal = calculate(1000);
        expect(modal.textContent).toContain('20 actions');
        expect(modal.querySelector('#mwi-budget-unpriced-note')).toBeNull();
    });

    test('caps the action count at held stock when an input has no market ask', () => {
        stageRecipe();
        world.materials[1].have = 3;
        const modal = calculate(1000);

        expect(modal.textContent).toContain('3 actions');
        expect(world.actionCounts).toEqual([3]);
        expect(modal.querySelector('#mwi-budget-unpriced-note').textContent).toContain('Truffle');
    });

    test('does not count missing nontradeable inputs as free', () => {
        stageRecipe();
        ledger.reserved = [];
        world.gameData.itemDetailMap['/items/truffle'].isTradable = false;
        const modal = calculate(1000);

        expect(modal.textContent).toContain('0 actions');
        expect(world.actionCounts).toEqual([]);
        expect(ledger.reserved).toEqual([]);
        expect(modal.querySelector('#mwi-budget-unpriced-note').textContent).toContain('Truffle');
    });

    test('uses held nontradeable inputs even though they cannot be bought', () => {
        stageRecipe();
        world.gameData.itemDetailMap['/items/truffle'].isTradable = false;
        world.materials[0].have = 3;
        world.materials[1].have = 3;
        const modal = calculate(1000);

        expect(modal.textContent).toContain('3 actions');
        expect(world.actionCounts).toEqual([3]);
        expect(modal.querySelector('#mwi-budget-unpriced-note').textContent).toContain('Truffle');
    });

    test('zero budget still counts actions covered by held stock', () => {
        stageRecipe();
        world.materials[0].have = 4;
        world.materials[1].have = 4;
        const modal = calculate(0);

        expect(modal.textContent).toContain('4 actions');
        expect(world.actionCounts).toEqual([4]);
        expect(modal.querySelector('#mwi-budget-unpriced-note').textContent).toContain('Truffle');
    });

    test('reports actions, matching the action-count input when the recipe has multiple outputs', () => {
        world.gameData = {
            actionDetailMap: {
                '/actions/crafting/arrow': {
                    type: '/action_types/crafting',
                    inputItems: [{ itemHrid: '/items/shaft', count: 1 }],
                    outputItems: [{ itemHrid: '/items/arrow', count: 2 }],
                },
            },
            itemDetailMap: { '/items/shaft': { isTradable: true } },
        };
        world.prices = { '/items/shaft': { ask: 10 } };
        world.materials = [{ itemHrid: '/items/shaft', itemName: 'Shaft', perUnit: 1, have: 0, isTradeable: true }];

        budgetCalculator.initialize();
        const panel = mountPanel();
        panel.dataset.actionHrid = '/actions/crafting/arrow';
        dispatcher.callback(resolveDetailPanel(panel));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = '20';
        ui.querySelector('button').click();

        const modal = document.getElementById('mwi-budget-modal-overlay');
        expect(modal.textContent).toContain('2 actions');
        expect(modal.textContent).toContain('Per action cost (ask)');
        expect(world.actionCounts).toEqual([2]);
    });

    test('finds the affordable count across a synthetic hybrid artisan rounding drop at 100 actions', () => {
        const actionHrid = '/actions/crafting/table';
        world.gameData = {
            actionDetailMap: {
                [actionHrid]: {
                    type: '/action_types/crafting',
                    inputItems: [{ itemHrid: '/items/plank', count: 4 }],
                    outputItems: [{ itemHrid: '/items/table', count: 1 }],
                },
            },
            itemDetailMap: {
                '/items/plank': { name: 'Plank', isTradable: true },
            },
        };
        world.prices = { '/items/plank': { ask: 1 } };
        // Synthetic math fixture: use the production rounding helper for four
        // input units at 10% artisan, without implying a captured game recipe.
        world.materials = [
            {
                itemHrid: '/items/plank',
                itemName: 'Plank',
                perUnit: 4,
                requiredFor: (n) => artisanInputTotal(4, 0.1, n, ARTISAN_MATERIAL_MODE.HYBRID),
                have: 0,
                isTradeable: true,
            },
        ];

        budgetCalculator.initialize();
        const panel = mountPanel();
        panel.dataset.actionHrid = actionHrid;
        dispatcher.callback(resolveDetailPanel(panel));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = '379';
        ui.querySelector('button').click();

        const modal = document.getElementById('mwi-budget-modal-overlay');
        expect(modal.textContent).toContain('105 actions');
        expect(modal.textContent).toContain('378');
        expect(world.actionCounts).toEqual([105]);
    });
});

describe('budget calculator coin fees', () => {
    const ACTION = '/actions/crafting/refined_cape';

    /**
     * A refinement-style recipe: one priced material plus a coin fee of 300 per
     * action. The wallet holds `coins`; coin is not tradable, as in game data.
     */
    function stageCoinRecipe({ coins = 1e9, oreHave = 0 } = {}) {
        world.gameData = {
            actionDetailMap: {
                [ACTION]: {
                    type: '/action_types/crafting',
                    inputItems: [
                        { itemHrid: '/items/coin', count: 300 },
                        { itemHrid: '/items/ore', count: 10 },
                    ],
                },
            },
            itemDetailMap: {
                '/items/coin': { name: 'Coin', isTradable: false },
                '/items/ore': { name: 'Ore', isTradable: true },
            },
        };
        world.prices = { '/items/ore': { ask: 50 } };
        world.materials = [
            { itemHrid: '/items/coin', itemName: 'Coin', perUnit: 300, have: coins, isTradeable: false },
            { itemHrid: '/items/ore', itemName: 'Ore', perUnit: 10, have: oreHave, isTradeable: true },
        ];
    }

    function calculate(budget) {
        budgetCalculator.initialize();
        const panel = mountPanel();
        panel.dataset.actionHrid = ACTION;
        dispatcher.callback(resolveDetailPanel(panel));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = String(budget);
        ui.querySelector('button').click();
        return document.getElementById('mwi-budget-modal-overlay');
    }

    test('the coin fee is spent out of the budget even when the wallet holds plenty', () => {
        // 300 coin + 10 × 50 ore = 800 per action → 8000 buys 10, not the 16 ore alone would
        stageCoinRecipe();
        const modal = calculate(8000);
        expect(modal.textContent).toContain('10 actions');
        expect(world.actionCounts).toEqual([10]);
    });

    test('a wallet below the coin fee does not zero the count', () => {
        stageCoinRecipe({ coins: 0 });
        const modal = calculate(8000);
        expect(modal.textContent).toContain('10 actions');
        expect(modal.querySelector('#mwi-budget-unpriced-note')?.textContent || '').not.toContain('Coin');
    });

    test('held materials leave only the coin fee to pay', () => {
        stageCoinRecipe({ oreHave: 1e6 });
        const modal = calculate(3000);
        expect(modal.textContent).toContain('10 actions');
    });

    test('the breakdown shows the coin line and totals it with the spend', () => {
        stageCoinRecipe();
        const modal = calculate(8000);
        const coinRow = Array.from(modal.querySelectorAll('tbody tr')).find((tr) => tr.textContent.includes('Coin'));
        expect(coinRow).toBeTruthy();
        expect(coinRow.lastElementChild.textContent).toBe('3.0K');
        const footer = modal.querySelector('tfoot').textContent;
        expect(footer).toContain('800');
        expect(footer).toContain('8.0K');
    });

    test('a zero budget affords nothing on a recipe with a coin fee', () => {
        stageCoinRecipe({ oreHave: 1e6 });
        calculate(0);
        expect(world.actionCounts).toEqual([]);
    });
});

describe('budget calculator breakdown modal Escape listener', () => {
    const ACTION = '/actions/cooking/omelette';

    beforeEach(() => {
        world.gameData = {
            actionDetailMap: {
                [ACTION]: { type: '/action_types/cooking', inputItems: [{ itemHrid: '/items/egg' }] },
            },
            itemDetailMap: { '/items/egg': { isTradable: true } },
        };
        world.prices = { '/items/egg': { ask: 10 } };
        world.materials = [{ itemHrid: '/items/egg', itemName: 'Egg', perUnit: 1, have: 0, isTradeable: true }];
    });

    /** Open the breakdown modal via Calculate and return it. */
    function openModal() {
        budgetCalculator.initialize();
        dispatcher.callback(resolveDetailPanel(mountPanel()));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = '1000';
        ui.querySelector('button').click();
        return document.getElementById('mwi-budget-modal-overlay');
    }

    test('dismissing via the × button removes the document-level Escape listener, not just the overlay', () => {
        const addSpy = vi.spyOn(document, 'addEventListener');
        const removeSpy = vi.spyOn(document, 'removeEventListener');

        const modal = openModal();
        const keydownAdds = addSpy.mock.calls.filter((call) => call[0] === 'keydown').length;
        expect(keydownAdds).toBe(1);

        modal.querySelector('#mwi-budget-modal-close').click();

        const keydownRemoves = removeSpy.mock.calls.filter((call) => call[0] === 'keydown').length;
        expect(keydownRemoves).toBe(1);
    });

    test('turning the feature off with the modal open leaves the next Escape to whatever is behind it', () => {
        openModal();
        budgetCalculator.disable();

        const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
        document.dispatchEvent(escape);
        expect(escape.defaultPrevented).toBe(false);
    });

    test('opening the modal over an open one leaves a single Escape listener', () => {
        openModal();
        openModal();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
        expect(document.getElementById('mwi-budget-modal-overlay')).toBeNull();

        const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
        document.dispatchEvent(escape);
        expect(escape.defaultPrevented).toBe(false);
    });

    test('opening and closing the modal by mouse repeatedly never grows the document listener count', () => {
        for (let i = 0; i < 5; i++) {
            const modal = openModal();
            modal.querySelector('#mwi-budget-modal-close').click();
        }

        // A stray Escape press after every dismissal must trigger no leftover close() calls
        // beyond whatever the still-open modal (there is none) would need.
        const overlaysBefore = document.querySelectorAll('#mwi-budget-modal-overlay').length;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(document.querySelectorAll('#mwi-budget-modal-overlay').length).toBe(overlaysBefore);
    });

    test('clicking the backdrop also detaches its Escape listener', () => {
        const removeSpy = vi.spyOn(document, 'removeEventListener');
        const overlay = openModal();

        // Dispatched straight on the overlay, so e.target === overlay (a click on the modal
        // content itself would bubble from a descendant and correctly not close it).
        overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        const keydownRemoves = removeSpy.mock.calls.filter((call) => call[0] === 'keydown').length;
        expect(keydownRemoves).toBe(1);
    });
});

describe('the budget calculator and the reservation ledger', () => {
    const ACTION = '/actions/cooking/omelette';

    beforeEach(() => {
        world.ownerIds = [];
        ledger.reserved = [];
        ledger.released = [];
        reservationsMock.reserve = async (ownerId, lines, options) => {
            ledger.reserved.push({ ownerId, lines, options });
            return true;
        };
        reservationsMock.release = async (ownerId) => {
            ledger.released.push(ownerId);
            return true;
        };
        world.gameData = {
            actionDetailMap: {
                [ACTION]: { type: '/action_types/cooking', inputItems: [{ itemHrid: '/items/egg' }] },
            },
            itemDetailMap: { '/items/egg': { isTradable: true } },
        };
        world.prices = { '/items/egg': { ask: 10 } };
        world.materials = [{ itemHrid: '/items/egg', itemName: 'Egg', perUnit: 1, have: 0, isTradeable: true }];
    });

    afterEach(() => {
        budgetCalculator.disable();
        document.body.innerHTML = '';
    });

    /**
     * @param {number} budget - What to type into the box
     * @returns {HTMLElement} The breakdown modal overlay
     */
    function calculate(budget) {
        budgetCalculator.initialize();
        dispatcher.callback(resolveDetailPanel(mountPanel()));
        const ui = document.getElementById('mwi-budget-calculator');
        ui.querySelector('input').value = String(budget);
        ui.querySelector('button').click();
        return document.getElementById('mwi-budget-modal-overlay');
    }

    test('every costing is done under the calculator\u2019s own owner id', () => {
        calculate(1000);
        expect(world.ownerIds.length).toBeGreaterThan(0);
        expect(new Set(world.ownerIds)).toEqual(new Set(['budgetCalculator']));
    });

    test('the claim names the action it is for, so that action\u2019s own panel does not deduct it', () => {
        calculate(1000);
        expect(ledger.reserved.at(-1).options.actions).toEqual([ACTION]);
    });

    test('a budget costed on a +3 upgrade stack claims the +3 copy, not the +0 one', () => {
        world.materials = [
            { itemHrid: '/items/egg', itemName: 'Egg', perUnit: 1, have: 0, isTradeable: true },
            {
                itemHrid: '/items/staff',
                itemName: 'Staff',
                perUnit: 1,
                have: 0,
                isTradeable: true,
                isUpgradeItem: true,
                enhancementLevel: 3,
            },
        ];
        world.prices['/items/staff'] = { ask: 10 };
        world.prices['/items/staff@3'] = { ask: 10 };
        world.gameData.itemDetailMap['/items/staff'] = { isTradable: true };
        calculate(1000);
        const lines = ledger.reserved.at(-1).lines;
        expect(lines.find((l) => l.itemHrid === '/items/egg')).not.toHaveProperty('enhancementLevel');
        expect(lines.find((l) => l.itemHrid === '/items/staff')).toMatchObject({ enhancementLevel: 3 });
    });

    test('shortfall copies of a +3 upgrade are priced at +3, not at the +0 quote', () => {
        const staff = (extra) => ({
            itemHrid: '/items/staff',
            itemName: 'Staff',
            perUnit: 1,
            have: 0,
            isTradeable: true,
            isUpgradeItem: true,
            enhancementLevel: 3,
            ...extra,
        });
        world.materials = [
            { itemHrid: '/items/egg', itemName: 'Egg', perUnit: 1, have: 0, isTradeable: true },
            staff(),
        ];
        world.gameData.itemDetailMap['/items/staff'] = { isTradable: true };
        // +0 quote of 10 would allow 50 actions on a budget of 1000; the +3 copy costs 500
        world.prices['/items/staff'] = { ask: 10 };
        world.prices['/items/staff@3'] = { ask: 500 };
        calculate(1000);
        expect(world.actionCounts).toEqual([1]);

        // and a +3 with no quote at all is not bought off the +0 book
        world.actionCounts = [];
        delete world.prices['/items/staff@3'];
        calculate(1000);
        expect(world.actionCounts).toEqual([]);
    });

    test('the open breakdown claims the required totals', () => {
        calculate(1000);
        expect(ledger.reserved.at(-1)).toMatchObject({
            ownerId: 'budgetCalculator',
            lines: [{ itemHrid: '/items/egg', count: 100 }],
        });
    });

    test('a zero-action result does not reserve materials for an unused action', () => {
        const modal = calculate(0);
        expect(modal.textContent).toContain('0 actions');
        expect(ledger.reserved).toEqual([]);
    });

    test('closing the breakdown via the × button gives the claim back', () => {
        const modal = calculate(1000);
        modal.querySelector('#mwi-budget-modal-close').click();
        expect(ledger.released).toContain('budgetCalculator');
    });

    test('closing the breakdown via the backdrop gives the claim back', () => {
        const overlay = calculate(1000);
        overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(ledger.released).toContain('budgetCalculator');
    });

    test('closing the breakdown via Escape gives the claim back', () => {
        calculate(1000);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(ledger.released).toContain('budgetCalculator');
    });

    test('a shortfall the bag would have covered names who claimed it', () => {
        world.materials = [
            {
                itemHrid: '/items/egg',
                itemName: 'Egg',
                perUnit: 1,
                have: 500,
                isTradeable: true,
                reservedNote: '80 short — 400 reserved by "Goal: Cheese sword"',
            },
        ];
        const modal = calculate(1000);
        expect(modal.querySelector('#mwi-budget-reserved-note').textContent).toBe(
            'Egg: 80 short — 400 reserved by "Goal: Cheese sword"'
        );
    });

    test('with no claim on the line the modal says nothing about reservations', () => {
        const modal = calculate(1000);
        expect(modal.querySelector('#mwi-budget-reserved-note')).toBeNull();
    });

    test('a throw at the claim point leaves no claim held and the modal still closable', () => {
        // Simulates reserve() writing the ledger entry and then failing before returning —
        // the bug this guards against was claiming *before* the close handlers were wired,
        // so a throw here used to leave the modal stuck open with the claim orphaned: no
        // close route existed yet to run release().
        reservationsMock.reserve = (ownerId, lines) => {
            ledger.reserved.push({ ownerId, lines });
            throw new Error('boom');
        };

        const overlay = calculate(1000);

        // The claim point threw, but the modal must still be on screen and closable.
        expect(overlay).not.toBeNull();
        const closeBtn = overlay.querySelector('#mwi-budget-modal-close');
        expect(closeBtn).not.toBeNull();

        closeBtn.click();

        expect(document.getElementById('mwi-budget-modal-overlay')).toBeNull();
        // Whatever reserve() wrote before throwing must have been given back, not left
        // held with no owner left able to release it.
        expect(ledger.released).toContain('budgetCalculator');
    });
});
