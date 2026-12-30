/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    addMirrorCost,
    addProtectionCost,
    createSession,
    finalizeSession,
    recordFailure,
    recordSuccess,
} from './enhancement-session.js';

const game = vi.hoisted(() => ({
    sessions: {},
    loaded: true,
    enabled: true,
    listeners: [],
    market: {},
    ironCow: false,
}));
const ui = vi.hoisted(() => ({ openMerge: vi.fn(), showSession: vi.fn() }));
const commands = vi.hoisted(() => new Map());

vi.mock('./enhancement-tracker.js', () => ({ default: { getAllSessions: () => game.sessions } }));
vi.mock('./enhancement-ui.js', () => ({ default: ui }));
vi.mock('./enhancement-storage.js', () => ({ sessionsLoaded: () => game.loaded }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => (hrid === '/items/dragon_belt' ? { name: 'Dragon Belt' } : null),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_PROFIT: 'green',
        COLOR_LOSS: 'red',
        getSetting: (key) => (key === 'enhancementTracker' ? game.enabled : false),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, handler) => game.listeners.push(handler),
        offSettingChange: (key, handler) => {
            game.listeners = game.listeners.filter((entry) => entry !== handler);
        },
    },
}));
vi.mock('../../utils/command-registry.js', () => ({
    registerCommand: (command) => commands.set(command.name, command),
    unregisterCommand: (name) => commands.delete(name),
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    isIronCowCharacter: () => game.ironCow,
    getIronCowValue: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        getPrice: (hrid, level) => game.market[level] ?? null,
        getPriceTimestamp: () => Date.now(),
        on: () => {},
    },
}));

const { formatDateTime } = await import('../../utils/formatters.js');
const { enhancingHistoryViewer: viewer } = await import('./enhancing-history-viewer.js');

let clock = Date.parse('2026-12-20T10:00:00Z');
function addRun({ item = '/items/dragon_belt', name = 'Dragon Belt', from = 0, target = 2, to = target, done = true }) {
    const session = createSession(item, name, from, target, 0);
    clock += 3_600_000;
    Object.assign(session, {
        id: `session_${clock}`,
        startTime: clock,
        predictions: { expectedAttempts: 10, expectedAttemptsExact: 10, attemptsVariance: 100, minAttempts: 2 },
    });
    recordFailure(session, from, from);
    for (let level = from; level < to; level++) recordSuccess(session, level, level + 1);
    session.lastUpdateTime = clock + 60_000;
    session.lastAttempt = { timestamp: clock + 60_000 };
    session.endTime = null;
    if (done) finalizeSession(session, clock + 60_000);
    else session.state = 'tracking';
    game.sessions[session.id] = session;
    return session;
}

/** A run that used an input with no price */
const markUnpriced = (session) => Object.assign(session, { hasUnpricedInput: true });

/** The Enhancing page's tab strip, with the game's own two tabs */
function enhancingPage() {
    document.body.innerHTML = `
        <div class="MainPanel_mainPanel__x"><div class="EnhancingPanel_enhancingPanel__y">
            <div role="tablist"><button role="tab">强化</button><button role="tab">当前行动</button></div>
        </div></div>`;
}

const q = (selector) => document.querySelector(selector);
const all = (selector) => Array.from(document.querySelectorAll(selector));
const tab = () => q('[data-mwi-enhancing-history-tab]');
const itemRows = () => all('.mwi-enhancing-history-item');
const itemNames = () => itemRows().map((row) => row.cells[0].textContent.replace(/[▸▾]/, ''));
const text = () => q('.mwi-enhancing-history-modal').textContent;
const view = (key) => q(`[data-mwi-enhancing-history-view="${key}"]`).click();

beforeEach(() => {
    game.sessions = {};
    game.loaded = true;
    game.enabled = true;
    game.market = {};
    game.ironCow = false;
    enhancingPage();
});
afterEach(() => {
    viewer.disable();
    vi.clearAllMocks();
    document.body.innerHTML = '';
});

describe('the History tab', () => {
    test('is cloned from the game tab in any language, once, and opens the window', () => {
        viewer.initialize();
        viewer.addTab();
        expect(all('[data-mwi-enhancing-history-tab]')).toHaveLength(1);
        expect(tab().textContent).toBe('History');
        tab().click();
        expect(q('.mwi-enhancing-history-modal').style.display).toBe('flex');
        expect(text()).toContain('No enhancing history recorded yet.');
    });

    test('finds tabs drawn beside the panel, and copies the game tab, not one another feature added', () => {
        document.body.innerHTML = `
            <div class="MainPanel_mainPanel__x">
                <div role="tablist"><button role="tab" data-mwi-other-tab="true">Other</button><button role="tab" class="game">Enhance</button></div>
                <div class="EnhancingPanel_enhancingPanel__y"></div>
            </div>
            <div role="tablist" id="chat"><button role="tab">General</button></div>`;
        viewer.initialize();
        expect(tab().className).toBe('game');
        expect(q('#chat').children).toHaveLength(1);
    });

    test('is absent with the tracker off, and goes when it is switched off', () => {
        game.enabled = false;
        viewer.initialize();
        expect(tab()).toBeNull();
        expect(commands.has('Enhancing History')).toBe(false);

        game.enabled = true;
        viewer.initialize();
        expect(tab()).not.toBeNull();
        expect(commands.has('Enhancing History')).toBe(true);
        game.enabled = false;
        game.listeners.forEach((handler) => handler(false));
        expect(tab()).toBeNull();
    });

    test('disable leaves no tab, window, command or listener', () => {
        const before = game.listeners.length;
        viewer.initialize();
        tab().click();
        viewer.disable();
        expect(tab()).toBeNull();
        expect(q('.mwi-enhancing-history-modal')).toBeNull();
        expect(commands.size).toBe(0);
        expect(game.listeners).toHaveLength(before);
    });
});

describe('the window', () => {
    function open() {
        viewer.initialize();
        viewer.openModal();
    }

    test('one line per item, last enhanced first, that folds open to every run', () => {
        addRun({ target: 2 });
        addRun({ item: '/items/gone_item', name: 'Old Cape' });
        const last = addRun({ target: 5 });
        open();
        expect(itemNames()).toEqual(['Dragon Belt', 'Old Cape']);
        expect(q('.mwi-enhancing-history-overall').textContent).toBe(
            'Overall, 3 finished runs: 12 attempts where 30 were expected'
        );
        expect(all('.mwi-enhancing-history-run')).toHaveLength(0);
        itemRows()[0].click();
        expect(all('.mwi-enhancing-history-run')).toHaveLength(2);
        // The time a run began, as All runs has it
        const began = formatDateTime(new Date(last.startTime), { includeSeconds: false });
        expect(all('.mwi-enhancing-history-run')[0].textContent).toContain(`+0 to +5 · reached +5 · ${began}`);
        expect(all('.mwi-enhancing-history-luck')[0].textContent).toMatch(/runs take longer$/);
    });

    test('the open runs stay under their line when the table is re-sorted', () => {
        addRun({});
        addRun({ item: '/items/gone_item', name: 'Old Cape' });
        open();
        itemRows()[1].click();
        const header = all('th button').find((button) => button.textContent.startsWith('Item'));
        header.click();
        expect(itemNames()).toEqual(['Dragon Belt', 'Old Cape']);
        const rows = all('tbody tr');
        expect(rows[1].className).toBe('mwi-enhancing-history-runs');
        expect(rows[0].dataset.itemHrid).toBe('/items/dragon_belt');
        expect(rows[1].style.display).toBe('');
        expect(rows[3].style.display).toBe('none');
    });

    test('All runs lists every run newest first, and the switch goes back', () => {
        addRun({ target: 2 });
        addRun({ target: 3 });
        open();
        view('runs');
        const levels = all('tbody tr').map((row) => row.cells[2].textContent);
        expect(levels).toEqual(['+0 to +3', '+0 to +2']);
        expect(all('th').map((th) => th.textContent.replace(/[ ▲▼⋮]+$/, ''))).toContain('Started');
        view('item');
        expect(itemRows()).toHaveLength(1);
    });

    test('the item filter narrows both the lines and the overall sentence', () => {
        addRun({});
        addRun({ item: '/items/gone_item', name: 'Old Cape' });
        open();
        viewer.filters.selectedInputItems = ['/items/gone_item'];
        viewer.applyFilters();
        viewer.renderTable();
        expect(itemNames()).toEqual(['Old Cape']);
        expect(q('.mwi-enhancing-history-overall').textContent).toMatch(/^Shown, 1 finished run:/);
        all('button')
            .find((button) => button.textContent === 'Clear All Filters')
            .click();
        expect(itemRows()).toHaveLength(2);
    });

    test('a run in progress counts as running and links to the tracker', () => {
        const live = addRun({ target: 5, to: 1, done: false });
        open();
        expect(itemRows()[0].cells[1].textContent).toBe('1 (1 running)');
        expect(q('.mwi-enhancing-history-overall').textContent).toBe('Overall: no finished run to compare yet');
        itemRows()[0].click();
        all('button')
            .find((button) => button.textContent === 'Show in Tracker')
            .click();
        expect(ui.showSession).toHaveBeenCalledWith(live.id);
        expect(q('.mwi-enhancing-history-modal').style.display).toBe('none');
    });

    test('a run line says one attempt in the singular and leaves out zero protections', () => {
        addRun({ target: 5, to: 0 });
        const mirrored = addRun({ target: 5, to: 0 });
        addMirrorCost(mirrored, 5);
        addProtectionCost(mirrored, '/items/mirror_of_protection', 10);
        open();
        itemRows()[0].click();
        const [both, neither] = all('.mwi-enhancing-history-run').map((run) => run.firstChild.textContent);
        expect(neither).toContain('1 attempt (10 expected)');
        expect(neither).not.toContain('protection');
        expect(both).toContain('1 protection · 1 mirror ·');
    });

    test('a * on a cost or a sum of them is explained in both views, and only then', () => {
        addRun({});
        open();
        expect(q('.mwi-enhancing-history-unpriced')).toBeNull();
        markUnpriced(addRun({ item: '/items/gone_item', name: 'Old Cape' }));
        viewer.openModal();
        expect(q('.mwi-enhancing-history-money').textContent).toContain('*');
        expect(q('.mwi-enhancing-history-unpriced')).not.toBeNull();
        view('runs');
        expect(q('.mwi-enhancing-history-unpriced')).not.toBeNull();
    });

    test('All runs counts runs in the pager', () => {
        addRun({});
        addRun({});
        open();
        view('runs');
        viewer.showAll = true;
        viewer.renderTable();
        expect(text()).toContain('Showing all 2 runs');
    });

    test('a run with attempts missed in a gap has its cost as a floor in both views, and says why', () => {
        addRun({}).gapAttempts = 3;
        open();
        itemRows()[0].click();
        expect(q('.mwi-enhancing-history-run').textContent).toMatch(/≥\d/);
        expect(text()).toContain('≥: attempts made while no page was connected');
        view('runs');
        expect(text()).toMatch(/≥\d[^≥]*≥: attempts made/);
    });

    /** 1,000 a level at +0 to +5 today, half of that when the run was made */
    const pricedRun = (options, saved = true) => {
        game.market = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n - 1, { ask: 1000 * n, bid: 900 * n }]));
        const run = addRun(options);
        run.totalCost = 100;
        run.totalXP = 1234;
        const pair = (level, at) => ({ level, at, ask: 500 * (level + 1), bid: null });
        if (saved) {
            run.salePrices = { start: pair(run.startLevel, clock), end: pair(run.currentLevel, clock + 60_000) };
        }
        return run;
    };
    const press = (label) =>
        all('button')
            .find((button) => button.textContent === label)
            .click();
    const cellOf = (label, row) => {
        const labels = Array.from(row.closest('table').querySelectorAll('th')).map((th) => th.textContent);
        return row.cells[labels.findIndex((text) => text.startsWith(label))];
    };

    test('profit is at today\u2019s prices, and with the filter on at the ones each run saved, in both views', () => {
        pricedRun({ target: 2 });
        pricedRun({ target: 5 }, false);
        open();
        // 2880 - 960 - 100 and 5760 - 960 - 100
        expect(cellOf('Profit now', itemRows()[0]).textContent).toBe('+6.5K');
        expect(cellOf('Cost', itemRows()[0]).textContent).toBe('200');
        expect(cellOf('XP', itemRows()[0]).textContent).toBe('2.5K');
        expect(q('.mwi-enhancing-history-money').textContent).toBe('2 runs: 200 spent, profit now +6.5K');
        itemRows()[0].click();
        expect(all('.mwi-enhancing-history-run')[0].textContent).toContain('profit now +4.7K');
        // Sorted by profit, the header is renamed with the filter and the sort stays
        all('th button')
            .find((button) => button.textContent.startsWith('Profit'))
            .click();

        press('Only runs with saved prices');
        // 1440 - 480 - 100
        expect(cellOf('Profit then', itemRows()[0]).textContent).toBe('+860');
        expect(all('th').map((th) => th.textContent)).toContain('Profit then ▼');
        expect(all('.mwi-enhancing-history-run')).toHaveLength(1);
        expect(q('.mwi-enhancing-history-badges').textContent).toContain('Saved prices only');
        view('runs');
        const [row] = all('tbody tr');
        expect(cellOf('Profit then', row).textContent).toBe('+860');
        expect(cellOf('Profit then', row).title).toContain('Buying a +2 costs 3.0K today.');
        press('Clear All Filters');
        expect(all('tbody tr')).toHaveLength(2);
        expect(all('th').map((th) => th.textContent)).toContain('Profit now');
    });

    test('with no saved prices yet the filter says from when there will be', () => {
        pricedRun({}, false);
        open();
        press('Only runs with saved prices');
        expect(text()).toContain('Runs that start from now on save');
        press('✕'); // the window's own
        viewer.openModal();
        q('.mwi-enhancing-history-badges button').click();
        expect(itemRows()).toHaveLength(1);
    });

    test('All runs sorted by profit keeps a run without one last both ways', () => {
        pricedRun({ target: 2 });
        pricedRun({ target: 3 });
        markUnpriced(pricedRun({ target: 4 }));
        open();
        view('runs');
        const order = () => all('tbody tr').map((row) => cellOf('Profit now', row).textContent);
        const header = () => all('th span').find((span) => span.textContent.startsWith('Profit'));
        header().click();
        expect(order()).toEqual(['+2.8K', '+1.8K', '—']);
        header().click();
        expect(order()).toEqual(['+1.8K', '+2.8K', '—']);
        expect(q('.mwi-enhancing-history-money').textContent).toContain('+4.6K (2 of 3 runs)');
    });

    test('an Iron Cow character is not told what buying one costs', () => {
        game.ironCow = true;
        pricedRun({ target: 2 });
        open();
        const { title, textContent } = cellOf('Profit now', itemRows()[0]);
        // 3000 - 1000 - 100
        expect(textContent).toBe('+1.9K');
        expect(title).not.toMatch(/Buying|tax/);
    });

    test('split runs offer the merge in the tracker', () => {
        const first = addRun({ target: 5, to: 2 });
        const second = addRun({ from: 2, target: 5 });
        open();
        itemRows()[0].click();
        expect(text()).toContain('2 runs could be merged');
        all('button')
            .find((button) => button.textContent === 'Open merge in Tracker')
            .click();
        expect(ui.openMerge).toHaveBeenCalledWith([first.id, second.id]);
    });

    test('no merge is offered over a run the saved-prices filter hides', () => {
        pricedRun({ target: 5, to: 2 });
        pricedRun({ from: 2, target: 5, to: 2 }, false);
        pricedRun({ from: 2, target: 5 });
        open();
        itemRows()[0].click();
        expect(text()).toContain('3 runs could be merged');
        press('Only runs with saved prices');
        expect(all('.mwi-enhancing-history-run')).toHaveLength(2);
        expect(text()).not.toContain('could be merged');
    });

    test('sessions that were never read are not shown as an empty history', () => {
        game.loaded = false;
        open();
        expect(text()).toContain('has not been read yet');
        expect(q('.mwi-enhancing-history-body').style.display).toBe('none');
    });

    test('a filter popup stays inside a narrow window, also after its size changes', () => {
        const resized = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(changed) {
                    resized.push(changed);
                }
                observe() {}
                disconnect() {}
            }
        );
        addRun({});
        open();
        // happy-dom does no layout: a 412x800 window, the button near its right and bottom edges
        vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(412);
        vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
        let height = 250;
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.dataset.filterColumn) return { left: 303, right: 390, top: 700, bottom: 730 };
            return { left: 0, top: 0, width: 220, height };
        });
        const button = q('[data-filter-column="inputItemHrid"]');
        button.click();
        const popup = viewer.activeFilterPopup;
        expect(popup.style.left).toBe('184px');
        expect(popup.style.top).toBe('445px');
        height = 100;
        resized.at(-1)();
        expect(popup.style.top).toBe('595px');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    test('an item search with no match says so', () => {
        addRun({});
        open();
        q('[data-filter-column="inputItemHrid"]').click();
        const search = viewer.activeFilterPopup.querySelector('input[type="text"]');
        search.value = 'zzz';
        search.dispatchEvent(new Event('input'));
        expect(viewer.activeFilterPopup.textContent).toContain('No items match');
    });

    test("an opened item's run lines stop at the window's visible width", () => {
        addRun({});
        open();
        itemRows()[0].click();
        const list = q('.mwi-enhancing-history-run').parentElement;
        expect(list.style.position).toBe('sticky');
        expect(list.getAttribute('style')).toContain('max-width');
    });

    test('closes on the button and on the backdrop', () => {
        open();
        const modal = q('.mwi-enhancing-history-modal');
        modal.click();
        expect(modal.style.display).toBe('none');
        viewer.openModal();
        all('button')
            .find((button) => button.textContent === '✕')
            .click();
        expect(modal.style.display).toBe('none');
    });
});
