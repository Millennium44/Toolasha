/**
 * The ten past bugs of the proof (plan section 6), each as the edits that put it back, and what counts as catching it.
 *
 * Written down before any browser run and not changed after one. A bug is `{n, commit, what, file, edits, folders,
 * views, expect, on, why}`: every `find` must match exactly once, `views` are the plan's own for that bug, `on(row)`
 * says whether a flag is on the thing the fix touched, and `why` says why a flag there is the bug. `unlike` is the
 * trigger no scene has, found by reading the scenes; the bug is run and judged like the others all the same.
 *
 * Plain functions and data, no `src` import and nothing read here: a later change of `src` stops `prove.mjs`, not a test.
 */

const CAPPED = "'width:350px; max-width:calc(100vw - 16px); max-height:min(400px, calc(100vh - 16px)); display:flex;";
const UNCAPPED = "'width:350px; max-height:400px; display:flex;";

/** One slot picker's box: the line is written three times, so the id above it is part of what is found */
const picker = (id) => {
    const head =
        `        popup.id = '${id}';\n` +
        '        popup.style.cssText =\n' +
        '            `position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); z-index:${PANEL_Z_CAP + 2};` +\n' +
        '            `background:${GAME_FRAME.background}; border:${GAME_FRAME.border}; border-radius:${GAME_FRAME.borderRadius};` +\n' +
        '            ';
    return { find: head + CAPPED, replace: head + UNCAPPED };
};

const CHART = 'src/features/networth/networth-history-chart.js';
const SIM = 'src/features/combat-sim/sim-editor.js';

/** Where a flag's words or its content are, besides its own path */
const places = (row) => [row.path, row.what, row.other].filter(Boolean).join(' | ');

export const BUGS = [
    {
        n: 1,
        commit: 'a97795671',
        what: 'net worth chart squeezed to nothing by the forecast, figures and dates off the side',
        file: CHART,
        edits: [
            {
                find: '            flex-direction: column;\n            overflow-y: auto;\n        `;\n\n        // Header',
                replace: '            flex-direction: column;\n        `;\n\n        // Header',
            },
            {
                find: 'rangeRow.style.cssText = `\n            display: flex;\n            flex-wrap: wrap;\n',
                replace: 'rangeRow.style.cssText = `\n            display: flex;\n',
            },
            { find: 'flex-wrap: wrap;\n            gap: 4px 24px;', replace: 'gap: 24px;' },
            { find: 'min-height: ${MIN_CHART_HEIGHT}px;', replace: 'min-height: 0;' },
        ],
        folders: ['networth'],
        views: ['phone'],
        expect: 'C3 or C6',
        on: (row) =>
            /#mwi-nw-(chart-stats|chart-canvas|date-)|mwi-nw-(range-btn|gap-toggle|bar-toggle)/.test(places(row)) ||
            (row.path.startsWith('#mwi-nw-chart-modal') && row.text === '<canvas>') ||
            row.path === '#mwi-nw-chart-modal',
        why: 'the figures row, the date row, the chart or the panel that should scroll: the four things the fix set',
    },
    {
        n: 2,
        commit: 'acdb7aca5',
        what: 'Combat Sim item names shrunk to a few letters beside Switch weapon',
        file: 'src/features/combat-sim/sim-phone-layout.js',
        edits: [
            {
                find:
                    '        .mwi-csim-equip-row { flex-flow: row wrap; }\n' +
                    '        .mwi-csim-equip-row > .mwi-csim-equip-name { flex: 1 1 130px !important; min-width: 130px; }\n',
                replace: '',
            },
        ],
        folders: ['combat-sim'],
        views: ['phone'],
        expect: 'C2',
        on: (row) => /mwi-csim-equip-(row|name)/.test(places(row)),
        why: 'the equipment row or the name in it',
    },
    {
        n: 3,
        commit: '1e75c1d1b',
        what: 'enhancement tracker title cut off by its buttons',
        file: 'src/features/enhancement/enhancement-ui.js',
        edits: [
            {
                find:
                    '        if (hasCoarsePointer()) {\n' +
                    "            header.style.padding = '10px 8px';\n" +
                    "            topRow.style.gap = '4px';\n" +
                    '        }\n',
                replace: '',
            },
        ],
        folders: ['enhancement'],
        views: ['phone'],
        expect: 'C2',
        on: (row) => row.path.startsWith('#enhancementFloatingUI') && row.text.startsWith('Enhancement Tracker'),
        why: "the tracker's title",
    },
    {
        n: 4,
        commit: 'ce01d99cb',
        what: 'slot pickers 400 px high on a 360 px high phone',
        file: SIM,
        edits: ['mwi-csim-consumable-picker', 'mwi-csim-equipment-picker', 'mwi-csim-ability-picker'].map(picker),
        folders: ['combat-sim'],
        views: ['landscape'],
        expect: 'C1',
        on: (row) => /^#mwi-csim-(consumable|equipment|ability|equip)-picker/.test(row.path),
        why: 'a picker, or its close button',
    },
    {
        n: 5,
        commit: 'c71f32bd2',
        what: 'trigger editor wider than a narrow phone and higher than a turned one',
        file: SIM,
        edits: [
            {
                find: "'width:400px; max-width:calc(100vw - 16px); max-height:min(440px, calc(100vh - 16px)); display:flex;",
                replace: "'width:400px; max-height:440px; display:flex;",
            },
        ],
        folders: ['combat-sim'],
        views: ['narrow', 'landscape'],
        expect: 'C1',
        on: (row) => row.path.startsWith('#mwi-csim-trigger-editor'),
        why: 'the trigger editor, or something of it',
    },
    {
        n: 6,
        commit: '523b107a8',
        what: 'net worth hover box never wraps and leaves the chart',
        file: CHART,
        edits: [
            {
                find: '                box-sizing: border-box;\n                width: max-content;\n                white-space: nowrap;',
                replace: '                white-space: nowrap;',
            },
            {
                find: '`<div style="white-space:normal;">${this._markerTooltipHtml(raw.marker, shares.get(raw.t) ?? null)}</div>`',
                replace: 'this._markerTooltipHtml(raw.marker, shares.get(raw.t) ?? null)',
            },
            {
                find: '        tooltipEl.style.maxWidth = `${Math.min(TOOLTIP_MAX_WIDTH, containerRect.width)}px`;\n',
                replace: '',
            },
            {
                find:
                    '        left = Math.max(0, Math.min(left, containerWidth - tooltipWidth));\n' +
                    '        top = Math.max(0, Math.min(top, containerHeight - tooltipHeight));\n',
                replace:
                    '        if (top < 0) top = 0;\n' +
                    '        if (top + tooltipHeight > containerHeight) top = containerHeight - tooltipHeight;\n',
            },
        ],
        folders: ['networth'],
        views: ['desktop'],
        expect: 'C3',
        on: (row) => places(row).includes('#mwi-nw-chart-tooltip'),
        why: 'the hover box',
        unlike: 'no scene puts the mouse on a point of the chart, and none has a long setting marker',
    },
    {
        n: 7,
        commit: 'f89c8f9c8',
        what: 'bulk sell, reroll and buy strips stay outside a window that shrank',
        file: 'src/utils/floating-widget.js',
        edits: [{ find: "    window.addEventListener('resize', onWindowResize);\n", replace: '' }],
        folders: ['market', 'tasks'],
        views: ['desktop', 'phone'],
        expect: 'C1',
        on: (row) => /#(mwi-bulk-sell-chip|mwi-task-reroll-walk-chip|toolasha-lab-buy-next)/.test(places(row)),
        why: 'one of the three strips',
        unlike: 'no scene opens a strip, and the runner never resizes a window',
    },
    {
        n: 8,
        commit: '747b88fb2',
        what: 'price history panel stays outside a window that shrank',
        file: 'src/features/market/mooket/index.js',
        edits: [
            {
                find: "        this.cleanupRegistry.registerListener(window, 'resize', () => this.keepInsideWindow(), { passive: true });\n",
                replace: '',
            },
        ],
        folders: ['market'],
        views: ['desktop', 'phone'],
        expect: 'C1',
        on: (row) => row.path.startsWith('#mwi-market-history-panel'),
        why: 'the price history panel',
        unlike: 'the runner never resizes a window',
    },
    {
        n: 9,
        commit: '014b66832',
        what: 'lines under each trial break in the middle of a word',
        file: 'src/features/guild/guild-trials.js',
        edits: [{ find: '    ensureBoxRowStyle(grid.ownerDocument);\n', replace: '' }],
        folders: ['guild'],
        views: ['phone'],
        expect: 'C7',
        on: (row) => /mwi-trial-box-row|mwi-guild-trial/.test(places(row)),
        why: 'the row of boxes under the trials',
        unlike: "no scene has the game's trial tiles, where these lines are drawn",
    },
    {
        n: 10,
        commit: '444079c5c',
        what: 'tab walk buttons lie over the "Opened Loot" window',
        file: 'src/features/inventory/tab-walk.js',
        edits: [
            {
                find: '        if (!box || !this.home) return;\n        const { left, top, maxWidth, line, height } = this.home;',
                replace: '        return;\n        const { left, top, maxWidth, line, height } = this.home;',
            },
        ],
        folders: ['inventory'],
        views: ['phone'],
        expect: 'C4',
        on: (row) => places(row).includes('#mwi-open-loot-walk'),
        why: 'the walk controls, or what they cover',
        unlike: "no scene starts a tab walk or shows the game's loot window",
    },
];

/**
 * The plan's line, section 6: 7 catches, 1 unexplained flag per 20 scene views, the same flags twice.
 *
 * Unexplained, as counted here: a new flag the bug that was put back does not cause (on the healthy build against
 * itself, every new flag), plus every flag of the healthy build that nobody can give a reason for once its picture has
 * been looked at. Flags with a reason that are still wrong (the stand-in page's, a check's mistake) are counted and
 * reported beside it, never folded into it.
 */
export const LINE = { catches: 7, viewsPerFlag: 20 };

/**
 * @param {string} source
 * @param {Array<{find: string, replace: string}>} edits
 * @returns {string} Throws unless every `find` is there exactly once and changes something
 */
export function applyEdits(source, edits) {
    if (!edits?.length) throw new Error('a bug without an edit');
    let text = source;
    for (const { find, replace } of edits) {
        const times = find ? text.split(find).length - 1 : 0;
        if (times !== 1) throw new Error(`found ${times} times, not once: ${JSON.stringify(find)}`);
        if (find === replace) throw new Error(`changes nothing: ${JSON.stringify(find)}`);
        text = text.replace(find, () => replace);
    }
    return text;
}

/**
 * What one run says of one bug. A catch is a new flag, on the thing the fix touched, in a view the plan names, where
 * the healthy build was measured too and has no such flag.
 *
 * @param {Object} bug
 * @param {Object} result - A run's `results.json`: the bug's build against the healthy one
 * @returns {{caught: boolean, by: Object[], company: Object[], drew: string[], failed: Object[]}} `by` and `company`
 *   (new flags that are not the bug) as `{check, side, path, text, by, scene, places}`; `drew`: the scenes whose picture changed
 *   in a named view, which tells a silent check from a scene that never reached the bug
 */
export function judge(bug, result) {
    const by = [];
    const company = [];
    const named = (place) => bug.views.includes(place.split('/')[1]);
    for (const { row, places: at, uncompared } of result.flags.fresh) {
        const seen = at.filter((place) => named(place) && !uncompared.includes(place));
        const { check, side, path, text, by: px, scene } = row;
        const flag = { check, side, path, text, by: px, scene };
        if (seen.length && bug.on(row)) by.push({ ...flag, places: seen });
        else company.push({ ...flag, places: at });
    }
    const drew = [...new Set(result.changed.filter(({ place }) => named(place)).map(({ scene }) => scene))];
    const failed = result.failures.filter(({ where }) => where.includes('after'));
    return { caught: by.length > 0, by, company, drew, failed };
}

/** Pass only when every part of the line is met */
export function verdict({ caught, sceneViews, unexplained, sameTwice }) {
    const enough = caught >= LINE.catches;
    const quiet = sceneViews > 0 && unexplained * LINE.viewsPerFlag <= sceneViews;
    return { pass: enough && quiet && sameTwice, enough, quiet, sameTwice };
}
