/** @vitest-environment happy-dom */

/**
 * Tests for the alchemy profit display wrapper.
 *
 * The module is mostly a panel builder, and a panel builder is not worth asserting line by line.
 * What is worth pinning is the part that decides things: which calculator a given tab routes to,
 * the XP-per-action arithmetic, the collapsed/expanded state that has to survive a rebuild, and
 * the total-time arithmetic in the speed section — that last one is the number a player actually
 * plans around, and it is not the one the game shows.
 *
 * The profit calculator and the panel scraper are mocked; both have their own files.
 *
 * Not covered (DOM assembly with no branching): createDisplay's revenue/cost tables,
 * createLevelProgressSection's line layout, setupObserver's MutationObserver plumbing.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    initClientData: null,
    skills: [],
    itemsHandler: null,
}));

const experience = vi.hoisted(() => ({ totalMultiplier: 1 }));

const panel = vi.hoisted(() => ({
    actionHrid: null,
    drops: [],
    requirements: [],
    fingerprint: 'fp',
}));

const calculator = vi.hoisted(() => ({
    coinify: vi.fn(),
    decompose: vi.fn(),
    transmute: vi.fn(),
    unrefine: vi.fn(),
    inputPrice: vi.fn(),
    metrics: vi.fn(),
}));

const market = vi.hoisted(() => ({ loaded: true }));

/** Settings a test turns off (every other setting reads on) */
const off = vi.hoisted(() => new Set());

/** What the retransmute figure answers, and the calls it got */
const retransmute = vi.hoisted(() => ({ result: { status: 'noFigure' }, outputs: false, calls: [] }));

vi.mock('../../utils/retransmute-value.js', () => ({
    retransmutePlanSells: () => null,
    RETRANSMUTE_SETTING: 'alchemy_retransmute',
    runRateKey: () => [],
    retransmuteClockPlan: (...args) => {
        retransmute.calls.push(args);
        return retransmute.result;
    },
    retransmuteValue: (...args) => {
        retransmute.calls.push(args);
        return retransmute.result;
    },
    retransmuteBookValue: () => null,
    hasRetransmutableOutput: () => retransmute.outputs,
    canRetransmuteItem: () => false,
    describeRetransmutePolicy: () => 'Retransmuted: revive\nSold: insanity',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => !off.has(key),
        getSettingValue: (key, def) => (key === 'profitCalc_pricingMode' ? 'optimistic' : def),
        getPricingModeDisplayLabel: (mode) => `label:${mode}`,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
        COLOR_TEXT_PRIMARY: '#fff',
        COLOR_TEXT_SECONDARY: '#888',
        COLOR_INFO: '#09f',
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {}, on: () => () => {}, register: () => () => {} },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getSkills: () => game.skills,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap?.[hrid] || null,
        on: (event, cb) => {
            if (event === 'items_updated') game.itemsHandler = cb;
        },
        off: () => {},
    },
}));

vi.mock('./alchemy-profit.js', () => ({
    readAlchemyTabType: () => null,
    readAlchemyPanelSelection: () => null,
    default: {
        getCurrentActionHrid: () => panel.actionHrid,
        getStateFingerprint: () => panel.fingerprint,
        extractDrops: async () => panel.drops,
        extractRequirements: async () => panel.requirements,
    },
}));

vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: (...args) => calculator.coinify(...args),
        calculateDecomposeProfit: (...args) => calculator.decompose(...args),
        calculateTransmuteProfit: (...args) => calculator.transmute(...args),
        calculateUnrefineProfit: (...args) => calculator.unrefine(...args),
        calculateAlchemyMetrics: (...args) => calculator.metrics(...args),
        unpricedLiveItem: (itemHrid, enhancementLevel) =>
            calculator.inputPrice(itemHrid, enhancementLevel) === null ? { itemHrid, enhancementLevel } : null,
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => market.loaded, on: () => {}, off: () => {} },
}));

vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: experience.totalMultiplier }),
}));

const { default: display } = await import('./alchemy-profit-display.js');

/** Minimal profit-calculator result — updateDisplay only checks it is truthy. */
const someProfit = () => ({ successRate: 1, actionTime: 20, efficiency: 0 });

beforeEach(() => {
    game.initClientData = null;
    game.skills = [];
    experience.totalMultiplier = 1;
    panel.actionHrid = null;
    panel.drops = [];
    panel.requirements = [];
    panel.fingerprint = 'fp';
    calculator.coinify.mockReset().mockReturnValue(someProfit());
    calculator.decompose.mockReset().mockReturnValue(someProfit());
    calculator.transmute.mockReset().mockReturnValue(someProfit());
    calculator.unrefine.mockReset().mockReturnValue(someProfit());
    calculator.inputPrice.mockReset().mockReturnValue(100);
    market.loaded = true;
    off.clear();
    retransmute.result = { status: 'noFigure' };
    retransmute.outputs = false;
    retransmute.calls = [];
});

afterEach(() => {
    vi.restoreAllMocks();
    display.sectionExpanded.clear();
    display.removeSpeedTimeInputListeners();
    display.displayElement = null;
    document.body.innerHTML = '';
});

describe('getAlchemyBaseXP', () => {
    test('each action type has its own level scaling', () => {
        // coinify: level + 10 | decompose: 1.4·level + 14 | transmute: 1.6·level + 16
        expect(display.getAlchemyBaseXP('coinify', 65)).toBe(75);
        expect(display.getAlchemyBaseXP('decompose', 65)).toBeCloseTo(105, 9);
        expect(display.getAlchemyBaseXP('transmute', 65)).toBeCloseTo(120, 9);
    });

    test('an unrecognised action type awards nothing', () => {
        expect(display.getAlchemyBaseXP('enchant', 65)).toBe(0);
        expect(display.getAlchemyBaseXP(null, 65)).toBe(0);
    });

    test('it matches the copy in alchemy-best-items, which ranks by it', async () => {
        // The two are hand-copied and there is nothing but this test to keep them together
        const { getAlchemyBaseXP } = await import('./alchemy-best-items.js');

        for (const type of ['coinify', 'decompose', 'transmute', 'nonsense']) {
            for (const level of [0, 1, 37, 100]) {
                expect(display.getAlchemyBaseXP(type, level)).toBe(getAlchemyBaseXP(type, level));
            }
        }
    });
});

describe('calculateAlchemyXPPerAction', () => {
    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: { '/items/cheese': { name: 'Cheese', itemLevel: 65 } },
        };
    });

    test('a guaranteed success awards the full modified XP', () => {
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 1)).toBeCloseTo(75, 9);
    });

    test('a failed action still awards a tenth', () => {
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 0)).toBeCloseTo(7.5, 9);
    });

    test('a partial success rate is the expected value of the two', () => {
        // 0.8·75 + 0.2·7.5 = 60 + 1.5 = 61.5
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 0.8)).toBeCloseTo(61.5, 9);
    });

    test('the wisdom multiplier scales the whole award, failures included', () => {
        experience.totalMultiplier = 1.4;
        // base 75 × 1.4 = 105 on success, 10.5 on failure
        // 0.8·105 + 0.2·10.5 = 84 + 2.1 = 86.1
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 0.8)).toBeCloseTo(86.1, 9);
    });

    test('an item with no declared level still earns the flat part', () => {
        game.initClientData.itemDetailMap['/items/cheese'].itemLevel = undefined;
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 1)).toBeCloseTo(10, 9);
    });

    test('missing game data, item, or action type returns zero rather than NaN', () => {
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/nope', 1)).toBe(0);
        expect(display.calculateAlchemyXPPerAction('coinify', null, 1)).toBe(0);
        expect(display.calculateAlchemyXPPerAction('enchant', '/items/cheese', 1)).toBe(0);

        game.initClientData = null;
        expect(display.calculateAlchemyXPPerAction('coinify', '/items/cheese', 1)).toBe(0);
    });
});

describe('updateDisplay routes to the right calculator', () => {
    /**
     * Put an alchemy tab bar on screen with one tab selected.
     * @param {string|null} label - selected tab text, or null for no panel
     */
    function selectTab(label) {
        document.body.innerHTML =
            label === null
                ? ''
                : `<div class="AlchemyPanel_tabsComponentContainer__x1">
                       <div role="tab" aria-selected="true">${label}</div>
                   </div>`;
    }

    let created;

    beforeEach(() => {
        created = vi.spyOn(display, 'createDisplay').mockImplementation(() => {});
        vi.spyOn(display, 'removeDisplay').mockImplementation(() => {});
        panel.requirements = [{ itemHrid: '/items/cheese', enhancementLevel: 0 }];
    });

    test('the selected tab wins, and coinify passes the enhancement level through', async () => {
        selectTab('Coinify');
        panel.requirements = [{ itemHrid: '/items/cheese', enhancementLevel: 4 }];

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.coinify).toHaveBeenCalledWith('/items/cheese', 4, true, null, null, null, null, {
            honorExcludeSellTax: true,
        });
        expect(calculator.decompose).not.toHaveBeenCalled();
        expect(created.mock.calls[0][2]).toBe('coinify');
    });

    test('decompose routes to the decompose calculator', async () => {
        selectTab('Decompose');

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.decompose).toHaveBeenCalledWith('/items/cheese', 0, true, null, null, null, null, {
            honorExcludeSellTax: true,
        });
        expect(created.mock.calls[0][2]).toBe('decompose');
    });

    test('transmute passes the selected input enhancement level to pricing', async () => {
        selectTab('Transmute');
        panel.requirements = [{ itemHrid: '/items/celestial_alembic', enhancementLevel: 10 }];

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.transmute).toHaveBeenCalledWith(
            '/items/celestial_alembic',
            true,
            null,
            null,
            null,
            10,
            null,
            { honorExcludeSellTax: true }
        );
        expect(created.mock.calls[0][2]).toBe('transmute');
    });

    test('an enhanced self-return transmute explains why its profit quote is unavailable', async () => {
        selectTab('Transmute');
        panel.requirements = [{ itemHrid: '/items/celestial_alembic', enhancementLevel: 10 }];
        game.initClientData = {
            itemDetailMap: {
                '/items/celestial_alembic': {
                    alchemyDetail: {
                        transmuteDropTable: [
                            { itemHrid: '/items/celestial_alembic', dropRate: 0.88, minCount: 1, maxCount: 1 },
                            { itemHrid: '/items/philosophers_stone', dropRate: 0.12, minCount: 1, maxCount: 1 },
                        ],
                    },
                },
            },
        };
        calculator.transmute.mockReturnValue(null);
        const infoContainer = document.createElement('div');
        const oldQuote = document.createElement('div');
        oldQuote.textContent = 'Profit: -400.26M/hr';
        infoContainer.appendChild(oldQuote);
        display.displayElement = oldQuote;
        display.removeDisplay.mockRestore();

        await display.updateDisplay(infoContainer);

        expect(infoContainer.textContent).not.toContain('Profit: -400.26M/hr');
        expect(infoContainer.textContent).toContain(
            'Profit unavailable: the enhancement level of returned items is unknown.'
        );
        expect(infoContainer.querySelector('.mwi-alchemy-profit-unavailable')).not.toBeNull();
        expect(created).not.toHaveBeenCalled();

        panel.requirements[0].enhancementLevel = 0;
        calculator.transmute.mockReturnValue(someProfit());
        created.mockImplementation((container) => {
            display.removeDisplay();
            const normalQuote = document.createElement('div');
            normalQuote.className = 'normal-profit-quote';
            container.appendChild(normalQuote);
            display.displayElement = normalQuote;
        });

        await display.updateDisplay(infoContainer);

        expect(infoContainer.querySelector('.mwi-alchemy-profit-unavailable')).toBeNull();
        expect(infoContainer.querySelector('.normal-profit-quote')).not.toBeNull();
    });

    test('the Unrefine tab prices an unrefine, not a decompose of the refined item', async () => {
        selectTab('Unrefine');
        panel.requirements = [{ itemHrid: '/items/gatherer_cape_refined', enhancementLevel: 3 }];

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.unrefine).toHaveBeenCalledWith('/items/gatherer_cape_refined', 3, true, null, null, {
            honorExcludeSellTax: true,
        });
        expect(calculator.decompose).not.toHaveBeenCalled();
        expect(created.mock.calls[0][2]).toBe('unrefine');
    });

    test('with no tab bar a running unrefine routes to the unrefine calculator', async () => {
        selectTab(null);
        panel.actionHrid = '/actions/alchemy/unrefine';

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.unrefine).toHaveBeenCalledWith('/items/cheese', 0, true, null, null, {
            honorExcludeSellTax: true,
        });
        expect(calculator.decompose).not.toHaveBeenCalled();
    });

    test('a missing enhancement level is treated as +0', async () => {
        selectTab('Coinify');
        panel.requirements = [{ itemHrid: '/items/cheese' }];

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.coinify).toHaveBeenCalledWith('/items/cheese', 0, true, null, null, null, null, {
            honorExcludeSellTax: true,
        });
    });

    test('with no tab bar it falls back to the running action', async () => {
        // getCurrentActionHrid reports any running alchemy action, which is why the tab is
        // preferred — but it is better than nothing when the tab bar has not rendered yet
        selectTab(null);
        panel.actionHrid = '/actions/alchemy/transmute';

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.transmute).toHaveBeenCalledWith('/items/cheese', true, null, null, null, 0, null, {
            honorExcludeSellTax: true,
        });
    });

    test('the tab overrides a running action of a different type', async () => {
        selectTab('Coinify');
        panel.actionHrid = '/actions/alchemy/decompose';

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.coinify).toHaveBeenCalled();
        expect(calculator.decompose).not.toHaveBeenCalled();
    });

    test('with neither tab nor action, a coin drop identifies coinify', async () => {
        selectTab(null);
        panel.drops = [{ itemHrid: '/items/coin' }];

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.coinify).toHaveBeenCalled();
    });

    test('with neither tab nor action, the item’s own alchemy data decides', async () => {
        selectTab(null);
        game.initClientData = {
            itemDetailMap: {
                '/items/cheese': { alchemyDetail: { transmuteDropTable: [{ itemHrid: '/items/x' }] } },
            },
        };

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.transmute).toHaveBeenCalled();
    });

    test('an item that only decomposes falls to decompose', async () => {
        selectTab(null);
        game.initClientData = {
            itemDetailMap: {
                '/items/cheese': { alchemyDetail: { decomposeItems: [{ itemHrid: '/items/x' }] } },
            },
        };

        await display.updateDisplay(document.createElement('div'));

        expect(calculator.decompose).toHaveBeenCalled();
    });

    test('with nothing selected and nothing to go on, the display comes down', async () => {
        selectTab(null);
        panel.requirements = [];

        await display.updateDisplay(document.createElement('div'));

        expect(display.removeDisplay).toHaveBeenCalled();
        expect(created).not.toHaveBeenCalled();
    });

    test('a calculator that returns nothing takes the display down rather than drawing blanks', async () => {
        selectTab('Coinify');
        calculator.coinify.mockReturnValue(null);

        await display.updateDisplay(document.createElement('div'));

        expect(display.removeDisplay).toHaveBeenCalled();
        expect(created).not.toHaveBeenCalled();
    });

    test('a calculator that throws is caught, not left to break the panel', async () => {
        selectTab('Coinify');
        calculator.coinify.mockImplementation(() => {
            throw new Error('no market data');
        });
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(display.updateDisplay(document.createElement('div'))).resolves.toBeUndefined();
        expect(display.removeDisplay).toHaveBeenCalled();
        expect(logged).toHaveBeenCalled();
    });

    test('the item hrid handed to the display is the one that was priced', async () => {
        selectTab('Decompose');
        panel.requirements = [{ itemHrid: '/items/azure_cheese', enhancementLevel: 2 }];

        await display.updateDisplay(document.createElement('div'));

        expect(created.mock.calls[0][3]).toBe('/items/azure_cheese');
    });

    describe('an input with no market price', () => {
        const setup = (tab) => {
            display.removeDisplay.mockRestore();
            selectTab(tab);
            panel.requirements = [{ itemHrid: '/items/odd_thing', enhancementLevel: 0 }];
            game.initClientData = { itemDetailMap: { '/items/odd_thing': { name: 'Odd Thing' } } };
            calculator.coinify.mockReturnValue(null);
            calculator.decompose.mockReturnValue(null);
            calculator.transmute.mockReturnValue(null);
            calculator.inputPrice.mockReturnValue(null);
            return document.createElement('div');
        };

        test.each(['Coinify', 'Decompose', 'Transmute'])(
            '%s says there is no price instead of drawing nothing',
            async (tab) => {
                const container = setup(tab);

                await display.updateDisplay(container);

                const line = container.querySelector('.mwi-alchemy-profit-unavailable');
                expect(line.textContent).toBe('Profitability unavailable: no market price for Odd Thing.');
                expect(display.displayElement).toBe(line);
            }
        );

        test('a priced item draws the normal section, replacing the line', async () => {
            const container = setup('Coinify');
            await display.updateDisplay(container);
            expect(container.querySelector('.mwi-alchemy-profit-unavailable')).not.toBeNull();

            calculator.coinify.mockReturnValue(someProfit());
            calculator.inputPrice.mockReturnValue(50);
            created.mockImplementation((c) => {
                display.removeDisplay();
                const quote = document.createElement('div');
                quote.className = 'normal-profit-quote';
                c.appendChild(quote);
                display.displayElement = quote;
            });
            await display.updateDisplay(container);

            expect(container.querySelector('.mwi-alchemy-profit-unavailable')).toBeNull();
            expect(container.querySelector('.normal-profit-quote')).not.toBeNull();
        });

        test('market data not loaded yet shows nothing', async () => {
            const container = setup('Coinify');
            market.loaded = false;

            await display.updateDisplay(container);

            expect(container.querySelector('.mwi-alchemy-profit-unavailable')).toBeNull();
        });

        test('a null quote with a priced input shows nothing', async () => {
            const container = setup('Coinify');
            calculator.inputPrice.mockReturnValue(100);

            await display.updateDisplay(container);

            expect(container.querySelector('.mwi-alchemy-profit-unavailable')).toBeNull();
        });
    });
});

describe('createTrackedCollapsible remembers what was open', () => {
    const content = () => {
        const div = document.createElement('div');
        div.textContent = 'body';
        return div;
    };

    test('a section starts in its default state the first time it is built', () => {
        const closed = display.createTrackedCollapsible('', 'Costs', null, content(), false);
        const open = display.createTrackedCollapsible('', 'Revenue', null, content(), true);

        expect(closed.querySelector('.mwi-section-content').style.display).toBe('none');
        expect(open.querySelector('.mwi-section-content').style.display).toBe('block');
    });

    test('a click is remembered and applied to the next rebuild', () => {
        const first = display.createTrackedCollapsible('', 'Costs', null, content(), false);
        first.querySelector('.mwi-section-header').click();

        const rebuilt = display.createTrackedCollapsible('', 'Costs', null, content(), false);
        expect(rebuilt.querySelector('.mwi-section-content').style.display).toBe('block');
    });

    test('clicking again closes it again, and that is remembered too', () => {
        const first = display.createTrackedCollapsible('', 'Costs', null, content(), true);
        first.querySelector('.mwi-section-header').click();

        const rebuilt = display.createTrackedCollapsible('', 'Costs', null, content(), true);
        expect(rebuilt.querySelector('.mwi-section-content').style.display).toBe('none');
    });

    test('the key ignores the numbers in the title, which change every rebuild', () => {
        // "Normal Drops: 55.1K/hr (4 items)" and "Normal Drops: 61.9K/hr (4 items)" are the
        // same section; keying on the whole string would reset it whenever a price moved
        const first = display.createTrackedCollapsible('', 'Normal Drops: 55.1K/hr (4 items)', null, content(), false);
        first.querySelector('.mwi-section-header').click();

        const rebuilt = display.createTrackedCollapsible(
            '',
            'Normal Drops: 61.9K/hr (4 items)',
            null,
            content(),
            false
        );
        expect(rebuilt.querySelector('.mwi-section-content').style.display).toBe('block');
    });

    test('the icon is part of the key, so two sections named alike stay separate', () => {
        const withIcon = display.createTrackedCollapsible('📊', 'Breakdown', null, content(), false);
        withIcon.querySelector('.mwi-section-header').click();

        const withoutIcon = display.createTrackedCollapsible('', 'Breakdown', null, content(), false);
        expect(withoutIcon.querySelector('.mwi-section-content').style.display).toBe('none');
    });

    test('sections track independently', () => {
        display.createTrackedCollapsible('', 'A', null, content(), false).querySelector('.mwi-section-header').click();

        const b = display.createTrackedCollapsible('', 'B', null, content(), false);
        const a = display.createTrackedCollapsible('', 'A', null, content(), false);
        expect(b.querySelector('.mwi-section-content').style.display).toBe('none');
        expect(a.querySelector('.mwi-section-content').style.display).toBe('block');
    });
});

describe('createActionSpeedTimeSection', () => {
    /**
     * @param {Object} [overrides] - profitData fields
     * @returns {Object}
     */
    const profitData = (overrides = {}) => ({
        actionTime: 20,
        efficiency: 0,
        efficiencyBreakdown: {},
        ...overrides,
    });

    /**
     * @param {string} value - what the Repeat box says
     * @returns {HTMLInputElement}
     */
    function repeatField(value) {
        const input = document.createElement('input');
        input.value = value;
        return input;
    }

    /** @param {HTMLElement} section @returns {string} */
    const text = (section) => section.querySelector('.mwi-section-content').textContent;

    test('efficiency turns into extra output, not a shorter action', () => {
        // 20s actions → 180/hr base. 50% efficiency → ×1.5 output → 270/hr.
        const section = display.createActionSpeedTimeSection(profitData({ efficiency: 0.5 }), repeatField('0'));

        expect(text(section)).toContain('180/hr');
        expect(text(section)).toContain('×1.50 (270/hr)');
    });

    test('total time counts base actions, so efficiency shortens the run', () => {
        // 100 requested at ×1.25 efficiency → ceil(100/1.25) = 80 base actions × 20s = 1600s
        const section = display.createActionSpeedTimeSection(profitData({ efficiency: 0.25 }), repeatField('100'));

        expect(text(section)).toContain('Total time: 26m 40s');
    });

    test('the base-action count rounds up — you cannot run a fraction of an action', () => {
        // 10 requested at ×1.5 → ceil(10/1.5) = 7 base actions × 20s = 140s, not 133s
        const section = display.createActionSpeedTimeSection(profitData({ efficiency: 0.5 }), repeatField('10'));

        expect(text(section)).toContain('Total time: 2m 20s');
    });

    test('an infinite repeat count reports an infinite time rather than a number', () => {
        const section = display.createActionSpeedTimeSection(profitData(), repeatField('∞'));

        expect(text(section)).toContain('Total time: ∞');
        expect(section.textContent).toContain('Total time: ∞');
    });

    test('an empty or unparseable repeat box reads as zero', () => {
        expect(text(display.createActionSpeedTimeSection(profitData(), repeatField('')))).toContain('Total time: 0s');
        expect(text(display.createActionSpeedTimeSection(profitData(), repeatField('abc')))).toContain(
            'Total time: 0s'
        );
    });

    test('editing the repeat box updates the total without a rebuild', () => {
        const field = repeatField('100');
        const section = display.createActionSpeedTimeSection(profitData(), field);
        expect(text(section)).toContain('Total time: 33m 20s');

        field.value = '10';
        field.dispatchEvent(new Event('input'));
        expect(text(section)).toContain('Total time: 3m 20s');
    });

    test('a rebuild drops the previous section’s listeners so one edit updates one section', () => {
        // The Repeat input is reused across rebuilds; leaving the old listeners on meant every
        // rebuild added another, and a stale closure kept writing into a detached node
        const field = repeatField('100');
        const stale = display.createActionSpeedTimeSection(profitData(), field);
        const fresh = display.createActionSpeedTimeSection(profitData(), field);

        field.value = '10';
        field.dispatchEvent(new Event('input'));

        expect(text(fresh)).toContain('Total time: 3m 20s');
        expect(text(stale)).toContain('Total time: 33m 20s');
    });

    test('removeSpeedTimeInputListeners detaches them and is safe to call twice', () => {
        const field = repeatField('100');
        const section = display.createActionSpeedTimeSection(profitData(), field);

        display.removeSpeedTimeInputListeners();
        display.removeSpeedTimeInputListeners();

        field.value = '10';
        field.dispatchEvent(new Event('input'));
        expect(text(section)).toContain('Total time: 33m 20s');
    });

    test('the collapsed summary carries the rate and the total', () => {
        const section = display.createActionSpeedTimeSection(profitData({ efficiency: 0.5 }), repeatField('10'));

        expect(section.textContent).toContain('270/hr | Total time: 2m 20s');
    });

    test('a malformed profitData is logged and returns null instead of throwing', () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(display.createActionSpeedTimeSection({}, repeatField('1'))).toBeNull();
        expect(logged).toHaveBeenCalled();
    });
});

describe('handlePricingChange', () => {
    /** Build a minimal displayElement carrying the "Pricing Mode:" line the way createDisplay does. */
    function displayElementWithModeLine(initialText) {
        const root = document.createElement('div');
        const modeDiv = document.createElement('div');
        modeDiv.setAttribute('data-mwi-alchemy-pricing-mode', 'true');
        modeDiv.textContent = initialText;
        root.appendChild(modeDiv);
        return root;
    }

    afterEach(() => {
        display.displayElement = null;
        display.isActive = false;
    });

    test('relabels the Pricing Mode line using the current mode', () => {
        display.displayElement = displayElementWithModeLine('Pricing Mode: Stale');
        display.isActive = false; // isolate the relabel from the rebuild path below

        display.handlePricingChange();

        const modeDiv = display.displayElement.querySelector('[data-mwi-alchemy-pricing-mode]');
        expect(modeDiv.textContent).toBe('Pricing Mode: label:optimistic');
    });

    test('clears the fingerprint and rebuilds the display while active', () => {
        display.displayElement = displayElementWithModeLine('Pricing Mode: Stale');
        display.isActive = true;
        display.lastFingerprint = 'some-stale-fingerprint';
        const checkAndUpdate = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});

        display.handlePricingChange();

        expect(display.lastFingerprint).toBeNull();
        expect(checkAndUpdate).toHaveBeenCalled();
    });

    test('an inactive display still relabels but does not force a rebuild', () => {
        display.displayElement = displayElementWithModeLine('Pricing Mode: Stale');
        display.isActive = false;
        const checkAndUpdate = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});

        display.handlePricingChange();

        expect(checkAndUpdate).not.toHaveBeenCalled();
    });

    test('no display element on screen is a no-op, not a throw', () => {
        display.displayElement = null;
        display.isActive = false;

        expect(() => display.handlePricingChange()).not.toThrow();
    });

    test('a failure inside the handler is caught and logged rather than left to break the panel', () => {
        display.displayElement = displayElementWithModeLine('Pricing Mode: Stale');
        display.isActive = false;
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(display.displayElement, 'querySelector').mockImplementation(() => {
            throw new Error('boom');
        });

        expect(() => display.handlePricingChange()).not.toThrow();
        expect(logged).toHaveBeenCalled();
    });
});

describe('createDisplay names where a non-market figure came from', () => {
    const profitData = (overrides = {}) => ({
        profitPerHour: 0,
        profitPerDay: 0,
        revenuePerHour: 0,
        materialCostPerHour: 0,
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        actionsPerHour: 180,
        actionTime: 20,
        efficiency: 0,
        successRate: 0.6,
        dropRevenues: [],
        requirementCosts: [],
        catalystCost: { itemHrid: null, price: 0, costPerAttempt: 0, costPerHour: 0 },
        consumableCosts: [],
        pricingMode: 'hybrid',
        ...overrides,
    });

    test('a shop-valued Labyrinth Token is explained, not called unpriced', () => {
        game.initClientData = { itemDetailMap: { '/items/labyrinth_token': { name: 'Labyrinth Token' } } };
        const container = document.createElement('div');
        document.body.appendChild(container);

        display.createDisplay(
            container,
            profitData({
                unpricedOutputs: [],
                shopValuedOutputs: [{ itemHrid: '/items/labyrinth_token', valuePerUnit: 400, sourceItemName: 'Shard' }],
            }),
            'decompose',
            '/items/seal_of_gathering'
        );

        const text = container.textContent;
        expect(text).toContain('Labyrinth Token: Not sold on the market');
        expect(text).toContain('via Shard');
        expect(text).not.toContain('No market price');
    });

    test('an untradable cape valued by assumption says so, names its level, and flags a floor', () => {
        game.initClientData = { itemDetailMap: { '/items/gatherer_cape': { name: 'Gatherer Cape' } } };
        const container = document.createElement('div');
        document.body.appendChild(container);

        display.createDisplay(
            container,
            profitData({
                unpricedOutputs: [],
                assumedCapes: [
                    { itemHrid: '/items/gatherer_cape', enhancementLevel: 5, value: 3_000_000, partial: true },
                ],
            }),
            'decompose',
            '/items/gatherer_cape_refined'
        );

        const text = container.textContent;
        expect(text).toContain('Gatherer Cape +5: not on the market');
        expect(text).toContain('never taxed');
        expect(text).toContain('floor');
    });

    test('essence and crate lines show the after-tax unit price their total is built from', () => {
        game.initClientData = {
            itemDetailMap: {
                '/items/alchemy_essence': { name: 'Alchemy Essence' },
                '/items/small_artisans_crate': { name: "Small Artisan's Crate" },
            },
        };
        const container = document.createElement('div');
        document.body.appendChild(container);
        // A 4% market tax: the raw quote is 1000, what one drop realizes is 960
        const drop = (itemHrid, isEssence, isRare, perHour) => ({
            itemHrid,
            count: 1,
            dropRate: 0.1,
            effectiveDropRate: 0.1,
            price: 1000,
            isEssence,
            isRare,
            revenuePerAttempt: 96,
            revenuePerHour: perHour * 960,
            dropsPerHour: perHour,
        });

        display.createDisplay(
            container,
            profitData({
                unpricedOutputs: [],
                dropRevenues: [
                    drop('/items/alchemy_essence', true, false, 10),
                    drop('/items/small_artisans_crate', false, true, 2),
                ],
            }),
            'transmute',
            '/items/cheese'
        );

        const text = container.textContent;
        expect(text).toContain('Alchemy Essence: 10.00/hr');
        expect(text).toContain('@ 960 → 9.60K/hr');
        expect(text).toContain('@ 960 → 1.92K/hr');
        expect(text).not.toContain('@ 1,000');
    });

    test('a normal drop line shows the after-tax unit price, and a coin stays at 1', () => {
        game.initClientData = {
            itemDetailMap: { '/items/cheese': { name: 'Cheese' }, '/items/coin': { name: 'Coin' } },
        };
        const container = document.createElement('div');
        document.body.appendChild(container);
        const normal = (itemHrid, price, net, perHour) => ({
            itemHrid,
            count: 1,
            dropRate: 1,
            effectiveDropRate: 1,
            price,
            isEssence: false,
            isRare: false,
            revenuePerAttempt: net,
            revenuePerHour: net * perHour,
            dropsPerHour: perHour,
        });

        display.createDisplay(
            container,
            profitData({
                unpricedOutputs: [],
                dropRevenues: [normal('/items/cheese', 1000, 960, 10), normal('/items/coin', 1, 1, 500)],
            }),
            'decompose',
            '/items/cheese_hat'
        );

        const text = container.textContent;
        expect(text).toContain('Cheese: 10.00/hr');
        expect(text).toContain('success) @ 960 → 9.60K/hr');
        expect(text).toContain('success) @ 1 → 500/hr');
        expect(text).not.toContain('@ 1,000');
    });

    test('a self-return drop worth 0 in the total still shows the price the item is worth', () => {
        game.initClientData = { itemDetailMap: { '/items/eternal_cheese': { name: 'Eternal Cheese' } } };
        const container = document.createElement('div');
        document.body.appendChild(container);

        display.createDisplay(
            container,
            profitData({
                unpricedOutputs: [],
                dropRevenues: [
                    {
                        itemHrid: '/items/eternal_cheese',
                        count: 1,
                        dropRate: 0.5,
                        effectiveDropRate: 0.5,
                        price: 700,
                        isEssence: false,
                        isRare: false,
                        isSelfReturn: true,
                        revenuePerAttempt: 0,
                        revenuePerHour: 0,
                        dropsPerHour: 20,
                    },
                ],
            }),
            'transmute',
            '/items/eternal_cheese'
        );

        const text = container.textContent;
        expect(text).toContain('@ 700 → 0/hr');
        expect(text).not.toContain('@ 0 →');
    });

    test('a result with no assumed capes prints no cape note', () => {
        const container = document.createElement('div');
        document.body.appendChild(container);

        display.createDisplay(container, profitData({ unpricedOutputs: [] }), 'decompose', '/items/cheese_hat');

        expect(container.textContent).not.toContain('not on the market');
    });
});

describe('a rebuilt Alchemy panel gets its display back', () => {
    const panelWithInfo = () => {
        const component = document.createElement('div');
        const info = document.createElement('div');
        info.className = 'SkillActionDetail_info__x';
        component.appendChild(info);
        document.body.appendChild(component);
        return component;
    };

    test('a display left on a detached old panel is redrawn even when nothing else changed', () => {
        vi.spyOn(display, '_fingerprint').mockReturnValue('same');
        const update = vi.spyOn(display, 'updateDisplay').mockImplementation(() => {});
        vi.useFakeTimers();
        try {
            // The old panel was replaced by the game: its display still has a parent, but is off the page
            const oldPanel = document.createElement('div');
            display.displayElement = document.createElement('div');
            oldPanel.appendChild(display.displayElement);
            display.lastFingerprint = 'same';

            display.handleAlchemyPanelUpdate(panelWithInfo());
            vi.advanceTimersByTime(200);
            expect(update).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a display still on the page with an unchanged fingerprint is left alone', () => {
        vi.spyOn(display, '_fingerprint').mockReturnValue('same');
        const update = vi.spyOn(display, 'updateDisplay').mockImplementation(() => {});
        vi.useFakeTimers();
        try {
            const component = panelWithInfo();
            display.displayElement = document.createElement('div');
            component.appendChild(display.displayElement);
            display.lastFingerprint = 'same';

            display.handleAlchemyPanelUpdate(component);
            vi.advanceTimersByTime(200);
            expect(update).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('a second trip away from the Alchemy panel and back', () => {
    const livePanel = () => {
        const component = document.createElement('div');
        component.className = 'SkillActionDetail_alchemyComponent__x';
        const info = document.createElement('div');
        info.className = 'SkillActionDetail_info__x';
        component.appendChild(info);
        document.body.appendChild(component);
        return { component, info };
    };

    test('checkAndUpdateDisplay redraws a display stranded on the detached old panel', () => {
        vi.spyOn(display, '_fingerprint').mockReturnValue('same');
        const update = vi.spyOn(display, 'updateDisplay').mockImplementation(() => {});
        vi.useFakeTimers();
        try {
            // First round trip: the old panel is gone, its display still has a parent
            const oldPanel = document.createElement('div');
            display.displayElement = document.createElement('div');
            oldPanel.appendChild(display.displayElement);
            display.lastFingerprint = 'same';

            const { info } = livePanel();
            display.checkAndUpdateDisplay();
            vi.advanceTimersByTime(200);
            expect(update).toHaveBeenCalledTimes(1);
            expect(update).toHaveBeenCalledWith(info);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a display stranded on a dead panel is dropped when the panel should not show', () => {
        const dead = document.createElement('div');
        display.displayElement = document.createElement('div');
        dead.appendChild(display.displayElement);
        // No Alchemy panel on the page at all
        display.checkAndUpdateDisplay();
        expect(display.displayElement).toBeNull();
    });

    test('an update that finished after the panel was rebuilt draws nothing into the dead container', async () => {
        panel.requirements = [{ itemHrid: '/items/x', enhancementLevel: 0 }];
        const create = vi.spyOn(display, 'createDisplay').mockImplementation(() => {});
        const remove = vi.spyOn(display, 'removeDisplay');
        const { info } = livePanel();
        const pending = display.updateDisplay(info);
        // The game swaps the panel while the item extraction is still awaiting
        info.remove();
        await pending;
        expect(create).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    test('removing the display detaches the Repeat input listeners', () => {
        const field = document.createElement('input');
        const remove = vi.spyOn(field, 'removeEventListener');
        display.profitSummaryInputListeners = { field, onInput: () => {}, onChange: () => {} };
        display.speedTimeInputListeners = { field, onInput: () => {}, onChange: () => {} };
        display.removeDisplay();
        expect(remove).toHaveBeenCalledTimes(4);
        expect(display.profitSummaryInputListeners).toBeNull();
        expect(display.speedTimeInputListeners).toBeNull();
    });
});

describe('the retransmute line under Net Profit', () => {
    const transmuteData = (overrides = {}) => ({
        itemHrid: '/items/invincible',
        profitPerHour: 5000,
        profitPerDay: 120000,
        revenuePerHour: 0,
        materialCostPerHour: 0,
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        actionsPerHour: 1000,
        actionTime: 3.6,
        efficiency: 0,
        successRate: 0.5,
        dropRevenues: [],
        requirementCosts: [],
        catalystCost: { itemHrid: null, price: 0, costPerAttempt: 0, costPerHour: 0 },
        consumableCosts: [],
        pricingMode: 'hybrid',
        ...overrides,
    });
    const draw = (data = transmuteData(), actionType = 'transmute', whatIf = null) => {
        const container = document.createElement('div');
        document.body.appendChild(container);
        display.createDisplay(container, data, actionType, '/items/invincible', 0, whatIf);
        return container;
    };
    const line = (container) => container.querySelector('[data-mwi-retransmute]');

    test('draws the figure under the plain one, with the policy on hover, when it differs', () => {
        retransmute.result = {
            status: 'ok',
            adjustedPerHour: 99999,
            clockPerHour: 37708,
            differs: true,
            partial: false,
        };

        const container = draw();

        expect(line(container).textContent).toBe('With retransmuting: 37.71K/hr');
        expect(line(container).title).toContain('Retransmuted: revive');
        expect(line(container).title).toContain('Sold: insanity');
        // The plain figure is untouched, and the extra line sits right after it
        const net = Array.from(container.querySelectorAll('div')).find((el) => el.textContent.startsWith('Net Profit'));
        expect(net.textContent).toContain('5.00K/hr');
        expect(net.nextElementSibling).toBe(line(container));
        // Asked for under the live setup the panel reads
        expect(retransmute.calls[0][1]).toEqual({ useLiveSetup: true, catalystChoice: null });
    });

    test('a partial figure leads with ≥', () => {
        retransmute.result = {
            status: 'ok',
            adjustedPerHour: 99999,
            clockPerHour: 37708,
            differs: true,
            partial: true,
        };

        expect(line(draw()).textContent).toContain('≥37.71K/hr');
    });

    test('nothing is drawn when it does not differ from the plain figure', () => {
        retransmute.result = {
            status: 'ok',
            adjustedPerHour: 5000,
            clockPerHour: 5000,
            differs: false,
            partial: false,
        };

        expect(line(draw())).toBeNull();
    });

    test('nothing is drawn where it prints the same as Net Profit, a floor included', () => {
        const at = (clockPerHour, partial = false) => {
            retransmute.result = { status: 'ok', adjustedPerHour: 99999, clockPerHour, differs: true, partial };
            return line(draw());
        };
        // Net Profit 5,000 prints 5.00K, and so does 5,004
        expect(at(5004)).toBeNull();
        expect(at(5004, true)).toBeNull();
        expect(at(5006).textContent).toBe('With retransmuting: 5.01K/hr');
    });

    test('with no gold rate a note says to set it, only where outputs can be retransmuted', () => {
        retransmute.result = { status: 'noGoldRate' };
        retransmute.outputs = true;
        expect(line(draw()).textContent).toBe('Retransmute figure: set your gold rate in Settings to see it.');

        retransmute.outputs = false;
        expect(line(draw())).toBeNull();
    });

    test('no figure, an other tab, or the setting off draws nothing and asks for nothing', () => {
        expect(line(draw())).toBeNull();

        retransmute.result = {
            status: 'ok',
            adjustedPerHour: 99999,
            clockPerHour: 37708,
            differs: true,
            partial: false,
        };
        expect(line(draw(transmuteData(), 'coinify'))).toBeNull();

        retransmute.calls = [];
        off.add('alchemy_retransmute');
        expect(line(draw())).toBeNull();
        expect(retransmute.calls).toHaveLength(0);
    });

    test('a shown what-if catalyst is the setup the figure is worked under', () => {
        retransmute.result = {
            status: 'ok',
            adjustedPerHour: 99999,
            clockPerHour: 37708,
            differs: true,
            partial: false,
        };
        const whatIf = {
            choice: 'prime',
            catalystHrid: '/items/prime_catalyst',
            data: transmuteData(),
            sameAsEquipped: false,
        };

        draw(transmuteData(), 'transmute', whatIf);

        expect(retransmute.calls[0][1]).toEqual({ useLiveSetup: true, catalystChoice: 'prime' });
    });
});

describe('items_updated redraw', () => {
    const inventoryOnly = { endCharacterItems: [{ itemLocationHrid: '/item_locations/inventory', count: 5 }] };
    const equipping = {
        endCharacterItems: [
            { itemLocationHrid: '/item_locations/inventory', count: 0 },
            { itemLocationHrid: '/item_locations/main_hand', count: 1 },
        ],
    };

    beforeEach(() => {
        vi.useFakeTimers();
        game.itemsHandler = null;
        display.initialize();
        display.lastFingerprint = 'kept';
    });

    afterEach(() => {
        clearTimeout(display.redrawTimeout);
        display.redrawTimeout = null;
        display.isActive = false;
        display.isInitialized = false;
        vi.useRealTimers();
    });

    test('a loot update with no alchemy panel on screen does no work', () => {
        const check = vi.spyOn(display, 'checkAndUpdateDisplay');
        game.itemsHandler(inventoryOnly);
        vi.advanceTimersByTime(500);
        expect(check).not.toHaveBeenCalled();
        expect(display.lastFingerprint).toBe('kept');
    });

    test('a finished action’s items and consumables updates rebuild the line once, within half a second', () => {
        const check = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});
        game.itemsHandler(equipping);
        display.consumablesChangeHandler();
        game.itemsHandler(equipping);
        vi.advanceTimersByTime(300);
        expect(check).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(500);
        expect(check).toHaveBeenCalledTimes(1);
    });

    test('an equipment move still redraws', () => {
        const check = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});
        game.itemsHandler(equipping);
        vi.advanceTimersByTime(500);
        expect(check).toHaveBeenCalledTimes(1);
        expect(display.lastFingerprint).toBeNull();
    });

    test('a loot update with the alchemy panel showing still redraws', () => {
        document.body.innerHTML = '<div class="SkillActionDetail_alchemyComponent__x"></div>';
        const check = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});
        game.itemsHandler(inventoryOnly);
        vi.advanceTimersByTime(500);
        expect(check).toHaveBeenCalledTimes(1);
    });

    test('a payload with no entry list still redraws', () => {
        const check = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});
        game.itemsHandler({});
        vi.advanceTimersByTime(500);
        expect(check).toHaveBeenCalledTimes(1);
    });
});

describe('taking the item out of the slot', () => {
    afterEach(() => {
        display.contentObserver?.disconnect();
        display.contentObserver = null;
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    // Removing an item only removes nodes: no section is added and no icon href changes
    test.each([
        ['the requirement row', '.Item_itemContainer__x'],
        ['the whole requirements block', '.SkillActionDetail_itemRequirements__x'],
    ])('redraws when the game removes %s', async (_label, selector) => {
        document.body.innerHTML = `
            <div class="SkillActionDetail_alchemyComponent__x">
                <div class="SkillActionDetail_itemRequirements__x">
                    <div class="Item_itemContainer__x"></div>
                </div>
            </div>`;
        const redraw = vi.spyOn(display, 'checkAndUpdateDisplay').mockImplementation(() => {});
        display.setupContentObserver(document.querySelector('.SkillActionDetail_alchemyComponent__x'));

        document.querySelector(selector).remove();

        await vi.waitFor(() => expect(redraw).toHaveBeenCalled());
    });
});

describe('XP per hour on the Experience row', () => {
    const row = () => document.querySelector('[class*="SkillActionDetail_expOnSuccess"]');
    const spans = () => [...document.querySelectorAll('[data-mwi-alchemy-xp-rate]')];
    const shown = () => spans()[0]?.title.replace('Expected XP per hour: ', '');
    const data = { successRate: 0.6, actionTime: 8, efficiency: 0.25 };

    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: { '/items/cheese': { name: 'Cheese', itemLevel: 65 } },
            levelExperienceTable: [0, 0, 33, 76],
        };
        game.skills = [{ skillHrid: '/skills/alchemy', level: 1, experience: 10 }];
        panel.requirements = [{ itemHrid: '/items/cheese', enhancementLevel: 0 }];
        panel.fingerprint = 'fp';
        document.body.innerHTML = `<div class="SkillActionDetail_alchemyComponent__x">
            <div class="AlchemyPanel_tabsComponentContainer__x"><div role="tab" aria-selected="true">Coinify</div></div>
            <div class="SkillActionDetail_info__x">
                <div class="SkillActionDetail_expOnSuccess__x">Experience: 75</div>
            </div></div>`;
        vi.spyOn(display, 'createDisplay').mockImplementation(() => {});
    });

    afterEach(() => {
        display.disable();
        vi.restoreAllMocks();
        off.clear();
    });

    const draw = () => display.updateDisplay(document.querySelector('[class*="SkillActionDetail_info"]'));

    /** The XP/hour line of the real Level Progress section */
    const levelProgressFigure = () =>
        display
            .createLevelProgressSection('coinify', '/items/cheese', data, null)
            .textContent.match(/XP\/hour: ([^|]+) \|/)[1]
            .trim();

    test('equals the Level Progress figure, stays single after a redraw and goes on disable', async () => {
        calculator.coinify.mockReturnValue(data);
        await draw();
        expect(spans()).toHaveLength(1);
        expect(shown()).toBe(levelProgressFigure());

        // The game rebuilds the row; the panel's own observer puts the rate back
        display.setupContentObserver(document.querySelector('[class*="SkillActionDetail_alchemyComponent"]'));
        row().replaceWith(Object.assign(document.createElement('div'), { className: row().className }));
        expect(spans()).toHaveLength(0);
        await vi.waitFor(() => expect(spans()).toHaveLength(1));
        display.checkAndUpdateDisplay();
        expect(spans()).toHaveLength(1);
        expect(spans()[0].parentElement).toBe(row());

        // The panel has moved on from what the figure was worked out for
        panel.fingerprint = 'other item';
        display.renderXpRate();
        expect(spans()).toHaveLength(0);

        await draw();
        display.disable();
        expect(spans()).toHaveLength(0);
    });

    test('shows without a price, and not with Level Progress off', async () => {
        calculator.coinify.mockReturnValue(null);
        calculator.metrics.mockReturnValue({ successRate: 0.6, actionsPerHour: 562.5 });
        await draw();
        expect(shown()).toBe(levelProgressFigure());

        off.add('actionPanel_showLevelProgress');
        await draw();
        expect(spans()).toHaveLength(0);
    });
});
