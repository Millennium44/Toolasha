/** @vitest-environment happy-dom
 *
 * The XP the enhancing panel quotes.
 *
 * Enhancement XP is `1.4 x (1 + wisdom) x enhancementMultiplier x (10 + itemLevel)` — the item's
 * own level, which is what `calculateSuccessXP` in enhancement-xp.js reads and what the tooltip
 * path and the XPH calculator therefore quote. The panel carried its own inline copy of that
 * formula keyed on a level requirement instead, so the same item was worth two different amounts
 * of XP depending on which surface you looked at.
 *
 * What is asserted is the invariant, not a magic number: two items with the same item level are
 * worth the same XP, whatever their level requirements say.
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
        priceBase: (hrid) => via(hrid),
    };
});
import * as mathjs from 'mathjs';

const state = vi.hoisted(() => ({
    settings: { enhanceSim: true, enhanceSim_autoDetect: false },
    prices: {
        '/items/cheese': 500,
        '/items/cheese_sword': 50_000,
        '/items/gouda_sword': 50_000,
        '/items/brie_sword': 50_000,
    },
    blessedTeaBonus: 0.01,
    teas: { blessed: false },
    paramsExtra: {},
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
        guzzlingBonus: 1,
        blessedTeaBonus: state.blessedTeaBonus,
        teas: state.teas,
        ...state.paramsExtra,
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
    state.blessedTeaBonus = 0.01;
    state.teas = { blessed: false };
    state.paramsExtra = {};
    document.body.innerHTML = '';
});

/**
 * Render the enhancing panel for one item and pull the XP/hr column out of the
 * costs-by-level table.
 * @param {string} itemHrid - Item to draw the panel for
 * @returns {Promise<string[]>} One XP/hr cell per enhancement level
 */
async function xpColumn(itemHrid) {
    document.body.innerHTML = '';
    const panel = document.createElement('div');
    panel.innerHTML =
        '<div><span>Target Level</span><input type="number" value="5"></div>' +
        '<div><span>Protect From Level</span><input type="number" value="0"></div>' +
        '<div class="protectionItemInputContainer"></div>';
    document.body.appendChild(panel);
    await displayEnhancementStats(panel, itemHrid);

    const headers = [...panel.querySelectorAll('th')];
    const column = headers.findIndex((th) => th.textContent.trim() === 'XP/hr');
    expect(column).toBeGreaterThanOrEqual(0);

    // Only the level rows of the costs table — its first cell is the level, and other tables
    // on the panel do not lay their columns out the same way
    return [...panel.querySelectorAll('tr')]
        .map((row) => [...row.querySelectorAll('td')])
        .filter((cells) => /^\+\d+$/.test(cells[0]?.textContent.trim() || ''))
        .map((cells) => cells[column]?.textContent.trim() ?? '');
}

/**
 * The Enhance tab's two item tiles as the game draws them (test server, 2026-10-04): the input
 * copy in the selector, with a level badge only above +0, and the Outputs copy one level up,
 * whose name carries no level and whose badge is the input's plus one
 * @param {string} itemName - "Name" or "Name +N"
 * @returns {string} HTML
 */
const enhancingItems = (itemName) => {
    const level = Number((itemName.match(/\+(\d+)$/) || [0, 0])[1]);
    const name = itemName.replace(/\s*\+\d+$/, '');
    return (
        '<div class="SkillActionDetail_primaryItemSelectorContainer__nrvNW"><div class="Item_itemContainer__x7kH1">' +
        '<div class="Item_item__2De2O Item_clickable__3viV6 Item_large__1aJaU">' +
        (level > 0 ? `<div class="Item_enhancementLevel__19g-e">+${level}</div>` : '') +
        '</div></div></div>' +
        '<div class="SkillActionDetail_enhancingOutput__VPHbY"><div class="SkillActionDetail_item__2vEAz">' +
        '<div class="Item_itemContainer__x7kH1"><div class="Item_item__2De2O Item_inline__3eeJo">' +
        `<div class="Item_name__2C42x">${name}</div><div class="Item_enhancementLevel__19g-e">+${level + 1}</div>` +
        '</div></div></div></div>'
    );
};

describe('the costs-by-level XP column', () => {
    test('keys on the item level, not on whatever skill the item happens to require', async () => {
        const required = await xpColumn('/items/cheese_sword');
        const unrequired = await xpColumn('/items/gouda_sword');

        expect(required.length).toBeGreaterThan(0);
        expect(required.some((cell) => cell !== '-')).toBe(true);
        expect(required).toEqual(unrequired);
    });
});

describe('the costs-by-level chain', () => {
    test('runs on the live Blessed Tea double-jump chance, not the 1% stand-in', async () => {
        // Blessed Tea's real flatBoost is read from item data by getEnhancingParams; a run that
        // skips a level ten times as often is a materially cheaper and faster run, and the panel
        // has to quote the chance the character actually has.
        state.teas = { blessed: true };

        state.blessedTeaBonus = 0.01;
        const stingy = await xpColumn('/items/cheese_sword');

        state.blessedTeaBonus = 0.1;
        const generous = await xpColumn('/items/cheese_sword');

        expect(stingy).not.toEqual(generous);
    });
});

describe('the success-rate breakdown', () => {
    test('quotes the rate the chain actually runs on when the enhancer is under-levelled', () => {
        // Enhancing 60 against a level-100 item: the calculator's multiplier is
        // 1 - 0.5 x (1 - 60/100) + 3/100 = 0.83, so a 50% base rate is really 41.5%.
        // The panel used to build its own multiplier as 1 + bonuses/100, which knows
        // nothing about the deficit and quoted 51.5% - beside a table of attempts and
        // costs computed from 0.83.
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div><span>Target Level</span><input type="number" value="5"></div>' +
            '<div><span>Protect From Level</span><input type="number" value="0"></div>' +
            '<div class="protectionItemInputContainer"></div>' +
            enhancingItems('Brie Sword');
        document.body.appendChild(panel);

        return displayEnhancementStats(panel, '/items/brie_sword').then(() => {
            const text = panel.textContent;
            const quoted = text.match(/\+0 → \+1:\s*50%\s*→\s*([\d.]+)%/);
            expect(quoted).toBeTruthy();
            expect(Number(quoted[1])).toBeCloseTo(50 * (1 - 0.5 * (1 - 60 / 100) + 3 / 100), 2);
        });
    });
});

describe('the Experience breakdown on the two servers', () => {
    // 10% Wisdom (a 2% necklace, 8% tea) and 3% enhancing experience from a cape
    const params = {
        experienceBonus: 13,
        wisdomExperienceBonus: 10,
        skillExperienceBonus: 3,
        teaWisdomBonus: 8,
        slotBreakdown: [
            { name: 'Wisdom Necklace', enhancementLevel: 0, experience: 2, skillExperience: 0 },
            { name: 'Enhancer Cape', enhancementLevel: 0, experience: 3, skillExperience: 3 },
        ],
    };

    async function experienceText() {
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div><span>Target Level</span><input type="number" value="5"></div>' +
            '<div><span>Protect From Level</span><input type="number" value="0"></div>' +
            '<div class="protectionItemInputContainer"></div>';
        document.body.appendChild(panel);
        await displayEnhancementStats(panel, '/items/cheese_sword');
        return panel.querySelector('#mwi-enh-experience')?.textContent ?? '';
    }

    test('live: the total is the sum and the cape sits under Equipment', async () => {
        state.paramsExtra = { ...params };
        const text = await experienceText();
        expect(text).toContain('Equipment: +5.0%');
        expect(text).toContain('Enhancer Cape: +3.0%');
        expect(text).not.toContain('Action Experience');
    });

    test('test server: the cape is its own multiplying factor and the total is the product', async () => {
        vi.stubGlobal('location', { hostname: 'test.milkywayidle.com' });
        try {
            state.paramsExtra = { ...params, experienceBonus: 13.3 };
            const text = await experienceText();
            expect(text).toContain('Wisdom x1.100');
            expect(text).toContain('Action Experience x1.030');
            expect(text).toContain('Equipment: +2.0%');
            expect(text).toContain('Action Experience (enhancing): +3.0%');
            expect(text).not.toContain('Equipment: +5.0%');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
