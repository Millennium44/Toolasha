/**
 * The Alchemy Lookup's Retransmute choice, through the real retransmute model (`retransmuteBookValue`): what each
 * output is worth under Keep / Sell / Retransmute / Ignore, what an output with no choice yet starts on, and
 * which gold rate the figures are charged at. Only the market (a price table) and the calculator's per-attempt
 * terms are stubbed; every expected figure is worked out by hand.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const engine = vi.hoisted(() => ({
    items: {},
    /** hrid -> bid before tax; absent = no order */
    bids: {},
    /** hrid -> per-attempt terms the calculator would give */
    terms: {},
    settingGold: 10_000,
    termsCalls: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => engine.settingGold, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => null,
        getItemDetails: (hrid) => engine.items[hrid] ?? null,
        getCurrentCharacterId: () => null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 100 }],
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { lastFetchTimestamp: 1 } }));
vi.mock('./alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    alchemyProfitCalculator: () => ({
        calculateTransmuteAttemptTerms: (hrid) => {
            engine.termsCalls += 1;
            return engine.terms[hrid] ?? null;
        },
    }),
}));
vi.mock('../../utils/decompose-chain-value.js', () => ({ pricingSignature: () => 'sig' }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid) => ({
        price: engine.bids[hrid] ?? null,
        source: engine.bids[hrid] == null ? null : 'book',
        estimated: false,
    }),
    withProfitPricingMode: (_mode, fn) => fn(),
}));
// A flat 10% tax keeps the arithmetic readable
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * 0.9,
    calculateActionsPerHour: () => 0,
    calculateTeaCostsPerHour: () => ({ totalCostPerHour: 0 }),
}));

const { computeGetIt, computeUseIt } = await import('./alchemy-lookup.js');
const { clearRetransmuteCaches, warmBookTerms } = await import('../../utils/retransmute-value.js');

const SRC = '/items/source_book';
const TARGET = '/items/target_item';
const BOOK = '/items/cheap_book';
const PLAIN = '/items/plain_output';
const PAYOUT = '/items/payout';
const MYSTERY = '/items/no_order';
const TWIN_A = '/items/twin_a';
const TWIN_B = '/items/twin_b';

const row = (itemHrid, dropRate, count = 1) => ({ itemHrid, dropRate, minCount: count, maxCount: count });
const table = (rows, success = 0.5) => ({ alchemyDetail: { transmuteSuccessRate: success, transmuteDropTable: rows } });
/** 1000 attempts an hour, success 0.5: an attempt's time costs goldRate / 1000 */
const attempt = () => ({
    successRate: 0.5,
    actionsPerHour: 1000,
    catalystCostPerAttempt: 0,
    coinCost: 0,
    bulkMultiplier: 1,
});
/** A calculator result: 100 actions an hour, success 1, nothing but the input to pay */
const run = (itemHrid) => ({
    itemHrid,
    actionsPerHour: 100,
    successRate: 1,
    requirementCosts: [{ itemHrid, count: 1 }],
    catalystCostPerHour: 0,
    totalTeaCostPerHour: 0,
    dropRevenues: [],
    winningCatalystHrid: null,
});

beforeEach(() => {
    clearRetransmuteCaches();
    engine.termsCalls = 0;
    engine.settingGold = 10_000;
    // The source drops the cheap book, a plain item (no transmute table), the target and itself
    engine.items = {
        [SRC]: table([row(BOOK, 0.5), row(PLAIN, 0.2), row(TARGET, 0.2), row(SRC, 0.1)]),
        [BOOK]: table([row(PAYOUT, 1)]),
        [PLAIN]: {},
        [TARGET]: {},
        [PAYOUT]: {},
    };
    // Book: sells for 980 x 0.9 = 882. Retransmuted it earns 0.5 x 1 x (2000 x 0.9) - time = 900 - 10 at 10k/hr
    // (890, beats selling) and 900 - 30 at 30k/hr (870, loses to selling)
    engine.bids = { [BOOK]: 980, [PLAIN]: 1000, [PAYOUT]: 2000, [TARGET]: 5000, [SRC]: 300 };
    engine.terms = { [BOOK]: attempt() };
});

const use = (modeOf, goldPerHour = 10_000, itemHrid = SRC, extra = {}) =>
    computeUseIt(itemHrid, {
        getItemDetails: (hrid) => engine.items[hrid] ?? null,
        askOf: (hrid) => (engine.bids[hrid] == null ? null : engine.bids[hrid] * 1.1),
        sellOf: (hrid) => (engine.bids[hrid] == null ? null : engine.bids[hrid] * 0.9),
        candidatesOf: (_type, hrid) => [run(hrid)],
        modeOf,
        actions: ['transmute'],
        goldPerHour,
        ...extra,
    });
const lineOf = (useIt, hrid) => useIt.actions[0].choices.lines.find((line) => line.itemHrid === hrid);

describe('what an output starts on and how it is valued', () => {
    test('auto: a book worth more transmuted again than sold starts on Retransmute, and says so', () => {
        // The source costs 1,650, so the action itself earns 36 a time: 3,600 an hour, less than the gold rate
        engine.bids[SRC] = 1500;
        const book = lineOf(
            use(() => 'auto'),
            BOOK
        );
        // 0.5 per action at 890 each, flagged retransmuted and offered
        expect(book.retransmuted).toBe(true);
        expect(book.retransmutable).toBe(true);
        expect(book.unit).toBeCloseTo(890, 6);
        expect(book.value).toBeCloseTo(0.5 * 890, 6);
        expect(book.partial).toBe(false);
    });

    test('auto: where the action itself pays more an hour than its books going round again, they are sold', () => {
        // 1,224 an action, 122,400 an hour. Retransmuting adds 8 a book at 10,000 gold an hour, but takes 0.05 hours
        const useIt = use(() => 'auto');
        const book = lineOf(useIt, BOOK);
        expect(book.retransmuted).toBeUndefined();
        expect(book.retransmutable).toBe(true);
        expect(book.unit).toBeCloseTo(882, 6);
        expect(useIt.actions[0].choices.netPerHour).toBeCloseTo(122_400, 4);
        // Forced, it still goes round, and the hour shows what that costs
        const forced = use(() => 'retransmute').actions[0].choices;
        expect(forced.netPerAction).toBeCloseTo(1228, 6);
        expect(forced.netPerHour).toBeCloseTo((122_800 + 10_000 * 0.05) / 1.05, 4);
        expect(forced.netPerHour).toBeLessThan(122_400);
    });

    test('per hour is per hour of the clock: the extra attempts of the whole chain are in it', () => {
        engine.bids[SRC] = 1500;
        const mine = use(() => 'auto').actions[0].choices;
        // 40 an action after the time charge; 50 books an hour, an attempt of 0.001 hours each
        expect(mine.netPerAction).toBeCloseTo(40, 6);
        expect(mine.netPerHour).toBeCloseTo((4000 + 10_000 * 0.05) / 1.05, 5);
        // The book's own copy comes back a quarter of the time and goes round again: 1 / (1 - 0.25) attempts a book
        clearRetransmuteCaches();
        engine.items[BOOK] = table([row(PAYOUT, 1), row(BOOK, 0.5)]);
        const round = use(() => 'retransmute').actions[0].choices;
        const extra = 0.05 / 0.75;
        expect(round.netPerHour).toBeCloseTo((round.netPerAction * 100 + 10_000 * extra) / (1 + extra), 5);
    });

    test("auto at the Lookup's own gold rate, not the setting's: 30k/hr makes selling the better default", () => {
        // The setting says 10,000 throughout; the Lookup's override is what the figures are charged at
        const book = lineOf(
            use(() => 'auto', 30_000),
            BOOK
        );
        expect(book.retransmuted).toBeUndefined();
        expect(book.retransmutable).toBe(true);
        expect(book.unit).toBeCloseTo(882, 6);
    });

    test('a forced Retransmute where it loses is valued below selling, never at the sell value', () => {
        const book = lineOf(
            use(() => 'retransmute', 30_000),
            BOOK
        );
        expect(book.retransmuted).toBe(true);
        expect(book.unit).toBeCloseTo(870, 6);
        expect(book.unit).toBeLessThan(882);
    });

    // A row on Keep or Ignore never solves on its own: it reads what the lookup's sliced warm-up worked out
    // The lookup's own warm-up (what `lookup()` runs before the sums), not a direct solve
    const warm = async (hrid = BOOK, goldRate = 10_000) => {
        await warmBookTerms([hrid], run(SRC), { goldRate, yieldFn: async () => {} });
    };

    test('a row on Sell or Keep never solves on its own: it offers Retransmute once the warm-up has run', async () => {
        const sellRow = () =>
            lineOf(
                use(() => 'sell'),
                BOOK
            );
        const keepRow = () =>
            lineOf(
                use((hrid) => (hrid === BOOK ? 'keep' : 'auto')),
                BOOK
            );
        expect(sellRow().retransmutable).toBeUndefined();
        expect(engine.termsCalls).toBe(0);
        await warm();
        // Rows explicitly on Sell and on Keep both offer it, and the read asks the calculator for nothing new
        const asked = engine.termsCalls;
        expect(sellRow().retransmutable).toBe(true);
        expect(keepRow().retransmutable).toBe(true);
        expect(engine.termsCalls).toBe(asked);
    });

    test('a saved Keep still wins by default, and Retransmute is still on offer', async () => {
        await warm();
        const book = lineOf(
            use((hrid) => (hrid === BOOK ? 'keep' : 'auto')),
            BOOK
        );
        expect(book.kept).toBe(true);
        expect(book.retransmuted).toBeUndefined();
        expect(book.retransmutable).toBe(true);
        expect(book.unit).toBeCloseTo(980 * 1.1, 6);
    });

    test('Ignore is never a default and stays 0 with Retransmute still offered', async () => {
        await warm();
        const book = lineOf(
            use((hrid) => (hrid === BOOK ? 'ignore' : 'auto')),
            BOOK
        );
        expect(book.ignored).toBe(true);
        expect(book.value).toBe(0);
        expect(book.retransmutable).toBe(true);
    });

    test('an output with no transmute table has no Retransmute, whatever the mode', () => {
        for (const mode of ['auto', 'retransmute']) {
            const plain = lineOf(
                use(() => mode),
                PLAIN
            );
            expect(plain.retransmutable).toBeUndefined();
            expect(plain.retransmuted).toBeUndefined();
            expect(plain.unit).toBeCloseTo(900, 6);
        }
    });

    test('the self-return row stays returned at its input price, with no Retransmute', () => {
        const self = lineOf(
            use(() => 'retransmute'),
            SRC
        );
        expect(self.role).toBe('self');
        expect(self.retransmutable).toBeUndefined();
        expect(self.unit).toBeCloseTo(300 * 1.1, 6);
    });

    test('at a gold rate of 0 there is no Retransmute, and a forced one is valued as a sale', () => {
        for (const mode of ['auto', 'retransmute']) {
            const book = lineOf(
                use(() => mode, 0),
                BOOK
            );
            expect(book.retransmutable).toBeUndefined();
            expect(book.retransmuted).toBeUndefined();
            expect(book.unit).toBeCloseTo(882, 6);
        }
    });

    test('a book with no real sell order cannot be retransmuted, and stays no price', () => {
        delete engine.bids[BOOK];
        const book = lineOf(
            use(() => 'retransmute'),
            BOOK
        );
        expect(book.retransmutable).toBeUndefined();
        expect(book.value).toBeNull();
    });

    test('a book whose chain has an unpriced book is a lower bound: marked partial all the way to the figure', () => {
        engine.items[BOOK] = table([row(PAYOUT, 0.5), row(MYSTERY, 0.5)]);
        engine.items[MYSTERY] = table([row(PAYOUT, 1)]);
        // MYSTERY has no order: left out, so T = 0.5 x (0.5 x 1800) - 10 = 440 (a lower bound), against selling at 882
        const figure = use((hrid) => (hrid === BOOK ? 'retransmute' : 'auto'));
        const book = lineOf(figure, BOOK);
        expect(book.retransmuted).toBe(true);
        expect(book.unit).toBeCloseTo(440, 6);
        expect(book.partial).toBe(true);
        expect(figure.actions[0].choices.partlyUnpriced).toBe(true);
        // And it is no reason to start on Retransmute: auto compares the lower bound with selling
        expect(
            lineOf(
                use(() => 'auto'),
                BOOK
            ).retransmuted
        ).toBeUndefined();
    });

    test('a cycle (A drops B, B drops A) is valued through the whole loop', () => {
        engine.items[SRC] = table([row(TWIN_A, 1)]);
        engine.items[TWIN_A] = table([row(TWIN_B, 0.5)]);
        engine.items[TWIN_B] = table([row(TWIN_A, 1)]);
        engine.bids[TWIN_A] = 1111.1111111111112; // sells for 1000
        engine.bids[TWIN_B] = 111.11111111111111; // sells for 100
        engine.terms = { [TWIN_A]: attempt(), [TWIN_B]: attempt() };
        // T_B = 0.5 x V_A - 10 = 490 beats 100; T_A = 0.25 x 490 - 10 = 112.5 loses to 1000: forced, A is worth 112.5
        expect(
            lineOf(
                use(() => 'retransmute'),
                TWIN_A
            ).unit
        ).toBeCloseTo(112.5, 5);
        expect(
            lineOf(
                use(() => 'auto'),
                TWIN_A
            ).unit
        ).toBeCloseTo(1000, 5);
    });

    test('the Buy & sell column stays a plain sale whatever is chosen', () => {
        const figure = use(() => 'retransmute');
        const market = figure.actions[0].market.lines.find((line) => line.itemHrid === BOOK);
        expect(market.retransmuted).toBeUndefined();
        expect(market.unit).toBeCloseTo(882, 6);
    });
});

describe('GET IT reads the same choice', () => {
    const get = (modeOf, goldPerHour = 10_000) =>
        computeGetIt(TARGET, {
            sources: [{ sourceHrid: SRC, actionType: 'transmute' }],
            getItemDetails: (hrid) => engine.items[hrid] ?? null,
            askOf: (hrid) => (engine.bids[hrid] == null ? null : engine.bids[hrid] * 1.1),
            sellOf: (hrid) => (engine.bids[hrid] == null ? null : engine.bids[hrid] * 0.9),
            candidatesOf: (_type, hrid) => [run(hrid)],
            modeOf,
            want: 10,
            goldPerHour,
        });

    test('Extras, Saved/ea and Net saved move with the choice, by hand', () => {
        // Per action: target 0.2; book 0.5, plain 0.2 x 900, self 0.1 x 330; spend 330
        const base = 0.2 * 900 + 0.1 * 330;
        const sold = get(() => 'sell').rows[0];
        const again = get(() => 'retransmute').rows[0];
        const credit = (bookUnit) => base + 0.5 * bookUnit;
        expect(sold.extrasValue / sold.runs).toBeCloseTo(credit(882), 6);
        expect(again.extrasValue / again.runs).toBeCloseTo(credit(890), 6);
        // The cost of a target is spend less credit, per target unit; 8 more per book copy x 0.5 / 0.2 targets
        expect(sold.effectiveCost - again.effectiveCost).toBeCloseTo((0.5 * 8) / 0.2, 6);
        expect(again.netSaved - sold.netSaved).toBeCloseTo(10 * ((0.5 * 8) / 0.2), 6);
        expect(again.lines.find((line) => line.itemHrid === BOOK).retransmuted).toBe(true);
    });

    test('a partial figure marks the source partly unpriced', () => {
        engine.items[BOOK] = table([row(PAYOUT, 0.5), row(MYSTERY, 0.5)]);
        engine.items[MYSTERY] = table([row(PAYOUT, 1)]);
        const forced = get((hrid) => (hrid === BOOK ? 'retransmute' : 'sell')).rows[0];
        expect(forced.partlyUnpriced).toBe(true);
        expect(get(() => 'sell').rows[0].partlyUnpriced).toBe(false);
    });

    test('at gold rate 0 every output is priced as it is today', () => {
        const zero = get(() => 'auto', 0).rows[0];
        const sold = get(() => 'sell', 0).rows[0];
        expect(zero.effectiveCost).toBeCloseTo(sold.effectiveCost, 9);
        expect(zero.lines.some((line) => line.retransmutable)).toBe(false);
    });
});

describe('an item the market runs short of', () => {
    /** `perHour` copies an hour to be had, below 1 rarely sold: the shape `sourceSupply` answers with */
    const market = (perHour, asked = []) => ({
        supplyOf: (_hrid, unitsPerHour) => {
            asked.push(unitsPerHour);
            if (unitsPerHour <= perHour) return null;
            const rare = perHour < 1;
            return { pace: perHour / unitsPerHour, rare, label: rare ? 'rarely sold' : 'buy-capped', detail: 'x' };
        },
    });
    const choicesOf = (mode, extra, goldPerHour) => use(() => mode, goldPerHour, SRC, extra).actions[0];
    // Buy & sell is asked last, Your choices just before it
    const usedByChoices = (asked) => asked.at(-2);
    const books = (action) => action.choices.lines.find((line) => line.itemHrid === BOOK);
    // Retransmuted: 0.05 hours of extra attempts to an hour of actions, so 100 / 1.05 actions an hour of the clock
    const AGAIN_PER_HOUR = (122_800 + 10_000 * 0.05) / 1.05;

    test('the copies used are those of an hour of the clock, the retransmuting time counted', () => {
        const asked = [];
        // 0.9 copies an action (a tenth comes back): 85.7 an hour, where the bare 100 actions would say 90
        const action = choicesOf('retransmute', market(87, asked));
        expect(usedByChoices(asked)).toBeCloseTo(90 / 1.05, 9);
        expect(action.choices.supply).toBeUndefined();
        expect(action.choices.netPerHour).toBeCloseTo(AGAIN_PER_HOUR, 4);
        // Nothing is retransmuted in Buy & sell: 90 an hour, so it is cut
        expect(asked.at(-1)).toBeCloseTo(90, 9);
        expect(action.market.supply.pace).toBeCloseTo(87 / 90, 9);
    });

    test('cut and retransmuted on one row: what each copy earns, times the copies to be had', () => {
        const action = choicesOf('retransmute', market(45));
        // 1,228 an action plus the 5 charged for its time, 0.9 copies an action, 45 copies an hour
        expect(action.choices.netPerHour).toBeCloseTo((1233 / 0.9) * 45, 4);
        expect(action.choices.supply.label).toBe('buy-capped');
    });

    test('auto is settled on the figures as shown: short supply leaves room in the hour to retransmute', () => {
        // Unlimited, selling earns more an hour (122,400 against 117,429); at 45 copies it is 61,200 against 61,650
        const short = choicesOf('auto', market(45));
        expect(books(short).retransmuted).toBe(true);
        expect(short.choices.netPerHour).toBeCloseTo(61_650, 4);
        expect(short.choices.netPerHour).toBeGreaterThan(choicesOf('sell', market(45)).choices.netPerHour);
        // A supply that cuts selling a little still leaves it ahead
        const ample = choicesOf('auto', market(88));
        expect(books(ample).retransmuted).toBeUndefined();
        expect(ample.choices.netPerHour).toBeCloseTo((122_400 * 88) / 90, 4);
    });

    test.each([0.5, 0])(
        'rarely sold (%s an hour) and retransmuted: no hourly figure, no gold-rate claim',
        (perHour) => {
            const action = choicesOf('auto', market(perHour));
            expect(action.choices.netPerHour).toBeNull();
            expect(action.choices.supply.rare).toBe(true);
            expect(action.belowGoldRate).toBe(false);
            // The figure per action is the only one shown, so the books stay on what is worth more each
            expect(books(action).retransmuted).toBe(true);
            expect(action.choices.netPerAction).toBeCloseTo(1228, 6);
        }
    );

    test('a figure cut below the gold rate says so', () => {
        const action = choicesOf('auto', market(5));
        expect(action.choices.netPerHour).toBeCloseTo((1233 / 0.9) * 5, 4);
        expect(action.belowGoldRate).toBe(true);
    });

    test.each([
        ['keep', 0.9],
        ['sell', 1],
        ['ignore', 1],
    ])('a returned copy on %s: %s copies an action have to be had', (selfMode, perAction) => {
        const asked = [];
        // Only a kept copy goes back in; one sold or ignored is replaced
        choicesOf('sell', { ...market(10, asked), selfModeOf: () => selfMode });
        expect(usedByChoices(asked)).toBeCloseTo(100 * perAction, 9);
    });

    test('a returned copy retransmuted by choice has to be replaced too', () => {
        engine.terms[SRC] = attempt();
        const asked = [];
        const action = choicesOf('sell', { ...market(10, asked), selfModeOf: () => 'retransmute' });
        expect(action.choices.lines.find((line) => line.role === 'self').retransmuted).toBe(true);
        // One copy an action, on the actions left once that copy's own attempts have their time
        const hours = usedByChoices(asked) / 100;
        expect(hours).toBeLessThan(1);
        expect(hours).toBeGreaterThan(0.95);
    });
});
