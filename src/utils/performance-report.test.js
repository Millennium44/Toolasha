/**
 * A startup trace somebody can read, or send.
 *
 * The arithmetic is the part worth testing: which stretch of a slow start was
 * work and which was waiting, and whether the report says so plainly enough to
 * be pasted into a chat window and understood by someone who was not there.
 */

import { describe, test, expect } from 'vitest';
import { gapsBetween, initTimeline, initSummary, formatReport, reportData } from './performance-report.js';

const MARKS = [
    { name: 'script:start', at: 0 },
    { name: 'storage:open', at: 40 },
    { name: 'character:data', at: 8200 },
    { name: 'features:start', at: 8300 },
    { name: 'features:done', at: 21000 },
];

const SNAPSHOTS = new Map([
    ['init:guildXPTracker', { duration: 6525, startedAt: 8400 }],
    ['init:networth', { duration: 6253, startedAt: 14925 }],
    ['init:xpTracker', { duration: 66, startedAt: 21178 }],
    ['bg:networth', { duration: 4000, startedAt: 21200 }],
    ['dom:MarketFilter', { duration: 12, startedAt: 30000 }],
]);

describe('where the waiting went', () => {
    test('the gaps between marks, longest first', () => {
        // Durations only ever add up to the work; the answer to a slow start is
        // often the stretch where nothing was being timed at all — here, eight
        // seconds waiting for the game's own data to arrive
        const gaps = gapsBetween(MARKS);

        expect(gaps[0]).toMatchObject({ from: 'features:start', to: 'features:done', ms: 12700 });
        expect(gaps[1]).toMatchObject({ from: 'storage:open', to: 'character:data', ms: 8160 });
    });

    test('marks out of order still describe the same timeline', () => {
        const shuffled = [MARKS[3], MARKS[0], MARKS[4], MARKS[1], MARKS[2]];

        expect(gapsBetween(shuffled).map((gap) => gap.ms)).toEqual(gapsBetween(MARKS).map((gap) => gap.ms));
    });

    test('one mark is no gaps rather than a NaN', () => {
        expect(gapsBetween([{ name: 'only', at: 5 }])).toEqual([]);
        expect(gapsBetween([])).toEqual([]);
    });
});

describe('the feature timeline', () => {
    test('is ordered by when things started, not by how long they took', () => {
        // The question is what everything else was queued behind, and that is
        // answered by order
        const names = initTimeline(SNAPSHOTS).map((row) => row.name);

        expect(names).toEqual(['init:guildXPTracker', 'init:networth', 'init:xpTracker', 'bg:networth']);
    });

    test('and leaves out what is not part of starting up', () => {
        expect(initTimeline(SNAPSHOTS).some((row) => row.name.startsWith('dom:'))).toBe(false);
    });

    test('each row knows when it ended', () => {
        const [first] = initTimeline(SNAPSHOTS);

        expect(first.endedAt).toBe(8400 + 6525);
    });

    test('background work is marked as such', () => {
        const background = initTimeline(SNAPSHOTS).filter((row) => row.background);

        expect(background.map((row) => row.name)).toEqual(['bg:networth']);
    });

    test('an :own snapshot annotates its parent instead of counting as a feature', () => {
        // A sync feature that merely parked in `await` while a heavy read
        // resolved should show its true self-time, not the read's cost, and
        // the `:own` half must never appear as a feature of its own
        const withOwn = new Map([
            ['init:autoAllButton', { duration: 1244, startedAt: 2993 }],
            ['init:autoAllButton:own', { duration: 1, startedAt: 2993 }],
        ]);
        const rows = initTimeline(withOwn);

        expect(rows.map((row) => row.name)).toEqual(['init:autoAllButton']);
        expect(rows[0].ownMs).toBe(1);
        // The blocking total is the wall-clock span, counted once
        expect(initSummary(rows).blocking).toBe(1244);
    });
});

describe('what the summary adds up', () => {
    test('blocking and background are counted apart', () => {
        // Time spent after the page is usable is not time the player waited
        const summary = initSummary(initTimeline(SNAPSHOTS));

        expect(summary.blocking).toBe(6525 + 6253 + 66);
        expect(summary.background).toBe(4000);
    });

    test('overlapping features are counted once, not added up', () => {
        // Feature initializers are started together, so their waits overlap.
        // Three features that each waited a second, all at once, held the page
        // up for a second — reporting three would be reporting the old design.
        const overlapping = new Map([
            ['init:a', { duration: 1000, startedAt: 100 }],
            ['init:b', { duration: 900, startedAt: 150 }],
            ['init:c', { duration: 800, startedAt: 200 }],
        ]);

        expect(initSummary(initTimeline(overlapping)).blocking).toBe(1000);
    });

    test('features separated by a gap still add up', () => {
        const apart = new Map([
            ['init:a', { duration: 100, startedAt: 0 }],
            ['init:b', { duration: 100, startedAt: 500 }],
        ]);

        expect(initSummary(initTimeline(apart)).blocking).toBe(200);
    });

    test('the span runs to the last thing that finished', () => {
        expect(initSummary(initTimeline(SNAPSHOTS)).span).toBe(21200 + 4000);
    });

    test('and the slowest are named', () => {
        expect(initSummary(initTimeline(SNAPSHOTS)).slowest[0].name).toBe('init:guildXPTracker');
    });
});

describe('the report itself', () => {
    const spans = new Map([
        [
            'init:networth',
            [
                { part: 'recalculate', duration: 5800, startedAt: 15000 },
                { part: 'exclusions', duration: 200, startedAt: 14930 },
            ],
        ],
    ]);
    const build = () =>
        formatReport({
            marks: MARKS,
            snapshots: SNAPSHOTS,
            spans,
            stats: new Map([['dom:MarketFilter', { calls: 40, totalMs: 480, avgMs: 12, cpuPercent: 9.6 }]]),
            environment: { cores: 8, script: '2.88.0' },
        });

    test('carries the environment, because the machine is half the answer', () => {
        expect(build()).toContain('cores: 8');
    });

    test('names the slowest feature and when it started', () => {
        const report = build();

        expect(report).toContain('init:guildXPTracker');
        expect(report).toContain('started 8400ms');
    });

    test('breaks a slow feature into the parts that were timed inside it', () => {
        // "networth took six seconds" is a question; "recalculate took 5.8 of
        // them" is the answer
        expect(build()).toContain('recalculate');
    });

    test('and shows the gap nothing was being timed in', () => {
        expect(build()).toContain('storage:open → character:data');
    });

    test('a feature that only parked in await is shown as waiting, not blamed', () => {
        const report = formatReport({
            marks: MARKS,
            snapshots: new Map([
                ['init:autoAllButton', { duration: 1244, startedAt: 2993 }],
                ['init:autoAllButton:own', { duration: 1, startedAt: 2993 }],
            ]),
            environment: { cores: 8 },
        });

        expect(report).toContain('waiting on other work');
    });

    test('an empty monitor still produces a report rather than throwing', () => {
        expect(() => formatReport()).not.toThrow();
        expect(formatReport()).toContain('Toollennium startup trace');
    });
});

describe('the machine-readable copy', () => {
    test('is JSON-safe and carries the same timeline', () => {
        const data = reportData({ marks: MARKS, snapshots: SNAPSHOTS, environment: { cores: 4 } });

        expect(() => JSON.stringify(data)).not.toThrow();
        expect(data.features[0].name).toBe('init:guildXPTracker');
        expect(data.environment.cores).toBe(4);
    });

    test('and turns the maps into objects, which JSON can hold', () => {
        const data = reportData({ spans: new Map([['init:x', [{ part: 'a', duration: 1 }]]]) });

        expect(JSON.parse(JSON.stringify(data)).spans['init:x'][0].part).toBe('a');
    });
});

describe('the stall ledger in the report', () => {
    test('stalls print with their suspects, largest evidence first', () => {
        const text = formatReport({
            stalls: [
                { time: 1, sinceBoot: 12000, duration: 182, suspects: [{ name: 'networth:recalculate', ms: 171 }] },
                { time: 2, sinceBoot: 15500, duration: 60, suspects: [] },
            ],
        });

        expect(text).toContain('Main-thread stalls since measuring began (2, worst 182ms)');
        expect(text).toContain('networth:recalculate 171ms');
        expect(text).toContain('nothing instrumented overlapped it');
    });

    test('no stalls, no section', () => {
        expect(formatReport({})).not.toContain('Main-thread stalls');
    });

    test('a session-lifetime worst that exceeds what is still in the window is called out', () => {
        // The ring behind `stalls` is capped at 200, so a slow stall from
        // early in a long session can have been dropped by the time a report
        // is asked for — the windowed max alone would then understate it.
        const text = formatReport({
            stalls: [{ time: 1, sinceBoot: 12000, duration: 182, suspects: [] }],
            worstStallMs: 5000,
        });

        expect(text).toContain('worst 182ms shown, 5000ms this session');
    });

    test('a session-lifetime worst no larger than the window changes nothing', () => {
        const text = formatReport({
            stalls: [{ time: 1, sinceBoot: 12000, duration: 182, suspects: [] }],
            worstStallMs: 182,
        });

        expect(text).toContain('Main-thread stalls since measuring began (1, worst 182ms)');
        expect(text).not.toContain('this session');
    });
});

describe('the rolling window, split by what it measures', () => {
    const build = () =>
        formatReport({
            stats: new Map([
                [
                    'networth:recalculate',
                    { calls: 1, totalMs: 452.6, avgMs: 452.6, kind: 'elapsed', wallPercent: 9.05 },
                ],
                ['dom:MarketFilter', { calls: 40, totalMs: 480, avgMs: 12, kind: 'blocking', cpuPercent: 9.6 }],
            ]),
        });

    test('a yielding metric is listed apart from the CPU block', () => {
        const text = build();
        const busiest = text.indexOf('Busiest since the panel opened');
        const elapsed = text.indexOf('Elapsed, not CPU');

        expect(elapsed).toBeGreaterThan(busiest);
        // The biggest line by total ms, yet it does not head the CPU block
        expect(text.slice(busiest, elapsed)).not.toContain('networth:recalculate');
        expect(text.slice(elapsed)).toContain('9.1% wall  networth:recalculate');
        expect(text.slice(elapsed)).toContain('avg 452.60ms elapsed');
    });

    test('a blocking metric reads exactly as it did before', () => {
        expect(build()).toContain('   9.6%  dom:MarketFilter');
    });

    test('no yielding metric, no second block', () => {
        const text = formatReport({
            stats: new Map([['dom:MarketFilter', { calls: 40, totalMs: 480, avgMs: 12, cpuPercent: 9.6 }]]),
        });

        expect(text).toContain('Busiest since the panel opened');
        expect(text).not.toContain('Elapsed, not CPU');
    });

    test('the exported data carries the tag beside the number', () => {
        const data = reportData({
            stats: new Map([
                [
                    'networth:recalculate',
                    { calls: 1, totalMs: 452.6, avgMs: 452.6, kind: 'elapsed', wallPercent: 9.05 },
                ],
            ]),
        });

        expect(data.rolling['networth:recalculate'].kind).toBe('elapsed');
        expect(data.rolling['networth:recalculate'].cpuPercent).toBeUndefined();
    });
});

describe('panel delays and in-flight work in the trace', () => {
    const panelDelays = [{ name: 'Combat score panel', count: 1, last: 30000, worst: 30000, median: 30000 }];

    test('the text trace lists panel delays and flags a slow one', () => {
        const text = formatReport({ panelDelays });
        expect(text).toContain('Panel delays');
        expect(text).toContain('Combat score panel');
        expect(text).toContain('(slow)');
    });

    test('no delays, no section; the data copy carries them', () => {
        expect(formatReport({})).not.toContain('Panel delays');
        expect(reportData({ panelDelays }).panelDelays).toEqual(panelDelays);
    });

    test('a stall just after a game message still names our async work pending then', () => {
        const text = formatReport({
            stalls: [
                {
                    duration: 400,
                    sinceBoot: 9000,
                    suspects: [],
                    recentEvents: ['ws:profile_shared'],
                    inFlight: ['Combat score'],
                },
            ],
        });
        expect(text).toContain('ws:profile_shared');
        expect(text).toContain('Combat score was pending');
    });

    test('a stall with only async work pending names it instead of saying nothing was instrumented', () => {
        const text = formatReport({
            stalls: [{ duration: 400, sinceBoot: 9000, suspects: [], recentEvents: [], inFlight: ['Combat score'] }],
        });
        expect(text).toContain('Combat score was pending');
        expect(text).not.toContain('nothing instrumented');
    });
});

describe('the diagnostic extras in the report', () => {
    const counters = { interval: 3, timeout: 9, domRearm: 5, named: 2 };
    const snapshot = {
        uptimeMs: 7200000,
        rateWindowMs: 3600000,
        totals: {
            writeCalls: 4,
            writeBytes: 4096,
            deleteCalls: 0,
            readCalls: 2,
            readBytes: 100,
            requestCalls: 1,
            requestBytes: 10,
            responseBytes: 20,
            pageRequestCalls: 1,
            pageRequestBytes: 5,
            pageResponseBytes: 6,
        },
        perHour: { writeCalls: 2, writeBytes: 2048, readCalls: 1, requestCalls: 0 },
        writeErrors: 0,
        unsizedWrites: 0,
        // Two characters' bridge slots, a query string and a token-shaped name: all must be masked
        writesByKey: [
            { name: 'toolasha_new_battle:1234567', calls: 1, bytes: 300, errors: 0 },
            { name: 'toolasha_new_battle:7654321', calls: 2, bytes: 200, errors: 0 },
            { name: 'toolasha_init_client_data', calls: 1, bytes: 4000, errors: 0 },
        ],
        readsByKey: [],
        requestsByHost: [
            { name: 'api.github.com?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', calls: 1, bytes: 20, errors: 1 },
        ],
        pageRequestsByHost: [{ name: 'gist.githubusercontent.com', calls: 1, bytes: 6, errors: 0 }],
    };
    const leak = {
        canary: {
            rows: [{ source: 'timers:interval', latest: 40, lowest: 10, samples: 30, decreases: 0, growing: true }],
            reason: null,
        },
        heap: { trend: { usedMb: 120, changeMb: 6, perMinuteMb: 3, samples: 120, spanMs: 120000 }, reason: null },
    };
    const tabs = {
        tabs: [
            {
                self: true,
                tabId: 'self1',
                summary: {
                    characterId: 99,
                    characterName: 'SecretName',
                    uptimeMs: 60000,
                    heapMb: 100,
                    stalls: null,
                    traffic: {
                        totals: { writeCalls: 1, writeBytes: 2048, requestCalls: 1, pageRequestCalls: 2 },
                        perHour: {},
                    },
                },
            },
            { self: false, tabId: 'other2', summary: { characterName: null, uptimeMs: 7200000, traffic: null } },
        ],
        reason: null,
    };
    const full = { timerCounters: counters, leak, traffic: { snapshot, reason: null }, tabs };

    test('timer counters appear in the text and the JSON', () => {
        expect(formatReport(full)).toContain('12 created (9 timeout, 3 interval), 5 observer debounce pushes, 2 named');
        expect(reportData(full).timerCounters.counters).toEqual(counters);
    });

    test('the leak canary and heap trend appear in both', () => {
        const text = formatReport(full);
        expect(text).toContain('timers:interval');
        expect(text).toContain('GROWING');
        expect(text).toContain('Tab heap: 120.0MB, +6.0MB over 120s');
        const data = reportData(full);
        expect(data.leak.canary.rows[0].source).toBe('timers:interval');
        expect(data.leak.heap.trend.usedMb).toBe(120);
    });

    test('traffic appears in both, with names masked and merged', () => {
        const text = formatReport(full);
        expect(text).toContain('Writes: 4 calls, 4.0 KB');
        expect(text).toContain('toolasha_init_client_data: 1x');
        expect(text).toContain('toolasha_new_battle:#: 3x, 500 B');
        expect(text).toContain('api.github.com: 1x, 20 B, 1 failed');
        const json = JSON.stringify(reportData(full));
        expect(json).not.toContain('1234567');
        expect(json).not.toContain('ghp_');
        expect(json).not.toContain('token=');
        expect(text).not.toContain('ghp_');
    });

    test('the tab list appears in both and carries no character name or id', () => {
        const text = formatReport(full);
        expect(text).toContain('> this tab');
        expect(text).toContain('other2 (no character yet): up 2h 0m');
        expect(text).toContain('requests 3');
        const json = JSON.stringify(reportData(full));
        expect(json).not.toContain('SecretName');
        expect(json).not.toContain('characterId');
        expect(reportData(full).tabs.tabs).toHaveLength(2);
    });

    test('empty sections are present with their reason, in the text and the JSON', () => {
        const empty = {
            timerCounters: null,
            leak: {
                canary: { rows: null, reason: 'attribution extras are off' },
                heap: { trend: null, reason: 'this browser does not expose heap size' },
            },
            traffic: { snapshot: null, reason: 'the traffic counters could not be read' },
            tabs: { tabs: [], reason: 'this tab has not joined the census channel' },
        };
        const text = formatReport(empty);
        expect(text).toContain('None: the monitor publishes no timer counters');
        expect(text).toContain('None: attribution extras are off');
        expect(text).toContain('Tab heap: none: this browser does not expose heap size');
        expect(text).toContain('None: the traffic counters could not be read');
        expect(text).toContain('None: this tab has not joined the census channel');

        const data = reportData(empty);
        expect(data.timerCounters).toEqual({ counters: null, reason: expect.stringContaining('no timer counters') });
        expect(data.leak.canary).toEqual({ rows: null, reason: 'attribution extras are off' });
        expect(data.traffic).toEqual({ snapshot: null, reason: 'the traffic counters could not be read' });
        expect(data.tabs).toEqual({ tabs: [], reason: 'this tab has not joined the census channel' });
    });

    test('a section the caller did not build says it was not collected rather than going missing', () => {
        const data = reportData({ timerCounters: counters });
        expect(data.leak.canary.reason).toContain('not collected');
        expect(data.traffic.reason).toContain('not collected');
        expect(data.tabs.reason).toContain('not collected');
        expect(formatReport({ timerCounters: counters })).toContain('not collected');
    });

    test('a caller that passes none of the extras gets the plain startup trace', () => {
        expect(formatReport({ marks: MARKS })).toContain('Toollennium startup trace');
        expect(reportData({ marks: MARKS })).not.toHaveProperty('leak');
        expect(formatReport(full)).toContain('Toollennium performance report');
    });

    test('rolling stats beyond the text limit say how many were left out', () => {
        const stats = new Map();
        for (let i = 0; i < 20; i++) {
            stats.set(`dom:H${i}`, { calls: 1, totalMs: 20 - i, avgMs: 1, cpuPercent: 1, wallPercent: 1 });
        }
        expect(formatReport({ stats })).toContain('...and 5 more');
        expect(Object.keys(reportData({ stats }).rolling)).toHaveLength(20);
    });
});

describe('the script errors in the report', () => {
    const entry = (over = {}) => ({
        ts: new Date(2026, 10, 30, 9, 5, 7).getTime(),
        kind: 'console',
        module: 'Storage',
        message: '[Storage] Failed to read key x: DOMException',
        stack: 'Error: a\n    at one\n    at two\n    at three\n    at four',
        count: 1,
        ...over,
    });

    test('lists entries with time, module and count, and sums the counts per module', () => {
        const errors = {
            entries: [
                entry({ count: 300 }),
                entry({ module: 'Sync', message: '[Sync] push failed (store-unreadable)', count: 2 }),
                entry({ count: 5 }),
            ],
            reason: null,
        };
        const text = formatReport({ errors });

        expect(text).toContain('Errors');
        expect(text).toContain('09:05:07 [Storage] [Storage] Failed to read key x: DOMException (x300)');
        expect(text).toContain('[Sync] [Sync] push failed (store-unreadable) (x2)');
        expect(text).toContain('Per module: Storage 305, Sync 2');
    });

    test('shows only the newest 30 in text but every entry in the JSON, stacks cut to 3 lines', () => {
        const entries = Array.from({ length: 35 }, (_, i) => entry({ message: `[M] failure ${i}` }));
        const text = formatReport({ errors: { entries, reason: null } });
        const data = reportData({ errors: { entries, reason: null } });

        expect(text).toContain('failure 29');
        expect(text).not.toContain('failure 30');
        expect(text).toContain('...and 5 older');
        expect(data.errors.entries).toHaveLength(35);
        expect(data.errors.entries[0].stack.split('\n')).toEqual(['Error: a', '    at one', '    at two']);
    });

    test('says so in one line when the log is unavailable', () => {
        const errors = { entries: null, reason: 'the error log is not installed' };

        expect(formatReport({ errors })).toContain('Not available: the error log is not installed');
        expect(reportData({ errors }).errors).toEqual({ entries: null, reason: 'the error log is not installed' });
    });

    test('says none were recorded when the log is empty, and omits the section when none was collected', () => {
        expect(formatReport({ errors: { entries: [], reason: null } })).toContain('None recorded.');
        expect(formatReport({})).not.toContain('Errors (');
        expect(reportData({})).not.toHaveProperty('errors');
    });

    test('strips URL queries, userinfo and tokens from messages and stacks in both outputs', () => {
        const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
        const errors = {
            entries: [
                entry({
                    message: `[Sync] GET https://api.github.com/gists/abc?access_token=${token}&x=1 failed with ${token}`,
                    stack: `Error\n    at https://user:${token}@host.example/a.js?t=${token}:1:2`,
                }),
            ],
            reason: null,
        };
        const both = formatReport({ errors }) + JSON.stringify(reportData({ errors }));

        expect(both).not.toContain(token);
        expect(both).not.toContain('access_token');
        expect(both).not.toContain('user:');
        expect(both).toContain('https://api.github.com/gists/abc');
        expect(both).toContain('<token>');
    });
});

describe('the page context in the report', () => {
    const page = {
        wsTypes: [
            { type: 'battle_updated', count: 4000 },
            { type: 'action_completed', count: 12 },
        ],
        domNodes: 15234,
        features: { total: 140, enabled: 3, enabledKeys: ['marketTooltips', 'xpTracker', 'sync'] },
        otherScripts: ['companion script (dev loader)'],
    };

    test('text lists DOM size, features on, other scripts and messages per type', () => {
        const text = formatReport({ page });

        expect(text).toContain('Page context');
        expect(text).toContain('DOM nodes: 15,234');
        expect(text).toContain('Features on: 3 of 140');
        expect(text).toContain('marketTooltips, xpTracker, sync');
        expect(text).toContain('Userscripts detected: companion script (dev loader)');
        expect(text).toContain('Messages per type this session (4012 total, 2 types)');
        expect(text).toContain('4000  battle_updated');
    });

    test('JSON carries the same, every type is kept, and missing parts are said plainly', () => {
        const data = reportData({ page }).page;
        expect(data.wsTypes).toHaveLength(2);
        expect(data.features.enabledKeys).toHaveLength(3);

        const bare = formatReport({ page: { wsTypes: null, domNodes: null, features: null, otherScripts: [] } });
        expect(bare).toContain('DOM nodes: not available');
        expect(bare).toContain('Features on: not available');
        expect(bare).toContain('Userscripts detected: none known');
        expect(bare).toContain('Messages per type: not available');
        expect(formatReport({})).not.toContain('Page context');
        expect(reportData({})).not.toHaveProperty('page');
    });

    test('shows the 15 most frequent types in text and all of them in the JSON', () => {
        const wsTypes = Array.from({ length: 20 }, (_, i) => ({ type: `type${i}`, count: 100 - i }));

        expect(formatReport({ page: { ...page, wsTypes } })).toContain('...and 5 more types');
        expect(reportData({ page: { ...page, wsTypes } }).page.wsTypes).toHaveLength(20);
    });
});

describe('the session totals in the report', () => {
    const sessionTotals = new Map([
        ['dom:Slow', { calls: 900, totalMs: 4500, maxMs: 120.5, kind: 'blocking' }],
        ['networth:recalculate', { calls: 3, totalMs: 1350, maxMs: 460, kind: 'elapsed' }],
        ['ws:items_updated:Foo@12345678', { calls: 10, totalMs: 20, maxMs: 5, kind: 'blocking' }],
    ]);

    test('lists calls, total, average and worst per row, largest total first', () => {
        const text = formatReport({ sessionTotals });

        expect(text).toContain('Since monitoring began (cumulative');
        expect(text).toContain('4500ms  dom:Slow');
        expect(text).toContain('900 calls, avg 5.00ms, max 120.5ms');
        expect(text).toContain('(elapsed)');
        expect(text.indexOf('dom:Slow')).toBeLessThan(text.indexOf('networth:recalculate'));
    });

    test('JSON carries every row with a masked name, and the section is absent when none were collected', () => {
        const rows = reportData({ sessionTotals }).sessionTotals;

        expect(rows).toHaveLength(3);
        expect(rows[0]).toMatchObject({ name: 'dom:Slow', calls: 900, avgMs: 5, maxMs: 120.5 });
        expect(rows.map((row) => row.name).join()).not.toContain('12345678');
        expect(formatReport({})).not.toContain('Since monitoring began');
        expect(reportData({})).not.toHaveProperty('sessionTotals');
    });

    test('names a slow handler whose name is long, and still masks an id in one', () => {
        const row = (totalMs) => ({ calls: 1, totalMs, maxMs: totalMs, kind: 'blocking' });
        const totals = new Map([
            ['dom:InventoryBadgeManager', row(900)],
            ['dom:EquipmentMismatchWarning', row(800)],
            ['ws:aa5a315d61ae9438b18d19a5e2c4b7f0', row(700)],
            ['ws:ghp_abcdefghijklmnopqrstuvwx', row(600)],
            ['ws:Foo@12345678', row(500)],
        ]);

        expect(reportData({ sessionTotals: totals }).sessionTotals.map(({ name }) => name)).toEqual([
            'dom:InventoryBadgeManager',
            'dom:EquipmentMismatchWarning',
            'ws:<id>',
            'ws:<id>',
            'ws:Foo@#',
        ]);
        expect(formatReport({ sessionTotals: totals })).toContain('dom:EquipmentMismatchWarning');
    });

    test('shows the largest 15 in text and every row in the JSON', () => {
        const many = new Map(
            Array.from({ length: 20 }, (_, i) => [`row${i}`, { calls: 1, totalMs: i, maxMs: i, kind: 'blocking' }])
        );

        expect(formatReport({ sessionTotals: many })).toContain('...and 5 more');
        expect(reportData({ sessionTotals: many }).sessionTotals).toHaveLength(20);
    });
});

describe('the storage health in the report', () => {
    const health = {
        readFailures: [
            {
                store: 'settings',
                key: 'toolasha_local_chatHistory_public',
                count: 300,
                lastAt: 1,
                error: 'UnknownError: The operation failed because the underlying storage containing the requested data could not be read',
            },
            { store: 'settings', key: 'toolasha_char_12345678_notes', count: 2, lastAt: 2, error: 'AbortError: x' },
        ],
        usage: 52 * 1048576,
        quota: 2048 * 1048576,
        persisted: false,
        notes: [],
    };

    test('lists the unreadable keys with counts, the usage against the quota, and persistence', () => {
        const text = formatReport({ storageHealth: health });

        expect(text).toContain('Unreadable keys this session: 2 (302 failed reads)');
        expect(text).toContain('settings:toolasha_local_chatHistory_public x300');
        expect(text).toContain('could not be read');
        expect(text).toContain('Origin usage: 52.00 MB of 2048.00 MB (2.5%)');
        expect(text).toContain('Persistent storage: not granted');
    });

    test('masks id-like parts of a key name in both outputs', () => {
        const both = formatReport({ storageHealth: health }) + JSON.stringify(reportData({ storageHealth: health }));

        expect(both).not.toContain('12345678');
        expect(reportData({ storageHealth: health }).storageHealth.readFailures[1].key).toBe('toolasha_char_#_notes');
    });

    test('notes what the browser could not tell, and says when the module is unreachable', () => {
        const text = formatReport({
            storageHealth: {
                readFailures: null,
                usage: null,
                quota: null,
                persisted: null,
                notes: ['navigator.storage.persisted is not available'],
            },
        });

        expect(text).toContain('Unreadable keys: not available');
        expect(text).toContain('Persistent storage: unknown');
        expect(text).toContain('Note: navigator.storage.persisted is not available');
        expect(formatReport({})).not.toContain('Storage health');
        expect(reportData({})).not.toHaveProperty('storageHealth');
    });

    test('a none-failed session says so', () => {
        const text = formatReport({
            storageHealth: { readFailures: [], usage: null, quota: null, persisted: true, notes: [] },
        });

        expect(text).toContain('Unreadable keys this session: none');
        expect(text).toContain('Persistent storage: granted');
    });
});

describe('the sync state in the report', () => {
    const sync = {
        available: true,
        enabled: true,
        isLeader: true,
        mergeHeld: false,
        unapplied: null,
        lastOkPush: null,
        lastOkPull: '2026-11-30T09:03:00.000Z',
        trace: [
            { at: '2026-11-30T09:01:00.000Z', event: 'push', ok: false, reason: 'store-unreadable', isLeader: true },
            { at: '2026-11-30T09:02:00.000Z', event: 'push', ok: false, reason: 'store-unreadable', isLeader: true },
        ],
    };

    test('text names the leader, the markers, the last good push and the repeated failure', () => {
        const text = formatReport({ sync });

        expect(text).toContain('Cross-device sync');
        expect(text).toContain('this tab leads');
        expect(text).toContain('Merge held: not set; unapplied remote changes: unreadable');
        expect(text).toContain('Last good push: none this session');
        expect(text).toContain('push: store-unreadable x2');
        expect(text).toContain('09:02:00  push FAILED (store-unreadable) [leader]');
    });

    test('JSON carries the same summary, and a token in a reason is scrubbed', () => {
        const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
        const dirty = {
            ...sync,
            trace: [
                {
                    at: 'x',
                    event: 'push',
                    ok: false,
                    reason: `GET https://api.github.com/gists/a?access_token=${token}`,
                },
            ],
        };
        const out = JSON.stringify(reportData({ sync: dirty })) + formatReport({ sync: dirty });

        expect(reportData({ sync }).sync.lastOkPull).toBe(sync.lastOkPull);
        expect(out).not.toContain('ghp_');
        expect(out).not.toContain('access_token');
    });

    test('says so in one line when the summary is unavailable, and omits the section when none was collected', () => {
        expect(formatReport({ sync: { available: false, reason: 'nope' } })).toContain('Not available: nope');
        expect(formatReport({})).not.toContain('Cross-device sync');
        expect(reportData({})).not.toHaveProperty('sync');
    });
});
