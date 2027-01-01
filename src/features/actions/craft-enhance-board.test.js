/** @vitest-environment happy-dom */

/**
 * The Craft & Enhance window, drawn.
 *
 * The ranking is mocked (`craft-enhance.test.js` and `craft-enhance-rank.test.js` own the arithmetic) and
 * the panel shell is a plain container. What this proves is the wiring: the button lands only on gear
 * skill pages, no section "could not be drawn", a row shows its best ticked level and opens to the rest, a missing
 * figure reads "—" and never 0, a doubtful one is marked on the closed row, ticks and hides are kept per character,
 * volume is requested only for rows on screen, and an Iron Cow character gets nothing.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetSpriteSheetCache } from '../../utils/overlay-format.js';

const state = vi.hoisted(() => ({
    listeners: new Map(),
    rows: [],
    rankCalls: [],
    cleared: 0,
    settings: { actions_craftEnhance: true },
    setCalls: [],
    ironCow: false,
    volume: {},
    volumeCalls: [],
    panel: null,
    destroyed: 0,
    stamp: 1,
    gear: 'a',
    rankFails: false,
    character: 'c1',
    /** Stored records by key, and keys whose read fails */
    stored: {},
    unreadable: new Set(),
    /** `itemHrid:level` of each Marketplace opening, and whether the game takes it */
    marketCalls: [],
    marketRefuses: false,
    minimized: 0,
    hidden: 0,
    classHandlers: {},
    tokenDungeons: { '/items/chimerical_token': 'Chimerical Den', '/items/pirate_token': 'Pirate Cove' },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
        onSettingChange: (key, callback) => {
            state.listeners.set(key, callback);
            return () => state.listeners.delete(key);
        },
        setSettingValue: (key, value) => {
            state.setCalls.push([key, value]);
            state.settings[key] = value;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => state.character } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) =>
            state.unreadable.has(key) ? null : { found: key in state.stored, value: state.stored[key] ?? null },
        update: async (key, mutate) => {
            const next = mutate(state.stored[key]);
            state.stored[key] = next;
            return { written: true, value: next };
        },
        set: async (key, value, store, immediate, options) => {
            state.stored[key] = options?.fold ? options.fold(state.stored[key] ?? null, value) : value;
            return true;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, classNames, callback) => {
            state.classHandlers[name] = callback;
            return () => delete state.classHandlers[name];
        },
    },
}));
vi.mock('../../utils/simple-panel.js', () => ({
    createPanel: ({ draw, header }) => {
        const panel = document.createElement('div');
        const slot = document.createElement('div');
        const body = document.createElement('div');
        panel.append(slot, body);
        let folded = false;
        const api = {
            render: () => {
                slot.replaceChildren();
                header?.(slot);
                body.replaceChildren();
                try {
                    draw(body);
                } catch (error) {
                    const failed = document.createElement('div');
                    failed.textContent = `This could not be drawn: ${error.message}`;
                    body.appendChild(failed);
                }
            },
            show: () => {
                if (!panel.isConnected) document.body.appendChild(panel);
                api.render();
            },
            destroy: () => {
                state.destroyed++;
                panel.remove();
            },
            get panel() {
                return panel;
            },
            expand: () => {
                folded = false;
            },
            minimize: () => {
                state.minimized++;
                folded = true;
            },
            hide: () => {
                state.hidden++;
                folded = false;
                panel.remove();
            },
            isOpen: () => panel.isConnected,
            isMinimized: () => panel.isConnected && folded,
        };
        state.panel = api;
        return api;
    },
}));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: vi.fn(() => true),
    navigateToItem: vi.fn(() => true),
}));
// Only the navigation is faked; the return tab is the real one
vi.mock('../../utils/marketplace-tabs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    navigateToMarketplace: Object.assign(
        (itemHrid, level) => {
            if (state.marketRefuses) return false;
            state.marketCalls.push(`${itemHrid}:${level}`);
            return true;
        },
        { canOpen: (itemHrid) => !itemHrid.endsWith('/untradable') }
    ),
}));
vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));
vi.mock('../../utils/liquidity-cap.js', () => ({
    itemDailyVolume: async (itemHrid, level) => {
        state.volumeCalls.push(`${itemHrid}:${level}`);
        return state.volume[itemHrid] ?? { itemHrid, unitsPerDay: 0, days: 0, known: false };
    },
}));
vi.mock('./production-arbitrage.js', () => ({
    STALE_PRICE_MS: 60 * 60 * 1000,
    PRODUCTION_SKILLS: [
        { skillHrid: '/skills/cheesesmithing', label: 'Cheesesmithing' },
        { skillHrid: '/skills/crafting', label: 'Crafting' },
        { skillHrid: '/skills/tailoring', label: 'Tailoring' },
        { skillHrid: '/skills/cooking', label: 'Cooking' },
    ],
}));
vi.mock('./craft-enhance.js', () => ({
    CRAFT_ENHANCE_SETTING: 'actions_craftEnhance',
    TARGET_LEVEL_SETTING: 'actions_craftEnhance_targetLevel',
    OWNED_MODE_SETTING: 'actions_craftEnhance_ownedDrops',
    clearCraftEnhanceCache: () => {
        state.cleared++;
    },
    craftEnhanceAvailable: () => !state.ironCow,
    dungeonForToken: (tokenHrid) => state.tokenDungeons[tokenHrid] ?? null,
    craftEnhanceStateKey: ({ levels } = {}) =>
        [
            (levels ?? []).join('+'),
            state.stamp,
            state.gear,
            state.settings.actions_craftEnhance_targetLevel,
            state.settings.actions_craftEnhance_ownedDrops,
        ].join('|'),
    rankCraftEnhance: async (options) => {
        state.rankCalls.push({
            targetLevel: options.targetLevel,
            levels: options.levels,
            ownedMode: options.ownedMode,
        });
        if (state.rankFails) throw new Error('prices unavailable');
        options.onProgress?.(state.rows.length, state.rows.length, state.rows);
        return state.rows;
    },
}));

const { default: board, OPEN_BUTTON_CLASS } = await import('./craft-enhance-board.js');
// Registered at import: held before any test clears the listeners
const onIronCowMode = state.listeners.get('ironCow_enabled');
const { registeredCommands } = await import('../../utils/command-registry.js');
const { navigateToAction } = await import('../../utils/item-navigation.js');

const level = (over = {}) => ({
    level: 5,
    status: 'ok',
    reasons: [],
    unpricedInputs: [],
    craftCostPerUnit: 1970,
    enhanceCost: 1500,
    saleAfterTax: 8640,
    profitPerUnit: 5170,
    unitsPerHour: 37.5,
    profitPerHour: 193875,
    craftXpPerHour: 3750,
    enhanceXpPerHour: 15000,
    ...over,
});

const unpricedLevel = (reasons, over = {}) =>
    level({
        status: 'unpriced',
        reasons,
        profitPerUnit: null,
        unitsPerHour: null,
        profitPerHour: null,
        craftXpPerHour: null,
        enhanceXpPerHour: null,
        ...over,
    });

/** A ranking row; its sweep is +0, the target and any `others`, the target carrying the row's `route` */
function row(name, { others = [], route = null, ...over } = {}) {
    const base =
        over.base ?? level({ level: 0, enhanceCost: 0, saleAfterTax: 1920, profitPerUnit: -50, profitPerHour: -5000 });
    const target = over.target ?? level();
    return {
        itemHrid: `/items/${name}`,
        itemName: name,
        actionHrid: `/actions/cheesesmithing/${name}`,
        actionName: name,
        skillHrid: '/skills/cheesesmithing',
        skillLabel: 'Cheesesmithing',
        requiredLevel: 10,
        level: 60,
        levelMet: true,
        targetLevel: 5,
        base,
        target,
        sweep: [base, { ...target, routeInfo: route, variants: undefined }, ...others].sort(
            (a, b) => a.level - b.level
        ),
        dungeonInputs: [],
        sunkInputs: [],
        notes: [],
        volume: null,
        ...over,
    };
}

const $ = (selector) => state.panel.panel.querySelector(selector);
const $$ = (selector) => [...state.panel.panel.querySelectorAll(selector)];
const rowOf = (name) => $(`[data-ce-row$="/${name}"]`);
const names = () => $$('[data-ce-row]').map((entry) => entry.getAttribute('data-ce-row').split('/').pop());
/** One figure of a closed row, as drawn */
const figure = (name, key) => rowOf(name).querySelector(`[data-ce-figure="${key}"] .mwi-ce-value`);
const openRow = (name) => rowOf(name).querySelector('[aria-expanded]').click();
const card = (name, lvl) => rowOf(name).querySelector(`[data-ce-card="${lvl}"]`).textContent;
const details = (name) => rowOf(name).querySelector('[data-ce-details]').textContent;
const shownLevel = (name) => rowOf(name).querySelector('[data-ce-shown-level]').textContent;
const press = (selector) => $(selector).click();
const pick = (selector, value) => {
    $(selector).value = value;
    $(selector).dispatchEvent(new Event('change'));
};
const text = () => state.panel.panel.textContent;
const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1);
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    resetSpriteSheetCache?.();
    document.body.innerHTML = '';
    state.rows = [
        row('sword'),
        row('robe', { target: unpricedLevel(['sale']), base: unpricedLevel(['sale'], { level: 0 }) }),
    ];
    state.rankCalls = [];
    state.cleared = 0;
    state.setCalls = [];
    // The capping cases are written against the whole traded volume, so their arithmetic reads plainly
    state.settings = { actions_craftEnhance: true, profitCalc_liquidityShare: 100 };
    state.ironCow = false;
    state.volume = {};
    state.volumeCalls = [];
    state.destroyed = 0;
    state.hidden = 0;
    state.stamp = 1;
    state.gear = 'a';
    state.rankFails = false;
    state.character = 'c1';
    state.stored = {};
    state.unreadable.clear();
    board.disable();
    // A panel remembers its selections between openings, which is right for a panel and wrong for a test
    Object.assign(board, {
        sort: 'hour',
        descending: true,
        profitableOnly: false,
        craftableOnly: false,
        skillHrid: null,
        query: '',
        error: null,
        showFilters: false,
    });
});

afterEach(() => {
    board.disable();
    vi.useRealTimers();
});

function openBoard() {
    board.initialize();
    board.open();
}

/** Open the window and let the ranking and the volumes land */
async function opened() {
    openBoard();
    await flush();
    await flush();
}

describe('marking a row by hand', () => {
    const flag = (name) => rowOf(name).querySelector('[data-ce-flag]');

    test('lights the row without opening it, stays through a reopen, and is cleared', async () => {
        await opened();
        expect($('[data-ce-marks-clear]')).toBeNull();
        flag('sword').click();
        expect(flag('sword').getAttribute('aria-pressed')).toBe('true');
        expect(rowOf('sword').querySelector('[data-ce-details]')).toBeNull();

        board.disable();
        await opened();
        expect(rowOf('sword').classList.contains('mwi-ce-lit')).toBe(true);
        expect(rowOf('robe').classList.contains('mwi-ce-lit')).toBe(false);

        // At another level the row is not the one marked
        board.disable();
        state.rows = [row('sword', { others: [level({ level: 7, profitPerHour: 900000 })] })];
        state.stored.craftEnhance_levels_c1 = { levels: [7], target: 5 };
        await opened();
        expect(shownLevel('sword')).toBe('+7');
        expect(rowOf('sword').classList.contains('mwi-ce-lit')).toBe(false);
        expect($('[data-ce-marks-clear="1"]').title).toContain('not lit here');

        board.disable();
        delete state.stored.craftEnhance_levels_c1;
        await opened();
        press('[data-ce-marks-clear="1"]');
        expect(rowOf('sword').classList.contains('mwi-ce-lit')).toBe(false);
        expect($('[data-ce-marks-clear]')).toBeNull();
    });
});

describe('the Marketplace button', () => {
    const marketButton = (name) => rowOf(name).querySelector('button[data-ce-market]');

    beforeEach(() => {
        state.marketCalls = [];
        state.marketRefuses = false;
        state.minimized = 0;
    });

    test("the closed row's level opens the shown level, without opening the row, and closes the window", async () => {
        openBoard();
        await flush();
        await flush();
        expect(marketButton('sword').textContent).toBe('+5 \u2197');
        marketButton('sword').click();
        expect(state.marketCalls).toEqual(['/items/sword:5']);
        // Not pinned: closed, not folded
        expect(state.hidden).toBe(1);
        expect(state.minimized).toBe(0);
        expect(rowOf('sword').querySelector('[data-ce-details]')).toBeNull();
    });

    test('follows the level shown when pressed, after the volumes move the row to another', async () => {
        const seven = level({ level: 7, profitPerHour: 100000, profitPerUnit: 90000, unitsPerHour: 100000 / 90000 });
        state.rows = [row('sword', { others: [seven] })];
        state.stored.craftEnhance_levels_c1 = { levels: [5, 7], target: 5 };
        openBoard();
        await flush();
        await flush();
        expect(marketButton('sword').getAttribute('data-ce-market')).toBe('5');
        // +5 barely trades, so +7 takes the row
        board.volumes.set('/items/sword:5', { known: true, unitsPerDay: 1 });
        board.volumes.set('/items/sword:7', { known: true, unitsPerDay: 500 });
        board.redraw();
        marketButton('sword').click();
        expect(state.marketCalls).toEqual(['/items/sword:7']);
    });

    test('each card of an opened row opens its own level, one press one item', async () => {
        state.rows = [row('sword', { others: [level({ level: 7 })] })];
        state.stored.craftEnhance_levels_c1 = { levels: [5, 7], target: 5 };
        openBoard();
        await flush();
        await flush();
        openRow('sword');
        for (const lvl of [0, 5, 7]) rowOf('sword').querySelector(`[data-ce-card-market="${lvl}"]`).click();
        expect(state.marketCalls).toEqual(['/items/sword:0', '/items/sword:5', '/items/sword:7']);
    });

    test('an item the Marketplace refuses gets no button, and a refused press leaves the window as it is', async () => {
        state.rows = [row('untradable'), row('sword')];
        openBoard();
        await flush();
        await flush();
        expect(marketButton('untradable')).toBeNull();
        openRow('untradable');
        expect(rowOf('untradable').querySelector('[data-ce-card-market]')).toBeNull();
        state.marketRefuses = true;
        marketButton('sword').click();
        expect(state.marketCalls).toEqual([]);
        expect(state.minimized).toBe(0);
    });
});

describe('the size of the Marketplace button', () => {
    test('the whole level cell is the target, taller on touch', async () => {
        await opened();
        const button = rowOf('sword').querySelector('[data-ce-market]');
        expect(button.classList.contains('mwi-ce-market')).toBe(true);
        const css = state.panel.panel.querySelector('style').textContent;
        expect(css).toMatch(
            /\.mwi-ce-bare\.mwi-ce-market \{ justify-self: stretch;[^}]*min-width: 44px; min-height: 36px;/
        );
        expect(css).toContain('@media (pointer: coarse) { .mwi-ce-bare.mwi-ce-market { min-height: 40px; } }');
    });
});

describe('the marketplace return tab', () => {
    const strip = () => {
        document.body.insertAdjacentHTML(
            'beforeend',
            `<div class="MuiTabs-flexContainer" role="tablist">
                <button role="tab">Market Listings</button><button role="tab">My Listings</button>
            </div>`
        );
        const el = document.querySelector('.MuiTabs-flexContainer');
        // happy-dom does no layout: say the strip is on screen
        Object.defineProperty(el, 'offsetParent', { value: document.body });
        el.getBoundingClientRect = () => ({ width: 400 });
        return el;
    };
    const back = () => document.querySelector('[data-mwi-craft-enhance-return]');
    const market = () => rowOf('sword').querySelector('button[data-ce-market]').click();
    const body = () => state.panel.panel.lastElementChild;

    beforeEach(() => {
        state.marketRefuses = false;
    });

    test('brings the window back with its sort, open row and scroll place', async () => {
        await opened();
        strip();
        rowOf('sword').firstElementChild.click();
        const open = [...board.opened];
        board.sort = 'name';
        board.descending = false;
        body().scrollTop = 120;
        market();
        await vi.waitFor(() => expect(back()).not.toBeNull());
        expect(back().textContent).toContain('Return');
        expect(back().textContent).toContain('Craft & Enhance');
        expect(state.panel.panel.isConnected).toBe(false);

        board.sort = 'cost';
        board.opened.clear();
        body().scrollTop = 0;
        back().click();
        expect(state.panel.panel.isConnected).toBe(true);
        expect(board.sort).toBe('name');
        expect([...board.opened]).toEqual(open);
        expect(body().scrollTop).toBe(120);
        expect(back()).toBeNull();
    });

    test('returns to the same row when the rows grow taller after the window is back', async () => {
        const watched = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(changed) {
                    watched.push(changed);
                }
                observe() {}
                disconnect() {}
            }
        );
        state.rows = [row('sword'), row('robe'), row('bow')];
        await opened();
        strip();
        // happy-dom does no layout: rows of one height, one under the other, moved by the body's scroll
        let height = 100;
        const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (!this.hasAttribute('data-ce-row')) return { top: 0, bottom: 400, width: 400 };
            const index = [...document.querySelectorAll('[data-ce-row]')].indexOf(this);
            const top = index * height - body().scrollTop;
            return { top, bottom: top + height, width: 400 };
        });
        body().scrollTop = 130;
        market();
        await vi.waitFor(() => expect(back()).not.toBeNull());
        body().scrollTop = 0;
        back().click();
        expect(body().scrollTop).toBe(130);
        // The saved size arrives and the narrower rows are taller: still 30px into the second row
        height = 150;
        watched.at(-1)();
        expect(body().scrollTop).toBe(180);
        // The player scrolls: it lets go
        body().dispatchEvent(new Event('touchstart', { bubbles: true }));
        body().scrollTop = 20;
        watched.at(-1)();
        expect(body().scrollTop).toBe(20);
        boxes.mockRestore();
        vi.unstubAllGlobals();
    });

    test('a pinned window folds, and the tab unfolds it', async () => {
        state.stored.craftEnhance_pinned_c1 = true;
        state.hidden = 0;
        state.minimized = 0;
        await opened();
        strip();
        market();
        expect(state.hidden).toBe(0);
        expect(state.minimized).toBe(1);
        await vi.waitFor(() => expect(back()).not.toBeNull());
        back().click();
        expect(state.panel.isMinimized()).toBe(false);
    });

    test("leaves another feature's return tab alone and goes with the feature", async () => {
        await opened();
        const el = strip();
        const other = document.createElement('button');
        other.setAttribute('data-mwi-custom-tab', 'true');
        other.setAttribute('data-mwi-tab-owner', 'alchemy-best-items');
        el.appendChild(other);
        market();
        await vi.waitFor(() => expect(back()).not.toBeNull());
        expect(other.isConnected).toBe(true);
        board.disable();
        expect(back()).toBeNull();
        expect(other.isConnected).toBe(true);
    });

    test('no tab when the game refuses the navigation', async () => {
        await opened();
        strip();
        state.marketRefuses = true;
        market();
        await flush();
        expect(back()).toBeNull();
        state.marketRefuses = false;
    });
});

describe('a press outside the window', () => {
    const fire = (target, type, x = 5, y = 5, extra = {}) =>
        target.dispatchEvent(
            new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: y, ...extra })
        );
    const press = (target) => {
        fire(target, 'pointerdown');
        fire(target, 'pointerup');
    };
    const game = () => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        return el;
    };
    const open = () => state.panel.panel.isConnected;
    const pin = () => state.panel.panel.querySelector('[data-ce-pin]');

    test('closes the window and leaves the press to the game', async () => {
        await opened();
        const outside = game();
        const clicked = vi.fn();
        outside.addEventListener('pointerup', clicked);
        press(outside);
        expect(open()).toBe(false);
        expect(clicked).toHaveBeenCalledTimes(1);
    });

    test('closes nothing for a press inside, a drag out of it, a scroll or a moved pointer', async () => {
        await opened();
        const outside = game();
        press(rowOf('sword'));
        fire(rowOf('sword'), 'pointerdown');
        fire(outside, 'pointerup');
        fire(outside, 'pointerdown');
        fire(outside, 'pointercancel');
        fire(outside, 'pointerup');
        fire(outside, 'pointerdown', 5, 5);
        fire(outside, 'pointerup', 5, 80);
        fire(outside, 'pointerdown', 5, 5, { button: 2 });
        fire(outside, 'pointerup', 5, 5, { button: 2 });
        // The press that opened the window: its pointer went down before there was a window
        fire(outside, 'pointerup');
        expect(open()).toBe(true);
    });

    test('other Toolasha popups, toasts and the open button are not outside', async () => {
        await opened();
        for (const make of [
            (el) => el.setAttribute('data-toolasha-surface', 'panel'),
            (el) => (el.id = 'toolasha-toasts'),
            (el) => (el.className = 'MuiTooltip-popper'),
            (el) => (el.className = 'mwi-craft-enhance-open'),
            (el) => (el.className = 'Modal_modalContainer__a1'),
            (el) => (el.className = 'MuiPopover-root'),
        ]) {
            const el = game();
            make(el);
            press(el);
        }
        expect(open()).toBe(true);
    });

    test('a minimized window stays', async () => {
        await opened();
        state.panel.minimize();
        press(game());
        expect(open()).toBe(true);
    });

    test('the pin keeps it open, is saved for the character, and comes off again', async () => {
        await opened();
        expect(pin().getAttribute('aria-pressed')).toBe('false');
        pin().click();
        expect(pin().getAttribute('aria-pressed')).toBe('true');
        expect(state.stored.craftEnhance_pinned_c1).toBe(true);
        press(game());
        expect(open()).toBe(true);
        pin().click();
        expect(state.stored.craftEnhance_pinned_c1).toBe(false);
        press(game());
        expect(open()).toBe(false);
    });

    test('a saved pin is read, and an unread one closes nothing', async () => {
        state.stored.craftEnhance_pinned_c1 = true;
        await opened();
        press(game());
        expect(open()).toBe(true);
        board.disable();
        state.unreadable.add('craftEnhance_pinned_c1');
        await opened();
        expect(pin().disabled).toBe(true);
        press(game());
        expect(open()).toBe(true);
        state.unreadable.clear();
    });

    test('turning the feature off stops listening', async () => {
        await opened();
        board.disable();
        press(game());
        expect(state.hidden).toBe(0);
    });
});

describe('the Enhancing page tab', () => {
    // The page as the game builds it, in another language, with another feature's tab already there
    const page = () => {
        document.body.insertAdjacentHTML(
            'beforeend',
            `<div class="MainPanel_mainPanel__a">
                <div><div role="tablist">
                    <button role="tab" class="Mui-selected"><span class="TabsComponent_badge__x">强化</span></button>
                    <button role="tab">当前行动</button>
                    <button role="tab" data-mwi-enhancing-history-tab="true">History</button>
                </div></div>
                <div class="EnhancingPanel_enhancingPanel__b"></div>
            </div>`
        );
        return document.querySelector('[role="tablist"]');
    };
    const added = () => document.querySelectorAll('[data-mwi-craft-enhance-tab]');

    test('adds one tab after the others, opens the window and survives being seen again', async () => {
        const strip = page();
        board.initialize();
        state.classHandlers['CraftEnhance-EnhancingTab']();
        expect(added()).toHaveLength(1);
        expect(strip.lastElementChild).toBe(added()[0]);
        expect(strip.children).toHaveLength(4);
        expect(added()[0].textContent).toBe('Craft & Enhance');
        expect(added()[0].classList.contains('Mui-selected')).toBe(false);
        added()[0].click();
        await flush();
        expect(state.panel.panel.isConnected).toBe(true);
    });

    test('a page that appears later gets it, and turning the feature off takes it away', () => {
        board.initialize();
        const strip = page();
        state.classHandlers['CraftEnhance-EnhancingTab']();
        expect(added()).toHaveLength(1);
        board.disable();
        expect(added()).toHaveLength(0);
        expect(strip.children).toHaveLength(3);
        expect(strip.style.flexWrap).toBe('');
        expect(state.classHandlers['CraftEnhance-EnhancingTab']).toBeUndefined();
    });

    test('no tab where there is no Enhancing panel', () => {
        document.body.insertAdjacentHTML('beforeend', '<div role="tablist"><button role="tab">Alchemy</button></div>');
        board.initialize();
        expect(added()).toHaveLength(0);
    });
});

describe('the open button', () => {
    function titleWith(text) {
        const title = document.createElement('div');
        title.className = 'GatheringProductionSkillPanel_title__x';
        title.innerHTML = `<div>${text}</div>`;
        document.body.appendChild(title);
        return title;
    }

    test('lands on gear skill pages, once, and not on cooking or gathering', () => {
        board.initialize();
        for (const name of ['Cheesesmithing', 'Crafting', 'Tailoring']) {
            const title = titleWith(name);
            board.injectOpenButton(title);
            board.injectOpenButton(title);
            expect(title.querySelectorAll(`.${OPEN_BUTTON_CLASS}`)).toHaveLength(1);
        }
        for (const name of ['Cooking', 'Foraging']) {
            const title = titleWith(name);
            board.injectOpenButton(title);
            expect(title.querySelector(`.${OPEN_BUTTON_CLASS}`)).toBeNull();
        }
    });

    test('joins the mobile controls row when there is one', () => {
        board.initialize();
        const title = titleWith('Tailoring');
        const row = document.createElement('div');
        row.id = 'mwi-action-controls';
        title.prepend(row);
        board.injectOpenButton(title);
        expect(row.querySelector(`.${OPEN_BUTTON_CLASS}`)).not.toBeNull();
    });

    test('clicking it opens the window and starts the ranking at the stored target', async () => {
        board.initialize();
        const title = titleWith('Crafting');
        board.injectOpenButton(title);
        title.querySelector(`.${OPEN_BUTTON_CLASS}`).click();
        await flush();
        expect(state.rankCalls).toEqual([{ targetLevel: 5, levels: [5], ownedMode: 'market' }]);
        expect(text()).toContain('sword');
    });

    test('disable removes the buttons and releases the panel', () => {
        board.initialize();
        const title = titleWith('Crafting');
        board.injectOpenButton(title);
        board.disable();
        expect(title.querySelector(`.${OPEN_BUTTON_CLASS}`)).toBeNull();
        expect(state.destroyed).toBe(1);
    });
});

describe('Iron Cow and the setting', () => {
    test('an Iron Cow character gets no window and no button', () => {
        state.ironCow = true;
        board.initialize();
        expect(board.initialized).toBe(false);
        expect(board.panel).toBeNull();
        board.open();
        expect(state.rankCalls).toEqual([]);
    });

    test('the setting off leaves it idle, and turning it on starts it again', () => {
        state.settings.actions_craftEnhance = false;
        board.initialize();
        expect(board.initialized).toBe(false);
        state.settings.actions_craftEnhance = true;
        board.initialize();
        expect(board.initialized).toBe(true);
    });
});

describe('the table', () => {
    test('one row per item with its figures, and no section fails', async () => {
        await opened();
        expect(text()).not.toContain('could not be drawn');
        expect(names()).toEqual(['sword', 'robe']);
        // 1970 to craft and 1500 to enhance
        expect(figure('sword', 'cost').textContent).toBe('3.5K');
        expect(figure('sword', 'sale').textContent).toBe('8.6K');
        expect(figure('sword', 'hour').textContent).toBe('193.9K');
        expect(rowOf('sword').querySelector('[data-ce-shown-level]').textContent).toBe('+5');
    });

    test('a missing figure reads "—", never 0, and the opened row says why', async () => {
        await opened();
        expect(figure('robe', 'hour').textContent).toBe('—');
        expect(figure('robe', 'hour').hasAttribute('data-ce-missing')).toBe(true);
        openRow('robe');
        expect(card('robe', 5)).toContain('no sale quote');
        expect(card('robe', 5)).toContain('Profit an hour—');
    });

    test('half a cost is no cost: a missing enhancement run leaves "—", not the craft alone', async () => {
        state.rows = [
            row('b', {
                target: unpricedLevel(['enhance'], { enhanceCost: null }),
                base: unpricedLevel(['sale'], { level: 0 }),
            }),
        ];
        await opened();
        expect(figure('b', 'cost').textContent).toBe('—');
        openRow('b');
        expect(card('b', 5)).toContain('Craft2.0K');
        expect(card('b', 5)).toContain('enhance unpriced');
    });

    test('every way a row can end draws, closed and opened', async () => {
        state.rows = [
            row('a', {
                target: unpricedLevel(['input'], {
                    unpricedInputs: [{ itemHrid: '/items/griffin_leather', reason: 'input' }],
                    craftCostPerUnit: null,
                }),
                base: unpricedLevel(['input'], { level: 0, craftCostPerUnit: null }),
            }),
            row('c', { target: unpricedLevel(['rate']), base: unpricedLevel(['rate'], { level: 0 }) }),
            row('d', { target: unpricedLevel(['tea'], { craftCostPerUnit: null }) }),
            row('e', { levelMet: false, requiredLevel: 90 }),
            row('f', { target: level({ craftXpPerHour: null, enhanceXpPerHour: null }) }),
            row('g', { sweep: undefined }),
        ];
        await opened();
        for (const name of ['a', 'c', 'd', 'e', 'f', 'g']) openRow(name);
        await flush();
        expect(text()).not.toContain('could not be drawn');
        expect(details('a')).toContain('No price for: griffin leather');
        expect(details('c')).toContain('no output rate');
        expect(details('d')).toContain('drink unpriced');
        // Said on the closed row, not only inside
        expect(rowOf('e').querySelector('[data-ce-item-note]').textContent).toContain('needs 90');
        expect(details('f')).toContain('Crafting XP an hournot known');
        expect(figure('g', 'hour').textContent).not.toBe('0');
    });

    test('an empty ranking says what qualifies', async () => {
        state.rows = [];
        await opened();
        expect(text()).toContain('takes a dungeon or labyrinth input');
    });

    test('opening a row keeps the window open; the recipe has its own button', async () => {
        await opened();
        openRow('sword');
        expect(navigateToAction).not.toHaveBeenCalled();
        press('[data-ce-open-recipe]');
        expect(navigateToAction).toHaveBeenCalledWith('/actions/cheesesmithing/sword');
        openRow('sword');
        expect(rowOf('sword').querySelector('[data-ce-details]')).toBeNull();
    });
});

describe('a doubtful figure is marked on the closed row', () => {
    const marked = (name, key) => figure(name, key).hasAttribute('data-ce-marked');

    test.each([
        ['an estimated input', { estimatedInputs: ['/items/cheese'] }],
        ['a held unit counted at 0', { sunkInputs: ['/items/griffin_leather'] }],
        ['a caveat about the cost', { caveats: { cost: true } }],
        [
            'an estimated enhancing material',
            { route: { route: 'craft', enhance: { estimatedMaterials: ['/items/gem'] } } },
        ],
    ])('%s marks the cost and the profit', async (_, over) => {
        state.rows = [row('x', over), row('plain')];
        await opened();
        expect(marked('x', 'cost')).toBe(true);
        expect(marked('x', 'hour')).toBe(true);
        expect(figure('x', 'cost').textContent).toBe('3.5K*');
        expect(marked('plain', 'cost')).toBe(false);
        expect(marked('plain', 'hour')).toBe(false);
    });

    test('a bonus drop left out marks the profit only', async () => {
        state.rows = [row('x', { caveats: { profit: true } })];
        await opened();
        expect(marked('x', 'cost')).toBe(false);
        expect(marked('x', 'hour')).toBe(true);
    });

    test('a sunk drop is named in the opened row', async () => {
        state.rows = [row('d', { sunkInputs: ['/items/griffin_leather'] })];
        await opened();
        openRow('d');
        expect(details('d')).toContain('counted at 0');
        expect(details('d')).toContain('griffin leather');
    });
});

describe('ticked levels', () => {
    const at = (lvl, hour, over = {}) => level({ level: lvl, profitPerHour: hour, ...over });
    const chips = () =>
        $$('[data-ce-level]').map((chip) => [
            Number(chip.getAttribute('data-ce-level')),
            chip.getAttribute('aria-pressed'),
        ]);

    test("open on the setting's level, offering 5, 7, 10 and 12 beside it", async () => {
        state.settings.actions_craftEnhance_targetLevel = 3;
        await opened();
        expect(chips()).toEqual([
            [3, 'true'],
            [5, 'false'],
            [7, 'false'],
            [10, 'false'],
            [12, 'false'],
        ]);
    });

    test('a level the rows were not rated at costs them again; unticking does not', async () => {
        await opened();
        press('[data-ce-level="12"]');
        await flush();
        expect(state.rankCalls.at(-1)).toEqual({ targetLevel: 5, levels: [5, 12], ownedMode: 'market' });
        press('[data-ce-level="12"]');
        await flush();
        expect(state.rankCalls).toHaveLength(2);
        expect(chips().find(([lvl]) => lvl === 12)[1]).toBe('false');
        // The setting is the token tooltip's, and what an older build reads: never written from here
        expect(state.setCalls).toEqual([]);
    });

    test('the last ticked level stays ticked', async () => {
        await opened();
        press('[data-ce-level="5"]');
        await flush();
        expect(chips()[0]).toEqual([5, 'true']);
    });

    test('a row shows the level that earns most, and opens to +0 and the others', async () => {
        state.rows = [row('sword', { others: [at(7, 500_000), at(10, 100_000)] })];
        state.stored['craftEnhance_levels_c1'] = { levels: [5, 7, 10], target: 5 };
        await opened();
        expect(shownLevel('sword')).toBe('+7');
        expect(figure('sword', 'hour').textContent).toBe('500.0K');
        openRow('sword');
        expect($$('[data-ce-card]').map((entry) => entry.getAttribute('data-ce-card'))).toEqual(['0', '5', '7', '10']);
        expect(card('sword', 7)).toContain('best ticked');
    });

    test('the best is picked after the market cap, each level held to its own volume', async () => {
        state.rows = [row('sword', { others: [at(7, 500_000)] })];
        state.stored['craftEnhance_levels_c1'] = { levels: [5, 7], target: 5 };
        openBoard();
        board.volumes.set('/items/sword:7', { unitsPerDay: 0, known: true });
        await flush();
        await flush();
        expect(shownLevel('sword')).toBe('+5');
        expect(figure('sword', 'hour').textContent).toBe('193.9K');
        // The per item column is that level's too
        board.sort = 'unit';
        state.panel.render();
        expect(figure('sword', 'unit').textContent).toBe('5.2K');
    });

    test('an unpriced ticked level is never chosen, and marks the level that was', async () => {
        state.rows = [row('sword', { others: [unpricedLevel(['sale'], { level: 7 })] })];
        state.stored['craftEnhance_levels_c1'] = { levels: [5, 7], target: 5 };
        await opened();
        expect(shownLevel('sword')).toBe('+5*');
    });

    test('a loss at a priced level is ranked as one, not as the unpriced level ticked first', async () => {
        const loss = (hour) => at(7, hour, { profitPerUnit: -10 });
        state.rows = [
            row('none', { target: unpricedLevel(['sale']), base: unpricedLevel(['sale'], { level: 0 }) }),
            row('worse', { target: unpricedLevel(['sale']), others: [loss(-9000)] }),
            row('bad', { target: unpricedLevel(['sale']), others: [loss(-6000)] }),
        ].map((entry) => ({ ...entry, base: unpricedLevel(['sale'], { level: 0 }) }));
        for (const entry of state.rows) entry.sweep[0] = entry.base;
        state.stored['craftEnhance_levels_c1'] = { levels: [5, 7], target: 5 };
        await opened();
        expect(names()).toEqual(['bad', 'worse', 'none']);
        expect(shownLevel('bad')).toBe('+7*');
        // A losing level shows no hour, so turning the sort round does not reorder the losses
        expect(figure('bad', 'hour').textContent).toBe('—');
        press('[data-ce-sort="hour"]');
        expect(names()).toEqual(['bad', 'worse', 'none']);
    });

    test('"+ level" ticks any other level up to +20, kept like the rest and unticked at its own button', async () => {
        await opened();
        const add = $('[data-ce-add-level]');
        expect([...add.options].map((option) => option.value)).toEqual(
            ['', 1, 2, 3, 4, 6, 8, 9, 11, 13, 14, 15, 16, 17, 18, 19, 20].map(String)
        );
        pick('[data-ce-add-level]', '20');
        await flush();
        expect(state.rankCalls.at(-1).levels).toEqual([5, 20]);
        expect(state.stored.craftEnhance_levels_c1).toEqual({ levels: [5, 20], target: 5 });
        expect(add.value).toBe('');
        // Picked again it stays ticked, and the list is not rebuilt under the player
        pick('[data-ce-add-level]', '20');
        await flush();
        expect(chips().at(-1)).toEqual([20, 'true']);
        expect($('[data-ce-add-level]')).toBe(add);
        press('[data-ce-level="20"]');
        await flush();
        expect(chips().map(([lvl]) => lvl)).toEqual([5, 7, 10, 12]);
        expect(state.stored.craftEnhance_levels_c1.levels).toEqual([5]);
    });

    test('ticks that could not be read are not written over, and are read on the next opening', async () => {
        const KEY = 'craftEnhance_levels_c1';
        state.stored[KEY] = { levels: [7, 12], target: 5 };
        state.unreadable.add(KEY);
        await opened();
        expect(chips().filter(([, on]) => on === 'true')).toEqual([[5, 'true']]);
        expect($('[data-ce-level="10"]').disabled).toBe(true);
        expect($('[data-ce-add-level]').disabled).toBe(true);
        expect(board.prefs.toggleLevel(10, 5)).toBe(false);
        // The hidden list was read, so hiding works meanwhile
        expect($('[data-ce-hide]').disabled).toBe(false);
        expect(state.stored[KEY].levels).toEqual([7, 12]);
        state.unreadable.clear();
        board.open();
        await flush();
        await flush();
        expect($('[data-ce-add-level]').disabled).toBe(false);
        press('[data-ce-level="10"]');
        await flush();
        expect(state.stored[KEY].levels).toEqual([7, 10, 12]);
    });

    test('are kept per character, and give way to a setting changed since', async () => {
        await opened();
        press('[data-ce-level="7"]');
        await flush();
        expect(state.stored).toEqual({ craftEnhance_levels_c1: { levels: [5, 7], target: 5 } });

        board.disable();
        state.character = 'c2';
        await opened();
        expect(chips().filter(([, on]) => on === 'true')).toEqual([[5, 'true']]);

        board.disable();
        state.character = 'c1';
        await opened();
        expect(
            chips()
                .filter(([, on]) => on === 'true')
                .map(([lvl]) => lvl)
        ).toEqual([5, 7]);
        state.settings.actions_craftEnhance_targetLevel = 10;
        state.panel.render();
        await flush();
        expect(state.rankCalls.at(-1)).toMatchObject({ targetLevel: 10, levels: [10] });
    });

    test('junk in the stored ticks falls back to the setting', async () => {
        state.stored['craftEnhance_levels_c1'] = { levels: ['7', 99, null], target: 5 };
        await opened();
        expect(state.rankCalls[0].levels).toEqual([5]);
    });
});

describe('hidden items', () => {
    const KEY = 'craftEnhance_hidden_c1';

    test('are out of the table until they are shown again, one or all', async () => {
        state.rows = [row('sword'), row('axe'), row('bow')];
        await opened();
        press('[data-ce-hide="/items/axe"]');
        press('[data-ce-hide="/items/bow"]');
        await flush();
        expect(names()).toEqual(['sword']);
        expect($('[data-ce-hidden]').textContent).toBe('2 hidden · Show');
        // Hiding is not opening
        expect($('[data-ce-details]')).toBeNull();

        press('[data-ce-hidden-toggle]');
        press('[data-ce-unhide="/items/axe"]');
        await flush();
        expect(names().sort()).toEqual(['axe', 'sword']);
        press('[data-ce-hide="/items/axe"]');
        press('[data-ce-unhide-all]');
        await flush();
        expect(names()).toHaveLength(3);
        expect($('[data-ce-hidden]')).toBeNull();
        expect(state.stored[KEY].craft).toEqual([]);
    });

    test('survive a reload, belong to one character, and keep what another tab hid', async () => {
        state.rows = [row('sword'), row('axe'), row('bow')];
        await opened();
        // Another tab hides the bow after this one has read the list
        state.stored[KEY] = { craft: ['/items/bow'], __events: { craft: { '/items/bow': { t: Date.now(), h: 1 } } } };
        press('[data-ce-hide="/items/axe"]');
        await flush();
        expect(state.stored[KEY].craft.sort()).toEqual(['/items/axe', '/items/bow']);
        expect(names()).toEqual(['sword']);

        board.disable();
        state.character = 'c2';
        await opened();
        expect(names()).toHaveLength(3);
    });

    test('a list that could not be read is never written over', async () => {
        state.stored[KEY] = { craft: ['/items/axe'] };
        state.unreadable.add(KEY);
        await opened();
        expect($('[data-ce-hide]').disabled).toBe(true);
        board.prefs.setHidden('craft', ['/items/sword'], true);
        await flush();
        expect(state.stored[KEY]).toEqual({ craft: ['/items/axe'] });
        // Read on the next opening
        state.unreadable.clear();
        board.open();
        await flush();
        expect($('[data-ce-hide]').disabled).toBe(false);
    });

    test('are not looked up on the market', async () => {
        state.stored[KEY] = { craft: ['/items/robe'] };
        await opened();
        expect(state.volumeCalls).toEqual(['/items/sword:0', '/items/sword:5']);
    });
});

describe('the filters button', () => {
    test('says how many are on while it is closed, and one owned-drops mode is one of them', async () => {
        await opened();
        const toggle = () => $('[data-ce-filters-toggle]');
        expect(toggle().textContent).toBe('Filters ▾');
        toggle().click();
        press('[data-ce-profitable]');
        press('[data-ce-owned="sunk"]');
        await flush();
        toggle().click();
        expect($('[data-ce-profitable]')).toBeNull();
        expect(toggle().textContent).toBe('Filters (2 on) ▾');
    });

    test('sorting by a figure no column shows draws it beside the name', async () => {
        state.rows = [
            row('slow', { target: level({ craftXpPerHour: 100 }) }),
            row('quick', { target: level({ craftXpPerHour: 9000 }) }),
        ];
        await opened();
        press('[data-ce-filters-toggle]');
        pick('[data-ce-sort-by]', 'craftXp');
        expect(names()).toEqual(['quick', 'slow']);
        expect(rowOf('quick').textContent).toContain('Crafting XP/h 9.0K');
        expect($('[data-ce-status]').textContent).toContain('Sorted by Crafting XP/h');
    });
});

describe('cost limits', () => {
    const costing = (name, craftCostPerUnit, enhanceCost = 0, over = {}) =>
        row(name, { target: level({ craftCostPerUnit, enhanceCost, ...over }) });
    const field = (which) => $(`[data-ce-cost-limit="${which}-cost"]`);
    const type = (which, value) => {
        field(which).focus();
        field(which).value = value;
        field(which).dispatchEvent(new Event('input'));
    };
    const hiddenLine = () => $('[data-ce-cost-hidden]')?.firstChild.textContent ?? '';
    const error = () => $('[data-ce-cost-error]').textContent;

    async function withFilters() {
        await opened();
        press('[data-ce-filters-toggle]');
    }

    beforeEach(() => {
        state.rows = [
            costing('cheap', 500_000, 100_000),
            costing('mid', 40_000_000, 20_000_000, { profitPerHour: 1000 }),
            costing('dear', 300_000_000, 200_000_000, { profitPerHour: 900 }),
            row('unknown', { target: unpricedLevel(['enhance'], { enhanceCost: null }) }),
        ];
    });

    test('hide by the Cost figure, say how many, keep an unpriced row, and clear', async () => {
        await withFilters();
        type('max', '100m');
        expect(names()).toEqual(['cheap', 'mid', 'unknown']);
        expect(hiddenLine()).toBe('1 over your max cost');
        expect($('[data-ce-filters-toggle]').textContent).toContain('Filters (1 on)');
        type('min', '1m');
        expect(names()).toEqual(['mid', 'unknown']);
        expect(hiddenLine()).toBe('1 over your max cost, 1 under your min cost');
        expect($('[data-ce-filters-toggle]').textContent).toContain('Filters (1 on)');
        press('[data-ce-cost-clear]');
        expect(names()).toHaveLength(4);
        expect($('[data-ce-cost-hidden]')).toBeNull();
        expect(field('max').value).toBe('');
        expect($('[data-ce-filters-toggle]').textContent).not.toContain('on)');
    });

    test('says so, with the way out, when every row is hidden', async () => {
        state.rows = state.rows.slice(0, 3);
        await withFilters();
        type('max', '0');
        expect(names()).toEqual([]);
        expect(hiddenLine()).toBe('3 over your max cost');
        expect($('[data-ce-table]').textContent).not.toContain('No recipes match');
        press('[data-ce-cost-clear]');
        expect(names()).toHaveLength(3);
    });

    test('keeps the field and its caret while typing and through a redraw', async () => {
        await withFilters();
        const box = field('max');
        type('max', '1.5b');
        box.setSelectionRange(2, 2);
        board.redraw();
        expect(document.activeElement).toBe(box);
        expect([box.selectionStart, box.value]).toEqual([2, '1.5b']);
        // What the panel shell keeps the field by through a full redraw
        expect(box.getAttribute('data-panel-control')).toBe('craft-enhance-max-cost');
        const after = field('max');
        type('max', '250k');
        expect(field('max')).toBe(after);
        expect(document.activeElement).toBe(after);
    });

    test('an amount that cannot be read, or a minimum above the maximum, is said and not applied', async () => {
        await withFilters();
        type('max', 'lots');
        expect(error()).toBe('Max cost: not an amount, so not applied. Try 100m, 1.5b or 250k.');
        expect(names()).toHaveLength(4);
        expect($('[data-ce-filters-toggle]').textContent).not.toContain('on)');
        type('max', '1m');
        type('min', '2m');
        expect(error()).toBe('Min cost is above max cost, so neither is applied.');
        expect(names()).toHaveLength(4);
        type('min', '');
        expect(error()).toBe('');
        expect(names()).toEqual(['cheap', 'unknown']);
    });

    describe('when the best level is outside them', () => {
        const at = (lvl, cost, profitPerHour) =>
            level({ level: lvl, craftCostPerUnit: cost, enhanceCost: 0, profitPerHour });
        const levelWhy = () => rowOf('sword').querySelector('[data-ce-shown-level]').title;

        /** One item at +5, +7 and +10, each dearer and better than the last; every level ticked */
        async function ladder(filters, { five = 1000, base } = {}) {
            state.rows = [
                row('sword', {
                    target: at(5, 50_000_000, five),
                    others: [at(7, 90_000_000, 2000), at(10, 900_000_000, 9e9)],
                    ...(base && { base }),
                }),
            ];
            state.stored.craftEnhance_levels_c1 = { levels: [5, 7, 10], target: 5 };
            state.stored.craftEnhance_filters_c1 = filters;
            await opened();
        }

        test('the best ticked level that fits is shown, and the row says what it passed over', async () => {
            await ladder({ maxCost: '100m' });
            expect(names()).toEqual(['sword']);
            expect(hiddenLine()).toBe('');
            expect(shownLevel('sword')).toBe('+7');
            expect(rowOf('sword').querySelector('[data-ce-figure="cost"]').textContent).toContain('90');
            expect(levelWhy()).toBe('+10 is better for what the market buys, but is over your max cost.');
            openRow('sword');
            expect(card('sword', 7)).toContain('+7 · best ticked inside your cost limits');
            expect(details('sword')).toContain('+10 is better for what the market buys, but is over your max cost.');
        });

        test('no limit in the way leaves the best level, with nothing said', async () => {
            await ladder({ maxCost: '1b' });
            expect(shownLevel('sword')).toBe('+10');
            expect(levelWhy()).toBe('');
        });

        test('no level that fits hides the row', async () => {
            await ladder({ maxCost: '10m' });
            expect(names()).toEqual([]);
            expect(hiddenLine()).toBe('1 over your max cost');
        });

        test('a minimum passes over a better cheap level the same way', async () => {
            await ladder({ minCost: '60m', maxCost: '100m' }, { five: 5000 });
            expect(shownLevel('sword')).toBe('+7');
            expect(levelWhy()).toBe('+10 is better for what the market buys, but is over your max cost.');
            board.disable();
            await ladder({ minCost: '100m', maxCost: '200m' });
            expect(names()).toEqual([]);
        });

        test('selling at +0 follows the limits too, and never keeps a row by itself', async () => {
            const base = (profitPerHour) => ({ ...at(0, 1_000_000, profitPerHour), profitPerUnit: 1, unitsPerHour: 1 });
            const measured = async (filters, profitPerHour) => {
                board.disable();
                state.volume['/items/sword'] = { known: true, unitsPerDay: 1e12 };
                await ladder(filters, { base: base(profitPerHour) });
                await vi.advanceTimersByTimeAsync(600);
            };
            // Better than the ticked level that fits, worse than the one that does not
            await measured({ maxCost: '100m' }, 5000);
            expect(shownLevel('sword')).toBe('+0');
            expect(levelWhy()).toBe('+10 is better for what the market buys, but is over your max cost.');
            // No ticked level fits: the row is hidden, though +0 is cheap enough
            await measured({ maxCost: '10m' }, 5000);
            expect(names()).toEqual([]);
            // +0 earns most, and is under the minimum: the best ticked level that fits
            await measured({ minCost: '60m', maxCost: '100m' }, 9e10);
            expect(shownLevel('sword')).toBe('+7');
            expect(levelWhy()).toBe('+0 is better for what the market buys, but is under your min cost.');
        });

        test('a level that fits but has no full figure does not keep the row', async () => {
            await ladder({ maxCost: '60m' }, { five: null });
            expect(names()).toEqual([]);
        });
    });

    test('are kept per character, and do not reach the token tooltip', async () => {
        await withFilters();
        type('max', '100m');
        expect(state.stored.craftEnhance_filters_c1).toEqual({ maxCost: '100m' });
        expect(board.suggestionsFor('/items/chimerical_token').recipes).toBe(0);
        state.rows = state.rows.map((entry) => ({ ...entry, dungeons: ['Chimerical Den'] }));
        board.disable();
        await opened();
        expect(names()).toEqual(['cheap', 'mid', 'unknown']);
        expect(board.suggestionsFor('/items/chimerical_token').recipes).toBe(4);
        board.disable();
        state.character = 'c2';
        await opened();
        expect(names()).toHaveLength(4);
    });

    test('are not written over while they could not be read', async () => {
        state.unreadable.add('craftEnhance_filters_c1');
        state.stored.craftEnhance_filters_c1 = { maxCost: '1m' };
        await withFilters();
        expect(field('max').disabled).toBe(true);
        type('max', '5b');
        expect(state.stored.craftEnhance_filters_c1).toEqual({ maxCost: '1m' });
        state.unreadable.clear();
        board.open();
        await flush();
        await flush();
        expect(field('max').value).toBe('1m');
        expect(names()).toEqual(['cheap', 'unknown']);
    });
});

describe('buying it at +0 instead', () => {
    const quote = (price, over = {}) => ({
        price,
        source: 'book',
        estimated: false,
        basis: 'ask',
        at: Date.now(),
        ...over,
    });
    /** The row crafts at 1970 */
    const buying = (baseQuote, over = {}) => row('hood', { baseQuote, boughtCraftCost: 1970, ...over });
    const hint = () => rowOf('hood').querySelector('[data-ce-buy-instead]');
    const button = () => rowOf('hood').querySelector('[data-ce-enhance-calc]');
    let calculator;

    async function openedHood(baseQuote, over) {
        state.rows = [buying(baseQuote, over)];
        await opened();
        openRow('hood');
    }

    beforeEach(() => {
        calculator = { isAvailable: () => true, openForItem: vi.fn(() => 'opened') };
        window.Toolasha = { UI: { xphCalculator: calculator } };
        state.volume['/items/hood'] = { known: true, unitsPerDay: 40 };
    });
    afterEach(() => {
        delete window.Toolasha;
    });

    test('a cheaper offer is said with both figures, and opens the calculator on that item alone', async () => {
        await openedHood(quote(1500));
        expect(hint().textContent).toContain(
            'Cheaper to buy than to craft: buying it at +0 costs 1.5K (the lowest sell offer), crafting it 2.0K.'
        );
        button().click();
        expect(calculator.openForItem).toHaveBeenCalledTimes(1);
        expect(rowOf('hood').querySelector('.mwi-ce-level').textContent).toContain('+5');
        expect(calculator.openForItem).toHaveBeenCalledWith('/items/hood', 5);
    });

    describe('the craft or buy column', () => {
        const mark = () => rowOf('hood').querySelector('[data-ce-buy-mark]');
        const shut = async (baseQuote, over) => {
            state.rows = [buying(baseQuote, over)];
            await opened();
            await flush();
            state.panel.render();
        };

        test('is an unsure C when held drops count as 0 and the cost of buying them is not known', async () => {
            await shut(quote(6000), { sunkInputs: ['/items/chimerical_essence'], boughtCraftCost: null });
            expect(mark().getAttribute('data-ce-buy-mark')).toBe('C?');
            expect(mark().title).toContain('the cost with every input bought is not known');
        });

        test('says B with both figures when buying is surely cheaper, in words and not by color', async () => {
            await shut(quote(1500));
            expect(mark().textContent).toBe('B');
            expect(mark().title).toBe(
                "Buying it at +0 costs 1.5K, crafting it 2.0K. The row's figures are for crafting it."
            );
            expect(mark().getAttribute('aria-label')).toBe(`Buy it: ${mark().title}`);
            expect($('.mwi-ce-head .mwi-ce-mark').textContent).toBe('C/B');
        });

        test('says a sure C when crafting is as cheap', async () => {
            await shut(quote(1970));
            expect(mark().getAttribute('data-ce-buy-mark')).toBe('C');
            expect(mark().title).toBe('Buying it at +0 costs 2.0K, crafting it 2.0K.');
        });

        test.each([
            ['missing', quote(0), 'no sell offer'],
            ['an estimate', quote(1500, { estimated: true }), 'only an estimate'],
            ['old', quote(1500, { at: 1 }), 'over an hour old'],
        ])('says an unsure C, with why, when the price is %s', async (_name, baseQuote, why) => {
            await shut(baseQuote);
            expect(mark().getAttribute('data-ce-buy-mark')).toBe('C?');
            expect(mark().title).toContain(why);
        });

        test('looks up the +0 volume of a cheaper one that cannot be sold at +0', async () => {
            const unsold = unpricedLevel(['sale'], { level: 0 });
            await shut(quote(1500), { base: unsold, sweep: [unsold, level()] });
            expect(state.volumeCalls).toContain('/items/hood:0');
        });

        test('takes a column of its own on a phone without widening the row', async () => {
            await shut(quote(1500));
            const css = state.panel.panel.querySelector('style').textContent;
            expect(css).toContain(
                '.mwi-ce-line.mwi-ce-with-mark { grid-template-columns: var(--ce-flag, 22px) minmax(0, 1fr) auto 22px 36px; }'
            );
        });
    });

    test('nothing is said when crafting is as cheap, and nothing is on the closed row', async () => {
        await openedHood(quote(1970));
        expect(hint()).toBeNull();
        openRow('hood');
        state.rows = [buying(quote(1500))];
        state.panel.render();
        expect(rowOf('hood').textContent).not.toContain('Cheaper');
    });

    test('names a buy order under a mode that buys with orders, and a custom price', async () => {
        await openedHood(quote(1500, { basis: 'bid' }));
        expect(hint().textContent).toContain('(the top buy order)');
        state.rows[0].baseQuote = quote(1500, { source: 'custom', at: 1 });
        state.panel.render();
        expect(hint().textContent).toContain('(your custom price)');
    });

    test.each([
        ['missing', quote(null, { source: null }), {}, 'no sell offer to compare with'],
        ['estimated', quote(100, { source: 'value', estimated: true }), {}, 'only an estimate'],
        ['old', quote(100, { at: 1 }), {}, 'over an hour old'],
        [
            'against an unknown cost',
            quote(100),
            { base: unpricedLevel(['input'], { level: 0, craftCostPerUnit: null }) },
            'crafting cost is not known',
        ],
        ['against an estimated cost', quote(100), { estimatedInputs: ['/items/x'] }, 'is not certain'],
        ['against a flagged cost', quote(100), { caveats: { cost: true } }, 'is not certain'],
    ])('a price that is %s is said and not read as cheaper', async (_name, baseQuote, over, said) => {
        await openedHood(baseQuote, over);
        expect(hint().textContent).toContain(said);
        expect(hint().textContent).not.toContain('Cheaper to buy');
        expect(button()).toBeNull();
    });

    test('a barely traded item is not counted as cheaper', async () => {
        state.volume['/items/hood'] = { known: true, unitsPerDay: 0.2 };
        await openedHood(quote(100));
        expect(hint().textContent).toContain('less than one a day trades');
        expect(button()).toBeNull();
    });

    test('is not called cheaper while the trade volume is being looked up, or when it cannot be measured', async () => {
        state.volume['/items/hood'] = new Promise(() => {});
        await openedHood(quote(100));
        expect(hint().textContent).toContain('Looking up how many trade a day');
        expect(button()).toBeNull();
        board.disable();
        state.volume['/items/hood'] = { known: false, unitsPerDay: 0 };
        await openedHood(quote(100));
        expect(hint().textContent).toContain('how many trade a day is not known');
        expect(hint().textContent).not.toContain('Cheaper to buy');
        expect(button()).toBeNull();
    });

    test('names a patient tick above the top buy order as that', async () => {
        await openedHood(quote(1500, { basis: 'tick' }));
        expect(hint().textContent).toContain('costs 1.5K (one tick above the top buy order)');
    });

    test('is not compared against a crafting cost built on old input prices', async () => {
        await openedHood(quote(100), { inputsAt: 1 });
        expect(hint().textContent).toContain('A price behind the crafting cost is over an hour old');
        expect(hint().textContent).not.toContain('Cheaper to buy');
        expect(button()).toBeNull();
    });

    test('sunk: below the cost counted at 0 it is cheaper; between that and every input bought, both are said', async () => {
        const sunk = { sunkInputs: ['/items/x'], boughtCraftCost: 5000 };
        await openedHood(quote(1500), sunk);
        expect(hint().textContent).toContain('Cheaper to buy than to craft');
        state.rows[0].baseQuote = quote(3000);
        state.panel.render();
        expect(hint().textContent).toContain(
            'less than the 5.0K of crafting it with every input bought, but not less than 2.0K with the drops'
        );
        expect(button()).not.toBeNull();
        state.rows[0].baseQuote = quote(6000);
        state.panel.render();
        expect(hint()).toBeNull();
    });

    test('with the calculator off or absent there is no button, and it says why', async () => {
        calculator.isAvailable = () => false;
        await openedHood(quote(100));
        expect(button()).toBeNull();
        expect(hint().textContent).toContain('Turn on "Enhancement: Enhancing Calculator" in settings');
        delete window.Toolasha;
        state.panel.render();
        expect(button()).toBeNull();
    });

    test('a calculator that cannot open it says so', async () => {
        const { showToast } = await import('../../utils/toast.js');
        calculator.openForItem = () => 'not-listed';
        await openedHood(quote(100));
        button().click();
        expect(showToast).toHaveBeenCalledWith("hood is not in the Enhancing Calculator's list", { kind: 'warn' });
    });
});

describe('a sale price a higher level undercuts', () => {
    const found = (over = {}) => ({
        price: 700e6,
        basis: 'ask',
        custom: false,
        at: Date.now(),
        higherLevel: 7,
        higherPrice: 550e6,
        higherAt: Date.now(),
        ...over,
    });
    const said = 'Counted at 550.0M before tax: a +7 is offered for that, so 700.0M is unlikely to sell.';
    const marked = (key) => figure('axe', key).textContent.endsWith('*');
    const drawn = async (over) => {
        state.rows = [row('axe', { outpriced: { 5: found(over) } })];
        await opened();
    };

    test('marks the sale and profit figures with the reason and says it on the card', async () => {
        await drawn();
        expect(figure('axe', 'sale').textContent).toBe('8.6K*');
        for (const key of ['sale', 'hour', 'unit']) {
            expect(marked(key)).toBe(true);
            expect(figure('axe', key).title).toContain(said);
        }
        expect(marked('cost')).toBe(false);
        openRow('axe');
        expect(card('axe', 5)).toContain(said);
        expect(card('axe', 0)).not.toContain('is offered for');
    });

    test('says a buy order when the sale rests on one', async () => {
        await drawn({ basis: 'bid' });
        expect(figure('axe', 'sale').title).toBe(
            'Counted at 550.0M before tax: a +7 is offered for that, so the 700.0M buy order is unlikely to last.'
        );
    });

    test('a missing profit per item stays a bare dash', async () => {
        const gone = unpricedLevel(['input'], { saleAfterTax: 8600 });
        state.rows = [row('axe', { target: gone, sweep: [gone], outpriced: { 5: found() } })];
        await opened();
        expect(figure('axe', 'unit').textContent).toBe('—');
    });

    test('a counted price is still said when the offer has grown old since, as the figure still holds it', async () => {
        await drawn({ higherAt: 1 });
        expect(figure('axe', 'sale').title).toBe(said);
    });

    test('an old offer says nothing about a custom price', async () => {
        await drawn({ higherAt: 1, custom: true });
        expect(figure('axe', 'sale').textContent).toBe('8.6K');
        openRow('axe');
        expect(card('axe', 5)).not.toContain('is offered for');
    });
});

describe('the Refined items box', () => {
    const box = () => $('[data-ce-refined]');
    const note = () => $('[data-ce-refined-hidden]')?.firstChild.textContent ?? '';

    beforeEach(() => {
        // A name with a star that is no refinement, and a refinement without one: the data decides
        state.rows = [row('plain ★'), row('star', { refined: true }), row('other', { refined: true })];
    });

    test('is on, and shows every row without counting as a filter', async () => {
        await opened();
        press('[data-ce-filters-toggle]');
        expect(box().getAttribute('aria-pressed')).toBe('true');
        expect(names()).toHaveLength(3);
        expect($('[data-ce-filters-toggle]').textContent).not.toContain('on)');
    });

    test('off hides the refinement rows, says how many, and is remembered', async () => {
        await opened();
        press('[data-ce-filters-toggle]');
        box().click();
        expect(names()).toEqual(['plain ★']);
        expect(note()).toBe('2 refined items hidden');
        expect($('[data-ce-filters-toggle]').textContent).toContain('Filters (1 on)');
        expect(state.stored.craftEnhance_filters_c1).toEqual({ refined: false });
        board.disable();
        await opened();
        expect(names()).toEqual(['plain ★']);
        press('[data-ce-refined-show]');
        expect(names()).toHaveLength(3);
        expect($('[data-ce-refined-hidden]')).toBeNull();
    });

    test('says so with a way back when it hides every row', async () => {
        state.rows = [row('star', { refined: true })];
        state.stored.craftEnhance_filters_c1 = { refined: false };
        await opened();
        expect(note()).toBe('1 refined item hidden');
        expect($('[data-ce-table]').textContent).not.toContain('No recipes match');
        press('[data-ce-refined-show]');
        expect(names()).toEqual(['star']);
    });

    test('cannot be changed while the saved filters are unread', async () => {
        state.unreadable.add('craftEnhance_filters_c1');
        await opened();
        press('[data-ce-filters-toggle]');
        expect(box().disabled).toBe(true);
        expect(names()).toHaveLength(3);
    });
});

describe('profit per item', () => {
    const run = (attempts, over = {}) => ({ enhance: { attempts, selfCopyCrafts: 0, ...over } });
    const unit = (name) => figure(name, 'unit');

    test('is a column after Profit/h, signed, and sortable both ways, with nothing repeated beside the name', async () => {
        state.rows = [
            row('lose', { target: level({ profitPerUnit: -40, profitPerHour: 900 }) }),
            row('gain', { target: level({ profitPerUnit: 5170, profitPerHour: 500 }) }),
        ];
        await opened();
        expect([...rowOf('lose').querySelectorAll('[data-ce-figure]')].map((c) => c.dataset.ceFigure)).toEqual([
            'cost',
            'sale',
            'hour',
            'unit',
            'volume',
        ]);
        expect(unit('gain').textContent).toBe('5.2K');
        expect(unit('lose').textContent).toBe('-40');
        expect(unit('lose').style.color).not.toBe(unit('gain').style.color);
        press('[data-ce-sort="unit"]');
        expect(names()).toEqual(['gain', 'lose']);
        press('[data-ce-sort="unit"]');
        expect(names()).toEqual(['lose', 'gain']);
        expect(rowOf('gain').querySelector('[data-ce-item-note]')).toBeNull();
    });

    test('missing reads "—" with the reason, and an estimated one is marked', async () => {
        state.rows = [
            row('robe', { target: unpricedLevel(['sale']), base: unpricedLevel(['sale'], { level: 0 }) }),
            row('sword', { estimatedInputs: ['/items/x'] }),
        ];
        await opened();
        expect(unit('robe').textContent).toBe('—');
        expect(unit('robe').title).toContain('no sale quote');
        expect(unit('sword').textContent).toBe('5.2K*');
    });

    test('hover says the profit per action and what was counted', async () => {
        state.rows = [
            row('sword', { craftsPerItem: 1, route: run(9) }),
            row('chain', { craftsPerItem: 2, route: run(8) }),
            row('copies', { craftsPerItem: 1, route: run(9, { selfCopyCrafts: 2.34 }) }),
        ];
        await opened();
        expect(unit('sword').title).toBe(
            'Profit per action: 517 (an item takes 1 craft, 9 enhancing attempts on average).'
        );
        expect(unit('chain').title).toBe(
            'Profit per action: 517 (an item takes 2 crafts, 8 enhancing attempts on average).'
        );
        expect(unit('copies').title).toContain('2.3 crafted protection copies');
    });

    test('says nothing per action when the count cannot be told', async () => {
        state.rows = [
            row('noattempts', { craftsPerItem: 1, route: { enhance: {} } }),
            row('chaincopies', { craftsPerItem: 2, route: run(9, { selfCopyCrafts: 1 }) }),
            row('nocrafts', { route: run(9) }),
        ];
        await opened();
        for (const name of ['noattempts', 'chaincopies', 'nocrafts']) expect(unit(name).title).toBe('');
    });

    test('at +0 an action is a craft', async () => {
        state.rows = [
            row('plain', {
                craftsPerItem: 2,
                base: level({ level: 0, enhanceCost: 0, profitPerUnit: 9000, profitPerHour: 900000 }),
            }),
        ];
        state.volume['/items/plain'] = { known: true, unitsPerDay: 1e9 };
        await opened();
        expect(shownLevel('plain')).toBe('+0');
        expect(unit('plain').title).toBe('Profit per action: 4.5K (an item takes 2 crafts).');
    });
});

describe('typing in the search box', () => {
    test('keeps the box itself through filtering, a run and volumes landing', async () => {
        openBoard();
        const search = $('[data-ce-search]');
        search.focus();
        search.value = 'swo';
        search.dispatchEvent(new Event('input'));
        await flush();
        await flush();
        // The same element, so a word an input method is still composing is not cut off
        expect($('[data-ce-search]')).toBe(search);
        expect(document.activeElement).toBe(search);
        expect(names()).toEqual(['sword']);
        expect(search.getAttribute('data-panel-control')).toBe('craft-enhance-search');
    });

    test('the keyboard stays on a row that is redrawn', async () => {
        await opened();
        rowOf('sword').querySelector('[aria-expanded]').focus();
        openRow('sword');
        expect(document.activeElement).toBe(rowOf('sword').querySelector('[aria-expanded]'));
    });
});

describe('the keyboard on a Marketplace button', () => {
    test.each([
        ['the closed row', () => rowOf('sword').querySelector('[data-ce-market]')],
        ['a level card', () => rowOf('sword').querySelector('[data-ce-card-market="5"]')],
    ])('stays on %s when a volume lands', async (_name, button) => {
        let land;
        state.volume['/items/sword'] = new Promise((resolve) => {
            land = resolve;
        });
        await opened();
        openRow('sword');
        const before = button();
        before.focus();
        land({ known: true, unitsPerDay: 40 });
        await vi.advanceTimersByTimeAsync(350);
        expect(button()).not.toBe(before);
        expect(document.activeElement).toBe(button());
    });
});

describe('a failed ranking', () => {
    test('is costed again when an input or price changes, never in a loop on the same inputs', async () => {
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
        state.rankFails = true;
        openBoard();
        await flush();
        expect(text()).toContain('could not be computed');
        expect(state.rankCalls).toHaveLength(1);

        // Same inputs, drawn again and again: still one run
        state.panel.render();
        state.panel.render();
        await flush();
        expect(state.rankCalls).toHaveLength(1);

        // A price moved and it fails again: one more run, then quiet
        state.stamp = 2;
        state.panel.render();
        await flush();
        state.panel.render();
        await flush();
        expect(state.rankCalls).toHaveLength(2);
        expect(text()).toContain('could not be computed');

        // The next change finds the prices: the table is back without the Recompute button
        state.rankFails = false;
        state.settings.actions_craftEnhance_targetLevel = 7;
        state.panel.render();
        await flush();
        expect(state.rankCalls).toHaveLength(3);
        expect(text()).not.toContain('could not be computed');
        errorLog.mockRestore();
    });
});

describe('the header', () => {
    test('is the only place the columns are named, on a line of its own that stays in view and sorts', async () => {
        await opened();
        const head = $('.mwi-ce-head');
        const labels = [...head.querySelectorAll('.mwi-ce-figure')].map((label) => label.textContent);
        expect(labels).toEqual(['Cost', 'Sells for', 'Profit/h ▼', 'Profit/item', 'Sells/day']);
        const cells = [...rowOf('sword').querySelectorAll('.mwi-ce-figure')];
        expect(cells).toHaveLength(labels.length);
        for (const cell of cells) expect(cell.textContent).toBe(cell.querySelector('.mwi-ce-value').textContent);
        const css = $('style').textContent;
        expect(css).toMatch(/\.mwi-ce-head \{ position: sticky/);
        // The plain label is no higher than the buttons beside it
        expect(css).toMatch(/\.mwi-ce-head > \.mwi-ce-figures \{[^}]*align-items: center/);
        // From where it is, a press turns the order round
        press('[data-ce-sort="hour"]');
        expect($('[data-ce-sort="hour"]').textContent).toBe('Profit/h ▲');
    });
});

describe('the controls', () => {
    beforeEach(() => {
        board.showFilters = true;
    });

    test('Sunk stores the mode and costs again', async () => {
        openBoard();
        await flush();
        state.panel.panel.querySelector('[data-ce-owned="sunk"]').click();
        await flush();
        expect(state.setCalls).toContainEqual(['actions_craftEnhance_ownedDrops', 'sunk']);
        expect(state.rankCalls.at(-1).ownedMode).toBe('sunk');
        expect(text()).toContain('counted at 0');
    });

    test('a target changed in the settings panel is picked up on the next draw', async () => {
        openBoard();
        await flush();
        state.settings.actions_craftEnhance_targetLevel = 3;
        state.panel.render();
        await flush();
        expect(state.rankCalls.at(-1).targetLevel).toBe(3);
    });

    test('three owned-drops modes, each stored and each costed again', async () => {
        openBoard();
        await flush();
        const buttons = [...state.panel.panel.querySelectorAll('[data-ce-owned]')].map((b) =>
            b.getAttribute('data-ce-owned')
        );
        expect(buttons).toEqual(['market', 'buy', 'sunk']);
        state.panel.panel.querySelector('[data-ce-owned="buy"]').click();
        await flush();
        expect(state.setCalls).toContainEqual(['actions_craftEnhance_ownedDrops', 'buy']);
        expect(state.rankCalls.at(-1).ownedMode).toBe('buy');
        expect(text()).toContain('buy price');
    });

    test('rows built on older market data are costed again on the next draw', async () => {
        openBoard();
        await flush();
        const before = state.rankCalls.length;
        state.stamp = 2;
        state.panel.render();
        await flush();
        expect(state.rankCalls.length).toBe(before + 1);
        // and not again while the stamp stands
        state.panel.render();
        await flush();
        expect(state.rankCalls.length).toBe(before + 1);
    });

    test('Profitable only hides the unpriced row', async () => {
        openBoard();
        await flush();
        state.panel.panel.querySelector('[data-ce-profitable]').click();
        await flush();
        const rows = [...state.panel.panel.querySelectorAll('[data-ce-row]')];
        expect(rows.map((r) => r.getAttribute('data-ce-row'))).toEqual(['/actions/cheesesmithing/sword']);
    });

    test('clicking a header sorts, and again reverses', async () => {
        state.rows = [
            row('low', { target: level({ profitPerHour: 10 }) }),
            row('high', { target: level({ profitPerHour: 90 }) }),
        ];
        openBoard();
        await flush();
        const order = () =>
            [...state.panel.panel.querySelectorAll('[data-ce-row]')].map((r) =>
                r.getAttribute('data-ce-row').split('/').pop()
            );
        expect(order()).toEqual(['high', 'low']);
        state.panel.panel.querySelector('[data-ce-sort="hour"]').click();
        await flush();
        expect(order()).toEqual(['low', 'high']);
    });

    test('the Cost header sorts, and a row with half a cost stays last in both directions', async () => {
        const cost = (craftCostPerUnit, enhanceCost = 0) => ({ target: level({ craftCostPerUnit, enhanceCost }) });
        state.rows = [
            row('mid', cost(500)),
            row('none', cost(null, 90_000)),
            row('dear', cost(10, 9000)),
            row('unpriced', { target: unpricedLevel(['sale'], { craftCostPerUnit: 100 }) }),
            row('cheap', cost(20)),
        ];
        await opened();
        press('[data-ce-sort="cost"]');
        expect(names()).toEqual(['dear', 'mid', 'cheap', 'none', 'unpriced']);
        expect($('[data-ce-sort="cost"]').textContent).toContain('▼');
        press('[data-ce-sort="cost"]');
        expect(names()).toEqual(['cheap', 'mid', 'dear', 'none', 'unpriced']);
        expect($('[data-ce-sort="cost"]').textContent).toContain('▲');
    });

    test('Recompute clears the cache and costs again', async () => {
        openBoard();
        await flush();
        const before = state.rankCalls.length;
        state.panel.panel.querySelector('[data-ce-recompute]').click();
        await flush();
        expect(state.cleared).toBeGreaterThan(0);
        expect(state.rankCalls.length).toBe(before + 1);
    });
});

describe('volume', () => {
    test('is asked for the rows on screen at the ticked level and a priced +0, once each, and unknown reads "?"', async () => {
        state.volume = { '/items/sword': { unitsPerDay: 42, known: true } };
        openBoard();
        await flush();
        await flush();
        expect(state.volumeCalls.sort()).toEqual(['/items/robe:5', '/items/sword:0', '/items/sword:5']);
        const sword = state.panel.panel.querySelector('[data-ce-row$="/sword"] [data-ce-volume]');
        const robe = state.panel.panel.querySelector('[data-ce-row$="/robe"] [data-ce-volume]');
        expect(sword.getAttribute('data-ce-volume')).toBe('known');
        expect(sword.textContent).toBe('42');
        // Not measurable is "?", apart from a measured 0
        expect(robe.getAttribute('data-ce-volume')).toBe('unknown');
        expect(robe.textContent).toBe('?');
    });

    test('a measured zero reads 0, not "?"', async () => {
        state.volume = { '/items/sword': { unitsPerDay: 0, known: true } };
        openBoard();
        await flush();
        await flush();
        const sword = state.panel.panel.querySelector('[data-ce-row$="/sword"] [data-ce-volume]');
        expect(sword.textContent).toBe('0');
        expect(sword.getAttribute('data-ce-volume')).toBe('known');
    });

    test('rows hidden by a filter are not looked up', async () => {
        board.query = 'sword';
        openBoard();
        await flush();
        await flush();
        expect(state.volumeCalls).toEqual(['/items/sword:0', '/items/sword:5']);
    });

    test('is not asked again on a redraw', async () => {
        openBoard();
        await flush();
        await flush();
        const asked = state.volumeCalls.length;
        state.panel.render();
        await flush();
        expect(state.volumeCalls.length).toBe(asked);
    });
});

describe('rows past the ones whose volume is looked up', () => {
    test('read "?" and say the figure is not held to the market, until they are opened', async () => {
        state.rows = Array.from({ length: 42 }, (_, i) =>
            row(`gear_${i}`, { target: level({ profitPerHour: 1e6 - i }) })
        );
        await opened();
        const volume = (i) => figure(`gear_${i}`, 'volume');
        expect(state.volumeCalls).toHaveLength(80);
        expect(volume(39).getAttribute('data-ce-volume')).toBe('unknown');
        expect(volume(40).getAttribute('data-ce-volume')).toBe('not-asked');
        expect(volume(40).textContent).toBe('?');
        expect(figure('gear_40', 'hour').title).toContain('not chosen by what the market buys');
        state.volume = { '/items/gear_40': { unitsPerDay: 24, known: true } };
        openRow('gear_40');
        await flush();
        // Landed volumes are drawn together, a quarter of a second after the last time
        await vi.advanceTimersByTimeAsync(300);
        expect(state.volumeCalls.slice(80).sort()).toEqual(['/items/gear_40:0', '/items/gear_40:5']);
        expect(figure('gear_40', 'hour').textContent).toBe('1.0M*');
        expect(details('gear_40')).toContain('The market buys about 24 a day from you');
    });
});

describe('volumes landing one by one', () => {
    test('are drawn together, not once each', async () => {
        state.rows = Array.from({ length: 30 }, (_, i) => row(`gear_${i}`));
        await opened();
        const drawn = vi.spyOn(board, 'redraw');
        try {
            for (let i = 0; i < 60; i++) {
                await board.requestVolume(`/items/late_${i}`, 5);
                await vi.advanceTimersByTimeAsync(1);
            }
            await vi.advanceTimersByTimeAsync(300);
            expect(drawn.mock.calls.length).toBeGreaterThan(0);
            expect(drawn.mock.calls.length).toBeLessThan(10);
            // One still waiting when the window goes is dropped with it
            drawn.mockClear();
            board.scheduleRedraw();
            board.disable();
            await vi.advanceTimersByTimeAsync(300);
            expect(drawn).not.toHaveBeenCalled();
        } finally {
            drawn.mockRestore();
        }
    });
});

describe('volume lookups that outlive their run', () => {
    test('a stale lookup cannot clear the marker of a newer one for the same key', async () => {
        board.initialize();
        const first = {};
        const second = {};
        board.volumePending.set('/items/x:5', second);
        // The first lookup finished late: it does not own the marker, so it leaves it and stores nothing
        board.volumes.clear();
        await board.loadVolume('/items/x:5', '/items/x', 5, first, board.generation);
        expect(board.volumePending.get('/items/x:5')).toBe(second);
        expect(board.volumes.has('/items/x:5')).toBe(false);
    });
});

describe('rows held while the character changes', () => {
    test('changed gear, drinks, levels or pricing (anything in the state key) costs the rows again on the next draw', async () => {
        openBoard();
        await flush();
        const before = state.rankCalls.length;
        state.gear = 'b';
        state.panel.render();
        await flush();
        expect(state.rankCalls.length).toBe(before + 1);
    });
});

describe('the opened row says how +N is reached', () => {
    const route = (over = {}) => ({
        route: 'refine-base',
        offered: true,
        baseHrid: '/items/sinister_ring',
        directCost: 5000,
        baseCost: 3000,
        saved: 2000,
        ...over,
    });
    const said = async (over, target = level()) => {
        state.rows = [row('ring', { route: over, target })];
        await opened();
        openRow('ring');
        expect(text()).not.toContain('could not be drawn');
        return card('ring', 5);
    };

    test('the base route names both runs and the saving', async () => {
        const words = await said(route(), level({ enhanceCost: 3000 }));
        expect(words).toContain('3.0K via base');
        expect(words).toContain('Enhance the star item itself to +5: 5.0K');
        expect(words).toContain('Enhance sinister ring to +5, then refine it');
        expect(words).toContain('saves 2.0K');
    });

    test('with only the base route priced, no saving is claimed', async () => {
        const words = await said(route({ directCost: null, saved: 0 }));
        expect(words).toContain('Enhance the star item itself to +5: could not be priced');
        expect(words).toContain('Only the base route could be priced.');
        expect(words).not.toContain('saves');
    });

    test('a held base says its level, what share of the hour it serves and what it saves', async () => {
        const heldBase = { level: 3, count: 2, unitValue: 960, via: 'sale', total: 140, saved: 220, coverage: 0.25 };
        const words = await said(route({ route: 'held-base', heldBase }));
        expect(words).toContain('via held +3 base');
        expect(words).toContain('Starts from your held +3 sinister ring (you hold 2)');
        expect(words).toContain('counted at 960 (what it would sell for)');
        expect(words).toContain("It serves 25% of an hour's crafts");
        expect(words).toContain('220 cheaper per item');
    });

    test('a held base valued through tokens says so, not "sell for"', async () => {
        const heldBase = { level: 0, count: 1, unitValue: 480, via: 'token', total: 10, saved: 5, coverage: 1 };
        const words = await said(route({ route: 'held-base', heldBase }));
        expect(words).toContain('its value through the tokens it costs');
        expect(words).not.toContain('what it would sell for');
    });

    test('a held base chosen with nothing to compare against claims no saving', async () => {
        const heldBase = { level: 0, count: 1, unitValue: 0, via: null, total: 10, saved: null };
        const words = await said(route({ route: 'held-base', heldBase }));
        expect(words).toContain('counted at 0 (sunk)');
        expect(words).toContain("It covers a full hour's crafts.");
        expect(words).toContain('nothing was compared');
        expect(words).not.toContain('cheaper per item');
    });

    test('the direct route explains the comparison, and a base that could not be priced says so', async () => {
        const words = await said(route({ route: 'craft', directCost: 2000, baseCost: null, saved: 0 }));
        expect(words).not.toContain('via base');
        expect(words).toContain('could not be priced');
        board.disable();
        expect(await said(route({ route: 'craft', directCost: 2000, baseCost: 3000, saved: 1000 }))).toContain(
            'Enhancing the star item itself is cheaper'
        );
    });

    test('crafted protection copies are counted, of the item or of the base', async () => {
        const enhance = { selfCopyCrafts: 2.5, extraCraftSeconds: 90 };
        const own = await said({ route: 'craft', offered: false, enhance });
        expect(own).toContain('2.5 copies of ring crafted at craft cost');
        expect(own).toContain('90 s more per item');
        board.disable();
        expect(await said(route({ enhance }))).toContain('2.5 copies of sinister ring');
        board.disable();
        expect(await said({ route: 'craft', offered: false, enhance: { selfCopyCrafts: 0 } })).not.toContain(
            'copies of'
        );
    });

    test('the protection to set is named, and when it was taken for the hour, that it was', async () => {
        const enhance = { protectFrom: 7, protectionItemHrid: '/items/mirror_of_protection' };
        expect(await said({ route: 'craft', enhance })).toContain('Protects from +7 with mirror of protection.');
        board.disable();
        expect(await said({ route: 'craft', enhance: { ...enhance, forTheHour: true } })).toContain('not the cheapest');
        board.disable();
        expect(await said({ route: 'craft', enhance: { protectFrom: 0 } })).toContain('Uses no protection.');
    });
});

describe('profit per hour held to what the market trades', () => {
    test('Profit/h is an hour of work, and the card says what the market buys a day', async () => {
        // 24 a day are yours to sell; 37.5 an hour could be made at 5170 each
        state.volume = { '/items/sword': { unitsPerDay: 24, known: true } };
        await opened();
        expect(figure('sword', 'hour').textContent).toBe('193.9K*');
        expect($('[data-ce-sort="hour"]').title).toContain('an hour of crafting and enhancing');
        openRow('sword');
        expect(card('sword', 5)).toContain('Profit an hour193.9K');
        expect(card('sword', 5)).toContain('The market buys about 24 a day from you: about 124.1K a day.');
    });

    test('under one a day is said as one every few days, and an unmeasured volume as a limit not known', async () => {
        state.volume = {
            '/items/sword': { unitsPerDay: 0.25, known: true },
            '/items/axe': { unitsPerDay: 0, known: false },
        };
        state.rows = [row('sword'), row('axe')];
        await opened();
        openRow('sword');
        openRow('axe');
        expect(card('sword', 5)).toContain('The market buys about 1 every 4 days from you: about 1.3K a day.');
        expect(card('axe', 5)).toContain('The market limit is not known');
        expect(figure('axe', 'hour').title).toContain('The market limit is not known.');
    });

    test('a level shown for what the market buys, not the quickest hour, says so on its figure', async () => {
        const five = level({ profitPerUnit: 9000, profitPerHour: 9000 });
        const base = level({ level: 0, profitPerUnit: 10, profitPerHour: 1e6 });
        state.rows = [row('sword', { base, target: five })];
        state.volume = { '/items/sword': { unitsPerDay: 24, known: true } };
        await opened();
        expect(shownLevel('sword')).toBe('+5');
        expect(figure('sword', 'hour').title).toContain('Best for what the market buys.');
    });

    test('an hour the market cannot take in a day is muted and starred, and says how few sell', async () => {
        // 37.5 an hour are made: 37 a day is less than that hour, 38 is not
        state.volume = {
            '/items/sword': { unitsPerDay: 37, known: true },
            '/items/axe': { unitsPerDay: 38, known: true },
            '/items/bow': { unitsPerDay: 0, known: false },
        };
        state.rows = [row('sword'), row('axe'), row('bow')];
        await opened();
        await flush();
        state.panel.render();
        const hour = (name) => figure(name, 'hour');
        expect(hour('sword').textContent).toBe('193.9K*');
        expect(hour('sword').style.color).not.toBe(hour('axe').style.color);
        expect(hour('sword').title).toContain(
            'An hour of work. The market buys about 37 a day from you: about 191.3K a day.'
        );
        for (const name of ['axe', 'bow']) {
            expect(hour(name).textContent).toBe('193.9K');
            expect(hour(name).title).not.toContain('An hour of work.');
        }
    });

    test('none sold at any level: starred, and no level is called best for what the market buys', async () => {
        const five = level({ profitPerUnit: 9000, profitPerHour: 9000 });
        const base = level({ level: 0, profitPerUnit: 10, profitPerHour: 1e6 });
        state.rows = [row('sword', { base, target: five })];
        state.volume = { '/items/sword': { unitsPerDay: 0, known: true } };
        await opened();
        await flush();
        state.panel.render();
        expect(shownLevel('sword')).toBe('+5');
        expect(figure('sword', 'hour').textContent).toBe('9.0K*');
        expect(figure('sword', 'hour').title).toContain('No +5 has traded, so the market buys none from you.');
        expect(figure('sword', 'hour').title).not.toContain('Best for what the market buys.');
    });

    test('every figure of the row and its card describes the one run that wins after the cap (#1053)', async () => {
        // Uncapped winner: via the base at 100. Capped: the item itself with crafted copies at 50.
        const variant = (route, enhanceCost, craftCost, perUnit, perHour, unitsPerHour, copies, winner) => ({
            ...level({
                craftCostPerUnit: craftCost,
                enhanceCost,
                profitPerUnit: perUnit,
                profitPerHour: perHour,
                unitsPerHour,
            }),
            winner,
            routeInfo: {
                route,
                offered: true,
                baseHrid: '/items/base',
                directCost: 50,
                baseCost: 100,
                saved: 0,
                enhance: { selfCopyCrafts: copies, extraCraftSeconds: 200 },
            },
        });
        const viaBase = variant('refine-base', 100, 1970, 240, 20000, 180, 0, true);
        const direct = variant('craft', 50, 2010, 290, 7000, 30, 1, false);
        state.rows = [
            row('sword', {
                target: viaBase,
                sweep: [
                    level({ level: 0, profitPerUnit: -1, profitPerHour: -1 }),
                    { ...viaBase, variants: [viaBase, direct] },
                ],
            }),
        ];
        state.volume = { '/items/sword': { unitsPerDay: 24, known: true } };
        await opened();
        openRow('sword');
        expect(figure('sword', 'cost').textContent).toBe('2.1K');
        expect(figure('sword', 'hour').textContent).toBe('7.0K*');
        expect(card('sword', 5)).toContain('Enhancing50');
        expect(card('sword', 5)).toContain('crafted at craft cost');
        expect(card('sword', 5)).toContain('Shown for the route that earns most once the market volume is counted.');
        // Unmeasured volume: the uncapped winner, via the base at 100, unmarked
        board.volumes.set('/items/sword:5', { known: false, unitsPerDay: 0 });
        state.panel.render();
        expect(figure('sword', 'hour').textContent).toBe('20.0K');
        expect(card('sword', 5)).toContain('100 via base');
    });

    test('no volume changes the hour shown, and a loss shows none', async () => {
        state.rows = [
            row('zero'),
            row('unknown'),
            row('ample'),
            row('loss', { target: level({ profitPerUnit: -100, profitPerHour: -3750 }) }),
        ];
        state.volume = {
            '/items/zero': { unitsPerDay: 0, known: true },
            '/items/ample': { unitsPerDay: 10_000, known: true },
            '/items/loss': { unitsPerDay: 0, known: true },
        };
        openBoard();
        await flush();
        const pending = figure('zero', 'volume').getAttribute('data-ce-volume');
        await flush();
        expect(['pending', 'known']).toContain(pending);
        expect(figure('zero', 'hour').textContent).toBe('193.9K*');
        expect(figure('unknown', 'hour').textContent).toBe('193.9K');
        expect(figure('ample', 'hour').textContent).toBe('193.9K');
        expect(figure('loss', 'hour').textContent).toBe('—');
        expect(figure('loss', 'hour').title).toContain('Loses on every item');
        openRow('loss');
        expect(details('loss')).toContain('A losing level has no hourly figure');
    });

    test('rows are placed by the figure they show once volumes arrive, so the arrow points at a sorted column', async () => {
        state.rows = [row('sword'), row('axe', { target: level({ profitPerUnit: 100, profitPerHour: 3750 }) })];
        // The market takes none of the sword, but the order is by the hour of work
        state.volume = {
            '/items/sword': { unitsPerDay: 0, known: true },
            '/items/axe': { unitsPerDay: 1e9, known: true },
        };
        await opened();
        expect($('[data-ce-sort="hour"]').textContent).toBe('Profit/h ▼');
        expect(names()).toEqual(['sword', 'axe']);
        expect(figure('sword', 'hour').textContent).toBe('193.9K*');
        // Not said to be sorted by another figure any more
        openRow('sword');
        expect(details('sword')).not.toContain('Sorting uses');
        press('[data-ce-filters-toggle]');
        // Profitable only goes by profit per item, which both have
        press('[data-ce-profitable]');
        expect(names()).toEqual(['sword', 'axe']);
        press('[data-ce-sort="hour"]');
        expect(names()).toEqual(['axe', 'sword']);
    });

    test('sorted by profit at +0, the note is the hour of work, with no word on sales', async () => {
        const base = (profitPerUnit) => level({ level: 0, profitPerUnit, profitPerHour: profitPerUnit * 1000 });
        state.rows = [row('sword', { base: base(9000) }), row('axe', { base: base(50) })];
        state.volume = { '/items/sword': { unitsPerDay: 24, known: true } };
        board.sort = 'base';
        await opened();
        const note = (name) => rowOf(name).querySelector('[data-ce-item-note]').textContent;
        expect(names()).toEqual(['sword', 'axe']);
        expect(note('sword')).toBe(' Profit/h at +0 9.0M');
        expect(note('axe')).toBe(' Profit/h at +0 50.0K');
    });

    test('rows nothing sells of keep their place by the hour, each level looked up once', async () => {
        state.rows = Array.from({ length: 60 }, (_, i) =>
            row(`gear_${i}`, { target: level({ profitPerHour: 1e6 - i }) })
        );
        // None of the first 40 sells
        for (let i = 0; i < 40; i++) state.volume[`/items/gear_${i}`] = { unitsPerDay: 0, known: true };
        await opened();
        await vi.advanceTimersByTimeAsync(700);
        expect(names()[0]).toBe('gear_0');
        expect(new Set(state.volumeCalls).size).toBe(state.volumeCalls.length);
    });

    test('+0 takes the row when its own capped figure earns more, and never before its volume is known', async () => {
        const base = level({ level: 0, enhanceCost: 0, profitPerUnit: 9000, profitPerHour: 9e9 });
        state.rows = [row('sword', { base }), row('axe', { target: level({ profitPerHour: 200_000 }) })];
        openBoard();
        // Ranked, drawn, volumes still out
        board.volumePending.set('/items/sword:0', {});
        await flush();
        await flush();
        expect(shownLevel('sword')).toBe('+5');
        // Looked up, and not measurable
        board.volumes.set('/items/sword:0', { unitsPerDay: 0, known: false });
        state.panel.render();
        expect(shownLevel('sword')).toBe('+5');
        board.volumes.set('/items/sword:0', { unitsPerDay: 24, known: true });
        state.panel.render();
        expect(shownLevel('sword')).toBe('+5');
        board.volumes.set('/items/sword:0', { unitsPerDay: 24 * 30, known: true });
        state.panel.render();
        expect(shownLevel('sword')).toBe('+0');
        expect(figure('sword', 'hour').textContent).toBe('9.0B');
        // Placed by what it shows, not by the 193.9K of +5
        expect(names()).toEqual(['sword', 'axe']);
        expect(figure('sword', 'volume').textContent).toBe('720');
        openRow('sword');
        expect(card('sword', 0)).toContain('+0 · best, not enhanced');
        expect(card('sword', 0)).not.toContain('Sorting uses the uncapped figure');
        expect(details('sword')).not.toContain('No ticked level has a full figure');
        board.sort = 'unit';
        state.panel.render();
        expect(figure('sword', 'unit').textContent).toBe('9.0K');
    });

    test('Profitable only goes by the profit an item of the +0 a row shows, whatever sells', async () => {
        const loses = { target: level({ profitPerUnit: -10, profitPerHour: -375 }) };
        const base = () => level({ level: 0, profitPerUnit: 400, profitPerHour: 15000 });
        state.rows = [row('gains', { ...loses, base: base() }), row('unsold', { ...loses, base: base() })];
        state.volume = {
            '/items/gains': { unitsPerDay: 24, known: true },
            '/items/unsold': { unitsPerDay: 0, known: true },
        };
        await opened();
        expect(shownLevel('gains')).toBe('+0');
        expect(figure('gains', 'hour').textContent).toBe('15.0K*');
        press('[data-ce-filters-toggle]');
        press('[data-ce-profitable]');
        expect(names()).toEqual(['gains', 'unsold']);
    });

    test('+0 stands in for ticked levels with no figure only at a measured volume, placed and filtered by it', async () => {
        const base = level({ level: 0, profitPerUnit: 9e6, profitPerHour: 9e9 });
        state.rows = [row('sword', { base, target: unpricedLevel(['sale']) }), row('axe')];
        await opened();
        // Looked up and not measurable: no billions an hour
        expect(shownLevel('sword')).toBe('+5');
        expect(figure('sword', 'hour').textContent).toBe('—');
        expect(figure('sword', 'hour').title).toContain('open the row');
        expect(names()).toEqual(['axe', 'sword']);
        press('[data-ce-filters-toggle]');
        press('[data-ce-profitable]');
        expect(names()).toEqual(['axe']);
        board.volumes.set('/items/sword:0', { unitsPerDay: 24, known: true });
        state.panel.render();
        expect(shownLevel('sword')).toBe('+0*');
        expect(figure('sword', 'hour').textContent).toBe('9.0B*');
        expect(names()).toEqual(['sword', 'axe']);
        openRow('sword');
        expect(details('sword')).toContain('No ticked level has a full figure');
    });
});

describe("the player's share of the traded volume", () => {
    test('is a quarter by default, said in the row, and a change redraws from the volumes already held', async () => {
        delete state.settings.profitCalc_liquidityShare;
        state.volume = { '/items/sword': { unitsPerDay: 96, known: true } };
        await opened();
        openRow('sword');
        await flush();
        // A quarter of 96 a day is 1 an hour, at 5170 each
        expect(figure('sword', 'hour').textContent).toBe('193.9K*');
        expect(details('sword')).toContain('The market buys about 24 a day from you: about 124.1K a day.');
        expect(details('sword')).toContain('your 25% share of what trades');
        const looked = state.volumeCalls.length;

        state.settings.profitCalc_liquidityShare = 50;
        state.listeners.get('profitCalc_liquidityShare')();
        await flush();
        expect(details('sword')).toContain('The market buys about 48 a day from you: about 248.2K a day.');
        expect(details('sword')).toContain('your 50% share of what trades');
        expect(state.volumeCalls).toHaveLength(looked);

        board.disable();
        expect(state.listeners.has('profitCalc_liquidityShare')).toBe(false);
    });
});

describe('by dungeon', () => {
    // sword: Chimerical Den, a loss at +0; shield: both dungeons, a profit at both levels; robe: Pirate Cove only
    const dungeonRows = () => [
        row('sword', { dungeons: ['Chimerical Den'] }),
        row('shield', {
            dungeons: ['Chimerical Den', 'Pirate Cove'],
            base: level({ level: 0, profitPerUnit: 900, profitPerHour: 9000 }),
            target: level({ profitPerUnit: 9000, profitPerHour: 90000 }),
        }),
        row('robe', { dungeons: ['Pirate Cove'], target: level({ profitPerUnit: 99999 }) }),
        row('cape', { dungeons: ['Chimerical Den'], target: unpricedLevel(['sale']) }),
    ];

    test('the window filters to one dungeon, and lists only the dungeons its rows name', async () => {
        state.rows = dungeonRows();
        board.showFilters = true;
        await opened();
        const select = state.panel.panel.querySelector('[data-ce-dungeon]');
        expect([...select.options].map((o) => o.value)).toEqual(['', 'Chimerical Den', 'Pirate Cove']);
        select.value = 'Pirate Cove';
        select.dispatchEvent(new Event('change'));
        expect(text()).toContain('robe');
        expect(text()).toContain('shield');
        expect(text()).not.toContain('sword');
        expect(text()).not.toContain('could not be drawn');
    });

    test('the palette offers the window while it is on, and not after', () => {
        board.initialize();
        expect(registeredCommands().map((c) => c.name)).toContain('Craft & Enhance');
        board.disable();
        expect(registeredCommands().map((c) => c.name)).not.toContain('Craft & Enhance');
    });

    test('suggestions: off, unknown token, then computing until the rows land', async () => {
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('off');
        state.rows = dungeonRows();
        board.initialize();
        expect(board.suggestionsFor('/items/labyrinth_token').status).toBe('unknown');
        expect(board.suggestionsFor('/items/chimerical_token')).toMatchObject({
            status: 'computing',
            dungeon: 'Chimerical Den',
        });
        // Asked again while it runs: still one run
        board.suggestionsFor('/items/chimerical_token');
        await flush();
        const ready = board.suggestionsFor('/items/chimerical_token');
        expect(ready.status).toBe('ok');
        expect(state.rankCalls).toHaveLength(1);
        // Profitable rows only, best per item first; a row in two dungeons counts for both; unpriced never
        expect(ready.enhance.map((r) => r.itemName)).toEqual(['shield', 'sword']);
        expect(ready.craft.map((r) => r.itemName)).toEqual(['shield']);
        expect(ready.recipes).toBe(3);
        // cape is unpriced at the target, but its +0 has a figure, so it is not an unknown
        expect(ready.unpriced).toBe(0);
        expect(ready.targetLevel).toBe(5);
        expect(board.suggestionsFor('/items/pirate_token').enhance.map((r) => r.itemName)).toEqual(['robe', 'shield']);
    });

    test('a suggestion resting on an estimated price says so', async () => {
        state.rows = dungeonRows().map((r) =>
            r.itemName === 'shield' ? { ...r, estimatedInputs: ['/items/chimerical_quill'] } : r
        );
        board.initialize();
        board.suggestionsFor('/items/chimerical_token');
        await flush();
        const ready = board.suggestionsFor('/items/chimerical_token');
        expect(ready.enhance.map((r) => [r.itemName, r.estimated])).toEqual([
            ['shield', true],
            ['sword', false],
        ]);
        expect(ready.craft.map((r) => [r.itemName, r.estimated])).toEqual([['shield', true]]);
    });

    test('an estimated enhancing material marks the enhanced suggestion, not the +0 one', async () => {
        state.rows = dungeonRows().map((r) =>
            r.itemName === 'shield'
                ? {
                      ...r,
                      sweep: [
                          r.base,
                          {
                              ...r.target,
                              variants: [{ routeInfo: { enhance: { estimatedMaterials: ['/items/gem'] } } }],
                          },
                      ],
                  }
                : r
        );
        board.initialize();
        board.suggestionsFor('/items/chimerical_token');
        await flush();
        const ready = board.suggestionsFor('/items/chimerical_token');
        expect(ready.enhance.map((r) => [r.itemName, r.estimated])).toEqual([
            ['shield', true],
            ['sword', false],
        ]);
        expect(ready.craft.map((r) => [r.itemName, r.estimated])).toEqual([['shield', false]]);
    });

    test("the window's ticks, hides and filters do not reach the suggestions", async () => {
        state.rows = dungeonRows().map((r) => ({
            ...r,
            sweep: [...r.sweep, level({ level: 12, profitPerUnit: 1e9, profitPerHour: 1e9 })],
        }));
        await opened();
        const before = board.suggestionsFor('/items/chimerical_token');
        press('[data-ce-level="12"]');
        await flush();
        press('[data-ce-level="5"]');
        press('[data-ce-hide="/items/shield"]');
        board.dungeon = 'Pirate Cove';
        board.query = 'nothing';
        board.profitableOnly = true;
        state.panel.render();
        await flush();
        expect(names()).toEqual([]);
        expect(board.suggestionsFor('/items/chimerical_token')).toEqual(before);
        expect(before.targetLevel).toBe(5);
        expect(before.enhance[0]).toMatchObject({ itemName: 'shield', profitPerUnit: 9000 });
    });

    test('stale rows are not offered: the ranking runs again first', async () => {
        state.rows = dungeonRows();
        board.initialize();
        board.suggestionsFor('/items/chimerical_token');
        await flush();
        state.stamp = 2; // market data refreshed
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('computing');
        await flush();
        expect(state.rankCalls).toHaveLength(2);
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('ok');
    });

    test('a failed ranking says so rather than computing forever', () => {
        board.initialize();
        board.error = new Error('boom');
        // A failure always carries the key of the inputs it failed on
        board.rowsKey = board.currentKey();
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('error');
        expect(state.rankCalls).toHaveLength(0);
    });

    test('a failure is retried by the next suggestion lookup after an input changed', async () => {
        board.initialize();
        board.error = new Error('boom');
        board.rowsKey = board.currentKey();
        state.stamp = 2;
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('computing');
        await flush();
        expect(state.rankCalls).toHaveLength(1);
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('ok');
    });

    test('nothing for an Iron Cow character', () => {
        state.ironCow = true;
        board.initialize();
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('off');
    });
});

describe('Iron Cow Mode toggled mid-session', () => {
    test('takes the open window away, and gives it back when it goes off', () => {
        openBoard();
        state.ironCow = true;
        onIronCowMode();
        expect(board.initialized).toBe(false);
        expect(state.destroyed).toBeGreaterThan(0);
        board.open();
        expect(board.panel).toBeNull();

        state.ironCow = false;
        onIronCowMode();
        expect(board.initialized).toBe(true);
    });
});
