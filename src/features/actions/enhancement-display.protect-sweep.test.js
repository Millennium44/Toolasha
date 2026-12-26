/** @vitest-environment happy-dom
 *
 * The protect-from sweep drawn into the enhancing panel.
 *
 * Mock the game, not the panel: a character, an item with one material and a protection item
 * in the slot, prices from a table. What is worth asserting is that the section draws, carries
 * a row per protect-from level for the slot item and for the cheapest alternative, marks the
 * panel's current setting, and stays collapsed until clicked.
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
            const priced = quoted.unpriced ? answer(state.craftPrices[hrid]) : quoted;
            return state.partialMaterials.has(hrid) ? { ...priced, partial: true } : priced;
        },
        // A one-sided book fills the other side, as the real resolver's reconciled book does
        priceGuarded: (hrid) => {
            const quoted = via(hrid);
            const priced = quoted.unpriced ? answer(state.bids[hrid]) : quoted;
            return state.partialProtections.has(hrid) ? { ...priced, partial: true } : priced;
        },
        priceMirror: () => via('/items/philosophers_mirror'),
        // A base the shared rule prices apart from the market (the crafting-cost choice)
        // An enhanced copy is quoted under its own `hrid+level` key
        // and one with only a bid (`state.bids`) is that bid, flagged, as the real rule answers in an ask mode
        priceAtLevel: (hrid, level = 0) => {
            if (!(level > 0)) return via(hrid);
            const key = `${hrid}+${level}`;
            if (!state.prices[key] && state.bids[key] > 0) return { ...answer(state.bids[key]), bidOnly: true };
            return answer(state.prices[key]);
        },
        priceProtection: (hrid) => {
            const listed = state.items[hrid]?.protectionItemHrids || [];
            const options = [hrid, '/items/mirror_of_protection', ...listed].map((h) => ({ h, q: via(h) }));
            const best = options.filter((o) => o.q.price > 0).sort((a, b) => a.q.price - b.q.price)[0];
            return best
                ? {
                      price: best.q.price,
                      itemHrid: best.h,
                      unpriced: false,
                      estimated: false,
                      partial: state.partialProtections.has(best.h),
                  }
                : { price: null, itemHrid: null, unpriced: true, estimated: false };
        },
        priceBase: (hrid) => (hrid in state.baseOverride ? answer(state.baseOverride[hrid]) : via(hrid)),
    };
});
import * as mathjs from 'mathjs';

const state = vi.hoisted(() => ({
    settings: { enhanceSim: true, enhanceSim_autoDetect: false },
    // Rows the way `characterItems` carries them: one per stack, with its location and level
    inventory: [],
    // The character's action queue
    actions: [],
    // What a copy would sell for (the profit sell side); the buy side reads `prices`
    sellPrices: {},
    // Craft cost of materials with no market listing
    craftPrices: {},
    // Materials whose craft cost skipped an unpriced input
    partialMaterials: new Set(),
    // Protection items whose craft cost skipped an unpriced input (a lower bound)
    partialProtections: new Set(),
    // Bids for items whose ask is missing (a one-sided book)
    bids: {},
    // Bases priced apart from the market, as with crafting cost on
    baseOverride: {},
    // Copies claimed by other plans in the reservation ledger
    reservedElsewhere: {},
    // The market tax a sale pays (0 keeps the other tests' figures round)
    taxRate: 0,
    prices: {
        '/items/cheese': 500,
        '/items/mirror_of_protection': 20_000,
        '/items/cheese_sword_protector': 4_000,
        '/items/cheese_sword': 50_000,
    },
    items: {
        '/items/cheese_sword': {
            hrid: '/items/cheese_sword',
            name: 'Cheese Sword',
            itemLevel: 10,
            level: 10,
            enhancementCosts: [{ itemHrid: '/items/cheese', count: 2 }],
            protectionItemHrids: ['/items/cheese_sword_protector'],
        },
        '/items/cheese': { hrid: '/items/cheese', name: 'Cheese', sellPrice: 100 },
        '/items/mirror_of_protection': { hrid: '/items/mirror_of_protection', name: 'Mirror Of Protection' },
        '/items/cheese_sword_protector': { hrid: '/items/cheese_sword_protector', name: 'Cheese Sword Protector' },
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
vi.mock('../../utils/inventory-reservations.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        effectiveInventory: (hrid, level = 0, { enhancing } = {}) => {
            // `goalFor` is the item a goal's claim is for enhancing
            const claimed = enhancing && enhancing === state.goalFor ? 0 : state.reservedElsewhere[hrid] || 0;
            return Math.max(0, actual.heldInInventory(hrid, level) - claimed);
        },
    };
});
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: state.items }),
        getItemDetails: (hrid) => state.items[hrid] || null,
        getActionDetails: () => ({ baseTimeCost: 12e9 }),
        getCurrentActions: () => [...state.actions],
        getPersonalBuffFlatBoost: () => 0,
        getInventory: () => [...state.inventory],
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
    default: { getPrice: (hrid) => ({ ask: state.prices[hrid] || -1, bid: state.bids[hrid] || -1 }), on: () => {} },
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * (1 - state.taxRate),
    resolveItemPrice: (hrid, options = {}) => {
        const table = options.side === 'sell' ? state.sellPrices : state.prices;
        const key = options.enhancementLevel > 0 ? `${hrid}+${options.enhancementLevel}` : hrid;
        return { price: table[key] || 0, custom: false, missing: !table[key] };
    },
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

import { displayEnhancementStats, mirrorSummaryLine, protectSweepHTML } from './enhancement-display.js';
import { clearProtectSweepMemo } from '../../utils/enhancement-protect-sweep.js';

beforeAll(() => {
    globalThis.math = mathjs;
});

const BASE_PRICES = { ...state.prices };

beforeEach(() => {
    clearProtectSweepMemo();
    document.body.innerHTML = '';
    state.settings = { enhanceSim: true, enhanceSim_autoDetect: false };
    state.inventory = [];
    state.actions = [];
    state.reservedElsewhere = {};
    state.goalFor = null;
    state.taxRate = 0;
    state.sellPrices = {};
    state.craftPrices = {};
    state.bids = {};
    state.baseOverride = {};
    state.partialProtections = new Set();
    state.prices = { ...BASE_PRICES };
});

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

function buildPanel({
    target = 5,
    protectFrom = 3,
    protection = 'mirror_of_protection',
    protectionLevel = 0,
    itemName = null,
    labels = { target: 'Target Level', protectFrom: 'Protect From Level' },
} = {}) {
    const panel = document.createElement('div');
    panel.innerHTML =
        (itemName ? enhancingItems(itemName) : '') +
        `<div><span>${labels.target}</span><input type="number" value="${target}"></div>` +
        `<div><span>${labels.protectFrom}</span><input type="number" value="${protectFrom}"></div>` +
        `<div class="protectionItemInputContainer">${
            protection ? `<svg><use href="/static/media/items_sprite.abc.svg#${protection}"></use></svg>` : ''
        }${protection && protectionLevel > 0 ? `<div class="Item_enhancementLevel__x">+${protectionLevel}</div>` : ''}</div>`;
    document.body.appendChild(panel);
    return panel;
}

/** The note-cell tag words a sweep row carries */
const tagsOf = (row) => row.querySelector('.mwi-protsweep-note')?.textContent ?? '';

describe('protect-from sweep in the enhancing panel', () => {
    test('each marked row says why in words, with a hover, and unmarked rows leave the note empty', async () => {
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const rows = Array.from(panel.querySelectorAll('.mwi-protsweep-row'));
        const titles = {
            cheapest: 'Lowest expected cost to reach the target',
            'best gold/XP': 'Fewest coins per XP gained',
            'your setting': 'What Protect From Level is set to now',
        };
        let marked = 0;
        for (const row of rows) {
            const tags = Array.from(row.querySelectorAll('.mwi-protsweep-tag'));
            expect(tagsOf(row)).toBe(tags.map((tag) => tag.textContent).join(' · '));
            if (tags.length === 0) {
                expect(tagsOf(row)).toBe('');
                continue;
            }
            marked += 1;
            for (const tag of tags) expect(tag.getAttribute('title')).toBe(titles[tag.textContent]);
        }
        expect(marked).toBeGreaterThan(0);
        expect(rows.some((row) => tagsOf(row).includes('cheapest'))).toBe(true);
        expect(rows.some((row) => tagsOf(row).includes('your setting'))).toBe(true);
        // The symbols are gone, from the rows and the legend alike
        const text = panel.textContent;
        expect(text).not.toMatch(/[★✦◂]/);
        expect(text).toContain('From +0.');
    });

    test('a row that is several things joins its tags', async () => {
        const panel = buildPanel({ protectFrom: 0, protection: null });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const rows = Array.from(panel.querySelectorAll('.mwi-protsweep-row'));
        const none = rows.find((row) => row.dataset.protectFrom === '0');
        expect(tagsOf(none)).toContain('your setting');
        for (const row of rows) {
            const tags = Array.from(row.querySelectorAll('.mwi-protsweep-tag')).map((tag) => tag.textContent);
            expect(tagsOf(row)).toBe(tags.join(' · '));
        }
    });

    test('draws a collapsed sweep with a row per protect-from level for the slot item and the cheapest alternative', async () => {
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');

        const stats = panel.querySelector('#mwi-enhancement-stats');
        expect(stats).not.toBeNull();
        expect(stats.textContent).not.toContain('failed');

        const section = stats.querySelector('#mwi-enh-protsweep');
        expect(section).not.toBeNull();
        expect(section.style.display).toBe('none');

        const rows = Array.from(stats.querySelectorAll('.mwi-protsweep-row'));
        const none = rows.filter((row) => row.dataset.protectFrom === '0');
        const mirror = rows.filter((row) => row.dataset.item === '/items/mirror_of_protection');
        const protector = rows.filter((row) => row.dataset.item === '/items/cheese_sword_protector');
        expect(none).toHaveLength(1);
        expect(mirror.map((row) => row.dataset.protectFrom)).toEqual(['2', '3', '4', '5']);
        expect(protector.map((row) => row.dataset.protectFrom)).toEqual(['2', '3', '4', '5']);
        expect(stats.textContent).toContain('Mirror Of Protection');
        expect(stats.textContent).toContain('cheapest alternative');

        // The panel's own setting — protect from +3 with the mirror — is the marked row
        const current = rows.filter((row) => tagsOf(row).includes('your setting'));
        expect(current).toHaveLength(1);
        expect(current[0].dataset.protectFrom).toBe('3');
        expect(current[0].dataset.item).toBe('/items/mirror_of_protection');

        // Exactly one cheapest row
        expect(rows.filter((row) => tagsOf(row).includes('cheapest'))).toHaveLength(1);

        // The header toggles it open
        stats.querySelector('.mwi-enh-toggle[data-target="mwi-enh-protsweep"]').click();
        expect(section.style.display).toBe('');
    });

    test('no target level, no sweep; an empty slot prices the cheapest candidate alone', async () => {
        const noTarget = buildPanel({ target: '' });
        await displayEnhancementStats(noTarget, '/items/cheese_sword');
        expect(noTarget.querySelector('#mwi-enh-protsweep')).toBeNull();

        document.body.innerHTML = '';
        const emptySlot = buildPanel({ protectFrom: 0, protection: null });
        await displayEnhancementStats(emptySlot, '/items/cheese_sword');
        const rows = Array.from(emptySlot.querySelectorAll('.mwi-protsweep-row'));
        expect(
            rows
                .filter((row) => row.dataset.protectFrom !== '0')
                .every((row) => row.dataset.item === '/items/cheese_sword_protector')
        ).toBe(true);
        expect(emptySlot.textContent).toContain('Nothing in the protection slot');
        // No protection is the panel's setting, so the none row is the marked one
        const current = rows.filter((row) => tagsOf(row).includes('your setting'));
        expect(current).toHaveLength(1);
        expect(current[0].dataset.protectFrom).toBe('0');
    });

    test('the spread column says it is approximate, and only the protected rows carry the mark', async () => {
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');

        const header = Array.from(stats.querySelectorAll('th')).find((th) => th.textContent.includes('p10 – p90'));
        expect(header.textContent).toContain('(approx.)');
        expect(header.title).toContain('proportional to attempts');

        const rows = Array.from(stats.querySelectorAll('.mwi-protsweep-row'));
        const spreadCell = (row) => row.children[2];

        const none = rows.find((row) => row.dataset.protectFrom === '0');
        expect(spreadCell(none).textContent).not.toContain('≈');
        expect(spreadCell(none).title).toContain('Exact');

        const protectedRow = rows.find((row) => row.dataset.item === '/items/mirror_of_protection');
        expect(spreadCell(protectedRow).textContent).toContain('≈');
        expect(spreadCell(protectedRow).title).toContain('Approximate');

        expect(stats.textContent).toContain('exact on the "none" row');
    });

    test('a material priced by a partial craft bill is unpriced, not a cheap material', async () => {
        state.partialMaterials = new Set(['/items/cheese']);
        try {
            const panel = buildPanel();
            await displayEnhancementStats(panel, '/items/cheese_sword');
            const table = panel.querySelector('#mwi-enhancement-table-scroll');
            const rows = Array.from(table.querySelectorAll('tr')).slice(1);
            expect(rows.length).toBeGreaterThan(0);
            expect(rows.every((row) => row.lastElementChild.textContent === 'no price')).toBe(true);
        } finally {
            state.partialMaterials = new Set();
        }
    });

    test('a protection priced by a partial craft bill is unpriced in the table, the attempt line and the sweep', async () => {
        const MIRROR = '/items/mirror_of_protection';
        state.partialProtections = new Set([MIRROR]);
        const panel = buildPanel();
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');
        const table = stats.querySelector('#mwi-enhancement-table-scroll');
        // The levels that spend protection have no total, never one built on the lower bound
        const rows = Array.from(table.querySelectorAll('tr')).slice(1);
        const unpricedTotals = rows.filter((row) => row.lastElementChild.textContent === 'no price');
        expect(unpricedTotals.length).toBeGreaterThan(0);
        expect(unpricedTotals.length).toBeLessThan(rows.length);
        expect(table.textContent).not.toContain('× 20,000 →');
        expect(stats.textContent).toContain('(if used) (no price)');
        // The sweep has no protected row bought at the floor
        const sweepRows = Array.from(stats.querySelectorAll('.mwi-protsweep-row'));
        expect(sweepRows.some((row) => row.dataset.item === MIRROR && row.dataset.protectFrom !== '0')).toBe(false);
    });

    test('an assumed protection (slot empty) priced by a partial craft bill is unpriced in the table', async () => {
        // The cheapest protection for the sword is its own protector, here a partial craft bill
        state.partialProtections = new Set(['/items/cheese_sword_protector']);
        const panel = buildPanel({ protection: null });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const table = panel.querySelector('#mwi-enhancement-table-scroll');
        expect(table.textContent).not.toContain('× 4,000 →');
        const rows = Array.from(table.querySelectorAll('tr')).slice(1);
        expect(rows.some((row) => row.lastElementChild.textContent === 'no price')).toBe(true);
    });

    describe('a slot protection with no market quote', () => {
        const MIRROR = '/items/mirror_of_protection';
        const withVendorPrice = async (price) => {
            state.items[MIRROR] = { ...state.items[MIRROR], sellPrice: 1250 };
            if (price === undefined) delete state.prices[MIRROR];
            else state.prices[MIRROR] = price;
            const panel = buildPanel();
            await displayEnhancementStats(panel, '/items/cheese_sword');
            return panel.querySelector('#mwi-enhancement-stats');
        };

        test('is unpriced in the costs table, never counted at its vendor price', async () => {
            const stats = await withVendorPrice(undefined);
            const table = stats.querySelector('#mwi-enhancement-table-scroll');
            expect(table.textContent).toContain('no price');
            expect(table.textContent).not.toContain('1,250');
            // The levels that use protection have no total; the rest still do
            const rows = Array.from(table.querySelectorAll('tr')).slice(1);
            const unpricedTotals = rows.filter((row) => row.lastElementChild.textContent === 'no price');
            expect(unpricedTotals.length).toBeGreaterThan(0);
            expect(unpricedTotals.length).toBeLessThan(rows.length);
            // The collapsed per-attempt tooltip block names it unpriced too
            expect(stats.textContent).toContain('(if used) (no price)');
            expect(stats.textContent).not.toContain('(if used) (@1,250)');
        });

        test('a quoted protection still prices at its market ask', async () => {
            const stats = await withVendorPrice(20_000);
            const table = stats.querySelector('#mwi-enhancement-table-scroll');
            expect(table.textContent).not.toContain('no price');
            expect(table.textContent).toContain('× 20,000 →');
            expect(stats.textContent).toContain('(if used) (@20,000)');
        });

        test('a bid-only protection prices at its bid in the table and the per-attempt line alike', async () => {
            state.bids[MIRROR] = 18_000;
            try {
                const stats = await withVendorPrice(undefined);
                const table = stats.querySelector('#mwi-enhancement-table-scroll');
                expect(table.textContent).toContain('× 18,000 →');
                expect(stats.textContent).toContain('(if used) (@18,000)');
                expect(stats.textContent).not.toContain('(if used) (no price)');
            } finally {
                delete state.bids[MIRROR];
            }
        });
    });

    test('a copy of the item in the slot is priced as its base, crafted below market', async () => {
        // The tooltip prices a self copy with the base rule (crafting cost when cheaper); the panel
        // must quote the same number, not the market price
        state.baseOverride['/items/cheese_sword'] = 30_000;
        const panel = buildPanel({ protection: 'cheese_sword' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');
        const table = stats.querySelector('#mwi-enhancement-table-scroll');
        expect(table.textContent).toContain('× 30,000 →');
        expect(table.textContent).not.toContain('× 50,000 →');
        expect(stats.textContent).toContain('(if used) (@30,000)');
    });

    test('protectSweepHTML returns nothing without an item', () => {
        expect(protectSweepHTML({ itemDetails: null, targetLevel: 5 })).toBe('');
    });
});

/** One `characterItems` row, the shape the game sends */
let nextId = 1;
function stack(itemHrid, count, { level = 0, location = '/item_locations/inventory' } = {}) {
    const id = nextId++;
    return {
        id,
        characterID: 1234,
        itemLocationHrid: location,
        itemHrid,
        enhancementLevel: level,
        count,
        offlineCount: 0,
        hash: `1234::${location}::${itemHrid}::${level}`,
        createdAt: '2026-09-01T00:00:00Z',
        updatedAt: '2026-09-01T00:00:00Z',
    };
}

describe('protect-from sweep spending held protection', () => {
    const SWORD = '/items/cheese_sword';
    const PROTECTOR = '/items/cheese_sword_protector';

    const stockOn = (reserve = 2) => {
        state.settings.enhanceSim_protectFromStock = true;
        state.settings.enhanceSim_protectStockReserve = reserve;
    };
    const render = async (panelOptions) => {
        document.body.innerHTML = '';
        const panel = buildPanel(panelOptions);
        await displayEnhancementStats(panel, SWORD);
        return panel.querySelector('#mwi-enhancement-stats');
    };
    const groupHeader = (stats, name) =>
        Array.from(stats.querySelectorAll('#mwi-protsweep-table td[colspan]')).find((td) =>
            td.textContent.startsWith(name)
        );
    const rowsFor = (stats, hrid) =>
        Array.from(stats.querySelectorAll('.mwi-protsweep-row')).filter((row) => row.dataset.item === hrid);

    test('held 3 with keep 2: the item itself keeps 2 back, other protections are spent in full', async () => {
        stockOn(2);
        state.sellPrices = { [SWORD]: 45_000, [PROTECTOR]: 3_000 };
        state.inventory = [
            // Four at +0 in the bag, one of them the copy on the bench
            stack(SWORD, 4),
            // An equipped copy and an enhanced one are not protection stock
            stack(SWORD, 1, { location: '/item_locations/main_hand' }),
            // A listed copy is unavailable too, even if it appears in characterItems
            stack(SWORD, 2, { location: '/item_locations/marketplace' }),
            stack(SWORD, 1, { level: 2 }),
            stack(PROTECTOR, 3),
        ];
        const stats = await render();
        expect(stats.textContent).not.toContain('failed');

        // The cheapest alternative is not the item itself, so none of its copies are held back
        const protectorHeader = groupHeader(stats, 'Cheese Sword Protector');
        expect(protectorHeader.textContent).toContain('cheapest alternative');
        expect(protectorHeader.textContent).toContain('3 held, 3 spare @3.00K, then @4.00K');
        const protectorRows = rowsFor(stats, PROTECTOR);
        const split = protectorRows.find((row) => row.querySelector('.mwi-protsweep-stock'));
        expect(split.querySelector('.mwi-protsweep-stock').textContent).toMatch(
            /^\d\.\d\d from stock \+ \d[\d,]*\.\d\d to buy$/
        );

        // The item itself is held beyond the reserve once the bench copy is set aside: 4 − 1 = 3
        const swordHeader = groupHeader(stats, 'Cheese Sword (');
        expect(swordHeader.textContent).toContain('(held, 3 held, 1 spare @45.00K, then @50.00K)');
        expect(rowsFor(stats, SWORD).map((row) => row.dataset.protectFrom)).toEqual(['2', '3', '4', '5']);
        expect(stats.textContent).toContain('2 spare copies of the item itself are kept back');
    });

    test('a +2 copy in the slot spends the held +2 copies at the +2 sell price, not the +0 ones', async () => {
        stockOn(2);
        state.prices[`${PROTECTOR}+2`] = 9_000;
        state.sellPrices = { [PROTECTOR]: 3_000, [`${PROTECTOR}+2`]: 8_000 };
        state.inventory = [stack(PROTECTOR, 5, { level: 2 })];
        const stats = await render({ protection: 'cheese_sword_protector', protectionLevel: 2 });
        // Five +2 copies held, all spare, valued at 8,000 each; the five +0 copies that are not held do not count
        expect(groupHeader(stats, 'Cheese Sword Protector').textContent).toContain('5 spare @8.00K');
    });

    test('a held copy is valued at what its sale would bring in after market tax', async () => {
        stockOn(2);
        state.taxRate = 0.04;
        state.sellPrices = { [PROTECTOR]: 3_000 };
        state.inventory = [stack(PROTECTOR, 3)];
        const stats = await render();
        expect(groupHeader(stats, 'Cheese Sword Protector').textContent).toContain('3 spare @2.88K, then @4.00K');
    });

    test('a missing buy quote still shows valued stock only when it covers expected protection use', async () => {
        stockOn(2);
        state.prices['/items/mirror_of_protection'] = 0;
        state.sellPrices = { '/items/mirror_of_protection': 3_000 };
        state.inventory = [stack('/items/mirror_of_protection', 10_000)];
        const stats = await render();

        const header = groupHeader(stats, 'Mirror Of Protection');
        expect(header.textContent).toContain('no buy quote; stock covers expected uses');
        const rows = rowsFor(stats, '/items/mirror_of_protection');
        expect(rows.length).toBeGreaterThan(0);
        expect(
            rows.some((row) => row.querySelector('.mwi-protsweep-stock')?.title.includes('no buy quote is needed'))
        ).toBe(true);
    });

    test('copies claimed by other plans are not spare protection', async () => {
        stockOn(2);
        state.sellPrices = { [PROTECTOR]: 3_000 };
        state.inventory = [stack(PROTECTOR, 10)];
        state.reservedElsewhere = { [PROTECTOR]: 7 };
        const stats = await render();
        expect(groupHeader(stats, 'Cheese Sword Protector').textContent).toContain('3 held, 3 spare');
    });

    test('a goal enhancing this item does not hold its own protection back', async () => {
        stockOn(2);
        state.sellPrices = { [PROTECTOR]: 3_000 };
        state.inventory = [stack(PROTECTOR, 10)];
        state.reservedElsewhere = { [PROTECTOR]: 7 };
        state.goalFor = SWORD;
        const stats = await render({ itemName: 'Cheese Sword +3' });
        expect(groupHeader(stats, 'Cheese Sword Protector').textContent).toContain('10 held');
    });

    test('an enhanced copy on the bench is not one of the +0 spares', async () => {
        stockOn(2);
        state.sellPrices = { [SWORD]: 45_000 };
        state.inventory = [stack(SWORD, 4), stack(SWORD, 1, { level: 3 })];
        const stats = await render({ itemName: 'Cheese Sword +3' });
        expect(groupHeader(stats, 'Cheese Sword (').textContent).toContain('4 held, 2 spare');
    });

    test('an enhance running on another item does not hide the +0 bench copy of this one', async () => {
        stockOn(2);
        state.sellPrices = { [SWORD]: 45_000 };
        state.inventory = [stack(SWORD, 4)];
        // Enhancing some other item at +7 while the Enhance tab prepares a +0 Cheese Sword
        state.actions = [
            {
                id: 1,
                actionHrid: '/actions/enhancing/enhance',
                primaryItemHash: '1234::/item_locations/inventory::/items/cheese_spear::7',
                isDone: false,
                ordinal: 1,
            },
        ];
        const stats = await render({ itemName: 'Cheese Sword' });
        // 4 held, one of them on the bench: 3, of which 1 is spare above the keep-2
        expect(groupHeader(stats, 'Cheese Sword (').textContent).toContain('3 held, 1 spare');

        // The same action on this very item is the bench copy's level, and an enhanced copy is
        // not among the +0 ones
        state.actions = [
            { ...state.actions[0], primaryItemHash: '1234::/item_locations/inventory::/items/cheese_sword::7' },
        ];
        clearProtectSweepMemo();
        const own = await render({ itemName: 'Cheese Sword +7' });
        expect(groupHeader(own, 'Cheese Sword (').textContent).toContain('4 held, 2 spare');

        // A second, +0 copy of the same item prepared while the +7 one runs is the bench copy
        clearProtectSweepMemo();
        const other = await render({ itemName: 'Cheese Sword' });
        expect(groupHeader(other, 'Cheese Sword (').textContent).toContain('3 held, 1 spare');
    });

    test('an enhanced bench copy is set aside from the same item at its level, whatever the level', async () => {
        stockOn(0);
        state.sellPrices = { [SWORD]: 45_000, [`${SWORD}+2`]: 20_000 };
        // Two +2 swords in the bag: one is on the bench, so only the other can protect it
        state.inventory = [stack(SWORD, 2, { level: 2 })];
        const stats = await render({ itemName: 'Cheese Sword +2', protection: 'cheese_sword', protectionLevel: 2 });
        const header = groupHeader(stats, 'Cheese Sword +2 (');
        expect(header.textContent).toContain('1 held, 1 spare');
        expect(header.textContent).not.toContain('2 held');
    });

    test('reserve 0 spends every spare copy', async () => {
        stockOn(0);
        state.sellPrices = { [PROTECTOR]: 3_000 };
        state.inventory = [stack(PROTECTOR, 3)];
        const stats = await render();
        expect(groupHeader(stats, 'Cheese Sword Protector').textContent).toContain('3 held, 3 spare');
    });

    test('no spare stock, or the setting off, leaves the table exactly as it was', async () => {
        const baseline = (await render()).querySelector('#mwi-protsweep-table').innerHTML;

        state.inventory = [stack(SWORD, 3)];
        state.sellPrices = { [PROTECTOR]: 3_000, [SWORD]: 45_000 };
        const off = (await render()).querySelector('#mwi-protsweep-table').innerHTML;
        expect(off).toBe(baseline);

        // On, but everything held is within the reserve (the bench copy takes the sword to 2)
        stockOn(2);
        clearProtectSweepMemo();
        const within = await render();
        expect(within.querySelector('#mwi-protsweep-table').innerHTML).toBe(baseline);
        expect(within.querySelector('.mwi-protsweep-stock')).toBeNull();
    });

    test('the cheapest tag weighs held stock with everything else', async () => {
        stockOn(2);
        // Copies that would fetch almost nothing are almost free to spend
        state.sellPrices = { [SWORD]: 1 };
        state.inventory = [stack(SWORD, 40)];
        const stats = await render();
        const starred = Array.from(stats.querySelectorAll('.mwi-protsweep-row')).filter((row) =>
            tagsOf(row).includes('cheapest')
        );
        expect(starred).toHaveLength(1);
        expect(starred[0].dataset.item).toBe(SWORD);
    });

    test('a copy bought or sold redraws the rows rather than serving the remembered sweep', async () => {
        stockOn(2);
        state.sellPrices = { [PROTECTOR]: 3_000 };
        state.inventory = [stack(PROTECTOR, 3)];
        const before = await render();
        expect(groupHeader(before, 'Cheese Sword Protector').textContent).toContain('3 spare');
        // Protect from +2: the row that spends the most protections, so every spare copy counts
        const beforeRow = rowsFor(before, PROTECTOR)[0];
        const fromStock = (row) => parseFloat(row.querySelector('.mwi-protsweep-stock').textContent);
        expect(fromStock(beforeRow)).toBeGreaterThan(0);
        expect(fromStock(beforeRow)).toBeLessThan(3);
        const beforeCost = beforeRow.children[1].textContent;

        state.inventory = [stack(PROTECTOR, 6)];
        const after = await render();
        expect(groupHeader(after, 'Cheese Sword Protector').textContent).toContain('6 spare');
        const afterRow = rowsFor(after, PROTECTOR)[0];
        expect(fromStock(afterRow)).toBeGreaterThan(fromStock(beforeRow));
        expect(fromStock(afterRow)).toBeLessThan(6);
        expect(afterRow.children[1].textContent).not.toBe(beforeCost);
    });
});

describe("Philosopher's Mirror beside the protect-from sweep", () => {
    test('the mirror route is summarized whatever the slot holds, and the costs table keeps its columns', async () => {
        state.prices['/items/philosophers_mirror'] = 1;
        const panel = buildPanel({ target: 12, protection: 'mirror_of_protection' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');
        const line = stats.querySelector('.mwi-protsweep-mirror');
        expect(line).not.toBeNull();
        // Quoted to the panel's target, not to +20
        expect(line.textContent).toMatch(/use mirrors starting at \+\d+ — saves [\d.,]+[KMB]? to \+12\./);
        // Visible with the sweep collapsed: it sits beside the toggle, not inside it
        expect(stats.querySelector('#mwi-enh-protsweep').contains(line)).toBe(false);
        // A non-mirror slot still draws today's costs table: no Mirror Cost column, no banner
        expect(stats.textContent).not.toContain('Mirror Cost');
        expect(stats.textContent).not.toContain("Philosopher's Mirror Strategy");
    });

    describe('the costs table prices the protection it needs', () => {
        const tableOf = async (options) => {
            const panel = buildPanel({ target: 12, ...options });
            await displayEnhancementStats(panel, '/items/cheese_sword');
            return panel.querySelector('#mwi-enhancement-table-scroll');
        };
        const cellsOf = (table, level) =>
            Array.from(
                Array.from(table.querySelectorAll('tr')).find((tr) => tr.textContent.startsWith(`+${level}`)).children
            ).map((td) => td.textContent);

        test('with the slot empty, a protect-from setting prices the cheapest protection and says it assumed it', async () => {
            const table = await tableOf({ protection: null, protectFrom: 3 });
            // Cheese Sword 50,000, Mirror Of Protection 20,000, the protector 4,000: the cheapest works
            const headers = Array.from(table.querySelectorAll('th')).map((th) => th.textContent);
            expect(headers).toContain('assumes Cheese Sword Protector');
            const row = cellsOf(table, 12).join('|');
            expect(row).toContain('× 4,000 →');
            expect(row).not.toContain('no price');
        });

        test('with the slot empty and no protection item priced, the protected rows have no total', async () => {
            delete state.prices['/items/cheese_sword'];
            delete state.prices['/items/mirror_of_protection'];
            delete state.prices['/items/cheese_sword_protector'];
            const table = await tableOf({ protection: null, protectFrom: 3 });
            expect(cellsOf(table, 12).join('|')).toContain('no price');
            // Below the threshold nothing is protected, so those rows keep their totals
            expect(cellsOf(table, 2).join('|')).not.toContain('no price');
        });

        test('with no protect-from level and an empty slot nothing is assumed', async () => {
            const table = await tableOf({ protection: null, protectFrom: 0 });
            const headers = Array.from(table.querySelectorAll('th')).map((th) => th.textContent);
            expect(headers.some((header) => header.startsWith('assumes'))).toBe(false);
        });

        test('an enhanced copy in the slot is priced at its own level', async () => {
            state.prices['/items/cheese_sword_protector+2'] = 9_000;
            const table = await tableOf({ protection: 'cheese_sword_protector', protectionLevel: 2, protectFrom: 3 });
            const headers = Array.from(table.querySelectorAll('th')).map((th) => th.textContent);
            expect(headers).toContain('Cheese Sword Protector +2');
            expect(cellsOf(table, 12).join('|')).toContain('× 9,000 →');
        });

        test('an enhanced copy only somebody bids for is unpriced, not priced at the bid', async () => {
            state.bids['/items/cheese_sword_protector+2'] = 7;
            const table = await tableOf({ protection: 'cheese_sword_protector', protectionLevel: 2, protectFrom: 3 });
            const row = cellsOf(table, 12).join('|');
            expect(row).toContain('no price');
            expect(row).not.toContain('× 7 →');
        });

        test('an enhanced copy with no quote at its level is unpriced, not the +0 price', async () => {
            const table = await tableOf({ protection: 'cheese_sword_protector', protectionLevel: 2, protectFrom: 3 });
            const row = cellsOf(table, 12).join('|');
            expect(row).toContain('no price');
            expect(row).not.toContain('× 4,000');
        });
    });

    test('with the slot empty and a material unpriced, the mirror is not weighed against the partial bill', async () => {
        const sword = state.items['/items/cheese_sword'];
        const original = sword.enhancementCosts;
        try {
            // One expensive priced material and one with no quote at all: the priced part alone is
            // a footing the mirror would beat, which the unpriced part may well not allow
            sword.enhancementCosts = [
                { itemHrid: '/items/wheat', count: 2 },
                { itemHrid: '/items/cheese', count: 2 },
            ];
            state.items['/items/wheat'] = { hrid: '/items/wheat', name: 'Wheat', sellPrice: 10 };
            state.prices['/items/wheat'] = 100_000;
            delete state.prices['/items/cheese'];
            state.prices['/items/philosophers_mirror'] = 1;

            const panel = buildPanel({ target: 12, protection: null, protectFrom: 3 });
            await displayEnhancementStats(panel, '/items/cheese_sword');
            const line = panel.querySelector('.mwi-protsweep-mirror').textContent;

            expect(line).toContain('no quote');
            expect(line).not.toContain('use mirrors starting at');
        } finally {
            sword.enhancementCosts = original;
            delete state.items['/items/wheat'];
        }
    });

    test('mirror levels that are not one run are listed, not summed up as a start level', () => {
        const coins = (value) => String(value);
        const split = mirrorSummaryLine(
            { priced: true, cheaperLevels: [5, 7, 8, 9], mirrorStartLevel: 5, totalSavings: 100 },
            coins
        );
        expect(split).toContain('mirrors are cheaper at <strong>+5, +7–+9</strong>');
        expect(split).not.toContain('starting at');
        const run = mirrorSummaryLine(
            { priced: true, cheaperLevels: [6, 7, 8], mirrorStartLevel: 6, totalSavings: 100 },
            coins
        );
        expect(run).toContain('use mirrors starting at <strong>+6</strong>');
    });

    test('an unpriced mirror is no quote, not a saving', async () => {
        const panel = buildPanel({ protection: 'mirror_of_protection' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        expect(panel.querySelector('.mwi-protsweep-mirror').textContent).toContain('no quote');
    });

    test('with the mirror in the slot the banner and column stay, and the line agrees with the banner', async () => {
        state.prices['/items/philosophers_mirror'] = 1;
        const panel = buildPanel({ target: 12, protection: 'philosophers_mirror' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');
        expect(stats.textContent).toContain('Mirror Cost');
        expect(stats.textContent).toContain("Philosopher's Mirror Strategy");
        const bannerStart = stats.textContent.match(/Use mirrors starting at \+(\d+)/)[1];
        const lineStart = stats.querySelector('.mwi-protsweep-mirror').textContent.match(/starting at \+(\d+)/)[1];
        expect(lineStart).toBe(bannerStart);
        // The banner's total and the line's are both taken to the target
        expect(stats.textContent).toContain('Total savings to +12:');
        expect(stats.textContent).not.toContain('to +20');
    });

    test('with the mirror in the slot the protected run still pays for protection', async () => {
        state.prices['/items/philosophers_mirror'] = 1;
        const totals = async (protection) => {
            document.body.innerHTML = '';
            const panel = buildPanel({ target: 6, protectFrom: 2, protection });
            await displayEnhancementStats(panel, '/items/cheese_sword');
            const table = [...panel.querySelectorAll('table')].find((t) => t.textContent.includes('Total Cost'));
            const headers = [...table.querySelectorAll('th')].map((th) => th.textContent.trim());
            const column = headers.indexOf('Total Cost');
            return [...table.querySelectorAll('tr')]
                .filter((row) => row.children[0].tagName === 'TD')
                .map((row) => row.children[column].textContent.trim());
        };

        const empty = await totals(null);
        expect(empty).toHaveLength(20);
        expect(await totals('philosophers_mirror')).toEqual(empty);
    });

    test('a Chinese client still quotes the mirror to the target, not +20', async () => {
        state.prices['/items/philosophers_mirror'] = 1;
        const panel = buildPanel({
            target: 12,
            protectFrom: 3,
            protection: 'philosophers_mirror',
            labels: { target: '目标等级', protectFrom: '保护等级' },
        });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');
        expect(stats.textContent).toContain('Total savings to +12:');
        expect(stats.textContent).not.toContain('to +20');
        expect(stats.querySelector('.mwi-protsweep-mirror').textContent).toMatch(/to \+12\.$/);
    });

    test('below the level mirrors first pay off, the line and the banner are left out', async () => {
        // Cheese Sword at these prices: mirrors are first cheaper at +10, so a +5 target has
        // nothing to say about them — "saves X to +20" was a figure for a level nobody reaches
        state.prices['/items/philosophers_mirror'] = 1;
        const slotted = buildPanel({ target: 5, protection: 'philosophers_mirror' });
        await displayEnhancementStats(slotted, '/items/cheese_sword');
        const stats = slotted.querySelector('#mwi-enhancement-stats');
        expect(stats.querySelector('.mwi-protsweep-mirror')).toBeNull();
        expect(stats.textContent).not.toContain("Philosopher's Mirror Strategy");
        // The per-level column still shows every level's mirror cost
        expect(stats.textContent).toContain('Mirror Cost');

        const other = buildPanel({ target: 5, protection: 'mirror_of_protection' });
        await displayEnhancementStats(other, '/items/cheese_sword');
        // Paying for protection makes the climb dearer, so mirrors pay off sooner — still quoted to +5
        expect(other.querySelector('.mwi-protsweep-mirror').textContent).toMatch(/to \+5\.$/);
    });

    test('the summary line names the target it was taken to and is empty with no cheaper level', () => {
        const coins = (value) => String(value);
        const line = mirrorSummaryLine(
            { priced: true, cheaperLevels: [6, 7, 8], mirrorStartLevel: 6, totalSavings: 100, targetLevel: 8 },
            coins
        );
        expect(line).toContain('to +8.');
        expect(
            mirrorSummaryLine(
                { priced: true, cheaperLevels: [], mirrorStartLevel: null, totalSavings: 0, targetLevel: 8 },
                coins
            )
        ).toBe('');
    });
});

describe('protection picker in the sweep', () => {
    const itemsOf = (panel) =>
        new Set(Array.from(panel.querySelectorAll('.mwi-protsweep-row')).map((row) => row.dataset.item));
    const pickerOf = (panel) => panel.querySelector('.mwi-protsweep-pick');
    // The attribute, not select.value: happy-dom reads value off the first option of a parsed select
    const shownPick = (panel) => pickerOf(panel).querySelector('option[selected]')?.value ?? '';
    const choose = async (panel, value) => {
        const select = pickerOf(panel);
        select.value = value;
        select.dispatchEvent(new Event('change'));
        // The change handler re-renders through the async display path
        await new Promise((resolve) => setTimeout(resolve, 0));
    };

    test('lists every valid candidate with a price and defaults to auto', async () => {
        const panel = buildPanel({ protection: 'cheese_sword_protector' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const select = pickerOf(panel);
        expect(shownPick(panel)).toBe('');
        expect(Array.from(select.options).map((o) => o.value)).toEqual([
            '',
            '/items/cheese_sword',
            '/items/mirror_of_protection',
            '/items/cheese_sword_protector',
        ]);
        expect(select.textContent).toContain('Mirror Of Protection');
        // Auto: the slot item is cheapest, so the Mirror of Protection has no column
        expect(itemsOf(panel).has('/items/mirror_of_protection')).toBe(false);
    });

    test('choosing an item prices a column with it and the choice survives re-renders', async () => {
        const panel = buildPanel({ protection: 'cheese_sword_protector' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        await choose(panel, '/items/mirror_of_protection');

        expect(itemsOf(panel).has('/items/mirror_of_protection')).toBe(true);
        expect(panel.textContent).toContain('your pick');
        expect(shownPick(panel)).toBe('/items/mirror_of_protection');
        // Exactly one stats container and one picker: nothing stacks up across renders
        expect(panel.querySelectorAll('#mwi-enhancement-stats')).toHaveLength(1);
        expect(panel.querySelectorAll('.mwi-protsweep-pick')).toHaveLength(1);

        await displayEnhancementStats(panel, '/items/cheese_sword');
        expect(shownPick(panel)).toBe('/items/mirror_of_protection');
        expect(itemsOf(panel).has('/items/mirror_of_protection')).toBe(true);

        await choose(panel, '');
        expect(itemsOf(panel).has('/items/mirror_of_protection')).toBe(false);
    });

    test('an unpriced item is listed as such and says so instead of pricing it as free', async () => {
        delete state.prices['/items/cheese_sword_protector'];
        const panel = buildPanel({ protection: null, protectFrom: 0 });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const option = Array.from(pickerOf(panel).options).find((o) => o.value === '/items/cheese_sword_protector');
        expect(option.textContent).toContain('no price');
        await choose(panel, '/items/cheese_sword_protector');
        expect(panel.textContent).toContain('has no market price');
        // Rows that would buy it are left out; only the ones that never spend a protection can remain
        const rows = Array.from(panel.querySelectorAll('.mwi-protsweep-row')).filter(
            (row) => row.dataset.item === '/items/cheese_sword_protector'
        );
        expect(rows.every((row) => row.children[4].textContent === '-')).toBe(true);
    });

    test('an unpriced pick with a few spare copies still warns that rows needing more are left out', async () => {
        state.settings.enhanceSim_protectFromStock = true;
        state.settings.enhanceSim_protectStockReserve = 0;
        delete state.prices['/items/cheese_sword_protector'];
        state.sellPrices = { '/items/cheese_sword_protector': 3_000 };
        state.inventory = [stack('/items/cheese_sword_protector', 1)];
        const panel = buildPanel({ protection: null, protectFrom: 0 });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        await choose(panel, '/items/cheese_sword_protector');
        expect(panel.textContent).toContain('has no market price');
        expect(panel.textContent).toContain('beyond your 1 spare');
        await choose(panel, '');
    });

    test("a Philosopher's Mirror in the slot names the pick instead of claiming the cheapest item", async () => {
        const panel = buildPanel({ protection: 'philosophers_mirror' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        // Picks live for the session, so an earlier test's choice must be cleared first
        await choose(panel, '');
        expect(panel.textContent).toContain('prices the cheapest protect-from item');

        await choose(panel, '/items/mirror_of_protection');
        expect(panel.textContent).not.toContain('prices the cheapest protect-from item');
        expect(panel.textContent).toContain('Mirror Of Protection, your pick, instead');
    });

    test('a pick equal to the slot item is dropped, not left to activate when the slot changes', async () => {
        const first = buildPanel({ protection: 'cheese_sword_protector' });
        await displayEnhancementStats(first, '/items/cheese_sword');
        await choose(first, '');
        await choose(first, '/items/cheese_sword_protector');
        expect(shownPick(first)).toBe('');

        document.body.innerHTML = '';
        const second = buildPanel({ protection: 'mirror_of_protection' });
        await displayEnhancementStats(second, '/items/cheese_sword');
        expect(shownPick(second)).toBe('');
        expect(second.textContent).not.toContain('your pick');
    });
});

describe('protection picker with an enhanced copy in the slot', () => {
    const pickerOf = (panel) => panel.querySelector('.mwi-protsweep-pick');
    const shownPick = (panel) => pickerOf(panel).querySelector('option[selected]')?.value ?? '';
    const choose = async (panel, value) => {
        const select = pickerOf(panel);
        select.value = value;
        select.dispatchEvent(new Event('change'));
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const PROTECTOR = '/items/cheese_sword_protector';

    test('picking the slot item with a +2 stack in the slot keeps the pick and prices its +0 copy', async () => {
        state.prices[`${PROTECTOR}+2`] = 9_000;
        const panel = buildPanel({ protection: 'cheese_sword_protector', protectionLevel: 2 });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        await choose(panel, '');
        // The picker quotes what a pick prices: the +0 copy, not the +2 stack in the slot
        const option = Array.from(pickerOf(panel).options).find((o) => o.value === PROTECTOR);
        expect(option.textContent).toContain('4.00K');
        expect(option.textContent).not.toContain('9.00K');

        await choose(panel, PROTECTOR);
        expect(shownPick(panel)).toBe(PROTECTOR);
        expect(panel.textContent).toContain('your pick');
        // A later render (an inventory or price change) keeps it
        await displayEnhancementStats(panel, '/items/cheese_sword');
        expect(shownPick(panel)).toBe(PROTECTOR);
        expect(panel.textContent).toContain('your pick');
        await choose(panel, '');
    });
});

describe('an enhancing material with no market ask and no recipe', () => {
    // The vendor price (Cheese sells for 100 to a shop) is not a quote: the panel shows the
    // material as unpriced and leaves it out of the totals, the way the tracker flags it
    test('shows no price in the breakdown and per-attempt list, leaves it out of the row total', async () => {
        delete state.prices['/items/cheese'];
        const panel = buildPanel({ protectFrom: 0, protection: null });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const stats = panel.querySelector('#mwi-enhancement-stats');

        expect(stats.textContent).not.toContain('could not be drawn');
        expect(stats.textContent).toContain('× no price');
        expect(stats.textContent).toContain('2× Cheese (no price)');
        expect(stats.textContent).not.toContain('@100');
        expect(stats.textContent).not.toContain('@vendor');
        // The row total is withheld, not shown as a free run
        const totals = Array.from(stats.querySelectorAll('td')).filter((td) => td.textContent === 'no price');
        expect(totals.length).toBeGreaterThan(0);
    });

    test('a priced material still shows its unit price and total, with no no-price marker', async () => {
        const panel = buildPanel({ protectFrom: 0, protection: null });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const text = panel.querySelector('#mwi-enhancement-stats').textContent;

        expect(text).toContain('2× Cheese (@500 → 1,000)');
        expect(text).not.toContain('no price');
    });

    test('the sweep prices a craft-cost-only material like the table, and notes an unpriced one', async () => {
        delete state.prices['/items/cheese'];
        state.craftPrices['/items/cheese'] = 300;
        const priced = buildPanel({ protectFrom: 3 });
        await displayEnhancementStats(priced, '/items/cheese_sword');
        const pricedText = priced.querySelector('#mwi-enhancement-stats').textContent;
        expect(pricedText).toContain('2× Cheese (@300 → 600)');
        expect(pricedText).not.toContain('Some materials have no price');

        clearProtectSweepMemo();
        state.craftPrices = {};
        const unpriced = buildPanel({ protectFrom: 3 });
        await displayEnhancementStats(unpriced, '/items/cheese_sword');
        expect(unpriced.querySelector('#mwi-enhancement-stats').textContent).toContain('Some materials have no price');
    });
});

describe('a trainee charm material', () => {
    // The shop's fixed price is the one figure for a charm nobody trades: the tracker and the
    // tooltip read it, so a book or a stale listing must not price it differently on the panel
    test('is priced at the shop price on the table, ahead of a market quote', async () => {
        const sword = state.items['/items/cheese_sword'];
        const original = sword.enhancementCosts;
        try {
            sword.enhancementCosts = [{ itemHrid: '/items/trainee_charm', count: 1 }];
            state.items['/items/trainee_charm'] = {
                hrid: '/items/trainee_charm',
                name: 'Trainee Charm',
                sellPrice: 20,
            };
            state.prices['/items/trainee_charm'] = 90_000;
            state.craftPrices['/items/trainee_charm'] = 250_000;

            const panel = buildPanel({ protectFrom: 0, protection: null });
            await displayEnhancementStats(panel, '/items/cheese_sword');
            const text = panel.querySelector('#mwi-enhancement-stats').textContent;

            expect(text).toContain('@250,000');
            expect(text).not.toContain('@90,000');
        } finally {
            sword.enhancementCosts = original;
            delete state.items['/items/trainee_charm'];
        }
    });
});

describe('a protection item quoted on the bid side only', () => {
    // The tracker books such an item at its bid when the run is made; the table must not call it
    // unpriced while the run it previews would be priced
    test('is priced at its bid on the table, as the tracker books it', async () => {
        delete state.prices['/items/mirror_of_protection'];
        state.bids['/items/mirror_of_protection'] = 7_000;

        const panel = buildPanel({ target: 5, protectFrom: 3, protection: 'mirror_of_protection' });
        await displayEnhancementStats(panel, '/items/cheese_sword');
        const text = panel.querySelector('#mwi-enhancement-stats').textContent;

        expect(text).toContain('× 7,000 →');
        expect(text).not.toContain('The protection item has no market price');
    });
});
