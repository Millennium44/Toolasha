/** @vitest-environment happy-dom */

/**
 * Going from one action to another of the same skill keeps the open panel and only rewrites its title and content.
 * No new panel appears, so each feature on it must be told by the title change. These tests mount a panel through the
 * observer, change the title the way React does, and let the real MutationObserver fire.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ registrations: [], inventory: [], details: {}, byName: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getInventory: () => state.inventory,
        getActionDetails: (hrid) => state.details[hrid] ?? null,
        getInitClientData: () => ({ actionDetailMap: state.details, itemDetailMap: {} }),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_INV_COUNT: '#0f0',
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, className, callback) => {
            const entry = { className, callback };
            state.registrations.push(entry);
            return () => state.registrations.splice(state.registrations.indexOf(entry), 1);
        },
        onReady: () => () => {},
    },
}));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: (name) => state.byName[name] ?? null,
    getActionHridFromFiber: () => null,
    getActionHridFromIconHref: () => null,
    getItemHridFromName: () => null,
    getItemHridFromIconHref: () => null,
    getIconHref: () => null,
}));
vi.mock('./profit-display.js', () => ({ displayGatheringProfit: vi.fn(), displayProductionProfit: vi.fn() }));
vi.mock('./enhancement-display.js', () => ({ displayEnhancementStats: vi.fn(), getProtectionItemFromUI: vi.fn() }));
vi.mock('./enhance-expected-actions-button.js', () => ({
    syncExpectedActionsButton: vi.fn(),
    removeExpectedActionsButton: vi.fn(),
}));
vi.mock('./action-filter.js', () => ({ default: { initialize: vi.fn(), cleanup: vi.fn(), registerPanel: vi.fn() } }));
vi.mock('./item-requirement-warnings.js', () => ({
    initializeItemRequirementWarnings: vi.fn(),
    cleanupItemRequirementWarnings: vi.fn(),
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: vi.fn() }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: vi.fn() }));

const { displayProductionProfit } = await import('./profit-display.js');
const { initActionPanelObserver, disablePanelObserver } = await import('./panel-observer.js');
const { onActionPanelsRefresh, onDetailPanel } = await import('../../utils/action-panel-helper.js');
const inventoryCountDisplay = (await import('./inventory-count-display.js')).default;
const outputTotals = (await import('./output-totals.js')).default;

const HAT = '/actions/tailoring/radiant_hat';
const HOOD = '/actions/tailoring/umbral_hood';

/** Mount the modal the way the game does and report it to every class handler it matches */
function openPanel(title) {
    const modal = document.createElement('div');
    modal.className = 'Modal_modalContainer__3B80m';
    modal.innerHTML = `
        <div class="SkillActionDetail_regularComponent__3oCgr"><div class="SkillActionDetail_skillActionDetail__1jHU4">
            <div class="SkillActionDetail_info__x"><div class="SkillActionDetail_name__3erHV">${title}</div></div>
            <div class="SkillActionDetail_expGain__F5xHu">5</div>
            <div class="SkillActionDetail_maxActionCountInput__y"><input value="10"></div>
            <div class="SkillActionDetail_dropTable__3ViVp"><div class="SkillActionDetail_outputItems__w">
                <div class="SkillActionDetail_drop__v"><div>1.5</div><div>Item</div></div></div></div>
        </div></div>`;
    document.body.appendChild(modal);
    for (const { className, callback } of [...state.registrations]) {
        const node = [modal, ...modal.querySelectorAll('*')].find((el) => el.className.includes(className));
        if (node) callback(node);
    }
    return { modal, name: modal.querySelector('[class*="SkillActionDetail_name"]') };
}

/** React changes the text node it already has */
async function switchTo(name, title) {
    name.firstChild.data = title;
    await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
    state.registrations = [];
    state.inventory = [
        {
            itemHrid: '/items/umbral_hood',
            itemLocationHrid: '/item_locations/inventory',
            count: 40,
            enhancementLevel: 0,
        },
    ];
    state.byName = { 'Radiant Hat': HAT, 'Umbral Hood': HOOD };
    state.details = Object.fromEntries(
        [HAT, HOOD].map((hrid) => [
            hrid,
            {
                hrid,
                type: '/action_types/tailoring',
                outputItems: [{ itemHrid: hrid.replace('/actions/tailoring', '/items'), count: 1 }],
            },
        ])
    );
    vi.clearAllMocks();
});

afterEach(() => {
    disablePanelObserver();
    inventoryCountDisplay.cleanup();
    outputTotals.disable();
    document.body.innerHTML = '';
});

describe('a mounted panel the game switches to another action', () => {
    test('profit is worked out for the new action, and the old figures go at once', async () => {
        initActionPanelObserver();
        const { modal, name } = openPanel('Radiant Hat');
        expect(displayProductionProfit.mock.calls.map((call) => call[1])).toEqual([HAT]);
        const old = document.createElement('div');
        old.setAttribute('data-mwi-profit-display', 'true');
        modal.querySelector('[class*="skillActionDetail"]').appendChild(old);

        await switchTo(name, 'Umbral Hood');

        expect(displayProductionProfit.mock.calls.map((call) => call[1])).toEqual([HAT, HOOD]);
        expect(old.isConnected).toBe(false);
    });

    test('the bag count follows, there and back', async () => {
        inventoryCountDisplay.initialize();
        const { modal, name } = openPanel('Radiant Hat');
        const counts = () => [...modal.querySelectorAll('.mwi-inv-count-detail')].map((el) => el.textContent);
        expect(counts()).toEqual(['']);
        await switchTo(name, 'Umbral Hood');
        expect(counts()).toEqual(['(40 in inventory)']);
        await switchTo(name, 'Radiant Hat');
        expect(counts()).toEqual(['']);
    });

    test('the bag count goes when the new action has no one item to count', async () => {
        inventoryCountDisplay.initialize();
        // A foraging zone drops several items by chance, so it has no count to show
        const ZONE = '/actions/foraging/farmland';
        state.byName.Farmland = ZONE;
        state.details[ZONE] = {
            hrid: ZONE,
            type: '/action_types/foraging',
            dropTable: [{ itemHrid: '/items/egg', dropRate: 0.25 }],
        };
        const { modal, name } = openPanel('Umbral Hood');
        expect(modal.querySelector('.mwi-inv-count-detail').textContent).toBe('(40 in inventory)');
        await switchTo(name, 'Farmland');
        expect(modal.querySelector('.mwi-inv-count-detail')).toBeNull();
        await switchTo(name, 'Umbral Hood');
        expect(modal.querySelectorAll('.mwi-inv-count-detail')).toHaveLength(1);
    });

    test('output totals are redrawn without a second set of input listeners', async () => {
        outputTotals.initialize();
        const { name } = openPanel('Radiant Hat');
        const redraw = vi.spyOn(outputTotals, 'updateOutputTotals');
        await switchTo(name, 'Umbral Hood');
        expect(redraw).toHaveBeenCalledOnce();
        expect(outputTotals.observedInputs.size).toBe(1);
        redraw.mockRestore();
    });

    test('subscribers hear it before the refresh callbacks, which get the count in the box', async () => {
        const heard = [];
        const offPanel = onDetailPanel(({ actionHrid, reused }) => heard.push(['panel', actionHrid, Boolean(reused)]));
        const offRefresh = onActionPanelsRefresh((_panel, value) => heard.push(['refresh', value]));
        const { name } = openPanel('Radiant Hat');
        await switchTo(name, 'Umbral Hood');
        expect(heard).toEqual([
            ['panel', HAT, false],
            ['panel', HOOD, true],
            ['refresh', '10'],
        ]);
        offPanel();
        offRefresh();
    });

    test('a node a feature adds to the title, or the same title again, is not a switch', async () => {
        const heard = vi.fn();
        const off = onDetailPanel(heard);
        const { name } = openPanel('Radiant Hat');
        name.appendChild(document.createElement('span')).textContent = ' (40)';
        await switchTo(name, 'Radiant Hat');
        expect(heard).toHaveBeenCalledOnce();
        off();
    });

    test('nothing is followed once the last subscriber is gone', async () => {
        const heard = vi.fn();
        const off = onDetailPanel(heard);
        const { name } = openPanel('Radiant Hat');
        off();
        await switchTo(name, 'Umbral Hood');
        expect(heard).toHaveBeenCalledOnce();
    });
});
