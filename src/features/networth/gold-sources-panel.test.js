/**
 * @vitest-environment happy-dom
 *
 * The panel's job is to draw an attribution without hiding the part of it that
 * is not attributed, so what is asserted here is mostly that the residual is on
 * screen, labelled, and separate from the sources.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import dataManager from '../../core/data-manager.js';

const settingsOff = vi.hoisted(() => new Set());
const settingListeners = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (id) => !settingsOff.has(id),
        getSettingValue: () => null,
        onSettingChange: (id, callback) => (settingListeners[id] ||= []).push(callback),
        offSettingChange: () => {},
    },
}));

const collectGoldSourceInputs = vi.fn(async () => ({}));
const ledger = vi.hoisted(() => ({ ready: true, listeners: new Set() }));
vi.mock('../market/trade-ledger-store.js', () => ({
    default: {
        isReady: () => ledger.ready,
        onceLoaded: (listener) => {
            ledger.listeners.add(listener);
            return () => ledger.listeners.delete(listener);
        },
    },
}));
vi.mock('./gold-sources-collect.js', () => ({
    collectGoldSourceInputs: (...args) => collectGoldSourceInputs(...args),
    createPricer: () => () => null,
}));

const history = vi.hoisted(() => ({ ready: true, reading: true, listeners: new Set() }));
vi.mock('./networth-history.js', () => ({
    default: {
        isReady: () => history.ready,
        hasReading: () => history.reading,
        disable: () => {},
        onceUpdated: (listener) => {
            history.listeners.add(listener);
            return () => history.listeners.delete(listener);
        },
    },
}));

const repricedInWindow = vi.fn(async () => ({ state: 'unreadable', days: [], totals: null }));
vi.mock('./networth-repriced.js', () => ({ repricedInWindow: (...args) => repricedInWindow(...args) }));

// The shared panel shell's own storage backend — never what a panel's own
// test is about (see `build-score-panel.test.js`). Left as no-ops rather than
// hitting real IndexedDB so `restoreGeometry` is a plain spy to assert on, and
// `reopenIfLeftOpen` never fires the reopen callback at import time.
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: vi.fn(),
    saveGeometry: vi.fn(),
    saveOpenState: vi.fn(async () => {}),
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));

const {
    default: goldSourcesPanel,
    buildPanelBody,
    buildBars,
    buildTotalsTable,
    sourceTooltip,
    coverageText,
    combatBasisLabel,
    combatCoverageText,
    calendarSummaryText,
    calendarCellKind,
    categoryLineText,
    marketMovementText,
    formatAttributionAsText,
    coveredDaysText,
    netShortMark,
    sourceShortMark,
    MODAL_ID,
} = await import('./gold-sources-panel.js');
const { restoreGeometry, saveOpenState } = await import('../../utils/panel-geometry.js');
const { changeParts } = await import('./gold-sources.js');
const { registeredCommands } = await import('../../utils/command-registry.js');

const D19 = Date.parse('2026-08-19T12:00:00Z');
const D20 = Date.parse('2026-08-20T12:00:00Z');

/** An attribution shaped like the real one, with a big honest residual */
function attribution(overrides = {}) {
    const shaped = withoutParts(overrides);
    const { delta, explained, settingChange = 0, parts } = shaped.totals;
    if (Number.isFinite(delta)) {
        shaped.totals = {
            ...shaped.totals,
            parts: parts || changeParts({ net: delta, earned: explained, settingChange }),
        };
    }
    return shaped;
}

function withoutParts(overrides) {
    const sources = {
        combat: 5_000_000,
        gathering: 1_000_000,
        production: 250_000,
        alchemy: 0,
        enhancement: -400_000,
        marketplace: 800_000,
        offline: 120_000,
        consumables: -300_000,
        marketTax: -90_000,
        ...(overrides.sources || {}),
    };
    return {
        from: D19,
        to: D20,
        days: [
            { day: '2026-08-19', sources, explained: 6_380_000, delta: 7_000_000, residual: 620_000 },
            { day: '2026-08-20', sources, explained: 6_380_000, delta: null, residual: null },
        ],
        totals: { sources, explained: 6_380_000, delta: 20_000_000, residual: 13_620_000 },
        coverage: {
            combat: D19,
            gathering: D19,
            production: D20,
            offline: null,
            alchemy: null,
            enhancement: null,
            marketplace: D19,
            marketTax: D19,
            consumables: null,
        },
        unpricedEnhancementSessions: 0,
        ...overrides,
    };
}

beforeEach(() => {
    document.body.innerHTML = '';
    goldSourcesPanel.closeModal();
    collectGoldSourceInputs.mockClear();
});

describe('buildPanelBody', () => {
    test('production actions that could not be valued are said out loud', () => {
        const body = buildPanelBody(attribution({ unpricedProductionActions: 4 }));
        const note = body.querySelector('.mwi-gold-sources-unpriced-production');
        expect(note.textContent).toContain('4 production actions');
        expect(note.textContent).toContain('residual');
    });

    test('a loss explained by a loss is a positive share', () => {
        const body = buildPanelBody(
            attribution({
                totals: {
                    sources: { enhancement: -16_000_000 },
                    explained: -16_000_000,
                    delta: -20_000_000,
                    residual: null,
                },
            })
        );

        const share = body.querySelector('.mwi-gold-sources-parts-share').textContent;
        expect(share).toContain('80%');
        expect(share).not.toContain('-80%');
    });

    test.each([
        ['income in a losing window', { combat: 5_000_000 }, -20_000_000, 0, null],
        ['a cost in a gaining window', { combat: -5_000_000 }, 20_000_000, 0, null],
        ['a setting step taken out of what is explained', { combat: 5_000_000 }, 30_000_000, 10_000_000, '25%'],
        ['a setting step that hides a loss', { combat: 5_000_000 }, 5_000_000, 25_000_000, null],
    ])('only what runs with the change is a share of it: %s', (_name, sources, delta, settingChange, share) => {
        const body = buildPanelBody(
            attribution({ totals: { sources, explained: sources.combat, delta, settingChange, residual: null } })
        );
        const top = body.querySelector('.mwi-gold-sources-parts').textContent;
        const row = body.querySelector('.mwi-gold-sources-row-combat').textContent;
        if (share) {
            expect(top).toContain(share);
            expect(row).toContain(share);
        } else {
            expect(top).not.toContain('%');
            expect(row).not.toContain('%');
        }
        expect(body.querySelector('.mwi-gold-sources-row-settingChange')?.textContent ?? '').not.toContain('%');
    });

    test('nothing is said when every production action was priced', () => {
        const body = buildPanelBody(attribution());
        expect(body.querySelector('.mwi-gold-sources-unpriced-production')).toBeNull();
    });

    test('market fills that could not be valued are said out loud', () => {
        const body = buildPanelBody(attribution({ unpricedMarketFills: 5 }));
        const note = body.querySelector('.mwi-gold-sources-unpriced-market');
        expect(note.textContent).toContain('5 market fills');
        expect(note.textContent).toContain('residual');
        expect(note.textContent).toContain('tax still counts');
    });

    test('nothing is said when every market fill was priced', () => {
        const body = buildPanelBody(attribution());
        expect(body.querySelector('.mwi-gold-sources-unpriced-market')).toBeNull();
    });

    test('draws every source row plus a residual row of its own', () => {
        const body = buildPanelBody(attribution());
        const text = body.textContent;

        for (const label of [
            'Combat drops',
            'Gathering',
            'Production',
            'Alchemy',
            'Enhancement',
            'Marketplace',
            'Offline progress',
            'Consumables',
            'Market tax',
        ]) {
            expect(text).toContain(label);
        }

        expect(text).toContain('Not explained (residual)');
        expect(text).toContain('Measured net worth change');
        expect(body.querySelector('.mwi-gold-sources-row-residual')).toBeTruthy();
    });

    test('the residual is the gap, not a rounded-away remainder', () => {
        const body = buildPanelBody(attribution());
        const row = body.querySelector('.mwi-gold-sources-row-residual');
        expect(row.textContent).toContain('13.62M');
    });

    test('production is labelled an estimate and the measured sources are not', () => {
        const body = buildPanelBody(attribution());
        const production = body.querySelector('.mwi-gold-sources-row-production');
        const combat = body.querySelector('.mwi-gold-sources-row-combat');
        expect(production.textContent).toContain('Estimated');
        expect(combat.textContent).toContain('Measured');
    });

    test('costs are drawn negative', () => {
        const body = buildPanelBody(attribution());
        expect(body.querySelector('.mwi-gold-sources-row-consumables').textContent).toContain('-300.00K');
        expect(body.querySelector('.mwi-gold-sources-row-marketTax').textContent).toContain('-90.00K');
    });

    test('a window with no measured change says so instead of showing a fake residual', () => {
        const body = buildPanelBody(
            attribution({ totals: { sources: {}, explained: 0, delta: null, residual: null } })
        );
        expect(body.querySelector('.mwi-gold-sources-summary').textContent).toContain('no measured change');
        expect(body.querySelector('.mwi-gold-sources-row-residual').textContent).toContain('—');
    });

    test('unvalued enhancement runs are called out rather than counted as zero', () => {
        const body = buildPanelBody(attribution({ unpricedEnhancementSessions: 2 }));
        expect(body.querySelector('.mwi-gold-sources-unpriced').textContent).toContain('2 enhancement sessions');
    });

    test('a partly valued merged enhancement run is called out', () => {
        const body = buildPanelBody(attribution({ partlyPricedEnhancementSessions: 1 }));
        expect(body.querySelector('.mwi-gold-sources-partly-priced').textContent).toContain(
            '1 enhancement session was only partly valued'
        );
        expect(buildPanelBody(attribution()).querySelector('.mwi-gold-sources-partly-priced')).toBeNull();
    });

    test('the local-time and today’s-prices caveats are on the panel', () => {
        const body = buildPanelBody(attribution());
        expect(body.querySelector('.mwi-gold-sources-note').textContent).toContain('local time');
        expect(body.querySelector('.mwi-gold-sources-note').textContent).toContain('today');
    });
});

describe('the parts at the top', () => {
    const BOOTS = {
        hrid: '/items/pathbreaker_boots_refined',
        level: 10,
        kind: 'item',
        change: 238_000_000,
        oldPrice: 342_000_000,
        newPrice: 580_000_000,
        ask: 590_000_000,
        bid: 295_000_000,
        restsOnAsk: true,
        oddAsk: true,
    };
    const EARRINGS = { ...BOOTS, hrid: '/items/earrings', level: 7, change: 114_000_000, bid: null, oddAsk: false };
    const HOUSE = {
        ...BOOTS,
        hrid: '/house_rooms/dojo',
        kind: 'house',
        level: 5,
        change: -9_000_000,
        restsOnAsk: false,
    };
    /** A window whose price moves were recorded */
    const recorded = (over = {}, split = {}, own = {}) => {
        const parts = changeParts({
            net: 289_000_000,
            earned: 113_000_000,
            settingChange: 2_000_000,
            repriced: {
                repriced: 172_000_000,
                own: 1_000_000,
                apart: 0,
                split: { net: 289_000_000, exact: true, ...split },
            },
            overlap: 8_000_000,
            ...own,
        });
        return attribution({
            totals: {
                sources: {},
                explained: 113_000_000,
                delta: 289_000_000,
                settingChange: 2_000_000,
                residual: parts.notExplained,
                parts,
                movers: [BOOTS, EARRINGS, HOUSE, HOUSE, HOUSE, HOUSE],
                ownWhy: ['custom prices'],
                unrecordedDays: [],
                ...over,
            },
        });
    };
    const part = (body, key) => body.querySelector(`.mwi-gold-sources-part-${key}`).textContent;

    test('three parts and the short line add up to the change, on the panel and in the copied text', () => {
        const window = recorded();
        const body = buildPanelBody(window);
        expect(body.querySelector('.mwi-gold-sources-parts-net').textContent).toContain('+289.00M');
        expect(part(body, 'earned')).toContain('+113.00M');
        expect(part(body, 'moved')).toContain('+172.00M');
        // 289 - 113 - 172 - 2 - 1 + 8 that Earned holds of price changes after a buy
        expect(part(body, 'rest')).toContain('+9.00M');
        const copied = formatAttributionAsText(window);
        for (const text of [body.querySelector('.mwi-gold-sources-parts-others').textContent, copied]) {
            for (const figure of ['+2.00M', '+1.00M', '-8.00M', 'custom prices']) expect(text).toContain(figure);
        }
        expect(copied).toContain('Prices moved: +172.00M');
        // The table ends at the same figures, and the older market line is not needed beside them
        expect(body.querySelector('.mwi-gold-sources-row-repriced').textContent).toContain('+172.00M');
        expect(body.querySelector('.mwi-gold-sources-row-residual').textContent).toContain('+9.00M');
        expect(body.querySelector('.mwi-gold-sources-market-movement')).toBeNull();
        expect(copied).not.toContain('Market movement');
    });

    test('the biggest moves say what is known of the price, and give both prices on a press', () => {
        const window = recorded();
        const rows = [...buildPanelBody(window).querySelectorAll('.mwi-gold-sources-mover')];
        expect(rows).toHaveLength(5);
        expect(rows[0].textContent).toContain('Pathbreaker Boots Refined +10');
        expect(rows[0].textContent).toContain('no buyer near');
        expect(rows[1].querySelector('.mwi-gold-sources-mover-hint').textContent).toMatch(/no buyer$/);
        expect(rows[2].textContent).toContain('Dojo 5');
        expect(rows[2].querySelector('.mwi-gold-sources-mover-hint')).toBeNull();

        const price = rows[0].querySelector('.mwi-gold-sources-mover-price');
        expect(price.style.display).toBe('none');
        rows[0].click();
        expect(price.style.display).toBe('block');
        expect(price.textContent).toContain('342.00M → 580.00M');
        expect(formatAttributionAsText(window)).toContain('342.00M → 580.00M');
    });

    test.each([
        ['no day recorded', attribution(), 'not recorded for these days'],
        [
            'recorded from a day on',
            recorded({ recordedSince: D20, unrecordedDays: ['2026-08-18', '2026-08-19'] }, { exact: false }),
            'Prices moved: ~ +172.00M since 08-20',
        ],
        ['not an hour recorded', recorded({ pricesPending: true }, { net: 0 }), 'Prices moved: not recorded yet'],
        ['some days recorded', recorded({ unrecordedDays: ['2026-08-19'] }), 'Prices moved: ~ +172.00M'],
        ['a part of a day not seen', recorded({}, { exact: false }), 'Prices moved: ~ +172.00M'],
        ['6% of Earned not sure', recorded({}, {}, { unsure: 6_800_000 }), 'Earned: ~ +113.00M'],
        ['5% of it is no mark', recorded({}, {}, { unsure: 5_600_000 }), 'Earned: +113.00M'],
        ['most trades not followed', recorded({}, {}, { unseen: true }), 'Earned: ~ +113.00M'],
        ['6% of the moves not sure', recorded({}, {}, { unsureMoves: 10_400_000 }), 'Prices moved: ~ +172.00M'],
    ])('%s is said, and never shown as 0', (_name, window, said) => {
        const body = buildPanelBody(window);
        expect(formatAttributionAsText(window)).toContain(said);
        const [label, figure] = said.split(': ');
        const text = body.querySelector('.mwi-gold-sources-parts').textContent;
        expect(text).toContain(figure ? label + figure : said);
        expect(part(body, 'moved')).not.toMatch(/moved\+?0/);
    });

    test('the first recorded day has the time instead, and one missing after it is named', () => {
        const start = new Date(2026, 7, 20, 14, 5).getTime();
        const [, day] = attribution().days;
        const window = { ...recorded({ recordedSince: start }, { exact: false }), days: [day] };
        expect(part(buildPanelBody(window), 'moved')).toContain('since 14:05');
        const gap = recorded({ recordedSince: D19, unrecordedDays: ['2026-08-18', '2026-08-20'] }, { exact: false });
        const caveats = buildPanelBody(gap).querySelectorAll('.mwi-gold-sources-parts-caveat');
        const text = [...caveats].map((line) => line.textContent).join(' ');
        expect(text).toContain('08-20');
        expect(text).not.toContain('08-18');
    });

    test('a move whose two prices contradict it is listed without them', () => {
        const window = recorded({ movers: [{ ...HOUSE, oldPrice: null, newPrice: null }] });
        const body = buildPanelBody(window);
        expect(body.querySelector('.mwi-gold-sources-mover').tagName).toBe('DIV');
        for (const text of [body.textContent, formatAttributionAsText(window)]) {
            expect(text).toContain('-9.00M');
            expect(text).not.toMatch(/→|tap for/);
        }
    });

    test('the panel asks for the same window and history, and drops an answer to an older question', async () => {
        const series = [
            { t: D19, total: 1000 },
            { t: D20, total: 4000 },
        ];
        collectGoldSourceInputs.mockResolvedValue({ series });
        let answer;
        repricedInWindow.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
        const opening = goldSourcesPanel.openModal();
        await vi.waitFor(() => expect(repricedInWindow).toHaveBeenCalled());
        expect(repricedInWindow.mock.lastCall[0].series).toBe(series);
        goldSourcesPanel.closeModal();
        answer({ state: 'ok', days: [], totals: null });
        await opening;
        expect(document.getElementById(MODAL_ID)).toBeNull();
        collectGoldSourceInputs.mockReset();
        collectGoldSourceInputs.mockImplementation(async () => ({}));
    });
});

describe('the combat row’s basis', () => {
    /** A combatBasis with everything at rest */
    const basis = (overrides = {}) => ({
        lootLogDays: 0,
        sessionDays: 0,
        uncoveredDays: 0,
        sessions: 0,
        emptySessions: 0,
        sessionsHeld: 0,
        sessionCap: 20,
        lastLootLog: null,
        combatRan: false,
        ...overrides,
    });

    test('names whichever recording fed it, and both when both did', () => {
        expect(combatBasisLabel(basis({ lootLogDays: 3 }))).toBe('Measured — loot log');
        expect(combatBasisLabel(basis({ sessionDays: 2 }))).toBe('Measured — battle feed');
        expect(combatBasisLabel(basis({ lootLogDays: 3, sessionDays: 2 }))).toBe(
            'Measured — loot log 3d, battle feed 2d'
        );
    });

    test('a zero nothing recorded is not called Measured', () => {
        expect(combatBasisLabel(basis({ combatRan: true, uncoveredDays: 7 }))).toBe('Not recorded');
        // No combat at all is a real zero, and says so
        expect(combatBasisLabel(basis())).toBe('Measured');
    });

    test('an attribution from before this existed still labels the row', () => {
        expect(combatBasisLabel(null)).toBeNull();
        expect(sourceTooltip('combat', { combat: D19 })).toContain('Measured');
    });

    test('the coverage line says when the loot log last spoke and what filled the rest', () => {
        const text = combatCoverageText(
            basis({ lastLootLog: D19, sessionDays: 2, uncoveredDays: 3, sessionsHeld: 20, combatRan: true })
        );
        expect(text).toContain('last recorded combat on 2026-08-19');
        expect(text).toContain('battle feed filled 2 days');
        expect(text).toContain('20 most recent runs');
        expect(text).toContain('3 days in this window have neither recording');
    });

    test('the coverage line says what was live, what went to the offline row and what was set aside', () => {
        const text = combatCoverageText(
            basis({
                sessionDays: 3,
                liveDays: 2,
                offlineCombat: 500,
                ambiguousEntries: 1,
                sessionsHeld: 20,
                capReached: false,
                combatRan: true,
            })
        );
        expect(text).toContain('battle feed filled 3 days, 2 days of it recorded live');
        expect(text).toContain('left to the offline row');
        expect(text).toContain('1 loot log record lay across a different run and was set aside');
        // The live record reaches back past the window, so the run cap binds nothing
        expect(text).not.toContain('most recent runs');
    });

    test('the coverage line says plainly when the loot log has never recorded combat', () => {
        expect(combatCoverageText(basis({ sessionDays: 1, combatRan: true }))).toContain('never recorded combat');
    });

    test('the table cell and tooltip carry the basis through', () => {
        const body = buildPanelBody(
            attribution({ combatBasis: basis({ sessionDays: 2, combatRan: true, sessions: 4 }) })
        );
        const row = body.querySelector('.mwi-gold-sources-row-combat');
        expect(row.textContent).toContain('Measured — battle feed');
        expect(row.title).toContain('battle feed filled 2 days');
    });

    test('days neither recording covers are called out, not left as a silent zero', () => {
        const body = buildPanelBody(
            attribution({
                combatBasis: basis({ uncoveredDays: 5, emptySessions: 2, sessions: 2, combatRan: true }),
            })
        );
        const note = body.querySelector('.mwi-gold-sources-combat-gap');
        expect(note.textContent).toContain('5 days');
        expect(note.textContent).toContain('2 recorded runs');
        expect(note.textContent).toContain('residual');
        expect(note.textContent).toContain('20 most recent runs');
    });

    test('nothing is said when both recordings covered the window', () => {
        const body = buildPanelBody(
            attribution({ combatBasis: basis({ lootLogDays: 2, combatRan: true, sessions: 2 }) })
        );
        expect(body.querySelector('.mwi-gold-sources-combat-gap')).toBeNull();
    });
});

describe('buildBars', () => {
    test('one row per day, each with a segment per non-zero source', () => {
        const bars = buildBars(attribution());
        const tracks = bars.querySelectorAll('.mwi-gold-sources-track');
        expect(tracks.length).toBe(2);
        expect(tracks[0].querySelectorAll('.mwi-gold-sources-seg-combat').length).toBe(1);
        expect(tracks[0].querySelectorAll('.mwi-gold-sources-seg-residual').length).toBe(1);
    });

    test('a day with no measured change gets no residual segment', () => {
        const bars = buildBars(attribution());
        const tracks = bars.querySelectorAll('.mwi-gold-sources-track');
        expect(tracks[1].querySelectorAll('.mwi-gold-sources-seg-residual').length).toBe(0);
    });

    test('an empty window says so rather than drawing nothing', () => {
        const bars = buildBars({ days: [] });
        expect(bars.textContent).toContain('No days in this window yet');
    });
});

describe('the residual’s category sub-line', () => {
    const categories = { gold: 2_000_000, items: 11_000_000, fixed: 0, sum: 13_000_000, total: 13_000_000 };

    test('says where the measured change actually sat', () => {
        const line = categoryLineText(categories);
        expect(line).toContain('gold +2.00M');
        expect(line).toContain('items +11.00M');
        expect(line).toContain('fixed 0');
    });

    test('a category the snapshots cannot measure is not a zero', () => {
        const line = categoryLineText({ ...categories, fixed: null, sum: null });
        expect(line).toContain('fixed not recorded');
        expect(line).not.toContain('fixed 0');
    });

    test('there is no line at all without a pair of snapshots', () => {
        expect(categoryLineText(null)).toBe('');
    });

    test('the sub-line is drawn under the residual row', () => {
        const body = buildPanelBody(attribution({ totals: { ...attribution().totals, categories } }));
        const line = body.querySelector('.mwi-gold-sources-row-categories');
        expect(line.textContent).toContain('items +11.00M');
        expect(line.title).toContain('no source is subtracted from them');
    });

    test('a window with no pair says so rather than showing three zeroes', () => {
        const body = buildPanelBody(attribution());
        const line = body.querySelector('.mwi-gold-sources-row-categories');
        expect(line.textContent).toContain('cannot be split by asset category');
    });

    test('the tooltip explains a sum that does not match the total', () => {
        const line = buildPanelBody(
            attribution({ totals: { ...attribution().totals, categories: { ...categories, total: 20_000_000 } } })
        ).querySelector('.mwi-gold-sources-row-categories');
        expect(line.title).toContain('excluded from');
        expect(line.textContent).toContain('excluded +7.00M');
        expect(categoryLineText({ ...categories, total: categories.sum + 3 })).not.toContain('excluded');
    });
});

describe('the market movement row', () => {
    test('names the window it actually covers and what it measured', () => {
        const text = marketMovementText({ from: D19, to: D20, hours: 23.6, value: 4_500_000, heldItems: 812 });
        expect(text).toContain('last 24h');
        expect(text).toContain('+4.50M');
        expect(text).toContain('812 items');
    });

    test('says not enough recorded rather than reporting a zero', () => {
        expect(marketMovementText(null)).toContain('not enough recorded');
        expect(marketMovementText(null)).not.toContain('+0');
    });

    test('is drawn outside the per-day table, and says it is not one of the days', () => {
        const body = buildPanelBody(
            attribution({ marketMovement: { from: D19, to: D20, hours: 12, value: -2_000_000, heldItems: 40 } })
        );
        const row = body.querySelector('.mwi-gold-sources-market-movement');
        expect(row.textContent).toContain('last 12h');
        expect(row.textContent).toContain('-2.00M');
        expect(row.title).toContain('not added to anything');
        // Not one of the source rows, and not in the table
        expect(row.closest('table')).toBeNull();
    });

    test('an attribution with no detail snapshots still draws the row', () => {
        const body = buildPanelBody(attribution());
        expect(body.querySelector('.mwi-gold-sources-market-movement').textContent).toContain('not enough recorded');
    });
});

describe('the new source rows', () => {
    test('tasks and chests are listed and labelled measured', () => {
        const body = buildPanelBody(attribution({ sources: { tasks: 3_000_000, chests: -1_500_000 } }));
        expect(body.textContent).toContain('Tasks');
        expect(body.textContent).toContain('Chest luck');
        expect(body.querySelector('.mwi-gold-sources-row-tasks').textContent).toContain('Measured');
        expect(body.querySelector('.mwi-gold-sources-row-chests').textContent).toContain('-1.50M');
    });

    test('the chest tooltip says the figure is luck against expectation', () => {
        expect(sourceTooltip('chests', {})).toContain('expected value');
    });

    test('chests nothing could price are called out rather than left silent', () => {
        const body = buildPanelBody(attribution({ unpricedChests: 3, unpricedChestItems: 2 }));
        const note = body.querySelector('.mwi-gold-sources-unpriced-chests');
        expect(note.textContent).toContain('3 chests');
        expect(note.textContent).toContain('2 items');
        expect(note.textContent).toContain('residual');
    });

    test('nothing is said when every chest and drop was priced', () => {
        expect(buildPanelBody(attribution()).querySelector('.mwi-gold-sources-unpriced-chests')).toBeNull();
    });
});

describe('tooltips', () => {
    test('name the recording and when it started', () => {
        const tip = sourceTooltip('combat', { combat: D19 });
        expect(tip).toContain('Battle feed recorded live');
        expect(tip).toContain('since 2026-08-19');
        expect(tip).toContain('Measured');
    });

    test('say plainly when a source has recorded nothing', () => {
        expect(coverageText(null)).toContain('Nothing has been recorded');
    });

    test('mark the estimated source as estimated', () => {
        expect(sourceTooltip('production', {})).toContain('Estimated');
    });
});

describe('the modal', () => {
    test('opens, draws, and closes again', async () => {
        collectGoldSourceInputs.mockResolvedValueOnce({
            series: [
                { t: D19, total: 1000 },
                { t: D20, total: 4000 },
            ],
            lootEntries: [],
            actionType: () => null,
            productionDays: [],
            alchemySessions: [],
            enhancementSessions: [],
            tradeFills: [],
            combatSessions: [],
            price: () => null,
            marketTax: 0.05,
        });

        await goldSourcesPanel.openModal();
        const modal = document.getElementById(MODAL_ID);
        expect(modal).toBeTruthy();
        expect(modal.textContent).toContain('Where the gold came from');
        expect(modal.querySelector('.mwi-gold-sources-body')).toBeTruthy();
        expect(modal.textContent).not.toContain('could not be drawn');

        goldSourcesPanel.closeModal();
        expect(document.getElementById(MODAL_ID)).toBeNull();
    });

    test('a source that cannot be read leaves the panel standing', async () => {
        collectGoldSourceInputs.mockRejectedValueOnce(new Error('storage is gone'));
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await goldSourcesPanel.openModal();
        const modal = document.getElementById(MODAL_ID);
        expect(modal).toBeTruthy();
        expect(modal.textContent).toContain('could not be drawn');
        goldSourcesPanel.closeModal();
    });
});

describe('the panel chrome', () => {
    const escape = () =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    test('toggling opens and closes it, the way the 💰 button does', async () => {
        await goldSourcesPanel.toggleModal();
        expect(document.getElementById(MODAL_ID)).toBeTruthy();

        await goldSourcesPanel.toggleModal();
        expect(document.getElementById(MODAL_ID)).toBeNull();
    });

    test('registers a command that opens it from the palette', async () => {
        const command = registeredCommands().find((entry) => entry.name === 'Where the Gold Came From');
        expect(command).toBeTruthy();

        await command.run();
        expect(document.getElementById(MODAL_ID)).toBeTruthy();
    });

    test('Escape closes it', async () => {
        await goldSourcesPanel.openModal();
        expect(document.getElementById(MODAL_ID)).toBeTruthy();

        escape();
        expect(document.getElementById(MODAL_ID)).toBeNull();
    });

    test('geometry is restored on reopen', async () => {
        restoreGeometry.mockClear();

        await goldSourcesPanel.openModal();

        expect(restoreGeometry).toHaveBeenCalledWith(expect.anything(), 'goldSources', expect.any(Object));
    });

    test('reopening after a close reads fresh data rather than carrying over the last character’s', async () => {
        collectGoldSourceInputs.mockResolvedValueOnce({ series: [{ t: D19, total: 1_000 }] });
        await goldSourcesPanel.openModal();
        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(1);

        // What a character switch does to it too: `networth/index.js` calls
        // `closeModal()` on every switch, and this is the guard against the
        // next character seeing the departed one's cached attribution
        goldSourcesPanel.closeModal();

        collectGoldSourceInputs.mockResolvedValueOnce({ series: [{ t: D20, total: 2_000 }] });
        await goldSourcesPanel.openModal();
        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(2);

        goldSourcesPanel.closeModal();
    });
});

describe('a day picked from the calendar', () => {
    test('is forgotten when the panel closes, so the next opening is today', async () => {
        collectGoldSourceInputs.mockResolvedValue({ series: [{ t: D19, total: 1_000 }] });
        await goldSourcesPanel.openModal();
        document.querySelector('.mwi-nw-calendar-toggle').click();
        const cell = document.querySelector('.mwi-nw-calendar-cell');
        const picked = cell.dataset.day;
        cell.click();
        await vi.waitFor(() => expect(document.getElementById(MODAL_ID).textContent).toContain(`— ${picked}`));

        goldSourcesPanel.closeModal();
        await goldSourcesPanel.openModal();

        const modal = document.getElementById(MODAL_ID);
        expect(modal.textContent).not.toContain(picked);
        expect(modal.textContent).not.toContain('Back to today');
        goldSourcesPanel.closeModal();
        collectGoldSourceInputs.mockImplementation(async () => ({}));
    });
});

describe('the covered days line', () => {
    const coveredDays = { first: '2026-12-20', last: '2026-12-25' };

    test('is drawn and copied only when the totals cover fewer days than the window', () => {
        const partial = attribution({ totals: { ...attribution().totals, coveredDays } });
        const line = buildPanelBody(partial).querySelector('.mwi-gold-sources-covered');
        expect(line.textContent).toBe(coveredDaysText(partial.totals));
        expect(line.textContent).toContain('2026-12-20 to 2026-12-25');
        expect(formatAttributionAsText(partial)).toContain(line.textContent);

        const full = attribution();
        expect(buildPanelBody(full).querySelector('.mwi-gold-sources-covered')).toBeNull();
        expect(formatAttributionAsText(full)).not.toContain('Totals cover');
    });
});

describe('a partly priced Welcome Back session', () => {
    test('the offline row is marked and its hover says an item had no price', () => {
        const table = buildTotalsTable(attribution({ partialOfflineSessions: 2 }));
        const row = table.querySelector('.mwi-gold-sources-row-offline');
        expect(row.textContent).toContain('~');
        expect(row.title).toContain('2 Welcome Back sessions had an item with no price');
        expect(table.querySelector('.mwi-gold-sources-row-combat').textContent).not.toContain('~');
    });

    test('a whole record carries no mark', () => {
        const row = buildTotalsTable(attribution()).querySelector('.mwi-gold-sources-row-offline');
        expect(row.textContent).not.toContain('~');
    });
});

describe('chests net worth held at a minimum', () => {
    test('the row and every figure built on it are marked, in the panel, the hover and the copied text', () => {
        const partly = attribution({ partlyPricedChests: 3, sources: { chests: 40_000_000 } });
        const row = buildTotalsTable(partly).querySelector('.mwi-gold-sources-row-chests');
        expect(row.textContent).toContain('~');
        expect(row.title).toContain('3 chests had contents or a key not fully priced');
        expect(netShortMark(partly)).toBe('~ ');
        expect(buildPanelBody(partly).querySelector('.mwi-gold-sources-unpriced-sources').textContent).toContain(
            'takes off that same minimum'
        );
        expect(formatAttributionAsText(partly)).toContain('3 chests had contents');
    });

    test('whole chests carry no mark', () => {
        const row = buildTotalsTable(attribution({ partlyPricedChests: 0 })).querySelector(
            '.mwi-gold-sources-row-chests'
        );
        expect(row.textContent).not.toContain('~');
    });
});

describe('both sides of the chest row', () => {
    const opened = attribution({
        sources: { chests: -100_000_000 },
        unpricedChestItems: 2,
        totals: {
            sources: { chests: -100_000_000 },
            explained: -100_000_000,
            delta: -200_000_000,
            residual: -100_000_000,
            chests: { loot: 300_000_000, worth: 400_000_000 },
            repricingChanges: [{ day: '2026-08-20', text: 'Net worth pricing side: ask to bid' }],
        },
    });

    test('what came out and what the boxes were worth are read without a hover, and copied', () => {
        const body = buildPanelBody(opened);
        const line = body.querySelector('.mwi-gold-sources-row-chest-sides').textContent;
        for (const text of [line, formatAttributionAsText(opened)]) {
            expect(text).toContain('≥ 300.00M');
            expect(text).toContain('400.00M');
        }
        expect(buildTotalsTable(attribution()).querySelector('.mwi-gold-sources-row-chest-sides')).toBeNull();
    });

    test('a setting that repriced everything is dated, copied, and leaves no percentage', () => {
        const body = buildPanelBody(opened);
        for (const text of [body.textContent, formatAttributionAsText(opened)]) {
            expect(text).toContain('2026-08-20: Net worth pricing side: ask to bid');
        }
        expect(body.querySelector('.mwi-gold-sources-parts').textContent).not.toContain('%');
        expect(body.querySelector('table').textContent).not.toContain('%');
    });
});

describe('boxes booked at a minimum', () => {
    test('mark the row and are named, in the panel and the copied text', () => {
        const minimum = attribution({ minimumSourceItems: { alchemy: ['/items/medium_artisans_crate'] } });
        const row = buildTotalsTable(minimum).querySelector('.mwi-gold-sources-row-alchemy');
        expect(row.textContent).toContain('≥');
        expect(netShortMark(minimum)).toBe('~ ');
        for (const text of [row.title, formatAttributionAsText(minimum), buildPanelBody(minimum).textContent]) {
            expect(text).toContain('Medium Artisans Crate');
        }
    });
});

describe('the Alchemy row by action', () => {
    test('draws a line for each kind that moved anything, and copies them', () => {
        const base = attribution();
        const run = attribution({
            totals: {
                ...base.totals,
                sources: { ...base.totals.sources, alchemy: 2_000_000 },
                alchemyKinds: { transmute: 3_000_000, decompose: -1_000_000, coinify: 0, other: 0 },
            },
        });
        const table = buildTotalsTable(run);
        const lines = [...table.querySelectorAll('[class^="mwi-gold-sources-row-alchemy-"]')];
        expect(lines.map((line) => line.textContent)).toEqual(['Transmute+3.00M', 'Decompose-1.00M']);
        expect(formatAttributionAsText(run)).toContain('Alchemy: +2.00M\n    Transmute: +3.00M\n    Decompose: -1.00M');
        expect(buildTotalsTable(base).querySelector('[class^="mwi-gold-sources-row-alchemy-"]')).toBeNull();
    });
});

describe('the Labyrinth row', () => {
    test('says under the row, and in the copied text, what its supplies are short of', () => {
        const short = attribution({
            unpricedSourceItems: { labyrinth: ['/items/purity_rune'] },
            labyrinthBasis: {
                runs: 8,
                noRewards: 4,
                partRewards: 1,
                noSupplies: 2,
                partSupplies: 1,
                ambiguousEntries: 1,
            },
        });
        const table = buildTotalsTable(short);
        // Rewards and supplies are in one figure, so an unpriced one is no bound in either direction
        expect(table.querySelector('.mwi-gold-sources-row-labyrinth').textContent).toContain('~ ');
        for (const text of [
            table.querySelector('.mwi-gold-sources-row-labyrinth-note').textContent,
            formatAttributionAsText(short),
        ]) {
            expect(text).toContain('2 runs with no record of supplies');
            expect(text).toContain('4 runs without recorded rewards are left out');
            expect(text).toContain('at least what is counted');
            expect(text).toMatch(/1 run with only part[^.]*cost more than is taken off/);
            expect(text).toContain('1 loot log record lay');
        }
        const whole = attribution({ labyrinthBasis: { runs: 3, noSupplies: 0, partSupplies: 0, ambiguousEntries: 0 } });
        const noteOf = (value) => buildTotalsTable(value).querySelector('.mwi-gold-sources-row-labyrinth-note');
        expect(noteOf(whole)).toBeNull();
        expect(netShortMark(whole)).toBe('');
        settingsOff.add('labyrinthRunLedger');
        expect(noteOf(whole).textContent).toContain('record what each run leaves unspent');
        settingsOff.clear();
    });

    test.each([
        ['rewards that may have gone unseen: at least', { partRewards: 1 }, '≥ '],
        ['supplies that are not recorded: an estimate', { noSupplies: 1 }, '~ '],
        ['both ways', { partRewards: 1, partSupplies: 1 }, '~ '],
        ['runs left out change nothing in it', { noRewards: 3 }, ''],
    ])('its mark, %s', (_name, basis, mark) => {
        const short = attribution({ labyrinthBasis: { runs: 3, ...basis } });
        expect(sourceShortMark(short, 'labyrinth')).toBe(mark);
        expect(netShortMark(short)).toBe(mark ? '~ ' : '');
    });
});

describe('buildTotalsTable', () => {
    test('shares are taken against the measured change, so they add up to more than nothing', () => {
        const table = buildTotalsTable(attribution());
        const combat = table.querySelector('.mwi-gold-sources-row-combat');
        // 5M of a 20M measured change
        expect(combat.textContent).toContain('25%');
    });

    test('a loss explained by a loss is a positive share of it', () => {
        // Both sides negative: enhancement burned 16M of a 20M fall. The
        // signed-numerator version printed -80%, which reads as "worked against
        // the change" when it is in fact most of the change
        const table = buildTotalsTable(
            attribution({
                totals: {
                    sources: { enhancement: -16_000_000 },
                    explained: -16_000_000,
                    delta: -20_000_000,
                    residual: null,
                },
            })
        );

        const enhancement = table.querySelector('.mwi-gold-sources-row-enhancement');
        expect(enhancement.textContent).toContain('80%');
        expect(enhancement.textContent).not.toContain('-80%');
        // The direction is still on the amount beside it
        expect(enhancement.textContent).toContain('-16');
    });

    test('the column says what the share is of', () => {
        expect(buildTotalsTable(attribution()).textContent).toContain('Share of change');
    });

    test('with no measured change there is nothing to take a share of', () => {
        const table = buildTotalsTable(
            attribution({ totals: { sources: {}, explained: 0, delta: null, residual: null } })
        );
        expect(table.querySelector('.mwi-gold-sources-row-combat').textContent).toContain('—');
    });
});

describe('the daily net worth calendar section', () => {
    const NOW = new Date(2026, 7, 22, 15).getTime();
    /** A snapshot at a local wall-clock time, so the day keying is the reader's */
    const at = (month, day, hour, total) => ({ t: new Date(2026, month - 1, day, hour).getTime(), total });

    /** Open the section and hand back the drawn calendar */
    function openCalendar(series, now = NOW) {
        const body = buildPanelBody(attribution(), { series, now });
        const section = body.querySelector('.mwi-nw-calendar-section');
        section.querySelector('.mwi-nw-calendar-toggle').click();
        return { body, section };
    }

    test('the grid is not built until the section is opened', () => {
        const body = buildPanelBody(attribution(), { series: [at(8, 20, 20, 100)], now: NOW });
        const section = body.querySelector('.mwi-nw-calendar-section');

        expect(section).toBeTruthy();
        expect(section.querySelector('.mwi-nw-calendar-grid')).toBeNull();

        section.querySelector('.mwi-nw-calendar-toggle').click();
        expect(section.querySelector('.mwi-nw-calendar-grid')).toBeTruthy();
    });

    test('a day holding a setting change names it and is colored by what was earned', () => {
        const marker = { step: 5000, changes: [{ id: 'networth_x', from: false, to: true, step: 5000 }] };
        const { section } = openCalendar([at(8, 20, 20, 1000), { ...at(8, 21, 20, 5900), marker }]);
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');

        expect(cell.className).toContain('mwi-nw-calendar-cell-loss');
        expect(cell.title).toContain('Leaves out a setting change of +');
    });

    test('a panel drawn without a series has no calendar at all', () => {
        expect(buildPanelBody(attribution()).querySelector('.mwi-nw-calendar-section')).toBeNull();
    });

    test('cells are classed by the sign of the day', () => {
        const { section } = openCalendar([at(8, 19, 20, 100), at(8, 20, 20, 900), at(8, 21, 20, 400)]);
        const cell = (day) => section.querySelector(`.mwi-nw-calendar-cell[data-day="${day}"]`);

        expect(cell('2026-08-20').className).toContain('mwi-nw-calendar-cell-gain');
        expect(cell('2026-08-21').className).toContain('mwi-nw-calendar-cell-loss');
        // The opening day has nothing before it, and today has no snapshot
        expect(cell('2026-08-19').className).toContain('mwi-nw-calendar-cell-nodata');
        expect(cell('2026-08-22').className).toContain('mwi-nw-calendar-cell-nodata');
    });

    test('a day with no snapshot says so rather than reading as a flat day', () => {
        const { section } = openCalendar([at(8, 20, 20, 100), at(8, 21, 20, 160)]);
        const quiet = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-22"]');

        expect(quiet.title).toContain('no data');
        expect(quiet.title).toContain('not a day of zero change');
        expect(quiet.className).not.toContain('mwi-nw-calendar-cell-flat');
    });

    test('the tooltip carries the exact figure and the date', () => {
        const { section } = openCalendar([at(8, 20, 20, 1_000_000), at(8, 21, 20, 3_500_000)]);
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');

        expect(cell.title).toContain('2026-08-21');
        expect(cell.title).toContain('+2.50M');
    });

    test('a cell carrying a multi-day gap is marked and says how far back the last snapshot is', () => {
        const { section } = openCalendar([at(8, 16, 20, 100), at(8, 21, 20, 700)]);
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');

        expect(cell.className).toContain('mwi-nw-calendar-cell-gap');
        expect(cell.textContent).toBe('·');
        expect(cell.title).toContain('5 days back');
        expect(cell.title).toContain('whole change');
    });

    test('an ordinary day is not marked', () => {
        const { section } = openCalendar([at(8, 20, 20, 100), at(8, 21, 20, 160)]);
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');
        expect(cell.className).not.toContain('mwi-nw-calendar-cell-gap');
        expect(cell.textContent).toBe('');
    });

    test('the summary line names both extremes and counts the days each way', () => {
        const { section } = openCalendar([
            at(8, 18, 20, 1_000_000),
            at(8, 19, 20, 3_000_000),
            at(8, 20, 20, 2_000_000),
            at(8, 21, 20, 2_500_000),
        ]);

        const summary = section.querySelector('.mwi-nw-calendar-summary').textContent;
        expect(summary).toContain('Best +2.00M on 2026-08-19');
        expect(summary).toContain('worst -1.00M on 2026-08-20');
        expect(summary).toContain('2 up / 1 down');
    });

    test('an empty history says nothing has been measured rather than reporting a best day', () => {
        const { section } = openCalendar([]);
        expect(section.querySelector('.mwi-nw-calendar-summary').textContent).toContain('No day in this window');
    });

    test('without a handler, a cell is not clickable', () => {
        const { section } = openCalendar([at(8, 20, 20, 100), at(8, 21, 20, 160)]);
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');
        expect(cell.style.cursor).not.toBe('pointer');
        expect(cell.title).not.toContain('Click to open');
    });

    test('clicking a cell calls the handler with that day, when one is given', () => {
        const onSelectDay = vi.fn();
        const body = buildPanelBody(attribution(), {
            series: [at(8, 20, 20, 100), at(8, 21, 20, 160)],
            now: NOW,
            onSelectDay,
        });
        const section = body.querySelector('.mwi-nw-calendar-section');
        section.querySelector('.mwi-nw-calendar-toggle').click();
        const cell = section.querySelector('.mwi-nw-calendar-cell[data-day="2026-08-21"]');

        expect(cell.style.cursor).toBe('pointer');
        expect(cell.title).toContain('Click to open');
        cell.click();
        expect(onSelectDay).toHaveBeenCalledWith('2026-08-21');
    });
});

describe('calendarSummaryText', () => {
    test('nothing measured is not dressed up as a zero best day', () => {
        expect(calendarSummaryText({ measured: 0, positive: 0, negative: 0, best: null, worst: null })).toContain(
            'No day in this window'
        );
        expect(calendarSummaryText(null)).toContain('No day in this window');
    });
});

describe('calendarCellKind', () => {
    test('classes by sign, with a zero of its own and no data of its own', () => {
        expect(calendarCellKind({ delta: 5 })).toBe('gain');
        expect(calendarCellKind({ delta: -5 })).toBe('loss');
        expect(calendarCellKind({ delta: 0 })).toBe('flat');
        expect(calendarCellKind({ delta: null })).toBe('nodata');
        expect(calendarCellKind(null)).toBe('nodata');
    });
});

describe('formatAttributionAsText', () => {
    test('mirrors what the panel draws — day rows, sources, residual, and the measured total', () => {
        const text = formatAttributionAsText(attribution());

        expect(text).toContain('Where the gold came from — 2026-08-19 to 2026-08-20');
        expect(text).toContain('2026-08-19: +7.00M');
        expect(text).toContain('2026-08-20: no data');
        expect(text).toContain('explained +6.38M, not explained +620.00K');
        expect(text).toContain('Market movement');
        expect(text).toContain('Combat drops: +5.00M');
        expect(text).toContain('Consumables: -300.00K');
        expect(text).toContain('Not explained (residual): +13.62M');
        expect(text).toContain('Measured net worth change: +20.00M');
    });

    test('a window with no measured change says so rather than printing a fabricated number', () => {
        const text = formatAttributionAsText(
            attribution({ totals: { sources: {}, explained: 0, delta: null, residual: null } })
        );

        expect(text).toContain('Not explained (residual): —');
        expect(text).toContain('Measured net worth change: not measured');
    });

    test('handles a missing attribution without throwing', () => {
        expect(() => formatAttributionAsText(null)).not.toThrow();
        expect(formatAttributionAsText(null)).toContain('Where the gold came from');
    });
});

describe('rows short of an unpriced item', () => {
    const short = {
        unpricedSourceItems: {
            combat: ['/items/ghost_relic', '/items/sword+7'],
            dungeonKeys: ['/items/pirate_entry_key'],
        },
    };
    const rowAmount = (table, key) => table.querySelector(`.mwi-gold-sources-row-${key} td:nth-child(2)`).textContent;

    test('an income row reads at least, a cost row reads an estimate, and a whole row is plain', () => {
        const table = buildTotalsTable(attribution(short));
        expect(rowAmount(table, 'combat')).toBe('≥ +5.00M');
        expect(rowAmount(table, 'dungeonKeys')).toMatch(/^~ /);
        expect(rowAmount(table, 'gathering')).toBe('+1.00M');
        expect(rowAmount(table, 'consumables')).toBe('-300.00K');
        // A figure built from the rows is no bound either way, so the residual reads as an estimate
        expect(rowAmount(table, 'residual')).toMatch(/^~ /);
    });

    test('names the items in the row tooltip, with a plain name and the enhancement level', () => {
        const table = buildTotalsTable(attribution(short));
        const title = table.querySelector('.mwi-gold-sources-row-combat').title;
        expect(title).toContain('Ghost Relic, Sword +7');
        expect(title).toContain('at least');
    });

    test('a window with nothing unpriced carries no mark anywhere', () => {
        const table = buildTotalsTable(attribution());
        expect(table.textContent).not.toMatch(/[≥~]/);
        const body = buildPanelBody(attribution({ unpricedSourceItems: { combat: [], dungeonKeys: [] } }));
        expect(body.querySelector('.mwi-gold-sources-unpriced-sources')).toBeNull();
        expect(body.textContent).not.toMatch(/[≥~]/);
        // A record from before the field existed reads as none too
        expect(buildTotalsTable(attribution({ unpricedSourceItems: undefined })).textContent).not.toMatch(/[≥~]/);
    });

    test('a warning names an item as the game does', () => {
        const names = { '/items/purdoras_box_skilling': { name: "Purdora's Box (Skilling)" } };
        const details = vi.spyOn(dataManager, 'getItemDetails').mockImplementation((hrid) => names[hrid] ?? null);
        const combat = ['/items/purdoras_box_skilling', '/items/purdoras_box_skilling+2', '/items/ghost_relic'];
        const text = formatAttributionAsText(attribution({ unpricedSourceItems: { combat } }));
        expect(text).toContain("(Purdora's Box (Skilling), Purdora's Box (Skilling) +2, Ghost Relic)");
        details.mockRestore();
    });

    test('the top line marks what the rows add up to, and a warning names each row', () => {
        const body = buildPanelBody(attribution(short));
        expect(body.querySelector('.mwi-gold-sources-part-earned').textContent).toContain('~ ');
        expect(body.querySelector('.mwi-gold-sources-part-rest').textContent).toContain('~ ');
        const warning = body.querySelector('.mwi-gold-sources-unpriced-sources').textContent;
        expect(warning).toContain('Combat drops: 2 items had no price and counted as nothing (Ghost Relic, Sword +7)');
        expect(warning).toContain('Dungeon keys: 1 item had no price and counted as free (Pirate Entry Key)');
    });

    test('the day bars title a short row’s segment the same way', () => {
        const bars = buildBars(attribution(short));
        const combat = bars.querySelector('.mwi-gold-sources-seg-combat');
        expect(combat.title).toContain('≥ +5.00M');
        const gathering = bars.querySelector('.mwi-gold-sources-seg-gathering');
        expect(gathering.title).not.toContain('≥');
    });

    test('the copied text carries the same marks and names the items', () => {
        const text = formatAttributionAsText(attribution(short));
        expect(text).toContain('Combat drops: ≥ +5.00M');
        expect(text).toContain('Gathering: +1.00M');
        expect(text).toMatch(/Dungeon keys: ~ /);
        expect(text).toMatch(/Not explained \(residual\): ~ \+13.62M/);
        expect(text).toContain('Not fully priced');
        expect(text).toContain('Ghost Relic, Sword +7');
        expect(formatAttributionAsText(attribution())).not.toContain('Not fully priced');
    });
});

describe('opened before the trade ledger is ready', () => {
    const finishLedger = () => {
        ledger.ready = true;
        for (const listener of [...ledger.listeners]) listener();
    };

    beforeEach(() => {
        goldSourcesPanel.hide();
        ledger.ready = false;
        ledger.listeners.clear();
        collectGoldSourceInputs.mockReset();
        collectGoldSourceInputs.mockImplementation(async () => ({ tradesPending: !ledger.ready }));
    });

    afterEach(() => {
        goldSourcesPanel.hide();
        ledger.ready = true;
        vi.restoreAllMocks();
    });

    test('reads again, once, when the ledger becomes ready', async () => {
        await goldSourcesPanel.openModal();
        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(1);

        finishLedger();
        await goldSourcesPanel.openModal();

        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(2);
        expect(ledger.listeners.size).toBe(0);
    });

    test('a closed panel stops waiting', async () => {
        await goldSourcesPanel.openModal();
        expect(ledger.listeners.size).toBe(1);
        goldSourcesPanel.closeModal();
        expect(ledger.listeners.size).toBe(0);
    });

    test('another character’s ledger does not redraw the old one’s answer', async () => {
        const who = vi.spyOn(dataManager, 'getCurrentCharacterId').mockReturnValue('one');
        await goldSourcesPanel.openModal();
        expect(ledger.listeners.size).toBe(1);

        who.mockReturnValue('two');
        finishLedger();

        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(1);
    });
});

describe('opened before the net worth history is loaded', () => {
    const news = (state) => {
        Object.assign(history, state);
        const waiting = [...history.listeners];
        history.listeners.clear();
        for (const listener of waiting) listener();
    };
    const text = () => document.getElementById(MODAL_ID).textContent;

    beforeEach(() => {
        goldSourcesPanel.hide();
        Object.assign(history, { ready: false, reading: false });
        history.listeners.clear();
        collectGoldSourceInputs.mockReset();
        collectGoldSourceInputs.mockImplementation(async () => ({ series: [] }));
    });

    afterEach(() => {
        goldSourcesPanel.hide();
        Object.assign(history, { ready: true, reading: true });
        settingsOff.clear();
    });

    test('says it is loading, and draws when the history and then its first reading are there', async () => {
        await goldSourcesPanel.openModal();
        expect(text()).toContain('Loading…');
        expect(text()).not.toContain('not two net worth snapshots');
        expect(collectGoldSourceInputs).not.toHaveBeenCalled();

        news({ ready: true });
        await vi.waitFor(() => expect(text()).toContain('not two net worth snapshots'));
        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(1);

        const now = Date.now();
        const series = [
            { t: now - 26 * 3600_000, total: 1000 },
            { t: now, total: 4000 },
        ];
        collectGoldSourceInputs.mockImplementation(async () => ({ series }));
        news({ reading: true });
        await vi.waitFor(() => expect(document.querySelector('.mwi-gold-sources-parts-net')).toBeTruthy());
        expect(collectGoldSourceInputs).toHaveBeenCalledTimes(2);
        expect(history.listeners.size).toBe(0);
    });

    test('a closed panel stops waiting, and a history that is switched off is not waited for', async () => {
        await goldSourcesPanel.openModal();
        expect(history.listeners.size).toBe(1);
        goldSourcesPanel.closeModal();
        expect(history.listeners.size).toBe(0);

        settingsOff.add('networth_historyChart');
        await goldSourcesPanel.openModal();
        expect(text()).toContain('not two net worth snapshots');
        expect(history.listeners.size).toBe(0);
    });
});

describe('a trade ledger read only in part', () => {
    afterEach(() => goldSourcesPanel.hide());

    test('is named beside the marketplace row, in the panel and in the copied text', async () => {
        goldSourcesPanel.hide();
        collectGoldSourceInputs.mockReset();
        collectGoldSourceInputs.mockImplementation(async () => ({
            tradesUnread: 'The fills recorded on 2026-01-01 (UTC)',
        }));
        await goldSourcesPanel.openModal();
        const warning = document.querySelector('.mwi-gold-sources-unread-trades');
        expect(warning.textContent).toContain('2026-01-01');
        expect(warning.textContent).toContain('could not be read');
        const text = formatAttributionAsText({ tradesUnread: 'The fills recorded on 2026-01-01 (UTC)' });
        expect(text).toContain('2026-01-01');
        expect(formatAttributionAsText({})).not.toContain('could not be read');
    });
});

describe('what is remembered when the panel is torn down', () => {
    afterEach(() => settingsOff.clear());

    test('the feature teardown on a character switch is not the player closing the panel', async () => {
        const { default: networthFeature } = await import('./index.js');
        await goldSourcesPanel.openModal();
        saveOpenState.mockClear();
        // The switch clears the settings cache before the teardown, so nothing reads as on
        settingsOff.add('networth').add('networth_goldSources');

        networthFeature.disable();

        expect(goldSourcesPanel.isOpen()).toBe(false);
        expect(saveOpenState).not.toHaveBeenCalled();
    });

    test.each([
        ['networth', false],
        ['networth_goldSources', true],
    ])('turning %s off leaves it recorded closed (already hidden: %s)', async (key, hidden) => {
        await goldSourcesPanel.openModal();
        if (hidden) goldSourcesPanel.closeModal({ remember: false });
        saveOpenState.mockClear();

        for (const callback of settingListeners[key] || []) callback(false);

        expect(goldSourcesPanel.isOpen()).toBe(false);
        expect(saveOpenState).toHaveBeenLastCalledWith('goldSources', false);
    });
});
