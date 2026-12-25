/** @vitest-environment happy-dom
 *
 * Conservation on the enhancing panel.
 *
 * A Conservation talisman line keeps a protection item a failure would have consumed, so the
 * costs-by-level table's Protection column must thin out by that share. Asserted through the
 * panel's real entry point, displayEnhancementStats.
 */

import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest';

// The panel prices every input through the shared enhancement input rule; here it reads the same
// mocked resolver (and, where a file has one, a craft-cost table) every other price in the file does
vi.mock('../../utils/enhancement-input-pricing.js', async () => {
    const { resolveItemPrice } = await import('../../utils/profit-helpers.js');
    const answer = (price) =>
        price > 0 ? { price, unpriced: false, estimated: false } : { price: null, unpriced: true, estimated: false };
    const via = (hrid) => answer(resolveItemPrice(hrid, { side: 'buy', enhancementLevel: 0 })?.price);
    return {
        priceMaterial: (hrid) => {
            if (hrid === '/items/coin') return answer(1);
            if (hrid?.startsWith('/items/trainee_')) return answer(250_000);
            const quoted = via(hrid);
            return quoted.unpriced ? answer({}[hrid]) : quoted;
        },
        priceGuarded: (hrid) => via(hrid),
        priceMirror: () => via('/items/philosophers_mirror'),
        priceAtLevel: (hrid, level = 0) =>
            answer(resolveItemPrice(hrid, { side: 'buy', enhancementLevel: level })?.price),
        priceProtection: (hrid) => {
            const options = [hrid, '/items/mirror_of_protection'].map((h) => ({ h, q: via(h) }));
            const best = options.filter((o) => o.q.price > 0).sort((a, b) => a.q.price - b.q.price)[0];
            return best
                ? { price: best.q.price, itemHrid: best.h, unpriced: false, estimated: false }
                : { price: null, itemHrid: null, unpriced: true, estimated: false };
        },
        priceBase: (hrid) => state.baseQuotes[hrid] ?? via(hrid),
    };
});
import * as mathjs from 'mathjs';

const state = vi.hoisted(() => ({
    settings: { enhanceSim: true, enhanceSim_autoDetect: false },
    prices: {
        '/items/cheese': 500,
        '/items/cheese_sword': 50_000,
        '/items/cheese_sword_protector': 4_000,
        '/items/gouda_sword': 50_000,
        '/items/brie_sword': 50_000,
    },
    // Base-copy quotes that are not the market's (an untradable cape), in `priceBase`'s own shape
    baseQuotes: {},
    blessedTeaBonus: 0.01,
    guzzlingBonus: 1,
    conservation: 0,
    teas: { blessed: false },
    items: {
        // Same item level, no `level` field — which is what enhanceable equipment
        // actually looks like — and a steep skill requirement beside it.
        '/items/cheese_sword': {
            hrid: '/items/cheese_sword',
            name: 'Cheese Sword',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 2 }],
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/attack', level: 70 }] },
        },
        // The same weapon with no requirement at all
        '/items/gouda_sword': {
            hrid: '/items/gouda_sword',
            name: 'Gouda Sword',
            itemLevel: 10,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 2 }],
            equipmentDetail: { levelRequirements: [] },
        },
        // Far above the enhancer's level, so the chain takes the deficit penalty
        '/items/brie_sword': {
            hrid: '/items/brie_sword',
            name: 'Brie Sword',
            itemLevel: 100,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 2 }],
            equipmentDetail: { levelRequirements: [] },
        },
        '/items/cheese': { hrid: '/items/cheese', name: 'Cheese', sellPrice: 100 },
        '/items/cheese_sword_protector': { hrid: '/items/cheese_sword_protector', name: 'Protector' },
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
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({
        enhancingLevel: 60,
        houseLevel: 0,
        toolBonus: 3,
        speedBonus: 0,
        experienceBonus: 20,
        rareFindBonus: 0,
        detectedTeaBonus: 0,
        guzzlingBonus: state.guzzlingBonus,
        blessedTeaBonus: state.blessedTeaBonus,
        conservation: state.conservation,
        teas: state.teas,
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

import { displayEnhancementStats } from './enhancement-display.js';
import { clearProtectSweepMemo } from '../../utils/enhancement-protect-sweep.js';

beforeAll(() => {
    globalThis.math = mathjs;
});

beforeEach(() => {
    clearProtectSweepMemo();
    state.conservation = 0;
    document.body.innerHTML = '';
});

/**
 * Render the panel (protect from +2 with a protector in the slot, target +5) and read the +5 row's
 * Protection cell.
 * @returns {Promise<number>} Expected protections to +5
 */
async function protectionsTo5() {
    document.body.innerHTML = '';
    const panel = document.createElement('div');
    panel.innerHTML =
        '<div><span>Target Level</span><input type="number" value="5"></div>' +
        '<div><span>Protect From Level</span><input type="number" value="2"></div>' +
        '<div class="protectionItemInputContainer"><svg><use href="/static/media/items_sprite.abc.svg#cheese_sword_protector"></use></svg></div>';
    document.body.appendChild(panel);
    await displayEnhancementStats(panel, '/items/cheese_sword');
    const headers = [...panel.querySelectorAll('th')];
    const column = headers.findIndex((th) => th.textContent.trim() === 'Protection');
    expect(column).toBeGreaterThanOrEqual(0);
    const row = [...panel.querySelectorAll('tr')]
        .map((r) => [...r.querySelectorAll('td')])
        .find((cells) => cells[0]?.textContent.trim() === '+5');
    return Number(row[column].textContent.trim().replace(/,/g, ''));
}

/**
 * The panel as the game draws it once an enhance runs: the Current Action tab is selected and Target Level and
 * Protect From Level are read-only text, not inputs (captured live 2026-11-21, Cheese Boots to +10 from +2).
 * @param {boolean} withCalculator - Whether the calculator was already on screen (drawn on the Enhance tab)
 * @returns {Promise<HTMLElement>} The panel
 */
async function runningPanel(withCalculator) {
    document.body.innerHTML = '';
    const shell = document.createElement('div');
    shell.innerHTML =
        '<div role="tablist"><button role="tab" aria-selected="false" tabindex="-1">Enhance</button>' +
        '<button role="tab" aria-selected="true" tabindex="0" class="Mui-selected">Current Action</button></div>' +
        '<div class="SkillActionDetail_enhancingComponent__17bOx">' +
        '<div class="SkillActionDetail_enhancingMaxLevelInputContainer__1VCWl"><div class="SkillActionDetail_label__1mGQJ">Target Level</div><div class="SkillActionDetail_input__1G-kE">+5</div></div>' +
        '<div class="SkillActionDetail_protectionItemInputContainer__35ChM"><svg><use href="/static/media/items_sprite.abc.svg#cheese_sword_protector"></use></svg></div>' +
        '<div class="SkillActionDetail_protectionMinLevelInputContainer__1HSzb"><span class="SkillActionDetail_label__1mGQJ">Protect From Level</span><div class="SkillActionDetail_input__1G-kE">+2</div></div>' +
        (withCalculator ? '<div id="mwi-enhancement-stats">pre-run figures</div>' : '') +
        '</div>';
    document.body.appendChild(shell);
    const panel = shell.querySelector('.SkillActionDetail_enhancingComponent__17bOx');
    await displayEnhancementStats(panel, '/items/cheese_sword');
    return panel;
}

/**
 * The +5 row's Protection cell.
 * @param {HTMLElement} panel - Panel
 * @returns {number} Expected protections to +5
 */
function plusFiveProtections(panel) {
    const headers = [...panel.querySelectorAll('th')];
    const column = headers.findIndex((th) => th.textContent.trim() === 'Protection');
    expect(column).toBeGreaterThanOrEqual(0);
    const row = [...panel.querySelectorAll('tr')]
        .map((r) => [...r.querySelectorAll('td')])
        .find((cells) => cells[0]?.textContent.trim() === '+5');
    return Number(row[column].textContent.trim().replace(/,/g, ''));
}

describe('a running enhance on the Current Action tab', () => {
    test('redraws the calculator left on screen with the run figures', async () => {
        const plain = await protectionsTo5();
        state.conservation = 0.5;
        clearProtectSweepMemo();
        const panel = await runningPanel(true);
        expect(panel.textContent).not.toContain('pre-run figures');
        expect(panel.querySelectorAll('#mwi-enhancement-stats')).toHaveLength(1);
        // Read-only Protect From +2 and the slot's protector still apply, thinned by Conservation
        expect(plusFiveProtections(panel)).toBeCloseTo(plain * 0.5, 1);
    });

    test('adds no calculator to a Current Action tab that has none', async () => {
        const panel = await runningPanel(false);
        expect(panel.querySelector('#mwi-enhancement-stats')).toBeNull();
    });
});

describe('the costs-by-level Protection column', () => {
    test('thins out by the Conservation share', async () => {
        const plain = await protectionsTo5();
        state.conservation = 0.5;
        clearProtectSweepMemo();
        const kept = await protectionsTo5();
        expect(plain).toBeGreaterThan(0);
        expect(kept).toBeCloseTo(plain * 0.5, 1);
    });
});

describe('the Blessed line', () => {
    test("states the chance the chain uses: the tea's own, scaled by the pouch", async () => {
        state.teas = { blessed: true };
        state.blessedTeaBonus = 0.02;
        state.guzzlingBonus = 1.15;
        await protectionsTo5();
        const text = document.body.textContent;
        state.teas = { blessed: false };
        state.blessedTeaBonus = 0.01;
        state.guzzlingBonus = 1;
        expect(text).toContain('Blessed: +2.30%');
        expect(text).toContain('Blessed Tea: 2.30% chance to skip a level');
    });
});

describe('the Mirror Cost column of a refined item', () => {
    const MIRROR = '/items/philosophers_mirror';
    const REFINED = '/items/cheese_sword_refined';

    /** The +5 row's Mirror Cost cell with a Philosopher's Mirror in the slot (the column drawn last) */
    async function mirrorCostTo5(itemHrid) {
        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div><span>Target Level</span><input type="number" value="5"></div>' +
            '<div><span>Protect From Level</span><input type="number" value="0"></div>' +
            '<div class="protectionItemInputContainer"><svg><use href="/static/media/items_sprite.abc.svg#philosophers_mirror"></use></svg></div>';
        document.body.appendChild(panel);
        await displayEnhancementStats(panel, itemHrid);
        expect([...panel.querySelectorAll('th')].some((th) => th.textContent.trim() === 'Mirror Cost')).toBe(true);
        const row = [...panel.querySelectorAll('tr')]
            .map((r) => [...r.querySelectorAll('td')])
            .find((cells) => cells[0]?.textContent.trim() === '+5');
        return row.at(-1).textContent;
    }

    test('charges the plain copies a mirror eats, not refined ones', async () => {
        state.items[REFINED] = {
            ...state.items['/items/cheese_sword'],
            hrid: REFINED,
            baseItemHrids: ['/items/cheese_sword'],
        };
        state.prices[REFINED] = 9_000_000;
        state.prices[MIRROR] = 100;
        try {
            // The climb and the copies are the plain sword's: so is what the route costs from a held +0
            const plain = await mirrorCostTo5('/items/cheese_sword');
            expect(plain).toMatch(/\d/);
            expect(await mirrorCostTo5(REFINED)).toBe(plain);
        } finally {
            delete state.items[REFINED];
            delete state.prices[REFINED];
            delete state.prices[MIRROR];
        }
    });
});

describe("the Mirror Cost column of a refined cape whose plain copy is the cape setting's", () => {
    const MIRROR = '/items/philosophers_mirror';
    const CAPE = '/items/gatherer_cape';
    const REFINED = '/items/gatherer_cape_refined';
    // What `priceBase` answers for a plain cape on the "nothing" setting, and for an item nothing prices
    const ASSUMED_ZERO = { price: null, unpriced: true, estimated: false, partial: true, assumed: true };
    const MISSING = { price: null, unpriced: true, estimated: false };

    async function draw(copyQuote, { mirrorPrice = 100 } = {}) {
        state.items[CAPE] = { ...state.items['/items/cheese_sword'], hrid: CAPE };
        state.items[REFINED] = { ...state.items['/items/cheese_sword'], hrid: REFINED, baseItemHrids: [CAPE] };
        state.baseQuotes[CAPE] = copyQuote;
        state.prices[MIRROR] = mirrorPrice;
        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div><span>Target Level</span><input type="number" value="12"></div>' +
            '<div><span>Protect From Level</span><input type="number" value="0"></div>' +
            '<div class="protectionItemInputContainer"><svg><use href="/static/media/items_sprite.abc.svg#philosophers_mirror"></use></svg></div>';
        document.body.appendChild(panel);
        await displayEnhancementStats(panel, REFINED);
        const row = [...panel.querySelectorAll('tr')]
            .map((r) => [...r.querySelectorAll('td')])
            .find((cells) => cells[0]?.textContent.trim() === '+12');
        delete state.items[CAPE];
        delete state.items[REFINED];
        delete state.baseQuotes[CAPE];
        delete state.prices[MIRROR];
        return { cell: row.at(-1).textContent, text: panel.textContent };
    }

    test('an assumed 0 is quoted and marked as a floor', async () => {
        const { cell, text } = await draw(ASSUMED_ZERO);
        expect(cell).toMatch(/≥ [\d,]+/);
        expect(text).toContain('Total savings to +');
        expect(text).toContain('at most');
        expect(text).not.toContain('no quote');
    });

    test('a priced copy is quoted without the mark', async () => {
        const { cell, text } = await draw({ price: 10, unpriced: false, estimated: false });
        expect(cell).toMatch(/\d/);
        expect(cell).not.toContain('≥');
        expect(text).not.toContain('at most');
    });

    test.each([
        ['a copy nothing prices', MISSING, 100],
        ['a custom price of 0', { ...MISSING, custom: true }, 100],
        ['an unpriced mirror', ASSUMED_ZERO, 0],
    ])('%s still has no quote', async (_name, copy, mirrorPrice) => {
        const { cell, text } = await draw(copy, { mirrorPrice });
        expect(cell).toBe('no quote');
        expect(text).toContain('no quote — the base item or the mirror has no market price');
    });
});
