/**
 * @vitest-environment happy-dom
 *
 * Guild Shrines category on the net worth history chart.
 *
 * Fixed Assets picked up a `guildShrines` value, and the chart needs a line for
 * it like every other category (gold, inventory, equipment, listings, house,
 * abilities). The one wrinkle: only snapshots taken after the recording site
 * starts writing the field will have it. Snapshots taken before that keep
 * rendering with the field simply absent, so the tests lean on that — a
 * missing field must read as "no data point here", never a fabricated zero.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { BUTTON_LOOK } from '../../utils/game-look.js';

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_ACCENT: '#22c55e',
        COLOR_PROFIT: '#047857',
        COLOR_LOSS: '#f87171',
        Z_FLOATING_PANEL: 1100,
        getSettingValue: () => null,
        getSetting: () => false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback) => fallback),
        set: vi.fn(),
    },
}));

const getHistory = vi.fn(() => []);
const getDetailSnapshot = vi.fn(() => null);
const deleteSnapshot = vi.fn(async () => {});
const hiddenReadings = vi.fn(() => 0);
vi.mock('./networth-history.js', () => ({
    default: { getHistory, getDetailSnapshot, deleteSnapshot, hiddenReadings },
    GAP_THRESHOLD_MS: 2 * 60 * 60 * 1000,
}));

const { default: storage } = await import('../../core/storage.js');
const { default: networthHistoryChart, computeAllTimeExtremes } = await import('./networth-history-chart.js');

/** A captured Chart.js construction, so tests can inspect what would be drawn. */
class FakeChart {
    constructor(ctx, config) {
        this.ctx = ctx;
        this.config = config;
        FakeChart.lastInstance = this;
    }
    destroy() {}
}

const OLD_T = Date.parse('2026-08-01T00:00:00Z'); // before Guild Shrines was recorded
const NEW_T = Date.parse('2026-08-01T01:00:00Z'); // after

/** @returns {Object} A snapshot from before the guildShrines field existed */
function oldSnapshot() {
    return {
        t: OLD_T,
        total: 1000,
        nonExcluded: 1000,
        gold: 100,
        inventory: 300,
        equipment: 200,
        listings: 100,
        house: 250,
        abilities: 50,
        // no guildShrines field
    };
}

/** @returns {Object} A snapshot from after the guildShrines field was added */
function newSnapshot() {
    return {
        t: NEW_T,
        total: 1100,
        nonExcluded: 1100,
        gold: 100,
        inventory: 300,
        equipment: 200,
        listings: 100,
        house: 250,
        abilities: 50,
        guildShrines: 100,
    };
}

function findDataset(label) {
    return FakeChart.lastInstance.config.data.datasets.find((d) => d.label === label);
}

beforeEach(() => {
    document.body.innerHTML = '';
    globalThis.Chart = FakeChart;
    FakeChart.lastInstance = null;
    getHistory.mockReset().mockReturnValue([]);
    getDetailSnapshot.mockReset().mockReturnValue(null);
    deleteSnapshot.mockReset().mockResolvedValue();

    // Reset chart singleton state between tests — it remembers prefs/selections
    // between openings, which is right for the UI and wrong for a test.
    networthHistoryChart.chartInstance = null;
    networthHistoryChart.connectGaps = false;
    networthHistoryChart.showBars = false;
    networthHistoryChart.movingAvgWindow = 0;
    networthHistoryChart.activeRange = 'all';
    networthHistoryChart.categoryVisibility = {
        showTotal: true,
        showNonExcluded: true,
        gold: false,
        inventory: false,
        equipment: false,
        listings: false,
        house: false,
        abilities: false,
        guildShrines: false,
    };
});

describe('Guild Shrines chart series', () => {
    test('is included in the datasets when toggled on, following the existing category convention', () => {
        getHistory.mockReturnValue([oldSnapshot(), newSnapshot()]);
        networthHistoryChart.categoryVisibility.guildShrines = true;

        // openModal builds the canvas/legend and renders once
        return networthHistoryChart.openModal().then(() => {
            const dataset = findDataset('Guild Shrines');
            expect(dataset).toBeTruthy();
            expect(dataset.borderColor).toBe('#ec4899');
            expect(dataset.type).toBe('line');

            // Old snapshot lacks the field -> NaN (a gap), not a fabricated 0
            expect(dataset.data[0].x).toBe(OLD_T);
            expect(Number.isNaN(dataset.data[0].y)).toBe(true);

            // New snapshot carries the real value through untouched
            expect(dataset.data[1]).toEqual({ x: NEW_T, y: 100 });
        });
    });

    test('is left out of the datasets when the toggle is off', () => {
        getHistory.mockReturnValue([oldSnapshot(), newSnapshot()]);
        // categoryVisibility.guildShrines stays false from beforeEach

        return networthHistoryChart.openModal().then(() => {
            expect(findDataset('Guild Shrines')).toBeUndefined();
        });
    });

    test('does not crash rendering a range built entirely from pre-field snapshots', () => {
        getHistory.mockReturnValue([oldSnapshot(), { ...oldSnapshot(), t: OLD_T + 1000 }]);
        networthHistoryChart.categoryVisibility.guildShrines = true;

        expect(() => networthHistoryChart.openModal()).not.toThrow();

        return networthHistoryChart.openModal().then(() => {
            const dataset = findDataset('Guild Shrines');
            expect(dataset).toBeTruthy();
            expect(dataset.data.every((p) => Number.isNaN(p.y))).toBe(true);
        });
    });
});

describe('Guild Shrines summary stat', () => {
    const stat = () =>
        [...document.querySelectorAll('#mwi-nw-chart-stats span')].find((s) =>
            s.textContent.startsWith('Guild Shrines')
        );

    test('runs from the first reading that recorded the field, never from a fabricated zero', async () => {
        getHistory.mockReturnValue([
            oldSnapshot(),
            newSnapshot(),
            { ...newSnapshot(), t: NEW_T + 2 * 3_600_000, guildShrines: 130 },
        ]);
        networthHistoryChart.categoryVisibility.guildShrines = true;
        await networthHistoryChart.openModal();
        // 100 -> 130 is +30; read from the old point's missing field as 0 it was +130 of "growth"
        expect(stat().textContent).toContain('+30');
        expect(stat().textContent).not.toContain('+130');
    });

    test('is left out when no earlier reading carries the field to compare against', async () => {
        getHistory.mockReturnValue([oldSnapshot(), newSnapshot()]);
        networthHistoryChart.categoryVisibility.guildShrines = true;
        await networthHistoryChart.openModal();
        expect(stat()).toBeUndefined();
    });
});

describe('Guild Shrines legend / toggle chip', () => {
    test('renders a chip in the category row alongside the other categories', async () => {
        getHistory.mockReturnValue([newSnapshot()]);
        await networthHistoryChart.openModal();

        const buttons = [...document.querySelectorAll('button')];
        const chip = buttons.find((b) => b.textContent.includes('Guild Shrines'));
        expect(chip).toBeTruthy();

        // Same swatch-dot treatment as every other category chip
        const dot = chip.querySelector('span');
        expect(dot.style.background).toContain('#ec4899');
    });

    test('toggling the chip re-renders the chart with the series added', async () => {
        getHistory.mockReturnValue([newSnapshot()]);
        await networthHistoryChart.openModal();
        expect(findDataset('Guild Shrines')).toBeUndefined();

        const buttons = [...document.querySelectorAll('button')];
        const chip = buttons.find((b) => b.textContent.includes('Guild Shrines'));
        chip.click();

        expect(networthHistoryChart.categoryVisibility.guildShrines).toBe(true);
        expect(findDataset('Guild Shrines')).toBeTruthy();
    });
});

describe('Guild Shrines tooltip breakdown', () => {
    test('appears in the custom tooltip line list', () => {
        getHistory.mockReturnValue([oldSnapshot(), newSnapshot()]);
        return networthHistoryChart.openModal().then(() => {
            const totalPoint = {
                raw: { x: NEW_T, _raw: newSnapshot() },
                dataset: { label: 'Total Net Worth', data: findDataset('Total Net Worth').data },
                dataIndex: findDataset('Total Net Worth').data.length - 1,
            };
            const context = {
                chart: { canvas: document.getElementById('mwi-nw-chart-canvas') },
                tooltip: { opacity: 1, dataPoints: [totalPoint], caretX: 10, caretY: 10 },
            };
            networthHistoryChart._renderCustomTooltip(context);
            const tooltipEl = document.getElementById('mwi-nw-chart-tooltip');
            expect(tooltipEl.innerHTML).toContain('Guild Shrines');
            expect(tooltipEl.innerHTML).toContain('100');
        });
    });
});

describe('computeAllTimeExtremes', () => {
    test('finds the highest and lowest total in the history, ignoring point order', () => {
        const history = [
            { t: 1, total: 500 },
            { t: 2, total: 900 },
            { t: 3, total: 100 },
            { t: 4, total: 700 },
        ];
        const { high, low } = computeAllTimeExtremes(history);
        expect(high).toEqual({ t: 2, total: 900 });
        expect(low).toEqual({ t: 3, total: 100 });
    });

    test('skips points with no finite total rather than treating them as zero', () => {
        const history = [
            { t: 1, total: 500 },
            { t: 2, total: NaN },
            { t: 3, total: undefined },
        ];
        const { high, low } = computeAllTimeExtremes(history);
        expect(high).toEqual({ t: 1, total: 500 });
        expect(low).toEqual({ t: 1, total: 500 });
    });

    test('returns nulls for an empty or missing history', () => {
        expect(computeAllTimeExtremes([])).toEqual({ high: null, low: null });
        expect(computeAllTimeExtremes(null)).toEqual({ high: null, low: null });
    });
});

describe('All-Time High stat', () => {
    test('shows the highest total ever recorded, not just the plotted range', async () => {
        getHistory.mockReturnValue([
            { t: OLD_T, total: 5_000_000, nonExcluded: 5_000_000 },
            { t: OLD_T + 3_600_000, total: 9_000_000, nonExcluded: 9_000_000 },
            { t: NEW_T, total: 6_000_000, nonExcluded: 6_000_000 },
        ]);

        await networthHistoryChart.openModal();
        const statsRow = document.getElementById('mwi-nw-chart-stats');
        expect(statsRow.textContent).toContain('All-Time High');
        expect(statsRow.textContent).toContain('9.00M');
    });

    test('reads "(now)" when the current total is the all-time high', async () => {
        getHistory.mockReturnValue([
            { t: OLD_T, total: 5_000_000, nonExcluded: 5_000_000 },
            { t: NEW_T, total: 9_000_000, nonExcluded: 9_000_000 },
        ]);

        await networthHistoryChart.openModal();
        const statsRow = document.getElementById('mwi-nw-chart-stats');
        expect(statsRow.textContent).toContain('All-Time High');
        expect(statsRow.innerHTML).toContain('(now)');
    });

    test('says how many readings were left out as price faults, and nothing when none were', async () => {
        getHistory.mockReturnValue([
            { t: OLD_T, total: 5_000_000, nonExcluded: 5_000_000 },
            { t: NEW_T, total: 9_000_000, nonExcluded: 9_000_000 },
        ]);
        hiddenReadings.mockReturnValueOnce(2);
        await networthHistoryChart.openModal();
        expect(document.getElementById('mwi-nw-chart-stats').textContent).toContain('(2 bad readings left out)');

        document.body.innerHTML = '';
        await networthHistoryChart.openModal();
        expect(document.getElementById('mwi-nw-chart-stats').textContent).not.toContain('left out');
    });
});

describe('growth figures and setting-change markers', () => {
    const now = Date.now();
    const marked = (step, extra = {}) => ({
        changes: [{ id: 'networth_includeLabyrinthTokens', from: false, to: true }],
        step,
        unseparated: [],
        raw: step,
        ...extra,
    });

    test('a step wholly on Non-Excl is named in the hover, and the total line still says nothing moved', () => {
        const up = networthHistoryChart._markerTooltipHtml(marked(0, { stepCounted: 900_000_000 }));
        expect(up).toContain('No effect on the total');
        expect(up).toContain('Non-Excl step: +900.00M');
        const floored = networthHistoryChart._markerTooltipHtml(
            marked(0, { stepCounted: 0, floor: ['networth_includeLabyrinthTokens'] })
        );
        expect(floored).toContain('At least this much');
        expect(floored).not.toContain('No effect on the total');

        const down = networthHistoryChart._markerTooltipHtml(marked(0, { stepCounted: -900_000_000 }));
        expect(down).toContain('Non-Excl step: -900.00M');
        // The ordinary case says nothing of it: the books only moved between lines, or a token moved both figures
        expect(networthHistoryChart._markerTooltipHtml(marked(0, { stepCounted: 0 }))).not.toContain('Non-Excl step');
        expect(networthHistoryChart._markerTooltipHtml(marked(400, { stepCounted: 0 }))).not.toContain('Non-Excl step');
    });

    test('a partial bill on books moved past their exclusion is a floor on the Non-Excl line, not the total', () => {
        const SWITCH = 'networth_abilityBooksAsInventory';
        const html = networthHistoryChart._markerTooltipHtml({
            changes: [{ id: SWITCH, from: false, to: true }],
            step: 0,
            stepCounted: 900_000_000,
            unseparated: [],
            floor: [SWITCH],
            raw: 0,
        });
        expect(html).toContain('No effect on the total');
        expect(html).toContain('Non-Excl step: at least +900.00M');
        expect(html).not.toContain('At least this much');
    });

    describe('a marker part of which repeats an earlier reading', () => {
        const batch = {
            changes: [
                { id: 'networth_includeLabyrinthTokens', from: false, to: true, step: 100, stepCounted: 100 },
                { id: 'networth_includeCowbells', from: false, to: true, step: 50, stepCounted: 50 },
            ],
            step: 150,
            stepCounted: 150,
            unseparated: [],
            raw: 150,
        };

        test('hovers what counted, and says the rest was counted already', () => {
            const html = networthHistoryChart._markerTooltipHtml(batch, {
                step: 50,
                stepCounted: 50,
                unseparated: [],
                floor: [],
            });
            expect(html).toContain('Step: +50');
            expect(html).not.toContain('Step: +150');
            expect(html).toContain('The rest was already counted');
        });

        test('the hover over a point in the chart reads the history', () => {
            const t = (hours) => now - hours * 3_600_000;
            const first = {
                t: t(3),
                total: 1000,
                marker: {
                    changes: [batch.changes[0]],
                    step: 100,
                    stepCounted: 100,
                    unseparated: [],
                    raw: 100,
                },
            };
            const second = { t: t(2), total: 1150, marker: batch };
            getHistory.mockReturnValue([first, second]);
            const parent = document.createElement('div');
            document.body.appendChild(parent);
            const hover = (raw, dataIndex) =>
                networthHistoryChart._renderCustomTooltip({
                    chart: { canvas: { parentElement: parent, offsetLeft: 0, offsetTop: 0 } },
                    tooltip: {
                        opacity: 1,
                        caretX: 0,
                        caretY: 0,
                        dataPoints: [
                            {
                                dataset: { label: 'Total Net Worth', data: [{ _raw: first }, { _raw: second }] },
                                dataIndex,
                                raw: { x: raw.t, _raw: raw },
                            },
                        ],
                    },
                });
            hover(second, 1);
            const shown =
                parent.querySelector('#mwi-nw-chart-tooltip') ?? document.getElementById('mwi-nw-chart-tooltip');
            expect(shown.textContent).toContain('Step: +50');
            expect(shown.textContent).toContain('The rest was already counted');
            hover(first, 0);
            expect(shown.textContent).toContain('Step: +100');
            parent.remove();
        });

        test('all of it repeated claims no step', () => {
            const html = networthHistoryChart._markerTooltipHtml(batch, null);
            expect(html).toContain('Already counted at an earlier reading');
            expect(html).not.toContain('Step:');
        });

        test('nothing repeated says nothing of it, and a floor or unseparated part that repeated is not repeated', () => {
            const whole = networthHistoryChart._markerTooltipHtml(batch);
            expect(whole).toContain('Step: +150');
            expect(whole).not.toContain('already counted');
            const html = networthHistoryChart._markerTooltipHtml(
                { ...batch, floor: ['networth_includeCowbells'], unseparated: ['networth_pricingMode'] },
                { step: 50, stepCounted: 50, unseparated: [], floor: [] }
            );
            expect(html).not.toContain('At least this much');
            expect(html).not.toContain('could not be separated');
        });
    });

    test('Last range and Rate leave a marked step out and say so; All-Time High stays raw', async () => {
        getHistory.mockReturnValue([
            { t: now - 3 * 3_600_000, total: 10_000_000_000, nonExcluded: 10_000_000_000 },
            {
                t: now - 2 * 3_600_000,
                total: 10_363_000_000,
                nonExcluded: 10_363_000_000,
                marker: marked(363_000_000),
            },
            { t: now - 3_600_000, total: 10_400_000_000, nonExcluded: 10_400_000_000 },
        ]);

        await networthHistoryChart.openModal();
        const text = document.getElementById('mwi-nw-chart-stats').textContent;
        // Without markers the change would read +400M; the 363M step is taken out of it
        expect(text).toContain('+37.00M');
        expect(text).toContain('excludes 1 setting change: +363.00M');
        expect(text).toContain('All-Time High');
        expect(text).toContain('10.40B');
    });

    test('every point names its own colors, so dots after a marker look like dots before it', async () => {
        getHistory.mockReturnValue([
            { t: now - 3 * 3_600_000, total: 1_000, nonExcluded: 1_000 },
            { t: now - 2 * 3_600_000, total: 1_100, nonExcluded: 1_100, marker: marked(100) },
            { t: now - 3_600_000, total: 1_150, nonExcluded: 1_150 },
        ]);
        await networthHistoryChart.openModal();
        const line = findDataset('Total Net Worth');
        const resolve = (option, index) =>
            typeof option === 'function' ? option({ raw: line.data[index], dataIndex: index }) : option;
        const before = [resolve(line.pointBackgroundColor, 0), resolve(line.pointBorderColor, 0)];
        const after = [resolve(line.pointBackgroundColor, 2), resolve(line.pointBorderColor, 2)];
        // An `undefined` answer lets Chart.js 4 carry the marker's colors on to the next points
        expect(before.every((c) => typeof c === 'string')).toBe(true);
        expect(after).toEqual(before);
        expect(resolve(line.pointBackgroundColor, 1)).toBe('#f59e0b');
    });

    test('a marker that could not be separated is left in and flagged, not subtracted', async () => {
        getHistory.mockReturnValue([
            { t: now - 3 * 3_600_000, total: 1_000_000_000, nonExcluded: 1_000_000_000 },
            {
                t: now - 3_600_000,
                total: 1_200_000_000,
                nonExcluded: 1_200_000_000,
                marker: marked(null, { unseparated: ['networth_pricingMode'], raw: 200_000_000 }),
            },
        ]);

        await networthHistoryChart.openModal();
        const text = document.getElementById('mwi-nw-chart-stats').textContent;
        expect(text).toContain('+200.00M');
        expect(text).toContain('could not be separated from market movement');
        expect(text).not.toContain('excludes');
    });

    test('a marker older than the first plotted point is already in the baseline and is not mentioned', async () => {
        getHistory.mockReturnValue([
            { t: now - 9 * 3_600_000, total: 1_000_000_000, nonExcluded: 1_000_000_000, marker: marked(500_000_000) },
            { t: now - 3 * 3_600_000, total: 1_500_000_000, nonExcluded: 1_500_000_000 },
            { t: now - 3_600_000, total: 1_600_000_000, nonExcluded: 1_600_000_000 },
        ]);

        await networthHistoryChart.openModal();
        const text = document.getElementById('mwi-nw-chart-stats').textContent;
        expect(text).not.toContain('setting change');
    });
});

describe('a button promoted to the selected look hovers to the selected look', () => {
    const PRIMARY = BUTTON_LOOK.primary;
    const QUIET = BUTTON_LOOK.quiet;

    /**
     * @param {HTMLElement} el - A styled button
     * @returns {{hover: string, rest: string}} Its fill under the pointer, then back at rest
     */
    const fills = (el) => {
        el.dispatchEvent(new Event('mouseover'));
        const hover = el.style.background;
        el.dispatchEvent(new Event('mouseout'));
        return { hover, rest: el.style.background };
    };

    const rangeButton = (range) => document.querySelector(`.mwi-nw-range-btn[data-range="${range}"]`);

    test('picking a range makes it hover to the primary fill, and the one it replaced to the quiet fill', async () => {
        await networthHistoryChart.openModal();
        const was = rangeButton('all');
        const now = rangeButton('7d');

        now.click();

        expect(fills(now)).toEqual({ hover: PRIMARY.hover, rest: PRIMARY.rest });
        expect(fills(was)).toEqual({ hover: QUIET.hover, rest: QUIET.rest });
    });

    test('the Connect Gaps and Show Bars toggles follow their state both ways', async () => {
        await networthHistoryChart.openModal();
        const gaps = document.querySelector('.mwi-nw-gap-toggle');
        const bars = document.querySelector('.mwi-nw-bar-toggle');

        gaps.click();
        bars.click();
        expect(fills(gaps)).toEqual({ hover: PRIMARY.hover, rest: PRIMARY.rest });
        expect(fills(bars)).toEqual({ hover: PRIMARY.hover, rest: PRIMARY.rest });

        gaps.click();
        bars.click();
        expect(fills(gaps)).toEqual({ hover: QUIET.hover, rest: QUIET.rest });
        expect(fills(bars)).toEqual({ hover: QUIET.hover, rest: QUIET.rest });
    });
});

describe('the rate divides by the span its change covers', () => {
    const HOUR = 3_600_000;
    const NOW = Date.parse('2026-11-28T12:00:00Z');
    const marked = (step) => ({
        changes: [{ id: 'networth_includeLabyrinthTokens', from: false, to: true }],
        step,
        unseparated: [],
        raw: step,
    });
    const live = (total) => ({ totalNetworth: total, excluded: { total: 0 } });
    const statsText = () => document.getElementById('mwi-nw-chart-stats').textContent;
    const stat = (prefix) =>
        [...document.querySelectorAll('#mwi-nw-chart-stats span')].find((s) => s.textContent.startsWith(prefix));

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        networthHistoryChart.networthFeature = null;
    });
    afterEach(() => {
        vi.useRealTimers();
        networthHistoryChart.networthFeature = null;
    });

    // First reading 23.2 h ago, last reading 50 minutes ago: hourly snapshots leave the last one stale
    const stale = (extra = {}) => [
        { t: NOW - 23.2 * HOUR, total: 1_000_000_000, nonExcluded: 1_000_000_000 },
        { t: NOW - 12 * HOUR, total: 1_050_000_000, nonExcluded: 1_050_000_000, ...extra },
        { t: NOW - (50 / 60) * HOUR, total: 1_100_000_000, nonExcluded: 1_100_000_000 },
    ];

    test('with live data the rate runs first reading to now, and the hover says that span', async () => {
        getHistory.mockReturnValue(stale());
        networthHistoryChart.networthFeature = { currentData: live(1_232_000_000) };
        await networthHistoryChart.openModal();
        // +232M over 23.2 h = 10M/hr (over first-to-last-reading, 22.35 h, it would read 10.38M)
        expect(statsText()).toContain('+232.00M');
        expect(statsText()).toContain('+10.00M/hr');
        expect(stat('Rate:').title).toBe('Since the first reading in this range, 23.2 h ago');
        expect(stat('Last ').title).toContain('23.2 h ago');
    });

    test('without live data the rate runs first reading to last reading', async () => {
        getHistory.mockReturnValue(stale());
        await networthHistoryChart.openModal();
        // +100M over 22.3667 h
        expect(statsText()).toContain('+100.00M');
        expect(statsText()).toContain('+4.47M/hr');
        expect(stat('Rate:').title).toBe('Since the first reading in this range, 22.4 h ago');
    });

    test('a marked step leaves the change and the rate by the same amount, over the same span', async () => {
        getHistory.mockReturnValue(stale({ marker: marked(100_000_000) }));
        networthHistoryChart.networthFeature = { currentData: live(1_232_000_000) };
        await networthHistoryChart.openModal();
        // (232M - 100M step) = +132M, over 23.2 h = 5.69M/hr
        expect(statsText()).toContain('+132.00M');
        expect(statsText()).toContain('+5.69M/hr');
    });
});

describe('which ranges measure to the live net worth', () => {
    const HOUR = 3_600_000;
    const NOW = new Date(2026, 10, 28, 12).getTime();
    const statsText = () => document.getElementById('mwi-nw-chart-stats').textContent;
    const stat = (prefix) =>
        [...document.querySelectorAll('#mwi-nw-chart-stats span')].find((s) => s.textContent.startsWith(prefix));
    const point = (day, total) => ({
        t: new Date(2026, 10, day, 12).getTime(),
        total,
        nonExcluded: total - 100_000_000,
    });
    const history = [
        point(20, 1_000_000_000),
        point(21, 1_100_000_000),
        { t: NOW - HOUR, total: 1_500_000_000, nonExcluded: 1_400_000_000 },
    ];

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        getHistory.mockReturnValue(history);
        networthHistoryChart.networthFeature = {
            currentData: { totalNetworth: 1_900_000_000, excluded: { total: 100_000_000 } },
        };
        await networthHistoryChart.openModal();
    });
    afterEach(() => {
        vi.useRealTimers();
        networthHistoryChart.networthFeature = null;
    });

    const pick = (from, to) => {
        const inputs = { 'mwi-nw-date-from': from, 'mwi-nw-date-to': to };
        for (const [id, value] of Object.entries(inputs)) document.getElementById(id).value = value;
        document.getElementById('mwi-nw-date-to').dispatchEvent(new Event('change'));
    };

    test('a custom range that ended in the past measures to its own last reading', () => {
        pick('2026-11-20', '2026-11-21');

        // +100M over the 24 h between the two readings, not +1,000M up to now
        expect(stat('Last Range').textContent).toContain('+100.00M');
        expect(stat('Rate:').textContent).toContain('+4.17M/hr');
        expect(stat('Rate:').title).toBe('From the first to the last reading in this range, 24.0 h');
        expect(statsText()).not.toContain('+1.00B');
    });

    test.each([
        ['ending today', () => pick('2026-11-20', '2026-11-28')],
        ['with no end date', () => pick('2026-11-20', '')],
        ['of all history', () => document.querySelector('.mwi-nw-range-btn[data-range="all"]').click()],
        ['of 30 days', () => document.querySelector('.mwi-nw-range-btn[data-range="30d"]').click()],
    ])('a range %s still measures to the live figure', (_name, choose) => {
        choose();

        expect(statsText()).toContain('+1.00B');
        expect(stat('Rate:').title).toContain('h ago');
    });

    test.each(['24h', '7d'])('the %s range still measures to the live figure', (range) => {
        document.querySelector(`.mwi-nw-range-btn[data-range="${range}"]`).click();

        // 24h holds only the reading an hour old; 7d reaches back to the 21st
        expect(statsText()).toContain(range === '24h' ? '+500.00M' : '+900.00M');
    });
});

describe('picking dates and then pressing a toggle', () => {
    /** Open the chart, pick a From date, press Connect Gaps; returns the prefs that press saved */
    async function pickDateThenToggle() {
        await networthHistoryChart.openModal();
        const from = document.getElementById('mwi-nw-date-from');
        from.value = '2026-08-01';
        from.dispatchEvent(new Event('change'));
        expect(networthHistoryChart.currentRange).toBe('custom');
        document.querySelector('.mwi-nw-gap-toggle').click();
        return storage.set.mock.calls.findLast(([key]) => key === 'networthChartPrefs')[1];
    }

    const reopenWith = async (prefs) => {
        networthHistoryChart.closeModal();
        storage.get.mockImplementationOnce(async () => prefs);
        await networthHistoryChart.openModal();
    };

    test('the last preset is what is saved, and what the next opening shows', async () => {
        networthHistoryChart.activeRange = '30d';
        const saved = await pickDateThenToggle();
        expect(saved.activeRange).toBe('30d');
        // The preset is what a range with no dates falls back to
        await reopenWith({ ...saved, customRange: null });
        expect(networthHistoryChart.currentRange).toBe('30d');
    });

    test('the dates picked are saved and the next opening lands on them', async () => {
        networthHistoryChart.activeRange = '30d';
        const saved = await pickDateThenToggle();
        expect(saved.customRange).toEqual({ from: '2026-08-01', to: '' });
        await reopenWith(saved);
        expect(networthHistoryChart.currentRange).toBe('custom');
        expect(document.getElementById('mwi-nw-date-from').value).toBe('2026-08-01');
        expect(document.getElementById('mwi-nw-date-to').value).toBe('');
        expect(networthHistoryChart.currentCustomFrom).toBe(new Date('2026-08-01T00:00:00').getTime());
        // No preset button claims the range the dates are showing
        const styles = [...document.querySelectorAll('.mwi-nw-range-btn')].map((btn) => btn.style.cssText);
        expect(new Set(styles).size).toBe(1);
    });

    test('pressing a preset forgets the picked dates', async () => {
        const saved = await pickDateThenToggle();
        await reopenWith(saved);
        document.querySelector('.mwi-nw-range-btn[data-range="24h"]').click();
        const afterPreset = storage.set.mock.calls.findLast(([key]) => key === 'networthChartPrefs')[1];
        expect(afterPreset.customRange).toBeNull();
        expect(afterPreset.activeRange).toBe('24h');
        await reopenWith(afterPreset);
        expect(networthHistoryChart.currentRange).toBe('24h');
        expect(document.getElementById('mwi-nw-date-from').value).toBe('');
    });

    test('a saved range that is not two date strings is ignored', async () => {
        await reopenWith({ activeRange: '7d', customRange: { from: 'yesterday', to: '' } });
        expect(networthHistoryChart.currentRange).toBe('7d');
        await reopenWith({ activeRange: '7d', customRange: { from: '', to: '' } });
        expect(networthHistoryChart.currentRange).toBe('7d');
    });

    test("a 'custom' range saved by an older build opens on a preset", async () => {
        networthHistoryChart.activeRange = '7d';
        await reopenWith({ activeRange: 'custom' });
        expect(networthHistoryChart.currentRange).toBe('7d');
    });
});

describe('which stretches of the line are gaps', () => {
    const HOUR = 60 * 60 * 1000;
    const T0 = Date.parse('2026-08-01T00:00:00Z');
    const point = (hours, total, extra = {}) => ({
        t: T0 + hours * HOUR,
        total,
        nonExcluded: total,
        ...extra,
    });
    const totals = async (points) => {
        getHistory.mockReturnValue(points);
        await networthHistoryChart.openModal();
        return findDataset('Total Net Worth').data.map((p) => (Number.isNaN(p.y) ? 'gap' : p.y));
    };

    test('a quiet stretch stored as its first and last point draws flat, however long', async () => {
        // History compacts a run of unchanged readings to two points ten and forty hours apart
        expect(await totals([point(0, 100), point(10, 100), point(50, 100)])).toEqual([100, 100, 100]);
    });

    test('a break between points that differ is missing data, and breaks the line', async () => {
        expect(await totals([point(0, 100), point(1, 100), point(20, 150), point(21, 150)])).toEqual([
            100,
            100,
            'gap',
            150,
            150,
        ]);
    });

    test('equal totals with a different tax stamped on both are a change, so the break stays', async () => {
        expect(await totals([point(0, 100, { tax: 5 }), point(10, 100, { tax: 9 })])).toEqual([100, 'gap', 100]);
        // A reading with no tax stamped compares on the total alone, as the compaction does
        expect(await totals([point(0, 100), point(10, 100, { tax: 9 })])).toEqual([100, 100]);
    });

    test('points under the threshold are never a gap, equal or not', async () => {
        expect(await totals([point(0, 100), point(1.5, 130)])).toEqual([100, 130]);
    });
});

describe('Guild Shrines in the point tooltip', () => {
    /** Draw the tooltip for the last of these readings, as Chart.js would hand it over */
    function tooltipFor(snapshots) {
        const holder = document.createElement('div');
        const canvas = document.createElement('canvas');
        holder.appendChild(canvas);
        document.body.appendChild(holder);
        getHistory.mockReturnValue(snapshots);
        const data = snapshots.map((s) => ({ x: s.t, y: s.total, _raw: s }));
        const dataset = { label: 'Total Net Worth', data };
        networthHistoryChart._renderCustomTooltip({
            chart: { canvas },
            tooltip: {
                opacity: 1,
                caretX: 0,
                caretY: 0,
                dataPoints: [{ dataset, raw: data.at(-1), dataIndex: data.length - 1 }],
            },
        });
        return document.getElementById('mwi-nw-chart-tooltip').textContent;
    }

    test('a reading taken without shrine values shows no shrine line, not a total loss', () => {
        const unhydrated = { ...oldSnapshot(), t: NEW_T + 3_600_000 };
        const text = tooltipFor([newSnapshot(), unhydrated]);
        expect(text).toContain('Abilities');
        expect(text).not.toContain('Guild Shrines');
    });

    test('a recorded zero still shows', () => {
        expect(tooltipFor([newSnapshot(), { ...newSnapshot(), t: NEW_T + 1, guildShrines: 0 }])).toContain(
            'Guild Shrines: 0'
        );
    });
});

describe('where the point tooltip sits', () => {
    const MARKER = { kind: 'setting', changes: [], step: -864, floor: [], unseparated: [] };

    /** Draw it on a chart of this size, with the box measuring as given */
    function place({ width, height, box, caretX, caretY, marker = null }) {
        document.getElementById('mwi-nw-chart-tooltip')?.remove();
        const holder = document.createElement('div');
        const canvas = document.createElement('canvas');
        holder.appendChild(canvas);
        document.body.appendChild(holder);
        holder.getBoundingClientRect = () => ({ width, height });
        const sizes = [
            vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(box[0]),
            vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(box[1]),
        ];
        const snapshot = { t: 1, total: 100, gold: 100, marker };
        getHistory.mockReturnValue([snapshot]);
        const point = { x: 1, y: 100, _raw: snapshot };
        networthHistoryChart._renderCustomTooltip({
            chart: { canvas },
            tooltip: {
                opacity: 1,
                caretX,
                caretY,
                dataPoints: [{ dataset: { label: 'Total Net Worth', data: [point] }, raw: point, dataIndex: 0 }],
            },
        });
        sizes.forEach((spy) => spy.mockRestore());
        const el = document.getElementById('mwi-nw-chart-tooltip');
        return { el, left: parseFloat(el.style.left), top: parseFloat(el.style.top) };
    }

    test('stays right of the point where it fits, and left of it at the right edge', () => {
        expect(place({ width: 1300, height: 500, box: [300, 200], caretX: 100, caretY: 250 }).left).toBe(112);
        expect(place({ width: 1300, height: 500, box: [300, 200], caretX: 1290, caretY: 250 }).left).toBe(978);
    });

    test('never leaves the chart when neither side has room', () => {
        const { left, top } = place({ width: 350, height: 150, box: [300, 200], caretX: 180, caretY: 75 });
        expect(left).toBe(0);
        expect(top).toBe(0);
    });

    test('is capped to the chart, and the setting-change sentences wrap', () => {
        expect(place({ width: 1300, height: 500, box: [300, 200], caretX: 9, caretY: 9 }).el.style.maxWidth).toBe(
            '380px'
        );
        const { el } = place({ width: 320, height: 500, box: [300, 200], caretX: 9, caretY: 9, marker: MARKER });
        expect(el.style.maxWidth).toBe('320px');
        const line = [...el.querySelectorAll('div')].find((d) => d.textContent.startsWith('◆ Setting change'));
        expect(line.closest('[style*="white-space: normal"], [style*="white-space:normal"]')).not.toBeNull();
    });
});

describe('the panel on a phone', () => {
    test('the figures wrap, and the chart keeps its height while the panel scrolls', async () => {
        await networthHistoryChart.openModal();
        const stats = document.getElementById('mwi-nw-chart-stats');
        expect(stats.style.flexWrap).toBe('wrap');
        // Squeezed to nothing by an opened Forecast, the drawn chart hung out of its box and over the section below
        const box = document.getElementById('mwi-nw-chart-canvas').parentElement;
        expect(parseInt(box.style.minHeight, 10)).toBeGreaterThanOrEqual(200);
        expect(stats.parentElement.style.overflowY).toBe('auto');
    });
});
