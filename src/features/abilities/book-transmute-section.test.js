/**
 * @vitest-environment happy-dom
 *
 * The "Get it by transmuting" section of the ability book calculator, with the game's real Frenzy tables:
 * Elusiveness, Provoke, Frenzy, Spike Shell and Vampirism each drop the five books at 20%, success 0.5.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    data: {},
    buy: {},
    sell: {},
    terms: null,
    metrics: null,
    priceCallback: null,
    termsCalls: [],
    goldRate: 0,
    buyEst: new Set(),
    sellEst: new Set(),
    stored: {},
    saved: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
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
        calculateTransmuteAttemptTerms: (hrid, setup) => {
            game.termsCalls.push([hrid, setup]);
            return typeof game.terms === 'function' ? game.terms(hrid, setup) : game.terms;
        },
        calculateTransmuteMetrics: () => game.metrics,
    }),
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid) => ({
        price: game.sell[hrid] ?? null,
        source: 'book',
        estimated: game.sellEst.has(hrid),
    }),
    onProfitPriceInputsChange: (cb) => {
        game.priceCallback = cb;
    },
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteGoldRate: () => game.goldRate,
}));
vi.mock('../../utils/profit-helpers.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveItemPrice: (hrid) => ({
        price: game.buy[hrid] ?? null,
        custom: false,
        missing: !(hrid in game.buy),
        estimated: game.buyEst.has(hrid),
    }),
    calculatePriceAfterTax: (price) => price * 0.98,
}));

const { createTransmuteSection, disposeTransmuteSections, loadOpenPref, rangeSimulator } =
    await import('./book-transmute-section.js');

// The ranges asserted here are seeded: a busy machine must not cut them short
const simulate = rangeSimulator.run;
rangeSimulator.run = (input) => simulate({ ...input, timeLimitMs: Infinity });
const { default: config } = await import('../../core/config.js');
const GOLD_KEY = 'actionPanel_craftingPlanGoldPerHour';

const drop = (name) => ({ itemHrid: `/items/${name}`, dropRate: 0.2, minCount: 1, maxCount: 1 });
const table = () => ['provoke', 'elusiveness', 'frenzy', 'spike_shell', 'vampirism'].map(drop);
const book = (name) => ({
    name,
    sellPrice: 5000,
    // As the game's books carry it: the section words its lines for a book by this
    abilityBookDetail: { abilityHrid: `/abilities/${name.toLowerCase().replace(' ', '_')}`, experienceGain: 50 },
    alchemyDetail: { transmuteSuccessRate: 0.5, bulkMultiplier: 1, transmuteDropTable: table() },
});

const FRENZY = '/items/frenzy';
const ELUSIVENESS = '/items/elusiveness';

beforeEach(async () => {
    game.stored = {};
    game.saved = [];
    disposeTransmuteSections();
    await loadOpenPref();
    game.data = {
        itemDetailMap: {
            '/items/provoke': book('Provoke'),
            '/items/elusiveness': book('Elusiveness'),
            '/items/frenzy': book('Frenzy'),
            '/items/spike_shell': book('Spike Shell'),
            '/items/vampirism': book('Vampirism'),
            '/items/poke': { name: 'Poke' },
        },
    };
    game.buy = {
        [ELUSIVENESS]: 100,
        [FRENZY]: 1000,
        '/items/provoke': 100,
        '/items/spike_shell': 100,
        '/items/vampirism': 100,
    };
    game.sell = { [ELUSIVENESS]: 100, '/items/provoke': 100, '/items/spike_shell': 100, '/items/vampirism': 100 };
    game.goldRate = 0;
    game.buyEst = new Set();
    game.sellEst = new Set();
    game.terms = {
        successRate: 0.5,
        actionsPerHour: 3600,
        coinCost: 50,
        catalystCostPerAttempt: 0,
        teaCostPerAttempt: 0,
        bulkMultiplier: 1,
    };
    game.metrics = null;
    game.termsCalls.length = 0;
    document.body.innerHTML = '';
});

const mount = (books = 10, { all = 'sell', target = FRENZY } = {}) => {
    const section = createTransmuteSection({ targetHrid: target });
    if (section) {
        document.body.appendChild(section.element);
        section.update(books);
        if (all) pressAll(section, all);
    }
    return section;
};
const pressAll = (section, choice) =>
    section.element.querySelector(`.bt-allrows-choice[data-choice="${choice}"]`).click();
const pressMode = (section, hrid, mode) =>
    section.element.querySelector(`.bt-mode[data-hrid="${hrid}"][data-mode="${mode}"]`).click();
const pressed = (section, hrid, mode) =>
    section.element.querySelector(`.bt-mode[data-hrid="${hrid}"][data-mode="${mode}"]`).getAttribute('aria-pressed') ===
    'true';
const text = (section) => section.element.textContent;
const verdictText = (section) => section.element.querySelector('.bt-verdict').textContent;
const priceInput = (section, hrid, role) =>
    section.element.querySelector(`.bt-price[data-hrid="${hrid}"][data-role="${role}"]`);
const type = (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
};
const rowText = (section, hrid) => section.element.querySelector(`.bt-row[data-hrid="${hrid}"]`).textContent;
/** The net cost per book of the starred (shown) source, as its table cell reads */
const chosenNet = (section) => {
    const row = [...section.element.querySelectorAll('.bt-row')].find((r) => r.textContent.includes('\u2605'));
    return row.children[4].textContent.match(/^-?[\d.,]+K?/)[0];
};
const chosenName = (section) => {
    const select = section.element.querySelector('.bt-source');
    return select.options[select.selectedIndex].textContent;
};

describe('which books get the section', () => {
    test('a book with no transmute source has no section', () => {
        expect(createTransmuteSection({ targetHrid: '/items/poke' })).toBeNull();
    });

    test('Frenzy offers its four sources, in a picker and a table', () => {
        const section = mount();
        const options = [...section.element.querySelectorAll('.bt-source option')].map((o) => o.textContent);
        expect(options.sort()).toEqual(['Elusiveness', 'Provoke', 'Spike Shell', 'Vampirism']);
        expect(section.element.querySelectorAll('.bt-row')).toHaveLength(4);
    });

    test('a single source needs no picker', () => {
        for (const hrid of ['/items/provoke', '/items/spike_shell', '/items/vampirism']) {
            game.data.itemDetailMap[hrid].alchemyDetail.transmuteDropTable = [];
        }
        const section = mount();
        expect(section.element.querySelector('.bt-source')).toBeNull();
        expect(text(section)).toContain('Elusiveness');
    });
});

describe('the figures', () => {
    test('all-sell: 9 source items per book at 50%, and the total for the books needed', () => {
        const section = mount(10);
        expect(text(section)).toContain('Elusiveness success rate: 50.0%');
        expect(text(section)).toContain('9.0 Elusiveness');
        expect(text(section)).toContain('about 90 Elusiveness');
        expect(text(section)).toContain('10th to 90th percentile');
    });

    test('all-retransmute: every other book is a source again, 6 inputs per book (1/6)', () => {
        const section = mount(10, { all: 'retransmute' });
        expect(text(section)).toContain('6.0 Elusiveness');
        expect(text(section)).toContain('about 60 Elusiveness');
        expect(text(section)).toContain('also transmuting');
        // Nothing is left to sell, so no other books are listed
        expect(text(section)).not.toContain('Other books you also get');
    });

    test("the success rate is the alchemy calculator's, so 70% gives (1 - 0.14) / 0.14 = 6.1", () => {
        game.terms = { ...game.terms, successRate: 0.7 };
        const section = mount(10);
        expect(text(section)).toContain('Elusiveness success rate: 70.0%');
        expect(text(section)).toContain('6.1 Elusiveness');
        expect(game.termsCalls[0][1].useLiveSetup).toBe(true);
    });

    test('lists the other books you also get', () => {
        const section = mount(10);
        expect(text(section)).toContain('Provoke 10');
        expect(text(section)).toContain('Spike Shell 10');
        expect(text(section)).toContain('Vampirism 10');
    });

    test('a chosen catalyst is passed to the alchemy calculator', () => {
        const section = mount(10);
        const select = section.element.querySelector('.bt-catalyst');
        select.value = 'prime';
        select.dispatchEvent(new Event('change'));
        // Best already asked for it; the forced choice reuses those terms rather than asking again
        expect(game.termsCalls.some(([, setup]) => setup.catalystChoice === 'prime')).toBe(true);
    });

    test('without terms, the live rate and a coin fee still show, and the missing extras are said', () => {
        game.terms = null;
        game.metrics = { successRate: 0.55, actionsPerHour: 100 };
        const section = mount(10);
        expect(text(section)).toContain('Elusiveness success rate: 55.0%');
        expect(text(section)).toContain('Catalyst and tea spend of Elusiveness not counted');
    });

    test('books needed changes redraw the totals; none shows no verdict', () => {
        const section = mount(10);
        section.update(20);
        expect(text(section)).toContain('about 180 Elusiveness');
        section.update(null);
        expect(verdictText(section)).toBe('');
        section.update(0);
        expect(text(section)).toContain('No books needed');
    });
});

describe('the Keep / Sell / Retransmute choice of each other drop', () => {
    test('Best sells a drop that sells above its worth as another input, and retransmutes one that sells below', () => {
        // One more input is worth (1000 - 500 fees) / 6 = 83 a copy when all four sources are transmuted again
        game.sell['/items/provoke'] = 5000;
        game.sell['/items/spike_shell'] = 50;
        // A drop is transmuted again only with a gold rate, which a retransmute figure needs (the Lookup's rule)
        game.goldRate = 1;
        const section = mount(10, { all: 'best' });
        expect(pressed(section, '/items/provoke', 'sell')).toBe(true);
        expect(pressed(section, '/items/spike_shell', 'retransmute')).toBe(true);
        // 100 sells for 98 after tax: above 83, so sold
        expect(pressed(section, '/items/vampirism', 'sell')).toBe(true);
    });

    test('a drop that is unpriced and can be transmuted starts as Retransmute; one nothing can transmute starts as Sell', () => {
        delete game.sell['/items/vampirism'];
        game.goldRate = 1;
        const section = mount(10, { all: 'best' });
        expect(pressed(section, '/items/vampirism', 'retransmute')).toBe(true);
    });

    test('a drop of another table that is not a source offers no Retransmute', () => {
        game.data.itemDetailMap['/items/provoke'].alchemyDetail.transmuteDropTable.push(drop('poke'));
        const section = mount(10, { all: 'best' });
        expect(section.element.querySelector('.bt-mode[data-hrid="/items/poke"][data-mode="retransmute"]')).toBeNull();
        expect(pressed(section, '/items/poke', 'sell')).toBe(true);
    });

    test('a row press overrides All rows, and an All rows press starts every row over', () => {
        const section = mount(10, { all: 'sell' });
        pressMode(section, '/items/provoke', 'retransmute');
        expect(pressed(section, '/items/provoke', 'retransmute')).toBe(true);
        expect(pressed(section, '/items/spike_shell', 'sell')).toBe(true);
        pressAll(section, 'sell');
        expect(pressed(section, '/items/provoke', 'sell')).toBe(true);
    });

    test('retransmuting one drop raises the yield of the chosen source (between 6 and 9 inputs)', () => {
        const section = mount(10, { all: 'sell' });
        // Elusiveness is the chosen source; feeding Provoke back in gives f = 0.1 / (1 - 0.2) ... = 0.1 + 0.2 * f
        pressMode(section, '/items/provoke', 'retransmute');
        // R = {elusiveness, provoke}: f = 0.1 / (1 - 0.2) = 0.125, 8 per book
        expect(text(section)).toContain('8.0 Elusiveness');
    });

    test("Keep shows the count, marks it kept and counts it at its buy price (the Lookup's Keep)", () => {
        const section = mount(10, { all: 'keep' });
        expect(text(section)).toContain('Provoke 10 (kept)');
        // 9 * 100 + 10 * 50 = 1,400 a book, less the kept drops at their 100 buy price; the book costs 1,000
        expect(verdictText(section)).toContain('Buying is cheaper by 100 per book');
        expect(chosenNet(section)).toBe('1.1K');
    });

    test('a kept drop needs no price; a sold one without a price blocks the verdict', () => {
        delete game.sell['/items/provoke'];
        const section = mount(10, { all: 'sell' });
        // Provoke's own chain does not sell Provoke, so it is the priced default; pick one that does
        pressRow(section, ELUSIVENESS);
        expect(verdictText(section)).toContain('Enter a price for Provoke');
        pressMode(section, '/items/provoke', 'keep');
        expect(verdictText(section)).toMatch(/saves|cheaper/);
    });

    test('Reset puts the choices back to Best; nothing is stored', () => {
        const section = mount(10, { all: 'sell' });
        pressMode(section, '/items/provoke', 'keep');
        section.element.querySelector('.bt-reset').click();
        expect(
            section.element.querySelector('.bt-allrows-choice[data-choice="best"]').getAttribute('aria-pressed')
        ).toBe('true');
        expect(pressed(section, '/items/provoke', 'keep')).toBe(false);
    });
});

describe('the verdict', () => {
    test('transmuting wins: 9 * 100 + 10 * 50 coins - 3 resold at 98 = 1106 per book', () => {
        game.buy[FRENZY] = 2000;
        const section = mount(10);
        // 900 + 500 - 294 = 1106 per book; saves 894 per book, 8,940 in all
        expect(verdictText(section)).toContain('Transmuting Elusiveness saves 894 per book');
        expect(verdictText(section)).toContain('8.9K total');
        expect(chosenNet(section)).toBe('1.1K');
    });

    test('buying wins', () => {
        game.buy[FRENZY] = 500;
        const section = mount(10);
        expect(verdictText(section)).toContain('Buying is cheaper by 606 per book');
    });

    test('names the break-even price of the chosen source', () => {
        game.buy[FRENZY] = 2000;
        const section = mount(10);
        // (2000 + 294 - 500) / 9 = 199.3
        expect(verdictText(section)).toContain('while Elusiveness costs under 199');
    });

    test("typing a price recomputes at once, and reset restores the market's", () => {
        game.buy[FRENZY] = 2000;
        const section = mount(10);
        type(priceInput(section, ELUSIVENESS, 'buy'), '300');
        expect(chosenName(section)).not.toBe('');
        pressRow(section, ELUSIVENESS);
        expect(verdictText(section)).toContain('Buying is cheaper');
        section.element.querySelector('.bt-reset').click();
        expect(priceInput(section, ELUSIVENESS, 'buy').value).toBe('100');
    });

    test('an unpriced input shows which one is missing instead of a verdict', () => {
        delete game.sell['/items/provoke'];
        const section = mount(10);
        pressRow(section, ELUSIVENESS);
        expect(verdictText(section)).toContain('Enter a price for Provoke');
        expect(verdictText(section)).not.toContain('saves');
        expect(verdictText(section)).not.toContain('cheaper');
        expect(priceInput(section, '/items/provoke', 'sell').value).toBe('');
        // Typing it (0 is a price) completes the verdict
        type(priceInput(section, '/items/provoke', 'sell'), '0');
        expect(verdictText(section)).toMatch(/saves|cheaper/);
    });

    test('an unpriced book to buy is named', () => {
        delete game.buy[FRENZY];
        const section = mount(10);
        expect(verdictText(section)).toContain('Frenzy');
    });

    test('a market price move refreshes the fields nobody typed in, not the typed ones', () => {
        game.buy[FRENZY] = 2000;
        const section = mount(10);
        type(priceInput(section, ELUSIVENESS, 'buy'), '120');
        game.buy[ELUSIVENESS] = 150;
        game.buy[FRENZY] = 3000;
        game.priceCallback();
        expect(priceInput(section, ELUSIVENESS, 'buy').value).toBe('120');
        expect(priceInput(section, FRENZY, 'buy').value).toBe('3000');
    });

    test('a detached section is dropped when prices move', () => {
        const section = mount(10);
        section.element.remove();
        const before = section.element.innerHTML;
        game.buy[FRENZY] = 1;
        game.priceCallback();
        expect(section.element.innerHTML).toBe(before);
    });
});

const pressRow = (section, hrid) => section.element.querySelector(`.bt-row[data-hrid="${hrid}"]`).click();

describe('the sources, cheapest first by net cost', () => {
    test('the default is the source with the lowest net cost per book, and it is marked', () => {
        game.buy[ELUSIVENESS] = 100;
        game.buy['/items/provoke'] = 100;
        game.buy['/items/spike_shell'] = 400;
        game.buy['/items/vampirism'] = 400;
        const section = mount(10);
        // All sources sell the other books at 98: the cheaper two tie, the first (Elusiveness) leads
        expect(chosenName(section)).toBe('Elusiveness');
        expect(rowText(section, ELUSIVENESS)).toContain('\u2713');
        expect(rowText(section, '/items/spike_shell')).not.toContain('\u2713');
    });

    test('a cheaper raw price can lose on net: the source whose other drops resell for more wins', () => {
        game.buy[ELUSIVENESS] = 95;
        game.buy['/items/provoke'] = 100;
        game.buy['/items/spike_shell'] = 100;
        game.buy['/items/vampirism'] = 100;
        // Provoke sells for nothing, and it is one of Elusiveness's other drops but not one of Provoke's own
        game.sell = {
            '/items/provoke': 0,
            [ELUSIVENESS]: 200,
            '/items/spike_shell': 200,
            '/items/vampirism': 200,
        };
        const section = mount(10);
        // Elusiveness: 855 + 500 - 392 = 963; Provoke: 900 + 500 - 588 = 812
        expect(chosenName(section)).toBe('Provoke');
        expect(rowText(section, '/items/provoke')).toContain('812');
        expect(rowText(section, ELUSIVENESS)).toContain('963');
        expect(rowText(section, '/items/provoke')).toContain('\u2713');
    });

    test('an unpriced source is listed as unpriced and never the default', () => {
        delete game.buy[ELUSIVENESS];
        game.buy['/items/provoke'] = 5000;
        const section = mount(10);
        expect(rowText(section, ELUSIVENESS)).toContain('unpriced');
        expect(rowText(section, ELUSIVENESS)).not.toContain('\u2713');
        expect(chosenName(section)).not.toBe('Elusiveness');
    });

    test('a pick (row click or picker) is kept while prices move, until Reset', () => {
        const section = mount(10);
        expect(chosenName(section)).toBe('Elusiveness');
        pressRow(section, '/items/vampirism');
        expect(chosenName(section)).toBe('Vampirism');
        // Another source becomes far cheaper; the pick stays
        game.buy['/items/provoke'] = 1;
        game.priceCallback();
        type(priceInput(section, FRENZY, 'buy'), '1500');
        expect(chosenName(section)).toBe('Vampirism');
        const select = section.element.querySelector('.bt-source');
        select.value = '/items/spike_shell';
        select.dispatchEvent(new Event('change'));
        expect(chosenName(section)).toBe('Spike Shell');
        section.element.querySelector('.bt-reset').click();
        expect(chosenName(section)).toBe('Provoke');
    });

    test('the verdict and break-even name the chosen source and use its own price', () => {
        game.buy[FRENZY] = 2000;
        game.buy['/items/vampirism'] = 150;
        const section = mount(10);
        pressRow(section, '/items/vampirism');
        // 9 * 150 + 500 - 294 = 1556 per book
        expect(verdictText(section)).toContain('Transmuting Vampirism saves 444 per book');
        expect(verdictText(section)).toContain('while Vampirism costs under');
    });
});

describe('a source whose table does not hold itself', () => {
    test('no returned copies: a book costs 1 / a source items and the line does not mention re-transmuting', () => {
        game.data.itemDetailMap['/items/provoke'].alchemyDetail.transmuteDropTable = [drop('frenzy'), drop('poke')];
        for (const hrid of [ELUSIVENESS, '/items/spike_shell', '/items/vampirism']) {
            game.data.itemDetailMap[hrid].alchemyDetail.transmuteDropTable = [];
        }
        game.sell['/items/poke'] = 10;
        const section = mount(10);
        expect(text(section)).toContain('10.0 Provoke');
        expect(text(section)).not.toContain('returned copies');
    });
});

describe('time at your gold rate', () => {
    // One attempt a second (3,600 an hour); 360,000 gold/hr is 100 gold an attempt, 10 attempts a book
    test('the time line and both verdicts: coins alone saves, counting time buys', () => {
        game.buy[FRENZY] = 2000;
        game.goldRate = 360000;
        const section = mount(10);
        // 100 attempts at a second each
        expect(text(section)).toContain('Time: ~1m 40s for 10 books, worth ~10.0K at your gold rate');
        const verdict = verdictText(section);
        // 1,106 + 1,000 time = 2,106 against 2,000
        expect(verdict).toContain('Counting time: Buying is cheaper by 106 per book');
        expect(verdict).toContain('(on coins alone: transmuting saves 894 per book)');
    });

    test('the break-even source price moves down with the time counted', () => {
        game.buy[FRENZY] = 2000;
        const without = mount(10);
        expect(verdictText(without)).toContain('costs under 199');
        document.body.innerHTML = '';
        game.goldRate = 360000;
        const counted = mount(10);
        // (2000 + 294 - 500 - 1000) / 9 = 88.2
        expect(verdictText(counted)).toContain('costs under 88');
    });

    test('with no gold rate it says so and falls back to coins alone', () => {
        game.buy[FRENZY] = 2000;
        const section = mount(10);
        expect(text(section)).toContain('No gold rate set: time not counted');
        expect(verdictText(section)).not.toContain('Counting time');
        expect(verdictText(section)).toContain('Transmuting Elusiveness saves 894 per book');
    });

    test('a source with no action speed does not count its time as free', () => {
        game.goldRate = 360000;
        game.terms = { ...game.terms, actionsPerHour: 0 };
        const section = mount(10);
        expect(text(section)).toContain('Time not counted: no action speed');
        expect(verdictText(section)).not.toContain('Counting time');
    });

    test('ranking counts time: a cheaper source that needs many more attempts loses once time is counted', () => {
        game.terms = (hrid) => ({
            successRate: hrid === '/items/provoke' ? 0.4 : 0.5,
            actionsPerHour: 3600,
            coinCost: 50,
            catalystCostPerAttempt: 0,
            teaCostPerAttempt: 0,
            bulkMultiplier: 1,
        });
        game.buy['/items/provoke'] = 60;
        const coinsOnly = mount(10);
        expect(chosenName(coinsOnly)).toBe('Provoke');
        document.body.innerHTML = '';
        game.goldRate = 360000;
        const counted = mount(10);
        expect(chosenName(counted)).toBe('Elusiveness');
    });
});

describe('the gold rate setting', () => {
    beforeEach(() => {
        config.settingsMap[GOLD_KEY] = { id: GOLD_KEY, type: 'number', value: 0 };
        vi.spyOn(config, 'saveSettings').mockImplementation(() => {});
    });

    test('changing it through config redraws an open section with the time line', () => {
        const section = mount(10);
        expect(text(section)).toContain('No gold rate set');
        game.goldRate = 360000;
        config.setSettingValue(GOLD_KEY, 360000);
        expect(text(section)).toContain('Time: ~1m 40s for 10 books');
        expect(text(section)).not.toContain('No gold rate set');
    });

    test('a disposed section is not redrawn', () => {
        const section = mount(10);
        disposeTransmuteSections();
        game.goldRate = 360000;
        config.setSettingValue(GOLD_KEY, 360000);
        expect(text(section)).toContain('No gold rate set');
    });

    test('a section whose modal closed stops listening on the next change', () => {
        const section = mount(10);
        section.element.remove();
        game.goldRate = 360000;
        config.setSettingValue(GOLD_KEY, 360000);
        expect(text(section)).toContain('No gold rate set');
        game.goldRate = 0;
        config.setSettingValue(GOLD_KEY, 0);
        expect(config.settingChangeCallbacks[GOLD_KEY]).toHaveLength(0);
    });
});

describe('Best minimizes the net cost per book (Codex review)', () => {
    const perBook = chosenNet;

    test('with a dear book and a good resale, Best sells: 812 a book, not the 1.1K of retransmuting everything', () => {
        game.buy[FRENZY] = 5000;
        game.buy[ELUSIVENESS] = 100;
        for (const hrid of ['/items/provoke', '/items/spike_shell', '/items/vampirism', ELUSIVENESS]) {
            game.sell[hrid] = 200;
        }
        const sell = mount(10, { all: 'sell' });
        const sold = perBook(sell);
        document.body.innerHTML = '';
        const again = mount(10, { all: 'retransmute' });
        const retransmuted = perBook(again);
        document.body.innerHTML = '';
        const best = mount(10, { all: 'best' });
        expect(sold).toBe('812');
        expect(retransmuted).toBe('1.1K');
        expect(perBook(best)).toBe(sold);
        expect(pressed(best, '/items/provoke', 'sell')).toBe(true);
    });

    test('a drop with no sell price is retransmuted by Best, never sold at nothing', () => {
        delete game.sell['/items/vampirism'];
        game.goldRate = 1;
        const section = mount(10, { all: 'best' });
        expect(pressed(section, '/items/vampirism', 'retransmute')).toBe(true);
    });
});

describe('a book whose catalyst and tea spend has no figure (Codex review)', () => {
    test('a transmuted-again drop without terms is named, not silently left out of the verdict and the table', () => {
        game.buy[FRENZY] = 2000;
        game.terms = (hrid) =>
            hrid === '/items/provoke'
                ? null
                : { successRate: 0.5, actionsPerHour: 3600, coinCost: 50, bulkMultiplier: 1 };
        game.metrics = { successRate: 0.5, actionsPerHour: 3600 };
        const section = mount(10, { all: 'retransmute' });
        pressRow(section, ELUSIVENESS);
        expect(text(section)).toContain('Catalyst and tea spend of Provoke');
        expect(verdictText(section)).toContain('Not complete: catalyst and tea spend of Provoke');
        expect(rowText(section, ELUSIVENESS)).toContain('catalyst/tea not counted');
        expect(rowText(section, '/items/spike_shell')).toContain('catalyst/tea not counted');
    });
});

describe('estimated prices (Codex review)', () => {
    test('a source priced by an estimate never beats a quoted one as the cheapest, and its cell says so', () => {
        game.buy[ELUSIVENESS] = 1;
        game.buyEst.add(ELUSIVENESS);
        game.buy['/items/provoke'] = 100;
        const section = mount(10);
        expect(chosenName(section)).not.toBe('Elusiveness');
        expect(rowText(section, ELUSIVENESS)).toContain('(estimated)');
        expect(rowText(section, ELUSIVENESS)).not.toContain('\u2713');
        // A click still picks it
        pressRow(section, ELUSIVENESS);
        expect(chosenName(section)).toBe('Elusiveness');
        expect(verdictText(section)).toContain('Estimated: Elusiveness price');
    });

    test('when every source is estimated one still leads', () => {
        for (const hrid of ['/items/elusiveness', '/items/provoke', '/items/spike_shell', '/items/vampirism']) {
            game.buyEst.add(hrid);
        }
        const section = mount(10);
        expect(section.element.querySelectorAll('.bt-row')[0].parentElement.textContent).toContain('\u2713');
    });

    test('an estimated resale marks the verdict, and a typed price clears the mark', () => {
        game.buy[FRENZY] = 2000;
        game.sellEst.add('/items/provoke');
        const section = mount(10);
        pressRow(section, ELUSIVENESS);
        expect(verdictText(section)).toContain('Estimated: Provoke price');
        type(priceInput(section, '/items/provoke', 'sell'), '100');
        expect(verdictText(section)).not.toContain('Estimated');
    });

    test('an estimated book to buy marks the verdict too', () => {
        game.buyEst.add(FRENZY);
        const section = mount(10);
        expect(verdictText(section)).toContain('Estimated: Frenzy price');
    });
});

describe('Best catalyst', () => {
    // At 100 a source, 50 coins a try, all drops sold: no catalyst 1400 a book, type-specific 1316, prime 1685
    const rates = { none: 0.5, typeSpecific: 0.6, prime: 0.7 };
    const spend = { none: 0, typeSpecific: 20, prime: 100 };
    const termsFor = (choice, over = {}) => ({
        successRate: rates[choice] ?? 0.5,
        actionsPerHour: 3600,
        coinCost: 50,
        catalystCostPerAttempt: spend[choice] ?? 0,
        teaCostPerAttempt: 0,
        bulkMultiplier: 1,
        ...over,
    });
    const note = (section) => section.element.querySelector('.bt-best-note').textContent;
    const pickCatalyst = (section, value) => {
        const select = section.element.querySelector('.bt-catalyst');
        select.value = value;
        select.dispatchEvent(new Event('change'));
    };

    test('Best is the default and takes the lowest net cost per book', () => {
        game.terms = (hrid, setup) => termsFor(setup.catalystChoice);
        const section = mount(10);
        expect(section.element.querySelector('.bt-catalyst').value).toBe('best');
        expect(note(section)).toBe('Best: Type-specific catalyst (60.0%)');
        expect(text(section)).toContain('Elusiveness success rate: 60.0%');
        // The same figure as forcing it
        const best = rowText(section, ELUSIVENESS);
        pickCatalyst(section, 'typeSpecific');
        expect(rowText(section, ELUSIVENESS)).toBe(best);
        expect(note(section)).toBe('');
    });

    test('an unpriced catalyst never wins, even where it would be cheapest', () => {
        game.terms = (hrid, setup) => (setup.catalystChoice === 'typeSpecific' ? null : termsFor(setup.catalystChoice));
        game.metrics = { successRate: 0.6, actionsPerHour: 3600 };
        const section = mount(10);
        expect(note(section)).toBe('Best: No catalyst (50.0%)');
        expect(verdictText(section)).not.toContain('Not complete');
    });

    test('a catalyst whose tea spend is partial (an unpriced drink) never wins and is marked incomplete', () => {
        game.terms = (hrid, setup) =>
            termsFor(setup.catalystChoice, { spendIncomplete: setup.catalystChoice === 'typeSpecific' });
        const section = mount(10);
        expect(note(section)).toBe('Best: No catalyst (50.0%)');
        pickCatalyst(section, 'typeSpecific');
        expect(verdictText(section)).toContain('Not complete: catalyst and tea spend of Elusiveness');
    });

    test('with nothing comparable it falls back to the alchemy panel catalyst and says so', () => {
        game.terms = (hrid, setup) => (setup.catalystChoice === null ? termsFor(null) : null);
        game.metrics = { successRate: 0.5, actionsPerHour: 3600 };
        const section = mount(10);
        expect(note(section)).toContain("using the alchemy panel's catalyst");
        expect(text(section)).toContain('Elusiveness success rate: 50.0%');
    });

    test('counting time can flip the pick to the faster, dearer catalyst', () => {
        game.terms = (hrid, setup) => termsFor(setup.catalystChoice);
        const section = mount(10);
        expect(note(section)).toContain('Type-specific');
        // 3.6M a hour at 3600 attempts an hour: 1000 coins an attempt, so fewer attempts win
        game.goldRate = 3_600_000;
        config.setSettingValue?.(GOLD_KEY, 3_600_000);
        section.update(10);
        expect(note(section)).toBe('Best: Prime catalyst (70.0%)');
    });

    test('each source is ranked at its own best catalyst', () => {
        game.terms = (hrid, setup) =>
            termsFor(
                setup.catalystChoice,
                hrid === '/items/provoke' ? { catalystCostPerAttempt: setup.catalystChoice === 'prime' ? 0 : 500 } : {}
            );
        const section = mount(10);
        expect(rowText(section, '/items/provoke')).toContain('\u2713');
        expect(rowText(section, ELUSIVENESS)).not.toContain('\u2713');
        expect(chosenName(section)).toBe('Provoke');
        expect(note(section)).toBe('Best: Prime catalyst (70.0%)');
        // Clicking the other row shows that source's own best
        section.element.querySelector(`.bt-row[data-hrid="${ELUSIVENESS}"]`).click();
        expect(note(section)).toBe('Best: Type-specific catalyst (60.0%)');
    });

    test('a price edit re-evaluates Best', () => {
        game.terms = (hrid, setup) => termsFor(setup.catalystChoice, { coinCost: 50 });
        const section = mount(10);
        expect(note(section)).toContain('Type-specific');
        // Cheap type-specific spend becomes dear: the catalyst fee in the terms moves with market prices
        spend.typeSpecific = 400;
        try {
            game.priceCallback();
            expect(note(section)).toContain('No catalyst');
        } finally {
            spend.typeSpecific = 20;
        }
    });
});

describe('the one-table layout', () => {
    test('the separate price list is gone; each source row holds its buy and sell inputs and the 3-way choice', () => {
        const section = mount(10);
        expect(section.element.querySelector('.bt-prices')).toBeNull();
        const rows = [...section.element.querySelectorAll('.bt-row')];
        expect(rows).toHaveLength(4);
        for (const row of rows) {
            const hrid = row.dataset.hrid;
            expect(row.querySelector(`.bt-price[data-role="buy"][data-hrid="${hrid}"]`)).not.toBeNull();
            expect(row.querySelector(`.bt-price[data-role="sell"][data-hrid="${hrid}"]`)).not.toBeNull();
            expect([...row.querySelectorAll('.bt-mode')].map((b) => b.dataset.mode)).toEqual([
                'keep',
                'sell',
                'retransmute',
            ]);
        }
        // Every price field lives in the table
        expect(section.element.querySelectorAll('.bt-price')).toHaveLength(
            section.element.querySelectorAll('.bt-table .bt-price').length
        );
    });

    test('the target book gets a last row with its buy input and no choice', () => {
        const section = mount(10);
        const target = section.element.querySelector('.bt-targetrow');
        expect(target.textContent).toContain('(target)');
        expect(target.querySelector(`.bt-price[data-role="buy"][data-hrid="${FRENZY}"]`)).not.toBeNull();
        expect(target.querySelector('.bt-mode')).toBeNull();
        expect(section.element.querySelector('.bt-table tbody').lastElementChild).toBe(target);
    });

    test('a drop that is not a source still gets a row with its sell input and choice', () => {
        game.data.itemDetailMap['/items/poke'] = { name: 'Poke' };
        game.data.itemDetailMap['/items/provoke'].alchemyDetail.transmuteDropTable.push({
            itemHrid: '/items/poke',
            dropRate: 0.1,
            minCount: 1,
            maxCount: 1,
        });
        const section = mount(10);
        const side = section.element.querySelector('.bt-siderow');
        expect(side.textContent).toContain('Poke');
        expect(side.querySelector('.bt-price[data-role="sell"]')).not.toBeNull();
        expect(side.querySelector('.bt-mode[data-mode="keep"]')).not.toBeNull();
        expect(side.querySelector('.bt-mode[data-mode="retransmute"]')).toBeNull();
    });

    test('the verdict comes first and the details are folded', () => {
        const section = mount(1);
        const body = section.element.querySelector('.bt-body');
        expect(body.firstElementChild.className).toBe('bt-verdict');
        expect(section.element.querySelector('details.bt-details').open).toBe(false);
        expect(text(section)).toContain('For 1 book:');
        expect(text(section)).not.toContain('For 1 books');
    });

    test('the row click still chooses a source', () => {
        const section = mount(10);
        section.element.querySelector(`.bt-row[data-hrid="${ELUSIVENESS}"] td`).click();
        expect(chosenName(section)).toBe('Elusiveness');
        // A press inside a row does not choose it
        section.element.querySelector(`.bt-row[data-hrid="/items/provoke"] .bt-mode[data-mode="keep"]`).click();
        expect(chosenName(section)).toBe('Elusiveness');
    });
});

describe('folding the section', () => {
    const toggle = (section) => section.element.querySelector('.bt-toggle');
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    test('toggling hides the body and saves the choice', async () => {
        const section = mount(10);
        expect(toggle(section).textContent).toContain('▾');
        toggle(section).click();
        await flush();
        expect(section.element.querySelector('.bt-body').style.display).toBe('none');
        expect(section.element.querySelector('.bt-pickers').style.display).toBe('none');
        expect(toggle(section).textContent).toContain('▸');
        expect(game.saved).toEqual([['toolasha_local_transmuteSectionOpen', false]]);
        toggle(section).click();
        await flush();
        expect(section.element.querySelector('.bt-body').style.display).toBe('');
        expect(game.saved.at(-1)).toEqual(['toolasha_local_transmuteSectionOpen', true]);
    });

    test('the choice carries to the next section, and a folded section does no computation', async () => {
        const first = mount(10);
        toggle(first).click();
        await flush();
        game.termsCalls.length = 0;
        const second = mount(10);
        second.update(20);
        second.refreshDefaults();
        game.priceCallback?.();
        expect(second.element.querySelector('.bt-body').style.display).toBe('none');
        expect(game.termsCalls).toHaveLength(0);
        expect(second.element.querySelector('.bt-verdict').textContent).toBe('');
    });

    test('a saved fold is read on the first section of a session, and unfolding draws it', async () => {
        game.stored['toolasha_local_transmuteSectionOpen'] = false;
        disposeTransmuteSections();
        game.termsCalls.length = 0;
        const section = mount(10);
        await flush();
        expect(section.element.querySelector('.bt-body').style.display).toBe('none');
        expect(game.termsCalls).toHaveLength(0);
        toggle(section).click();
        expect(section.element.querySelector('.bt-body').style.display).toBe('');
        expect(game.termsCalls.length).toBeGreaterThan(0);
        expect(verdictText(section)).toContain('per book');
        expect(priceInput(section, ELUSIVENESS, 'buy').value).toBe('100');
    });
});

describe('the cost column', () => {
    const chosenCell = (section) =>
        [...section.element.querySelectorAll('.bt-row')].find((r) => r.textContent.includes('\u2605')).children[4];

    test('a positive cost reads plain', () => {
        const section = mount(10);
        expect(chosenNet(section).startsWith('-')).toBe(false);
        expect(chosenCell(section).querySelector('span')).toBeNull();
    });

    test('a negative cost is a gain, drawn in the profit color', () => {
        // Sources almost free, every other book sells high: each book made comes with more than it costs
        for (const hrid of Object.keys(game.sell)) {
            game.buy[hrid] = 1;
            game.sell[hrid] = 100000;
        }
        const section = mount(10);
        expect(chosenNet(section).startsWith('-')).toBe(true);
        const span = chosenCell(section).querySelector('span');
        expect(span).not.toBeNull();
        expect(span.style.color).not.toBe('');
        expect(span.title).toContain('ahead');
    });
});

describe('fitting a narrow dictionary (315px)', () => {
    test('five columns, no count column, and the fixed widths stay well under 315px', () => {
        const section = mount(10);
        const heads = [...section.element.querySelectorAll('.bt-table th')].map((th) => th.textContent);
        expect(heads).toEqual(['Book', 'Buy', 'Sell', 'Drop', 'Cost per Frenzy']);
        const row = section.element.querySelector('.bt-row');
        expect(row.children).toHaveLength(5);
        const inputs = [...row.querySelectorAll('.bt-price')];
        const fixed = inputs.reduce((sum, i) => sum + parseInt(i.style.width, 10), 0);
        expect(inputs.map((i) => i.style.width)).toEqual(['7ch', '7ch']);
        // Two inputs, three short segment buttons: leaves the rest for the name and the net
        expect(fixed).toBeLessThan(120);
        expect(section.element.querySelector('.bt-table table').style.width).toBe('100%');
    });

    test('price inputs are text with a numeric keypad, hold five digits, and the tags are compact', () => {
        const section = mount(10);
        const input = priceInput(section, ELUSIVENESS, 'buy');
        expect(input.type).toBe('text');
        expect(input.inputMode).toBe('numeric');
        type(input, '36320');
        expect(priceInput(section, ELUSIVENESS, 'buy').value).toBe('36320');
        expect(rowText(section, ELUSIVENESS)).not.toContain('cheapest');
        const head = [...section.element.querySelectorAll('.bt-table th')].at(-1);
        expect(head.title).toBe('What one Frenzy costs you this way; a negative cost (green) is a gain');
        const mark = section.element.querySelector('.bt-row strong');
        expect(mark.title).toBe('Cheapest source');
    });

    test('the drop choice is K | S | R with full-word tooltips and an accent when selected', () => {
        const section = mount(10, { all: 'sell' });
        const buttons = [...section.element.querySelectorAll(`.bt-mode[data-hrid="/items/provoke"]`)];
        expect(buttons.map((b) => b.textContent)).toEqual(['K', 'S', 'R']);
        expect(buttons.map((b) => b.title)).toEqual(['Keep (counted at its buy price)', 'Sell', 'Retransmute']);
        const sell = buttons[1];
        expect(sell.getAttribute('aria-pressed')).toBe('true');
        expect(sell.style.borderColor).not.toBe(buttons[0].style.borderColor);
        expect(sell.style.background).toContain('74, 222, 128');
        expect(buttons[0].style.background).not.toContain('74, 222, 128');
    });

    test('the All rows bar keeps its full words', () => {
        const section = mount(10);
        const labels = [...section.element.querySelectorAll('.bt-allrows-choice')].map((b) => b.textContent);
        expect(labels).toEqual(['Best', 'Sell', 'Retransmute', 'Keep']);
    });

    test('an open Details stays open through a redraw', () => {
        const section = mount(10);
        const details = section.element.querySelector('details.bt-details');
        details.open = true;
        details.dispatchEvent(new Event('toggle'));
        config.setSettingValue?.(GOLD_KEY, 1);
        section.update(11);
        game.priceCallback?.();
        expect(section.element.querySelector('details.bt-details').open).toBe(true);
    });

    test('As set in alchemy panel says which catalyst the panel has', () => {
        game.data.itemDetailMap['/items/prime_catalyst'] = { name: 'Prime Catalyst' };
        game.terms = { ...game.terms, successRate: 0.625, catalystHrid: '/items/prime_catalyst' };
        const section = mount(10);
        const select = section.element.querySelector('.bt-catalyst');
        select.value = '';
        select.dispatchEvent(new Event('change'));
        expect(section.element.querySelector('.bt-best-note').textContent).toBe('As set: Prime Catalyst (62.5%)');
        game.terms = { ...game.terms, catalystHrid: null };
        section.update(11);
        expect(section.element.querySelector('.bt-best-note').textContent).toBe('As set: No catalyst (62.5%)');
    });
});

describe('the need line', () => {
    const need = (section) => section.element.querySelector('.bt-need')?.textContent ?? null;

    test('shows the count, range and fees above the table with Details closed', () => {
        const section = mount(507);
        expect(section.element.querySelector('details.bt-details').open).toBe(false);
        expect(need(section)).toMatch(
            /^Need about 4,563 Elusiveness for 507 books \(likely [\d,]+ to [\d,]+\) · [\d.]+K? in fees · ~[\d.]+K coins$/
        );
        const body = section.element.querySelector('.bt-body');
        expect([...body.children].map((c) => c.className)[0]).toBe('bt-verdict');
        expect(section.element.querySelector('.bt-verdict .bt-need')).not.toBeNull();
    });

    test('is singular for one book, and absent when the source is unpriced or no books are needed', () => {
        expect(need(mount(1))).toContain('for 1 book (');
        const unpriced = mount(10);
        type(priceInput(unpriced, ELUSIVENESS, 'buy'), '');
        game.buy = {};
        unpriced.refreshDefaults();
        expect(need(unpriced)).toBeNull();
        expect(need(mount(null))).toBeNull();
    });

    test('follows the source and the catalyst', () => {
        game.terms = (hrid, setup) => ({
            successRate: setup.catalystChoice === 'prime' ? 0.7 : 0.5,
            actionsPerHour: 3600,
            coinCost: 50,
            catalystCostPerAttempt: 0,
            teaCostPerAttempt: 0,
            bulkMultiplier: 1,
        });
        const section = mount(10);
        expect(need(section)).toContain('about 62 ');
        const select = section.element.querySelector('.bt-catalyst');
        select.value = 'none';
        select.dispatchEvent(new Event('change'));
        expect(need(section)).toContain('about 90 ');
        select.value = 'prime';
        select.dispatchEvent(new Event('change'));
        expect(need(section)).toContain('about 62 ');
        section.element.querySelector('.bt-row[data-hrid="/items/provoke"] td').click();
        expect(need(section)).toContain('Provoke');
    });
});

describe('the box works its sources out a catalyst a task', () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const mountBox = () => {
        const section = createTransmuteSection({ targetHrid: FRENZY, mode: 'box' });
        document.body.appendChild(section.element);
        return section;
    };
    const summary = (section) => section.element.querySelector('.bt-box-verdict').textContent;
    // As the Lookup does, the box's fold state is read before it is built
    beforeEach(async () => {
        await loadOpenPref('box');
    });

    test('building it draws nothing: its owner pushes the amount, then it draws in a task of its own', async () => {
        const section = mountBox();
        await tick();
        expect(summary(section)).toBe('');
        section.update(10, { defer: true });
        expect(summary(section)).toBe('');
        await tick();
        expect(summary(section)).not.toBe('');
        section.dispose();
    });

    test('prepare yields after each catalyst Best tries, and nothing once they are in', async () => {
        const section = mountBox();
        const yields = [];
        await section.prepare(async () => {
            yields.push(game.termsCalls.length);
        });
        // none, type-specific, prime and the alchemy panel's own: one task each
        expect(yields).toHaveLength(4);
        // The attempt terms are read first (in slices of their own when slow), then one catalyst a task
        expect(new Set(yields).size).toBe(1);
        expect(yields[0]).toBeGreaterThan(0);
        const again = [];
        await section.prepare(async () => again.push(1));
        expect(again).toHaveLength(0);
        // The figures read what prepare worked out
        const calls = game.termsCalls.length;
        section.update(10, { defer: true });
        expect(section.figures().size).toBeGreaterThan(0);
        expect(game.termsCalls.length).toBe(calls);
        section.dispose();
    });

    test('a cold prepare also hands the page back while it reads prices and attempt terms', async () => {
        const section = mountBox();
        // Every clock read is 5 ms later: each slow read of a cold start fills a slice
        let now = 1_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 5));
        const yields = [];
        try {
            await section.prepare(async () => {
                yields.push(game.termsCalls.length);
            });
        } finally {
            clock.mockRestore();
        }
        // More than the one yield per catalyst a warm prepare makes, and some before any attempt terms are asked
        expect(yields.length).toBeGreaterThan(4);
        expect(yields[0]).toBe(0);
        const again = [];
        await section.prepare(async () => again.push(1));
        expect(again).toHaveLength(0);
        section.dispose();
    });

    test('a press in the box works the sources out in slices before drawing', async () => {
        const section = mountBox();
        section.update(10, { defer: true });
        await tick();
        pressAll(section, 'keep');
        const keep = section.element.querySelector('.bt-allrows-choice[data-choice="keep"]');
        // Not drawn in the press's own task
        expect(keep.getAttribute('aria-pressed')).not.toBe('true');
        for (let i = 0; i < 6; i++) await tick();
        expect(keep.getAttribute('aria-pressed')).toBe('true');
        section.dispose();
    });
});

describe("Best's catalyst is chosen for the whole order (Codex review)", () => {
    const STONE = '/items/stone';
    const JUNK = '/items/junk';
    beforeEach(() => {
        game.data.itemDetailMap[STONE] = {
            name: 'Stone',
            alchemyDetail: {
                transmuteSuccessRate: 0.7,
                bulkMultiplier: 1,
                transmuteDropTable: [
                    { itemHrid: FRENZY, dropRate: 0.36, minCount: 1, maxCount: 1 },
                    { itemHrid: JUNK, dropRate: 0.64, minCount: 1, maxCount: 1 },
                ],
            },
        };
        game.data.itemDetailMap[JUNK] = { name: 'Junk' };
        game.buy[STONE] = 100;
        game.sell[JUNK] = 0;
        game.sell[FRENZY] = 0;
        // No catalyst: 70%, 100 coins. Prime: 90%, 100 coins and 10 of catalyst. Type-specific never wins
        game.terms = (hrid, setup) => {
            const base = { actionsPerHour: 3600, coinCost: 100, teaCostPerAttempt: 0, bulkMultiplier: 1 };
            if (setup.catalystChoice === 'prime') {
                return { ...base, successRate: 0.9, catalystCostPerAttempt: 10, catalystHrid: '/items/prime_catalyst' };
            }
            if (setup.catalystChoice === 'typeSpecific') {
                return { ...base, successRate: 0.7, catalystCostPerAttempt: 50, catalystHrid: '/items/type_catalyst' };
            }
            return { ...base, successRate: 0.7, catalystCostPerAttempt: 0, catalystHrid: null };
        };
    });

    test('one wanted: both take 4 whole stones, so no catalyst (800) beats prime (840) though prime wins per book', () => {
        const section = mount(1, { all: null });
        const figures = section.figures();
        expect(figures.get(STONE).count).toBe(4);
        expect(figures.get(STONE).catalystHrid).toBeNull();
        // Many wanted: the per-book rate decides, and prime wins
        section.update(1000);
        expect(section.figures().get(STONE).catalystHrid).toBe('/items/prime_catalyst');
        section.dispose();
    });
    test('the pick follows held copies: inputs bought want prime, inputs held want no catalyst (#1457)', () => {
        // No coin fee and a 10-coin prime: buying every stone (100) prime makes a Frenzy for ~340 against ~397; holding
        // them (worth 9.8 after tax) no catalyst makes one for ~39 against ~61
        const terms = game.terms;
        game.terms = (hrid, setup) => ({
            ...terms(hrid, setup),
            coinCost: 0,
            ...(setup.catalystChoice === 'prime' ? { catalystCostPerAttempt: 10 } : {}),
        });
        game.sell[STONE] = 10;
        let held = 0;
        const section = createTransmuteSection({ targetHrid: FRENZY, heldOf: (hrid) => (hrid === STONE ? held : 0) });
        document.body.appendChild(section.element);
        section.update(25);
        expect(section.figures().get(STONE).catalystHrid).toBe('/items/prime_catalyst');
        // The bag changes and the Lookup redraws for the same amount: nothing else it keys on moved
        held = 10_000;
        section.update(25);
        expect(section.figures().get(STONE).catalystHrid).toBeNull();
        held = 0;
        section.update(25);
        expect(section.figures().get(STONE).catalystHrid).toBe('/items/prime_catalyst');
        section.dispose();
    });
});

describe('the threshold with copies held (Codex review)', () => {
    const mountHeld = (held, books = 1) => {
        const section = createTransmuteSection({
            targetHrid: FRENZY,
            heldOf: (hrid) => (hrid === ELUSIVENESS ? held : 0),
        });
        document.body.appendChild(section.element);
        section.update(books);
        section.choose(ELUSIVENESS);
        return section;
    };
    const threshold = (section) => {
        const match = /under ([\d.,]+K?)\./.exec(verdictText(section));
        return match ? Number(match[1].replace(/,/g, '').replace('K', '')) * (match[1].endsWith('K') ? 1000 : 1) : null;
    };

    test.each([
        ["under the held copies' value, where a held copy counts at the buy price too", 1000],
        ['above it, where the held copies stand in at their value', 20_000],
    ])('the price to stay under is for the copies still bought (%s): at it the order breaks even', (_, frenzy) => {
        // Elusiveness sells for 100 (98 after tax) and costs far more, so each held copy is worth the gap
        game.buy[ELUSIVENESS] = 400;
        game.buy[FRENZY] = frenzy;
        const section = mountHeld(5);
        const fig = section.figures().get(ELUSIVENESS);
        expect(fig.heldUsed).toBe(5);
        expect(fig.count).toBeGreaterThan(5);
        const under = threshold(section);
        expect(under).not.toBeNull();
        // Bought at the threshold (shown cut down to its last digit: to the hundred above 1K), the order saves nothing
        // more than that cut, on each input still bought
        type(priceInput(section, ELUSIVENESS, 'buy'), String(under));
        const atIt = section.figures().get(ELUSIVENESS);
        expect(atIt.saving).toBeGreaterThanOrEqual(0);
        expect(atIt.saving).toBeLessThanOrEqual((fig.count - 5) * (under >= 1000 ? 100 : 1));
        section.dispose();
    });

    test('every input held: nothing to buy and no price to stay under', () => {
        game.buy[ELUSIVENESS] = 400;
        const section = mountHeld(10_000);
        expect(verdictText(section)).toContain('you hold cover the order: nothing to buy');
        expect(verdictText(section)).not.toMatch(/Worth transmuting while/);
        section.dispose();
    });
});

describe('time for an order of whole actions', () => {
    test('Details times the inputs the order takes, not the mean one', () => {
        // 10 Provoke a book on average, 100 to an action: one book takes one whole 100-second action
        const provoke = game.data.itemDetailMap['/items/provoke'].alchemyDetail;
        provoke.transmuteDropTable = [drop('frenzy'), drop('poke')];
        provoke.bulkMultiplier = 100;
        for (const hrid of [ELUSIVENESS, '/items/spike_shell', '/items/vampirism']) {
            game.data.itemDetailMap[hrid].alchemyDetail.transmuteDropTable = [];
        }
        game.sell['/items/poke'] = 10;
        game.terms = { ...game.terms, actionsPerHour: 36, bulkMultiplier: 100 };
        game.goldRate = 360000;

        const section = mount(1);

        expect(text(section)).toContain('Time: ~1m 40s for 1 book, worth ~10.0K at your gold rate');
    });
});

describe('under Iron Cow Mode', () => {
    test('the price column and the verdict speak of value, not buying', () => {
        const real = config.getSetting.bind(config);
        const spy = vi.spyOn(config, 'getSetting').mockImplementation((key, fallback) => {
            return key === 'ironCow_enabled' ? true : real(key, fallback);
        });
        // A book cheaper than any transmute, so the verdict is the one that used to say "buying"
        game.buy[FRENZY] = 1;
        const section = mount(10);
        const heads = [...section.element.querySelectorAll('.bt-table th')].map((th) => th.textContent);
        expect(heads).toContain('Value');
        expect(heads).not.toContain('Buy');
        expect(section.element.textContent).toContain('value is higher');
        expect(section.element.textContent).not.toMatch(/market value is higher|[Bb]uying|Buy column/);
        spy.mockRestore();
    });
});
