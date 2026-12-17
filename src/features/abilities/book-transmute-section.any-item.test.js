/**
 * @vitest-environment happy-dom
 *
 * "Get it by transmuting" for items that are not ability books, and the box mode the Best Items Lookup tab draws. The essence tables
 * are the game's (dist/live-icd.json, 2026-12-15): Abyssal, Golem and Twilight Essence each transmute at 0.7
 * success, ten items an action, into the three essences at 0.333333 each. So Golem Essence has two inputs.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: {},
    buy: {},
    sell: {},
    terms: null,
    metrics: null,
    stored: {},
    saved: [],
    priceAsks: [],
    estimated: new Set(),
    listeners: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
        on: (event, handler) => (game.listeners[event] ||= []).push(handler),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => (key in game.stored ? game.stored[key] : fallback),
        set: async (key, value) => {
            game.stored[key] = value;
            game.saved.push([key, value]);
        },
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => ({
        calculateTransmuteAttemptTerms: (hrid, setup) =>
            typeof game.terms === 'function' ? game.terms(hrid, setup) : game.terms,
        calculateTransmuteMetrics: () => game.metrics,
    }),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid, options) => {
        game.priceAsks.push([hrid, options]);
        return { price: game.sell[hrid] ?? null, source: 'book', estimated: game.estimated.has(hrid) };
    },
    onProfitPriceInputsChange: () => {},
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteGoldRate: () => 0,
}));
vi.mock('../../utils/profit-helpers.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveItemPrice: (hrid, options) => {
        game.priceAsks.push([hrid, options]);
        return {
            price: game.buy[hrid] ?? null,
            custom: false,
            missing: !(hrid in game.buy),
            estimated: game.estimated.has(hrid),
        };
    },
    calculatePriceAfterTax: (price) => price * 0.98,
}));

const { createTransmuteSection, disposeTransmuteSections, loadOpenPref, needCount, TABLE_ROWS, rangeSimulator } =
    await import('./book-transmute-section.js');

const ABYSSAL = '/items/abyssal_essence';
const GOLEM = '/items/golem_essence';
const TWILIGHT = '/items/twilight_essence';
const ESSENCES = ['abyssal_essence', 'golem_essence', 'twilight_essence'];
const essence = (name) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: ESSENCES.map((n) => ({
            itemHrid: `/items/${n}`,
            dropRate: 0.333333,
            minCount: 1,
            maxCount: 1,
        })),
    },
});
/** Terms per item for each catalyst: none at the base rate, prime at a higher rate with a catalyst cost */
const termsFor =
    ({ primeIncomplete = false, rate = 0.7 } = {}) =>
    (hrid, setup) => {
        const prime = setup?.catalystChoice === 'prime';
        const typed = setup?.catalystChoice === 'typeSpecific';
        return {
            successRate: rate === 0 ? 0 : prime ? rate + 0.2 : typed ? rate + 0.1 : rate,
            actionsPerHour: 360,
            coinCost: 100,
            catalystCostPerAttempt: prime ? 10 : typed ? 5 : 0,
            teaCostPerAttempt: 0,
            bulkMultiplier: 10,
            catalystHrid: prime ? '/items/prime_catalyst' : typed ? '/items/catalyst_of_transmutation' : null,
            // The prime catalyst has no price here: its spend is unknown, not free
            spendIncomplete: prime && primeIncomplete,
        };
    };

beforeEach(async () => {
    game.stored = {};
    game.saved = [];
    game.priceAsks = [];
    game.estimated = new Set();
    disposeTransmuteSections();
    await loadOpenPref();
    await loadOpenPref('box');
    game.data = {
        itemDetailMap: {
            [ABYSSAL]: essence('Abyssal Essence'),
            [GOLEM]: essence('Golem Essence'),
            [TWILIGHT]: essence('Twilight Essence'),
            '/items/rock': { name: 'Rock' },
        },
    };
    game.buy = { [ABYSSAL]: 100, [TWILIGHT]: 120, [GOLEM]: 400 };
    game.sell = { [ABYSSAL]: 90, [TWILIGHT]: 110 };
    game.terms = termsFor();
    game.metrics = null;
    document.body.innerHTML = '';
});

const mount = (amount, { target = GOLEM, mode = 'dictionary', all = 'sell' } = {}) => {
    const section = createTransmuteSection({ targetHrid: target, mode });
    if (!section) return null;
    document.body.appendChild(section.element);
    section.update(amount);
    if (all) section.element.querySelector(`.bt-allrows-choice[data-choice="${all}"]`).click();
    return section;
};
/** Open the box's Full table (it starts folded, and a folded box draws only its summary) */
const unfold = (section) => {
    const toggle = section.element.querySelector('.bt-toggle');
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    return section;
};
const best = (section) => section.element.querySelector('.bt-best').textContent;
const needSummary = (section) => section.element.querySelector('.bt-need-summary').textContent;

describe('an item that is not a book', () => {
    test('Golem Essence has a section with its two inputs, worded for the item', () => {
        const section = mount(25);
        const rows = [...section.element.querySelectorAll('.bt-row')].map((r) => r.dataset.hrid);
        expect(rows.sort()).toEqual([ABYSSAL, TWILIGHT]);
        const head = section.element.querySelector('thead').textContent;
        expect(head).toContain('Item');
        expect(head).toContain('Cost each');
        expect(head).not.toContain('Book');
        // Abyssal is cheaper: 3 items an essence at 0.7 (the Abyssal return transmuted again, Twilight sold)
        const need = section.element.querySelector('.bt-need').textContent;
        expect(need).toMatch(/^Need about [\d,]+ Abyssal Essence for 25 Golem Essence/);
        expect(section.element.querySelector('.bt-verdict').textContent).toMatch(/ each \(/);
        expect(section.element.textContent).toContain('Other items you also get');
        expect(section.element.textContent).toContain('10 go into each action');
    });

    test('an item nothing transmutes into has no section', () => {
        expect(createTransmuteSection({ targetHrid: '/items/rock' })).toBeNull();
    });

    test('a target listed twice in one table counts both entries', () => {
        const map = game.data.itemDetailMap;
        map[ABYSSAL].alchemyDetail.transmuteDropTable.push({
            itemHrid: GOLEM,
            dropRate: 0.333333,
            minCount: 1,
            maxCount: 1,
        });
        const twice = mount(30, { mode: 'box' });
        // The input is listed once (in the table, built on the unfold)
        expect(unfold(twice).element.querySelectorAll(`.bt-row[data-hrid="${ABYSSAL}"]`)).toHaveLength(1);
        const twiceCount = Number(
            needSummary(twice)
                .match(/Need about ([\d,]+)/)[1]
                .replace(/,/g, '')
        );
        map[ABYSSAL].alchemyDetail.transmuteDropTable.pop();
        const once = mount(30, { mode: 'box' });
        const onceCount = Number(
            needSummary(once)
                .match(/Need about ([\d,]+)/)[1]
                .replace(/,/g, '')
        );
        expect(twiceCount).toBeLessThan(onceCount);
    });

    test('prices are asked for the base item only, never an enhanced copy', () => {
        mount(5);
        expect(game.priceAsks.length).toBeGreaterThan(0);
        for (const [, options] of game.priceAsks) expect(options?.enhancementLevel ?? 0).toBe(0);
    });

    test('a measured rate of 0 means the input cannot make it, rather than falling back to the base rate', () => {
        game.terms = termsFor({ rate: 0 });
        game.metrics = { successRate: 0, actionsPerHour: 360 };
        const section = mount(5, { mode: 'box' });
        expect(best(section)).toBe('Nothing can be transmuted into Golem Essence with this character.');
        expect(needSummary(section)).toBe('');
        expect(unfold(section).element.querySelector(`.bt-row[data-hrid="${ABYSSAL}"]`).textContent).toContain(
            'cannot make it'
        );
    });
});

describe('a low alchemy level', () => {
    test('the under-level penalty lowers the rate (never to 0): the rate shows and more inputs are needed', () => {
        // Alchemy level 1 against a level-60 item keeps a tenth of the base rate: 0.7 becomes about 0.07
        const normal = mount(10, { mode: 'box' });
        const normalCount = Number(
            needSummary(normal)
                .match(/Need about ([\d,]+)/)[1]
                .replace(/,/g, '')
        );
        game.terms = termsFor({ rate: 0.07 });
        const low = mount(10, { mode: 'box', all: null });
        // The penalized rate is what shows (7% bare, at most 27% with a catalyst), not the 70% base
        expect(Number(best(low).match(/\((\d+\.\d)%\)$/)[1])).toBeLessThanOrEqual(27);
        const lowCount = Number(
            needSummary(low)
                .match(/Need about ([\d,]+)/)[1]
                .replace(/,/g, '')
        );
        expect(lowCount).toBeGreaterThan(normalCount);
    });
});

describe('the box folded', () => {
    test('draws only its summary: no table figures, no Details, no range until it is unfolded', () => {
        const section = mount(25, { mode: 'box', all: null });
        expect(needSummary(section)).toMatch(/^Need about/);
        expect(section.element.querySelector('.bt-plan').textContent).toBe('');
        expect(section.element.querySelector('.bt-verdict').textContent).toBe('');
        section.element.querySelector('.bt-toggle').click();
        expect(section.element.querySelector('.bt-plan').textContent).toContain('Per Golem Essence');
        expect(section.element.querySelector('.bt-verdict').textContent).toContain('Need about');
    });
});

describe('ten items an action', () => {
    test('no likely range is drawn: the per-item simulation would be too narrow if the game rolls per action', () => {
        const section = mount(25);
        expect(section.element.querySelector('.bt-need').textContent).not.toContain('likely');
        expect(section.element.querySelector('.bt-plan').textContent).not.toContain('percentile');
    });
});

describe('the counts round up to whole actions', () => {
    test('needCount rounds the mean up, then up to a multiple of the items an action uses', () => {
        const plan = { sourceItemsPerBook: 2.14 };
        expect(needCount(plan, 10, 1)).toBe(22);
        expect(needCount(plan, 10, 10)).toBe(30);
        expect(needCount({ sourceItemsPerBook: 3 }, 10, 10)).toBe(30);
        expect(needCount({ sourceItemsPerBook: 3 }, 10)).toBe(30);
    });
});

describe('the box mode (the Lookup tab)', () => {
    test('Best names the input and catalyst; the need line has the count, the coins and the time', () => {
        const section = mount(25, { mode: 'box' });
        expect(best(section)).toMatch(
            /^Best: transmute Abyssal Essence \+ (No catalyst|Prime catalyst|Type-specific catalyst) \(\d+\.\d%\)$/
        );
        const need = needSummary(section);
        expect(need).toMatch(/^Need about ([\d,]+) Abyssal Essence · ~[\d.,]+K? coins( \(spares unpriced\))? · ~/);
        // A whole number of ten-item actions
        expect(Number(need.match(/Need about ([\d,]+)/)[1].replace(/,/g, '')) % 10).toBe(0);
    });

    test('the full table starts folded and remembers its own fold, not the dictionary one', () => {
        const section = mount(5, { mode: 'box' });
        const toggle = section.element.querySelector('.bt-toggle');
        expect(toggle.textContent).toBe('▸ Full table');
        expect(section.element.querySelector('.bt-body').style.display).toBe('none');
        // Folded, the summary is still drawn
        expect(best(section)).toContain('Best: transmute');
        toggle.click();
        expect(section.element.querySelector('.bt-body').style.display).toBe('');
        expect(game.saved).toEqual([['toolasha_local_transmuteBoxTableOpen', true]]);
        // A dictionary section opened afterwards keeps its own default (open)
        const dict = mount(5);
        expect(dict.element.querySelector('.bt-toggle').textContent).toBe('▾ Get it by transmuting');
    });

    test('an amount of 0 or none asks for one', () => {
        const section = mount(0, { mode: 'box' });
        expect(needSummary(section)).toBe('Enter how many you want.');
        section.update(null);
        expect(needSummary(section)).toBe('Enter how many you want.');
        expect(best(section)).toContain('Best: transmute');
    });

    test('no priced input: nothing is ranked, the count still shows, the cost is named as unknown', () => {
        game.buy = { [GOLEM]: 400 };
        const section = mount(10, { mode: 'box' });
        expect(best(section)).toContain(
            'Best: no input has a price, so none can be ranked. Enter one under Full table.'
        );
        expect(best(section)).toMatch(/Shown: transmute (Abyssal|Twilight) Essence/);
        expect(needSummary(section)).toMatch(
            /^Need about [\d,]+ (Abyssal|Twilight) Essence · cost unknown \(no price for /
        );
    });

    test('everything unpriced (inputs, other outputs, the target): the same, never a zero cost', () => {
        game.buy = {};
        game.sell = {};
        const section = mount(10, { mode: 'box' });
        expect(best(section)).toContain('no input has a price');
        expect(needSummary(section)).toContain('cost unknown');
        expect(needSummary(section)).not.toMatch(/~0 coins/);
    });

    test('an unpriced catalyst is never the Best pick: its spend is unknown, not free', () => {
        // Prime's higher rate would win if its unknown spend were read as nothing
        game.terms = termsFor({ primeIncomplete: true });
        const section = mount(25, { mode: 'box' });
        expect(best(section)).not.toContain('Prime catalyst');
        expect(best(section)).toMatch(/^Best: transmute Abyssal Essence \+ (No catalyst|Type-specific catalyst)/);
        // With its price known, Prime is a candidate like the others
        game.terms = termsFor();
        const priced = mount(25, { mode: 'box' });
        expect(best(priced)).toContain('+ Prime catalyst');
    });

    test('an input picked in the table reads Chosen, not Best', () => {
        const section = unfold(mount(10, { mode: 'box' }));
        section.element.querySelector(`.bt-row[data-hrid="${TWILIGHT}"]`).click();
        expect(best(section)).toMatch(/^Chosen: transmute Twilight Essence/);
        expect(needSummary(section)).toMatch(/^Need about [\d,]+ Twilight Essence/);
    });

    test('the untradable target (no price) does not touch the summary; the verdict asks for its price', () => {
        delete game.buy[GOLEM];
        const section = mount(10, { mode: 'box' });
        expect(needSummary(section)).toMatch(/~[\d.,]+K? coins/);
        // Asked once, in the summary; the unfolded table does not repeat it
        expect(section.element.querySelector('.bt-box-verdict').textContent).toContain(
            'Enter a price for Golem Essence to compare with buying.'
        );
        expect(unfold(section).element.querySelector('.bt-verdict').textContent).not.toContain('Enter a price');
    });
});

describe('the box coin line and verdict', () => {
    const coinsOf = (section) => needSummary(section).match(/~([\d.,]+K?) coins/)?.[1] ?? null;
    const boxVerdict = (section) => section.element.querySelector('.bt-box-verdict').textContent.trim();

    test('the coins are for the count shown: 1 and 2 wanted need the same ten-item action, so the same coins', () => {
        game.terms = termsFor({ rate: 0.7 });
        const one = mount(1, { mode: 'box' });
        const two = mount(2, { mode: 'box' });
        const count = (section) => needSummary(section).match(/Need about ([\d,]+)/)[1];
        expect(count(one)).toBe(count(two));
        expect(coinsOf(one)).not.toBeNull();
        expect(coinsOf(one)).toBe(coinsOf(two));
    });

    test('an estimated target price never marks the coins estimated; an estimated input does', () => {
        game.estimated = new Set([GOLEM]);
        const section = mount(10, { mode: 'box' });
        expect(needSummary(section)).toMatch(/coins/);
        expect(needSummary(section)).not.toContain('(estimated)');
        game.estimated = new Set([GOLEM, ABYSSAL, TWILIGHT]);
        section.refreshDefaults();
        expect(needSummary(section)).toContain('(estimated)');
    });

    test('the box shows the dictionary verdict under the need line, and none without an amount', () => {
        const section = mount(25, { mode: 'box' });
        expect(boxVerdict(section)).toMatch(/^(Counting time: )?(Transmuting .+ saves|Buying is cheaper by)/);
        expect(boxVerdict(section)).toMatch(
            /Worth transmuting while .+ costs under|Not worth transmuting .+ at any price/
        );
        // The same words the dictionary's verdict block has
        const dict = mount(25);
        const headline = dict.element.querySelector('.bt-verdict div').textContent;
        expect(boxVerdict(section)).toContain(headline);
        section.update(null);
        expect(boxVerdict(section)).toBe('');
    });

    test('the box verdict asks for the target price when it has none', () => {
        delete game.buy[GOLEM];
        const section = mount(10, { mode: 'box' });
        expect(boxVerdict(section)).toBe('Enter a price for Golem Essence to compare with buying.');
    });
});

describe('many inputs', () => {
    test('past eight inputs the table shows the cheapest eight and the shown one, with Show all', () => {
        const map = game.data.itemDetailMap;
        const many = 12;
        for (let i = 0; i < many; i++) {
            const hrid = `/items/gear_${String(i).padStart(2, '0')}`;
            map[hrid] = {
                name: `Gear ${i}`,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [
                        { itemHrid: hrid, dropRate: 0.9, minCount: 1, maxCount: 1 },
                        { itemHrid: '/items/stone', dropRate: 0.1, minCount: 1, maxCount: 1 },
                    ],
                },
            };
            game.buy[hrid] = 1000 + i * 100;
        }
        map['/items/stone'] = { name: 'Stone' };
        game.terms = termsFor();
        const section = unfold(mount(1, { target: '/items/stone', mode: 'box' }));
        const rows = [...section.element.querySelectorAll('.bt-row')];
        expect(rows).toHaveLength(many);
        const visible = () => rows.filter((r) => r.style.display !== 'none').map((r) => r.dataset.hrid);
        expect(visible()).toHaveLength(TABLE_ROWS);
        // The cheapest eight
        expect(visible().sort()).toEqual(
            Array.from({ length: TABLE_ROWS }, (_, i) => `/items/gear_${String(i).padStart(2, '0')}`)
        );
        const showAll = section.element.querySelector('.bt-show-all');
        expect(showAll.textContent).toBe('Show all 12 inputs');
        showAll.click();
        expect(visible()).toHaveLength(many);
        expect(showAll.textContent).toBe('Show the cheapest 8');
        showAll.click();
        // A picked input outside the cheapest eight stays shown
        section.element.querySelector('.bt-source').value = '/items/gear_11';
        section.element.querySelector('.bt-source').dispatchEvent(new Event('change'));
        expect(visible()).toHaveLength(TABLE_ROWS + 1);
        expect(visible()).toContain('/items/gear_11');
    });
});

/** Nine books that each drop all ten at 10%, success 0.5: the game's Impale group */
const IMPALE_GROUP = [
    'impale',
    'cleave',
    'sweep',
    'aqua_arrow',
    'flame_arrow',
    'rain_of_arrows',
    'ice_spear',
    'toxic_pollen',
    'flame_blast',
    'heal',
];
const impaleMap = () => {
    const map = {};
    for (const name of IMPALE_GROUP) {
        map[`/items/${name}`] = {
            name,
            abilityBookDetail: { experienceGain: 50 },
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteSuccessRate: 0.5,
                transmuteDropTable: IMPALE_GROUP.map((n) => ({
                    itemHrid: `/items/${n}`,
                    dropRate: 0.1,
                    minCount: 1,
                    maxCount: 1,
                })),
            },
        };
    }
    return map;
};

describe('redraws reuse what has not changed', () => {
    beforeEach(() => {
        game.data = { itemDetailMap: impaleMap() };
        game.buy = Object.fromEntries(IMPALE_GROUP.map((n, i) => [`/items/${n}`, 1000 + i * 37]));
        game.sell = Object.fromEntries(IMPALE_GROUP.map((n, i) => [`/items/${n}`, 900 + i * 31]));
    });

    test('an amount change reads no price again and simulates once per amount', () => {
        const calls = [];
        const real = rangeSimulator.run;
        rangeSimulator.run = (input) => {
            calls.push(input.books);
            return real(input);
        };
        try {
            const section = mount(100, { target: '/items/impale', all: null });
            const asks = game.priceAsks.length;
            section.update(100);
            section.update(100);
            expect(calls).toEqual([100]);
            section.update(101);
            section.update(100);
            expect(calls).toEqual([100, 101]);
            expect(game.priceAsks.length).toBe(asks);
            // A reprice reads the prices again
            section.refreshDefaults();
            expect(game.priceAsks.length).toBeGreaterThan(asks);
        } finally {
            rangeSimulator.run = real;
        }
    });

    test('a folded box restyles no drop-choice button on an amount change; the unfold draws them', () => {
        const section = mount(100, { target: '/items/impale', mode: 'box', all: null });
        const real = Element.prototype.setAttribute;
        let writes = 0;
        Element.prototype.setAttribute = function (name, value) {
            if (name === 'aria-pressed' && this.classList?.contains('bt-mode')) writes++;
            return real.call(this, name, value);
        };
        try {
            section.update(120);
            expect(writes).toBe(0);
            unfold(section);
            expect(writes).toBeGreaterThan(0);
        } finally {
            Element.prototype.setAttribute = real;
        }
        expect(section.element.querySelectorAll('.bt-mode[aria-pressed="true"]').length).toBeGreaterThan(0);
    });

    test('Impale want 100 in the box: an amount change and the unfold read no price again; a folded box builds no table', () => {
        const section = mount(100, { target: '/items/impale', mode: 'box', all: null });
        // Folded, the hundred-row table is not built at all
        expect(section.element.querySelectorAll('.bt-price').length).toBe(0);
        const asks = game.priceAsks.length;
        section.update(120);
        unfold(section);
        expect(section.element.querySelectorAll('.bt-price').length).toBeGreaterThan(0);
        // Each price field shows the market's price once built
        expect(section.element.querySelector('.bt-price[data-hrid="/items/heal"][data-role="buy"]').value).toBe(
            String(game.buy['/items/heal'])
        );
        section.update(130);
        expect(game.priceAsks.length).toBe(asks);
        expect(section.element.querySelector('.bt-plan').textContent).toContain('Per impale');
    });

    test('a folded dictionary that missed a price move draws the new price when unfolded', () => {
        const section = mount(10, { target: '/items/impale', all: null });
        const toggle = section.element.querySelector('.bt-toggle');
        toggle.click();
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        game.buy['/items/heal'] = 777;
        // The price subscription reaches a folded section too
        section.refreshDefaults();
        toggle.click();
        expect(section.element.querySelector(`.bt-price[data-hrid="/items/heal"][data-role="buy"]`).value).toBe('777');
    });

    test('typing never re-reads the attempt terms, however late; a level or drink change re-reads them a moment after', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));
            const section = mount(10, { target: '/items/impale', mode: 'box' });
            const before = best(section);
            let reads = 0;
            const terms = termsFor({ rate: 0.5 });
            game.terms = (hrid, setup) => {
                reads++;
                return terms(hrid, setup);
            };
            // An hour later, a typed amount reuses what was read
            vi.setSystemTime(new Date('2026-12-16T13:00:00Z'));
            section.update(50);
            expect(reads).toBe(0);
            expect(best(section)).toBe(before);
            // A skill level or drink message: read again after the pause, not in the message's own handler
            game.listeners.skills_updated.forEach((handler) => handler());
            game.listeners.consumables_updated.forEach((handler) => handler());
            expect(reads).toBe(0);
            vi.advanceTimersByTime(1000);
            expect(reads).toBeGreaterThan(0);
            expect(best(section)).not.toBe(before);
        } finally {
            vi.useRealTimers();
        }
    });
});
