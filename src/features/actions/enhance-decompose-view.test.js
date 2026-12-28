/** @vitest-environment happy-dom */

/**
 * The "Enhance & decompose" table, drawn in its window. The ranking is mocked with rows from the real arithmetic, so
 * what is proved is the window: nothing costed before the table is opened, its own hides, sorts and filters, the marks
 * on a closed row, the market's pace, and that the other table and the token tooltip do not notice it.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    settings: {},
    listeners: new Map(),
    rows: [],
    calls: [],
    craftCalls: 0,
    stamp: 1,
    fails: false,
    ignoresSwitch: false,
    gate: null,
    volume: {},
    volumeCalls: [],
    panel: null,
    destroyed: 0,
    character: 'c1',
    stored: {},
    unreadable: new Set(),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
        onSettingChange: (key, callback) => {
            state.listeners.set(key, callback);
            return () => state.listeners.delete(key);
        },
        setSettingValue: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => state.character } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) =>
            state.unreadable.has(key) ? null : { found: key in state.stored, value: state.stored[key] ?? null },
        set: async (key, value, store, immediate, options) => {
            state.stored[key] = options?.fold ? options.fold(state.stored[key] ?? null, value) : value;
            return true;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../utils/simple-panel.js', () => ({
    createPanel: ({ draw }) => {
        const panel = document.createElement('div');
        const body = document.createElement('div');
        panel.appendChild(body);
        const api = {
            render: () => {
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
            expand: () => {},
            minimize: () => {},
        };
        state.panel = api;
        return api;
    },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: Object.assign(() => true, { canOpen: () => true }),
}));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: vi.fn(() => true),
    navigateToItem: vi.fn(() => true),
}));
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
    ],
}));
vi.mock('./craft-enhance.js', () => ({
    CRAFT_ENHANCE_SETTING: 'actions_craftEnhance',
    TARGET_LEVEL_SETTING: 'actions_craftEnhance_targetLevel',
    OWNED_MODE_SETTING: 'actions_craftEnhance_ownedDrops',
    clearCraftEnhanceCache: () => {},
    craftEnhanceAvailable: () => true,
    dungeonForToken: () => 'Chimerical Den',
    craftEnhanceStateKey: () => 'key',
    rankCraftEnhance: async () => {
        state.craftCalls++;
        return [];
    },
}));
vi.mock('./enhance-decompose.js', () => ({
    enhanceDecomposeStateKey: (levels) => `${levels.join('+')}|${state.stamp}|${state.character}`,
    rankEnhanceDecompose: async ({ levels, onProgress, isCurrent }) => {
        state.calls.push(levels);
        onProgress(1, 2);
        await state.gate;
        if (state.fails) throw new Error('prices unavailable');
        return state.ignoresSwitch || isCurrent() ? state.rows : null;
    },
}));

const { default: board } = await import('./craft-enhance-board.js');
const { rateDecomposeLevel } = await import('./enhance-decompose-rank.js');
const { registeredCommands } = await import('../../utils/command-registry.js');

const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * One level: 60 s to enhance and 20 s to decompose, so 45 an hour
 * @param {number} level - The level
 * @param {number} worth - What a success gives; the piece costs 1000 and the run 500
 * @param {Object} [over] - Changes to what is rated, or to the entry
 */
const entry = (level, worth, { piece = {}, run = {}, unpricedOutputs = [], craftBuys = [], ...flags } = {}) => ({
    ...rateDecomposeLevel({
        itemHrid: '/items/x',
        level,
        pieces: [{ via: 'buy', cost: 1000, ...piece }],
        runs: [{ cost: 500, seconds: 60, xp: 100, protectFrom: 0, costStdDev: 0, costMinimum: 0, ...run }],
        decomposes: [
            {
                successRate: 0.8,
                onSuccess: worth / 0.8,
                bonus: 0,
                catalyst: 0,
                overhead: 0,
                seconds: 20,
                xp: 40,
                catalystHrid: '/items/prime_catalyst',
                usesTea: true,
            },
        ],
        unpricedOutputs,
        craftBuys,
    }),
    estimatedOutputs: [],
    unpricedBonus: [],
    unpricedCatalysts: [],
    drinksLeftOut: false,
    ...flags,
});
const ofItem = (itemHrid, entries) => {
    for (const { variants } of entries) for (const variant of variants) variant.itemHrid = itemHrid;
    return entries;
};
const row = (name, entries, over = {}) => ({
    itemHrid: `/items/${name}`,
    itemName: name,
    skillHrid: '/skills/tailoring',
    skillLabel: 'Tailoring',
    requiredLevel: 1,
    actionHrid: null,
    notMade: null,
    entries: ofItem(`/items/${name}`, [entry(0, 900), ...entries]),
    ...over,
});

const $ = (selector) => state.panel.panel.querySelector(selector);
const $$ = (selector) => [...state.panel.panel.querySelectorAll(selector)];
const names = () => $$('[data-ce-row]').map((line) => line.getAttribute('data-ce-row').split('/').pop());
const rowOf = (name) => $(`[data-ce-row="/items/${name}"]`);
const figure = (name, key) => rowOf(name).querySelector(`[data-ce-figure="${key}"] .mwi-ce-value`);
const openRow = (name) => rowOf(name).querySelector('[aria-expanded]').click();
const details = (name) => rowOf(name).querySelector('[data-ce-details]').textContent;
const press = (selector) => $(selector).click();

async function opened() {
    board.initialize();
    board.open('decompose');
    await flush();
}

beforeEach(() => {
    Object.assign(state, {
        settings: { actions_craftEnhance: true },
        rows: [row('boots', [entry(5, 3000)]), row('hat', [entry(5, 2000)])],
        calls: [],
        craftCalls: 0,
        stamp: 1,
        fails: false,
        ignoresSwitch: false,
        gate: null,
        volume: {},
        volumeCalls: [],
        character: 'c1',
        stored: {},
    });
    state.unreadable.clear();
    board.disable();
    Object.assign(board, { view: 'craft', query: '', skillHrid: null, showFilters: false });
    Object.assign(board.decompose, { sort: 'xpCost', descending: false, profitableOnly: false });
});
afterEach(() => {
    board.disable();
    document.body.replaceChildren();
});

describe('the second table', () => {
    test('is costed when it is first opened, not with the window, and only once', async () => {
        board.initialize();
        board.open();
        await flush();
        expect(state.calls).toEqual([]);
        press('[data-ce-view="decompose"]');
        await flush();
        expect(state.calls).toEqual([[5]]);
        expect(names()).toEqual(['boots', 'hat']);
        press('[data-ce-view="craft"]');
        await flush();
        press('[data-ce-view="decompose"]');
        await flush();
        expect(state.calls).toHaveLength(1);
        expect(state.craftCalls).toBe(1);
        expect($('[data-ce-view="decompose"]').getAttribute('aria-pressed')).toBe('true');
    });

    test('has its own command, gone with the window', async () => {
        board.initialize();
        const command = registeredCommands().find((entry) => entry.name === 'Enhance & Decompose');
        command.run();
        await flush();
        expect(names()).toEqual(['boots', 'hat']);
        expect(state.craftCalls).toBe(0);
        board.disable();
        expect(registeredCommands().some((entry) => entry.name === 'Enhance & Decompose')).toBe(false);
    });

    test('draws every figure over the time of both skills', async () => {
        await opened();
        expect(state.panel.panel.textContent).not.toContain('could not be drawn');
        // 3000 less 1500, 45 an hour
        expect(figure('boots', 'cost').textContent).toBe('1.5K');
        expect(figure('boots', 'net').textContent).toBe('67.5K');
        expect(figure('boots', 'enhanceXp').textContent).toBe('4.5K');
        expect(figure('boots', 'alchemyXp').textContent).toBe('1.8K');
    });

    test('opens to +0 and the ticked levels, each with its cost, its worth and its chance of a loss', async () => {
        await opened();
        openRow('boots');
        expect($$('[data-ce-card]').map((card) => card.getAttribute('data-ce-card'))).toEqual(['0', '5']);
        const said = details('boots');
        for (const words of [
            'Bought on the market1.0K',
            'Enhancing, with its drinks500',
            'Worth decomposed (after tax)3.0K',
            'Net per item1.5K',
            'Chance an item loses money20%',
            'Uses no protection.',
            'Decomposes 80% of the time with prime catalyst and your alchemy drinks.',
        ]) {
            expect(said).toContain(words);
        }
    });

    test('sorts by either XP from its header, best first, and a row with no figure stays last', async () => {
        state.rows = [
            row('slow', [entry(5, 9000, { run: { xp: 10 } })]),
            row('none', [entry(5, 9000, { unpricedOutputs: ['/items/enhancing_essence'] })]),
            row('quick', [entry(5, 1000, { run: { xp: 900 } })]),
        ];
        await opened();
        expect(names()).toEqual(['slow', 'quick', 'none']);
        // The one gain is free XP; the loss has a price
        expect(figure('slow', 'xpCost').textContent).toBe('free');
        // 500 lost for 940 XP
        expect(figure('quick', 'xpCost').textContent).toBe('0.5');
        expect(figure('none', 'xpCost').textContent).toBe('—');
        press('[data-ce-sort="enhanceXp"]');
        expect(names()).toEqual(['quick', 'slow', 'none']);
        press('[data-ce-sort="enhanceXp"]');
        expect(names()).toEqual(['slow', 'quick', 'none']);
    });
});

describe('the price of XP', () => {
    test('is the order it opens in, cheapest first, and its header turns it round', async () => {
        state.rows = [row('dear', [entry(5, 100)]), row('cheap', [entry(5, 1400)]), row('gain', [entry(5, 9000)])];
        await opened();
        expect(names()).toEqual(['gain', 'cheap', 'dear']);
        const header = () => $('[data-ce-sort="xpCost"]');
        expect(header().textContent).toBe('Cost/XP ▲');
        expect(header().title).toContain('cheapest XP; within 5%, the faster one');
        header().click();
        expect(names()).toEqual(['dear', 'cheap', 'gain']);
        // From another order it starts at the cheapest again, from the list too
        press('[data-ce-sort="net"]');
        expect($('[data-ce-sort="net"]').textContent).toBe('Net/h ▼');
        header().click();
        expect(names()).toEqual(['gain', 'cheap', 'dear']);
        press('[data-ce-filters-toggle]');
        const list = $('[data-ce-sort-by]');
        for (const key of ['net', 'xpCost']) {
            $('[data-ce-sort-by]').value = key;
            $('[data-ce-sort-by]').dispatchEvent(new Event('change'));
        }
        expect(list.value).toBe('net');
        expect(names()).toEqual(['gain', 'cheap', 'dear']);
    });

    test('a phone leaves alchemy XP to the opened row, unless it is what the table is sorted by', async () => {
        await opened();
        const folded = () => figure('boots', 'alchemyXp').parentElement.classList.contains('mwi-ce-wide');
        const counts = () => {
            const { style } = rowOf('boots').querySelector('.mwi-ce-line');
            return [style.getPropertyValue('--ce-cols'), style.getPropertyValue('--ce-narrow-cols')];
        };
        expect(folded()).toBe(true);
        expect(counts()).toEqual(['6', '5']);
        openRow('boots');
        expect(details('boots')).toContain('Alchemy XP an hour');
        press('[data-ce-sort="alchemyXp"]');
        expect(folded()).toBe(false);
        expect(counts()).toEqual(['6', '6']);
    });
});

describe('a figure that is missing or in doubt', () => {
    test('reads "—" with its reason in the opened row, never 0', async () => {
        state.rows = [row('boots', [entry(5, 3000, { unpricedOutputs: ['/items/enhancing_essence'] })])];
        await opened();
        for (const key of ['xpCost', 'cost', 'net', 'enhanceXp', 'alchemyXp'])
            expect(figure('boots', key).textContent).toBe('—');
        openRow('boots');
        expect(details('boots')).toContain('something it decomposes into has no price (enhancing essence)');
        expect(details('boots')).toContain('No ticked level has a full figure.');
    });

    test.each([
        ['an estimated item', { piece: { estimated: true } }, true, 'rests on an estimate'],
        ['an estimated material', { run: { estimatedMaterials: ['/items/gem'] } }, true, 'Priced by an estimate: gem'],
        ['an estimated output', { estimatedOutputs: ['/items/cheese'] }, false, 'Valued by an estimate: cheese'],
        ['an unpriced bonus drop', { unpricedBonus: ['/items/crate'] }, false, 'No price, left out: crate'],
    ])('%s is marked on the closed row and said in the opened one', async (_, over, marksCost, words) => {
        state.rows = [row('boots', [entry(5, 3000, over)])];
        await opened();
        expect(figure('boots', 'cost').hasAttribute('data-ce-marked')).toBe(marksCost);
        expect(figure('boots', 'net').hasAttribute('data-ce-marked')).toBe(true);
        openRow('boots');
        expect(details('boots')).toContain(words);
    });

    test('a ticked level with no figure marks the level shown', async () => {
        state.stored.craftEnhance_levels_c1 = { levels: [5, 7], target: 5 };
        state.rows = [row('boots', [entry(5, 3000), entry(7, 1, { unpricedOutputs: ['/items/x'] })])];
        await opened();
        expect(rowOf('boots').querySelector('[data-ce-shown-level]').textContent).toBe('+5*');
    });

    test('a failed ranking says so, and is tried again only when something changed', async () => {
        state.fails = true;
        await opened();
        expect($('[data-ce-status]').textContent).toContain('prices unavailable');
        state.panel.render();
        await flush();
        expect(state.calls).toHaveLength(1);
        state.fails = false;
        state.stamp++;
        state.panel.render();
        await flush();
        expect(names()).toEqual(['boots', 'hat']);
    });
});

describe('what the market sells', () => {
    test('is your share a day, asked at +0 only, and holds every hourly figure', async () => {
        // A quarter of 96 a day is 24 a day, 1 an hour
        state.volume = { '/items/boots': { known: true, unitsPerDay: 96 } };
        await opened();
        await flush();
        expect(state.volumeCalls.sort()).toEqual(['/items/boots:0', '/items/hat:0']);
        expect(figure('boots', 'volume').textContent).toBe('24');
        expect(figure('boots', 'net').textContent).toBe('1.5K*');
        expect(figure('boots', 'enhanceXp').textContent).toBe('100*');
        expect(figure('hat', 'volume').textContent).toBe('?');
        expect(figure('hat', 'net').textContent).toBe('22.5K');
        openRow('boots');
        expect(details('boots')).toContain('Capped by the market: about 96 trade a day at +0');
        expect(details('boots')).toContain('Uncapped: 67.5K an hour');
        // Placed by what is shown: the hat is not held to anything
        expect(names()).toEqual(['hat', 'boots']);
    });

    const settled = async () => {
        await opened();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await flush();
    };
    const craftBuys = [{ itemHrid: '/items/base', count: 1 }];
    const madeRow = (name) =>
        row(name, [entry(5, 9000, { piece: { via: 'make', seconds: 10 }, craftBuys })], { craftBuys });

    test('a made row is held to what it is made of, by the rule a bought one is held to the item by', async () => {
        state.rows = [madeRow('star'), row('hat', [entry(5, 2000)])];
        state.volume = {
            '/items/star': { known: true, unitsPerDay: 0 },
            '/items/base': { known: true, unitsPerDay: 0 },
            '/items/hat': { known: true, unitsPerDay: 96 },
        };
        await settled();
        expect(state.volumeCalls.sort()).toEqual(['/items/base:0', '/items/hat:0', '/items/star:0']);
        for (const key of ['net', 'enhanceXp', 'alchemyXp']) expect(figure('star', key).textContent).toBe('0*');
        expect(figure('star', 'volume').textContent).toBe('0');
        openRow('star');
        expect(details('star')).toContain('about 0 of the base it is made of trade a day at +0');
        // The item itself sells none a day, which is nothing to one who makes it
        state.volume['/items/base'] = { known: true, unitsPerDay: 1e6 };
        board.recompute();
        await settled();
        expect(figure('star', 'net').hasAttribute('data-ce-marked')).toBe(false);
        expect(figure('star', 'volume').textContent).toBe('250.0K');
        expect(names()).toEqual(['star', 'hat']);
    });

    test('rows it supplies less than one a day of come last, under a line that says why', async () => {
        state.rows = [row('boots', [entry(5, 9000)]), row('loss', [entry(5, 100)]), row('hat', [entry(5, 2000)])];
        state.volume = {
            '/items/boots': { known: true, unitsPerDay: 2 },
            '/items/loss': { known: true, unitsPerDay: 96 },
            '/items/hat': { known: true, unitsPerDay: 96 },
        };
        await settled();
        expect(names()).toEqual(['hat', 'loss', 'boots']);
        // Half a one a day is not "1", and not a measured 0 either
        expect(figure('boots', 'volume').textContent).toBe('<1');
        const line = $('[data-ce-scarce]');
        expect(line.textContent).toContain('less than one a day');
        expect(line.nextElementSibling).toBe(rowOf('boots'));
        openRow('boots');
        expect(details('boots')).toContain('so it comes last');
        // Another order goes by its own figure, with no such line
        press('[data-ce-sort="cost"]');
        expect($('[data-ce-scarce]')).toBeNull();
        expect(state.volumeCalls).toHaveLength(3);
    });

    test('what it is made of and could not be measured is named, and holds nothing', async () => {
        state.rows = [madeRow('star')];
        state.volume = { '/items/star': { known: true, unitsPerDay: 0 } };
        await settled();
        expect(figure('star', 'volume').textContent).toBe('?');
        expect(figure('star', 'net').textContent).not.toContain('*');
        openRow('star');
        expect(details('star')).toContain('nothing is held to it: base.');
    });
});

describe('the Craft & Enhance table’s Marketplace buttons', () => {
    test('are not added to this table’s rows or cards', async () => {
        await opened();
        openRow('boots');
        expect($('[data-ce-card]')).not.toBeNull();
        expect($('[data-ce-market]')).toBeNull();
        expect($('[data-ce-card-market]')).toBeNull();
    });
});

describe('what the two tables share', () => {
    test('the ticks: a new level is costed, an unticked one is not', async () => {
        await opened();
        press('[data-ce-level="7"]');
        await flush();
        expect(state.calls).toEqual([[5], [5, 7]]);
        press('[data-ce-level="7"]');
        await flush();
        expect(state.calls).toHaveLength(2);
    });

    test('hides are its own: hiding here leaves the other table’s list alone', async () => {
        await opened();
        press('[data-ce-hide="/items/boots"]');
        await flush();
        expect(names()).toEqual(['hat']);
        expect(state.stored.craftEnhance_hidden_c1).toMatchObject({ decompose: ['/items/boots'] });
        expect(board.prefs.hiddenItems('craft')).toEqual([]);
        press('[data-ce-hidden-toggle]');
        press('[data-ce-unhide="/items/boots"]');
        await flush();
        expect(names()).toEqual(['boots', 'hat']);
    });

    test('the skill and the search filter it; the button counts only the filters it has', async () => {
        state.rows[1].skillHrid = '/skills/crafting';
        state.settings.actions_craftEnhance_ownedDrops = 'sunk';
        await opened();
        expect($('[data-ce-filters-toggle]').textContent).toBe('Filters ▾');
        press('[data-ce-filters-toggle]');
        expect($('[data-ce-dungeon]')).toBeNull();
        press('[data-ce-profitable]');
        expect($('[data-ce-filters-toggle]').textContent).toBe('Filters (1 on) ▴');
        const search = $('[data-ce-search]');
        search.focus();
        search.value = 'BOO';
        search.dispatchEvent(new Event('input'));
        expect(names()).toEqual(['boots']);
        expect($('[data-ce-search]')).toBe(search);
        expect(document.activeElement).toBe(search);
    });
});

describe('a run', () => {
    test('shows how far it is, and one the character left behind is dropped', async () => {
        let release;
        state.gate = new Promise((resolve) => (release = resolve));
        await opened();
        expect($('[data-ce-status]').textContent).toBe('Costing items… 1/2');
        board.disable();
        state.character = 'c2';
        release();
        await flush();
        expect(board.decompose.rows).toBeNull();
        expect(board.decompose.computing).toBe(false);
    });

    test('that ended after a newer one began does not take its place', async () => {
        let release;
        state.gate = new Promise((resolve) => (release = resolve));
        // A ranking that finished its last item in the same turn it was superseded
        state.ignoresSwitch = true;
        await opened();
        board.decompose.clear();
        release();
        await flush();
        expect(board.decompose.rows).toBeNull();
    });

    test('changed prices cost it again when the window next draws', async () => {
        await opened();
        state.stamp++;
        state.panel.render();
        await flush();
        expect(state.calls).toHaveLength(2);
    });

    test('Recompute here leaves the other table alone', async () => {
        await opened();
        press('[data-ce-filters-toggle]');
        press('[data-ce-recompute]');
        await flush();
        expect(state.calls).toHaveLength(2);
        expect(state.craftCalls).toBe(0);
    });

    test('the token tooltip still starts the first table’s ranking while this one is shown', async () => {
        await opened();
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('computing');
        await flush();
        expect(state.craftCalls).toBe(1);
        expect(names()).toEqual(['boots', 'hat']);
        expect(board.suggestionsFor('/items/chimerical_token').status).toBe('ok');
    });
});
