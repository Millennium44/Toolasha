/**
 * @vitest-environment happy-dom
 *
 * The Enhancement Tracker panel's header and resize wiring, exercised rather
 * than reasoned about.
 *
 * A user reported the header title wrapping to two lines with a session
 * indicator clipped to "(2" right after it — the indicator was assigned its
 * full text correctly, it just didn't fit next to six control buttons. No
 * arithmetic test catches a layout squeeze; only building the header does.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ sessions: {} }));
const settings = vi.hoisted(() => ({}));
const prices = vi.hoisted(() => ({}));
const openFlags = vi.hoisted(() => ({}));

vi.mock('./enhancement-tracker.js', () => ({
    default: {
        getAllSessions: () => game.sessions,
        clearSessions: async () => {
            game.sessions = {};
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: {} }),
        on: () => {},
        off: () => {},
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) => settings[key],
        getSettingValue: (key, fallback) => settings[key] ?? fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        register: () => () => {},
    },
}));

// Geometry is held in IndexedDB, which is not what this file is about; the
// resize grip itself (from floating-panel.js) is real, so its markup is
// still exercised.
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: () => Promise.resolve(),
    saveGeometry: () => {},
    markPanelInteracted: () => {},
    saveOpenState: async (key, open) => {
        openFlags[key] = open;
    },
    wasOpen: async (key) => Boolean(openFlags[key]),
}));

/** What the mocked profit-Sell lookup answers, per `hrid::level`: `{ sell: {price, estimated}, ... }` by pricing mode */
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid, { enhancementLevel, context, side }) => {
        const entry = prices[`${hrid}::${enhancementLevel}`];
        const hit = context === 'profit' && side === 'sell' ? entry : null;
        return hit
            ? { price: hit.price, source: 'book', estimated: Boolean(hit.estimated) }
            : { price: null, source: null, estimated: false };
    },
}));

const { default: enhancementUI } = await import('./enhancement-ui.js');

/** A minimal session, shaped like what `enhancementTracker.getAllSessions()` hands back. */
function sessionFixture(overrides = {}) {
    return {
        id: 's1',
        itemHrid: '/items/foo',
        itemName: 'Foo',
        startLevel: 0,
        targetLevel: 10,
        state: 'tracking',
        totalAttempts: 3,
        totalSuccesses: 2,
        totalFailures: 1,
        totalBlessed: 0,
        protectionCount: 0,
        totalCost: 100,
        totalXP: 0,
        ...overrides,
    };
}

afterEach(() => {
    enhancementUI.cleanup();
    document.body.innerHTML = '';
    game.sessions = {};
    for (const key of Object.keys(prices)) delete prices[key];
    // enhancementUI is a module-level singleton, so mergeMode/mergeSelected
    // set directly on it by one test (below) survive into whichever test
    // happens to run next - cleanup() does not touch them, since leaving
    // merge mode on between real panel opens is correct behaviour, not a bug.
    enhancementUI.mergeMode = false;
    enhancementUI.mergeSelected = new Set();
});

describe('worth-it value', () => {
    test('does not quote a net gain when the base item has no price', () => {
        prices['/items/foo::3'] = { price: 10000 };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ currentLevel: 3 }));

        expect(html).toContain('worth-it unknown');
        expect(html).not.toContain('Worth it (net');
    });

    test('a +N sale price that is only a value-map estimate is no price: worth-it unknown', () => {
        prices['/items/foo::0'] = { price: 1000 };
        prices['/items/foo::3'] = { price: 20000, estimated: true };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ currentLevel: 3 }));

        expect(html).toContain('worth-it unknown');
    });

    test('values the piece at the price the profit Sell side answers, and says so', () => {
        prices['/items/foo::0'] = { price: 1000 };
        prices['/items/foo::3'] = { price: 15000 };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ currentLevel: 3 }));

        expect(html).toContain('+3 sale value');
        expect(html).not.toContain('(bid)');
    });

    test('a session with a reload gap flags its net as at most, naming the missed attempts', () => {
        prices['/items/foo::0'] = { price: 1000 };
        prices['/items/foo::3'] = { price: 15000 };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ currentLevel: 3, gapAttempts: 4 }));

        expect(html).toContain('≤ +');
        expect(html).toContain('4 attempts missed during a gap are not costed');
    });

    test('a session with no gap reads as before: no flag', () => {
        prices['/items/foo::0'] = { price: 1000 };
        prices['/items/foo::3'] = { price: 15000 };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ currentLevel: 3 }));

        expect(html).not.toContain('≤');
        expect(html).not.toContain('missed during a gap');
    });

    test('names the level the session started from as the piece given up', () => {
        prices['/items/foo::0'] = { price: 1000 };
        prices['/items/foo::5'] = { price: 6000 };
        prices['/items/foo::8'] = { price: 20000 };

        const html = enhancementUI.generateWorthItHTML(sessionFixture({ startLevel: 5, currentLevel: 8 }));

        expect(html).toContain('Starting +5 value');
        expect(html).not.toContain('+0 value');
    });
});

describe('header layout', () => {
    test('the title does not wrap and the session indicator carries its full text', () => {
        game.sessions = { s1: sessionFixture(), s2: sessionFixture({ id: 's2' }) };
        enhancementUI.currentViewingIndex = 1;

        const panel = enhancementUI.createFloatingUI();
        enhancementUI.updateSessionCounter();

        const header = panel.querySelector('#enhancementPanelHeader');
        const title = header.querySelector('span');
        expect(title.textContent).toBe('Enhancement Tracker');
        // Never wraps to a second line — it ellipsizes instead if the panel
        // is ever narrower than the title, rather than breaking the header.
        expect(title.style.whiteSpace).toBe('nowrap');

        const counter = document.getElementById('enhancementSessionCounter');
        // This is the exact string that used to render as "(2" — clipped by
        // the row it shared with the ◀ ▶ Σ ⧉ ▼ 🗑 buttons.
        expect(counter.textContent).toBe('(2/2)');
        expect(counter.style.display).not.toBe('none');

        // The indicator is on its own row under the title/controls row, not
        // squeezed into it — that's the actual fix for the clipping.
        expect(header.children.length).toBe(2);
        expect(header.children[1]).toBe(counter);
    });

    test('the indicator is hidden rather than left as an empty gap with no sessions', () => {
        const panel = enhancementUI.createFloatingUI();
        enhancementUI.updateSessionCounter();

        const counter = panel.querySelector('#enhancementSessionCounter');
        expect(counter.textContent).toBe('');
        expect(counter.style.display).toBe('none');
    });

    test('the merge-mode indicator also gets its full text', () => {
        game.sessions = { s1: sessionFixture(), s2: sessionFixture({ id: 's2' }) };
        enhancementUI.mergeMode = true;
        enhancementUI.mergeSelected = new Set(['s1']);

        enhancementUI.createFloatingUI();
        enhancementUI.updateSessionCounter();

        expect(document.getElementById('enhancementSessionCounter').textContent).toBe('(merge 1/2)');
    });
});

describe('resizability', () => {
    test('the panel gets a resize grip', () => {
        const panel = enhancementUI.createFloatingUI();
        expect(panel.querySelector('.toolasha-resize-grip')).not.toBeNull();
    });

    test('collapsing hides the grip and drops to the fixed collapsed width; expanding restores the last size', () => {
        const panel = enhancementUI.createFloatingUI();

        // Stand in for a completed resize drag: `makeResizable`'s onResize
        // callback is what normally updates these together.
        panel.style.width = '500px';
        enhancementUI.expandedWidth = 500;

        enhancementUI.toggleCollapse();
        expect(panel.style.width).toBe('250px');
        expect(panel.querySelector('.toolasha-resize-grip').style.display).toBe('none');

        enhancementUI.toggleCollapse();
        expect(panel.style.width).toBe('500px');
        expect(panel.querySelector('.toolasha-resize-grip').style.display).toBe('');
    });
});

describe("cost details list the Philosopher's Mirror on its own line", () => {
    test('a recorded session shows its mirror apart from the protection rows', () => {
        const html = enhancementUI.generateMaterialCostsHTML(
            sessionFixture({
                id: 'old',
                protectionCount: 5,
                protectionCost: 272000,
                protectionItemHrid: '/items/mirror_of_protection',
                protectionBreakdown: {
                    '/items/mirror_of_protection': { count: 2, totalCost: 2000 },
                    '/items/philosophers_mirror': { count: 3, totalCost: 270000 },
                },
                totalCost: 272000,
            })
        );

        expect(html.match(/enh-protection-row/g)).toHaveLength(1);
        expect(html).toContain('enh-mirror-row');
        expect(html).toContain("Philosopher's Mirror (3×)");
    });

    test('a new session shows its mirror even with no protection spent', () => {
        const html = enhancementUI.generateMaterialCostsHTML(
            sessionFixture({ id: 'new', mirrorCount: 2, mirrorCost: 180000, totalCost: 180000 })
        );

        expect(html).not.toContain('enh-protection-row');
        expect(html).toContain("Philosopher's Mirror (2×)");
    });
});

describe('cost details mark a total that leaves an unpriced input out', () => {
    test('a priced session shows its total plain', () => {
        const html = enhancementUI.generateMaterialCostsHTML(
            sessionFixture({ id: 'priced', mirrorCount: 2, mirrorCost: 180000, totalCost: 180000 })
        );

        expect(html).not.toContain('enh-cost-partial');
    });

    test('a session flagged with an unpriced input marks the total and lists the unpriced protection', () => {
        const html = enhancementUI.generateMaterialCostsHTML(
            sessionFixture({
                id: 'partial',
                hasUnpricedInput: true,
                protectionCount: 2,
                protectionCost: 0,
                protectionItemHrid: '/items/mirror_of_protection',
                mirrorCount: 1,
                mirrorCost: 90000,
                totalCost: 90000,
            })
        );

        expect(html).toContain('enh-cost-partial');
        expect(html).toContain('enh-protection-row');
        expect(html).toContain('(2×)');
    });
});

describe('a disable and re-enable (a character switch)', () => {
    test('the panel opens on the latest session again, not the oldest', () => {
        game.sessions = { s1: sessionFixture(), s2: sessionFixture({ id: 's2' }), s3: sessionFixture({ id: 's3' }) };
        enhancementUI.createFloatingUI();
        enhancementUI.cleanup();

        enhancementUI.createFloatingUI();

        expect(enhancementUI.getCurrentSession().id).toBe('s3');
    });
});

describe('luck readings', () => {
    const predictions = {
        expectedAttempts: 40,
        expectedAttemptsExact: 40.2,
        expectedProtections: 3,
        attemptsVariance: 900,
        minAttempts: 3,
    };
    const finished = (overrides) =>
        enhancementUI.generateSessionHTML(
            sessionFixture({
                state: 'completed',
                targetLevel: 3,
                currentLevel: 3,
                attemptsPerLevel: {},
                materialCosts: {},
                predictions,
                ...overrides,
            })
        );

    test('a clean finished run is read as a percentile', () => {
        expect(finished({})).toContain('of runs take that many or more');
    });

    test('a run with attempts missed in a gap claims no percentile', () => {
        expect(finished({ gapAttempts: 30 })).not.toContain('of runs take that many or more');
    });

    test("a run that used Philosopher's Mirrors claims no percentile", () => {
        expect(finished({ mirrorCount: 2, mirrorCost: 180000 })).not.toContain('of runs take that many or more');
    });

    test('the factors divide by the unrounded forecast', () => {
        // Shown as 1 and 1; read as 1 and 1 the run was called 3.00x and 2.00x
        const html = finished({
            totalAttempts: 3,
            protectionCount: 2,
            predictions: {
                ...predictions,
                expectedAttempts: 1,
                expectedAttemptsExact: 1.25,
                expectedProtections: 1,
                expectedProtectionsExact: 0.8,
            },
        });

        expect(html).toContain('2.40x');
        expect(html).toContain('2.50x');
    });

    test('no scored attempt shows no factor and no percentile', () => {
        const html = finished({ totalAttempts: 0, totalSuccesses: 0, totalFailures: 0 });

        expect(html).not.toContain('Attempt Factor');
        expect(html).not.toContain('of runs take that many or more');
    });
});

describe('header buttons under a finger', () => {
    test('every header button is at least 28px high', () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        const panel = enhancementUI.createFloatingUI();
        const buttons = [...panel.querySelectorAll('#enhancementPanelHeader button')];
        expect(buttons).toHaveLength(7);
        expect(buttons.filter((b) => b.style.minHeight !== '28px')).toEqual([]);
        // Narrower padding, so the title is not clipped at phone width
        expect(panel.querySelector('#enhancementPanelHeader').style.padding).toBe('10px 8px');
        vi.unstubAllGlobals();
    });
});

describe('header close button', () => {
    const closeButton = (panel) => panel.querySelector('#enhancementCloseButton');
    const pointerDown = (el) => el.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));

    test('closes the panel without starting a drag, and the Enhancing screen button brings it back', () => {
        settings.enhancementTracker = true;
        const panel = enhancementUI.createFloatingUI();
        const screen = document.createElement('div');
        document.body.appendChild(screen);
        enhancementUI.injectScreenToggleButton(screen);

        const close = closeButton(panel);
        const nav = close.parentElement;
        expect(nav.lastElementChild).toBe(close);
        expect(close.title).toContain('∑ Tracker');
        expect(close.title).toContain('command palette');

        pointerDown(close);
        expect(enhancementUI.isDragging).toBe(false);
        close.click();
        expect(panel.style.display).toBe('none');
        expect(enhancementUI.manualHidden).toBe(true);

        screen.querySelector('#toolashaEnhTrackerToggle').click();
        expect(panel.style.display).toBe('flex');
        expect(enhancementUI.manualHidden).toBe(false);
        delete settings.enhancementTracker;
    });

    test('stays closed over a reload until it is opened again', async () => {
        settings.enhancementTracker = true;
        const reload = async () => {
            enhancementUI.cleanup();
            enhancementUI.initialize();
            const first = enhancementUI.floatingUI.style.display;
            await new Promise((resolve) => setTimeout(resolve, 0));
            return [first, enhancementUI.floatingUI.style.display];
        };

        expect(await reload()).toEqual(['none', 'flex']);
        closeButton(enhancementUI.floatingUI).click();
        expect(await reload()).toEqual(['none', 'none']);

        // A press while the record is still being read wins
        enhancementUI.cleanup();
        enhancementUI.initialize();
        enhancementUI.toggle();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(enhancementUI.floatingUI.style.display).toBe('flex');
        expect(await reload()).toEqual(['none', 'flex']);

        enhancementUI.cleanup();
        delete settings.enhancementTracker;
    });
});
