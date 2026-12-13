/** @vitest-environment happy-dom
 *
 * The calculator's two sub-sections fold from their titles, the fold is remembered, and the costs table
 * no longer scrolls vertically inside the panel's own scroll.
 *
 * Everything is driven through the real render (`displayEnhancementStats`) and a real click on the title.
 * happy-dom does no layout, so what is asserted is the markup and styles the render writes.
 */

import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as mathjs from 'mathjs';

vi.mock('../../utils/enhancement-input-pricing.js', () => {
    const answer = (price) =>
        price > 0 ? { price, unpriced: false, estimated: false } : { price: null, unpriced: true, estimated: false };
    return {
        priceMaterial: (hrid) => answer(hrid === '/items/coin' ? 1 : state.prices[hrid]),
        priceGuarded: (hrid) => answer(state.prices[hrid]),
        priceMirror: () => answer(state.prices['/items/philosophers_mirror']),
        priceBase: (hrid) => answer(state.prices[hrid]),
        priceAtLevel: (hrid, level = 0) => answer(state.prices[level > 0 ? `${hrid}+${level}` : hrid]),
        priceProtection: (hrid) => {
            const options = [hrid, '/items/mirror_of_protection'].filter((h) => state.prices[h] > 0);
            options.sort((a, b) => state.prices[a] - state.prices[b]);
            return options.length
                ? { price: state.prices[options[0]], itemHrid: options[0], unpriced: false }
                : { price: null, itemHrid: null, unpriced: true };
        },
    };
});

const state = vi.hoisted(() => ({
    settings: { enhanceSim: true, enhanceSim_autoDetect: false },
    prices: { '/items/cheese': 500, '/items/cheese_sword': 50_000 },
    // What the settings store holds, and whether reading or writing it fails
    stored: {},
    readFails: false,
    writeFails: false,
    items: {
        '/items/cheese_sword': {
            hrid: '/items/cheese_sword',
            name: 'Cheese Sword',
            itemLevel: 10,
            level: 10,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 2 }],
            protectionItemHrids: [],
        },
        '/items/brie_sword': {
            hrid: '/items/brie_sword',
            name: 'Brie Sword',
            itemLevel: 12,
            level: 12,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 3 }],
            protectionItemHrids: [],
        },
        '/items/cheese': { hrid: '/items/cheese', name: 'Cheese', sellPrice: 100 },
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        getJSON: async (key) => {
            if (state.readFails) throw new Error('read failed');
            return state.stored[key] ?? null;
        },
        setJSON: async (key, value) => {
            if (state.writeFails) throw new Error('write failed');
            state.stored[key] = JSON.parse(JSON.stringify(value));
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => Boolean(state.settings[key]),
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        toggleSetting: () => {},
        COLOR_XP_RATE: '#ffdd88',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: state.items }),
        getItemDetails: (hrid) => state.items[hrid] || null,
        getActionDetails: () => ({ baseTimeCost: 12e9 }),
        getCurrentActions: () => [],
        getPersonalBuffFlatBoost: () => 0,
        getInventory: () => [],
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({
        enhancingLevel: 60,
        houseLevel: 0,
        toolBonus: 3,
        speedBonus: 0,
        experienceBonus: 0,
        rareFindBonus: 0,
        detectedTeaBonus: 0,
        guzzlingBonus: 1,
        teas: { blessed: false },
    }),
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => ({ ask: state.prices[hrid] || -1, bid: -1 }), on: () => {} },
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price,
    resolveItemPrice: (hrid) => ({ price: state.prices[hrid] || 0, custom: false, missing: !state.prices[hrid] }),
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerGearPrice: () => null,
    MIRROR_HRID: '/items/philosophers_mirror',
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    missingMaterialsButton: () => null,
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

beforeAll(() => {
    globalThis.math = mathjs;
});

/** A fresh copy of the module, as after a page reload, so its fold memory starts from storage */
async function loadModule() {
    vi.resetModules();
    const mod = await import('./enhancement-display.js');
    // The stored folds are read once storage answers
    await new Promise((resolve) => setTimeout(resolve, 0));
    return mod;
}

function buildPanel() {
    const panel = document.createElement('div');
    panel.innerHTML =
        '<div><span>Target Level</span><input type="number" value="5"></div>' +
        '<div><span>Protect From Level</span><input type="number" value="3"></div>' +
        '<div class="protectionItemInputContainer"></div>';
    document.body.appendChild(panel);
    return panel;
}

const stats = () => document.querySelector('#mwi-enhancement-stats');
const title = (key) => stats().querySelector(`.mwi-enh-fold[data-enh-fold="${key}"]`);
const body = (key) => stats().querySelector(`[data-enh-fold-body="${key}"]`);
const isOpen = (key) => body(key).style.display !== 'none';

beforeEach(() => {
    document.body.innerHTML = '';
    state.settings = { enhanceSim: true, enhanceSim_autoDetect: false };
    state.stored = {};
    state.readFails = false;
    state.writeFails = false;
});

describe('calculator sub-section folds', () => {
    test('both sections draw open by default, with an open caret and a keyboard-reachable title', async () => {
        const { displayEnhancementStats } = await loadModule();
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');

        for (const key of ['stats', 'costs']) {
            expect(isOpen(key)).toBe(true);
            expect(title(key).getAttribute('role')).toBe('button');
            expect(title(key).tabIndex).toBe(0);
            expect(title(key).getAttribute('aria-expanded')).toBe('true');
            expect(title(key).textContent).toContain('▾');
        }
        expect(title('stats').textContent).toContain('Your Enhancing Stats:');
        expect(title('costs').textContent).toContain('Costs by Enhancement Level:');
    });

    test('clicking a title folds that section only, and clicking again opens it', async () => {
        const { displayEnhancementStats } = await loadModule();
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');

        title('costs').click();
        expect(isOpen('costs')).toBe(false);
        expect(isOpen('stats')).toBe(true);
        expect(title('costs').getAttribute('aria-expanded')).toBe('false');
        expect(title('costs').textContent).toContain('▸');

        title('costs').click();
        expect(isOpen('costs')).toBe(true);
        expect(title('costs').textContent).toContain('▾');
    });

    test('Enter and Space fold; other keys do not', async () => {
        const { displayEnhancementStats } = await loadModule();
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');

        title('stats').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        expect(isOpen('stats')).toBe(true);
        title('stats').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(isOpen('stats')).toBe(false);
        title('stats').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(isOpen('stats')).toBe(true);
    });

    test('a fold holds across a redraw and an item change', async () => {
        const { displayEnhancementStats } = await loadModule();
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');
        title('stats').click();
        title('costs').click();

        await displayEnhancementStats(panel, '/items/cheese_sword');
        expect(isOpen('stats')).toBe(false);
        expect(isOpen('costs')).toBe(false);

        await displayEnhancementStats(panel, '/items/brie_sword');
        expect(stats().textContent).toContain('Brie Sword');
        expect(isOpen('stats')).toBe(false);
        expect(isOpen('costs')).toBe(false);
    });

    test('the expand button is outside the fold target and still works while the costs section is folded', async () => {
        const { displayEnhancementStats } = await loadModule();
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        const expand = stats().querySelector('#mwi-expand-costs-table-btn');
        expect(title('costs').contains(expand)).toBe(false);
        expect(body('costs').contains(expand)).toBe(false);

        title('costs').click();
        expand.click();
        expect(isOpen('costs')).toBe(false);
        const modalTable = document.querySelector('#mwi-costs-table-modal table');
        expect(modalTable).not.toBeNull();
        expect(modalTable.querySelectorAll('tr').length).toBeGreaterThan(1);
        // The expanded view is its own scroller, so its header sticks there
        expect(modalTable.querySelector('th').style.position).toBe('sticky');
    });

    test('a fold is saved, and a reload reads it back', async () => {
        let mod = await loadModule();
        await mod.displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        title('costs').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(state.stored.enhancementCalcFolds).toEqual({ costs: true });

        document.body.innerHTML = '';
        mod = await loadModule();
        await mod.displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        expect(isOpen('costs')).toBe(false);
        expect(isOpen('stats')).toBe(true);
    });

    test('a calculator drawn before the stored folds were read is folded when they arrive', async () => {
        state.stored.enhancementCalcFolds = { stats: true };
        vi.resetModules();
        const { displayEnhancementStats } = await import('./enhancement-display.js');
        // Drawn in the same turn as the import, before the read has resolved
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(isOpen('stats')).toBe(false);
        expect(isOpen('costs')).toBe(true);
    });

    test('a failing read leaves both open, and a failing write keeps the fold for the session', async () => {
        state.readFails = true;
        state.writeFails = true;
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const { displayEnhancementStats } = await loadModule();
            const panel = buildPanel();
            await displayEnhancementStats(panel, '/items/cheese_sword');
            expect(isOpen('stats')).toBe(true);
            expect(isOpen('costs')).toBe(true);

            title('stats').click();
            await new Promise((resolve) => setTimeout(resolve, 0));
            await displayEnhancementStats(panel, '/items/cheese_sword');
            expect(isOpen('stats')).toBe(false);
            expect(errors).toHaveBeenCalled();
        } finally {
            errors.mockRestore();
        }
    });

    test('a stored value of the wrong shape is ignored', async () => {
        state.stored.enhancementCalcFolds = ['stats'];
        const { displayEnhancementStats } = await loadModule();
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        expect(isOpen('stats')).toBe(true);
        expect(isOpen('costs')).toBe(true);
    });
});

describe('costs table scrolling', () => {
    test('the table wrapper sets no vertical height limit or scroll, only sideways scroll', async () => {
        const { displayEnhancementStats } = await loadModule();
        await displayEnhancementStats(buildPanel(), '/items/cheese_sword');
        const wrapper = stats().querySelector('#mwi-enhancement-table-scroll');
        expect(wrapper.style.maxHeight).toBe('');
        expect(wrapper.style.height).toBe('');
        expect(wrapper.style.overflowY).not.toBe('auto');
        expect(wrapper.style.overflowY).not.toBe('scroll');
        expect(wrapper.getAttribute('style')).not.toMatch(/max-height|overflow-y/);
        expect(wrapper.style.overflowX).toBe('auto');
    });
});
