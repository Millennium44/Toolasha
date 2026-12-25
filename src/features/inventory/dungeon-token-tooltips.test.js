/** @vitest-environment happy-dom */
/**
 * Currency token tooltips — driven through the shared tooltip observer's
 * classification rather than probes of its own.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null }));
/** The book side the token lines read, and the bag's book */
const book = vi.hoisted(() => ({ side: 'ask', bag: { ask: 1000, bid: 900 } }));

vi.mock('../../core/config.js', () => ({
    default: { isFeatureEnabled: () => true, getSetting: () => true, COLOR_TOOLTIP_INFO: '#abc' },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cowbell': { name: 'Cowbell' },
                '/items/bag_of_10_cowbells': { name: 'Bag Of 10 Cowbells' },
                '/items/log': { name: 'Log' },
                '/items/seal_of_damage': { name: 'Scroll Of Damage' },
            },
        }),
    },
}));
vi.mock('../../utils/token-valuation.js', () => ({
    SEAL_HRIDS: new Set(['/items/seal_of_damage']),
    calculateLabyrinthItemValue: () => ({ value: 18_094, tokens: 5, successRate: 0.6, coinCost: 50 }),
    tokenPricingSide: () => book.side,
    tokenPriceOf: () => (hrid) => (hrid === '/items/bag_of_10_cowbells' ? book.bag?.[book.side] : null),
}));
vi.mock('../../utils/patient-tick.js', () => ({ isPatientTickOn: () => false }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { calculateExpectedValue: () => null } }));
vi.mock('../../utils/dom.js', () => ({
    default: {
        fixTooltipOverflow: vi.fn(),
        createStyledDiv: (_style, text, className) => {
            const div = document.createElement('div');
            div.className = className;
            div.textContent = text;
            return div;
        },
    },
}));

const { default: feature, craftSuggestionsHtml, dungeonTokenTooltips } = await import('./dungeon-token-tooltips.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');

/**
 * @param {string} itemName
 * @returns {HTMLElement}
 */
function itemTooltip(itemName) {
    const el = document.createElement('div');
    el.className = 'MuiTooltip-popper';
    el.innerHTML = `<div class="MuiTooltip-tooltip"><div class="ItemTooltipText_itemTooltipText__x">
        <div class="ItemTooltipText_name__2JAHA"><span>${itemName}</span></div></div></div>`;
    document.body.appendChild(el);
    return el;
}

/**
 * @param {string} itemName
 * @returns {HTMLElement}
 */
function collectionTooltip(itemName) {
    const el = document.createElement('div');
    el.className = 'MuiTooltip-popper';
    el.innerHTML = `<div class="MuiTooltip-tooltip"><div class="Collection_tooltipContent__x">
        <div class="Collection_name__y">${itemName}</div></div></div>`;
    document.body.appendChild(el);
    return el;
}

beforeEach(async () => {
    document.body.innerHTML = '';
    await feature.initialize();
});

afterEach(() => {
    feature.cleanup();
    tooltipObserver.disable();
});

describe('token values through the tooltip observer', () => {
    test('a seal tooltip gives what decomposing it returns', async () => {
        const el = itemTooltip('Scroll Of Damage');
        observerState.handler(el);
        await Promise.resolve();

        const text = el.querySelector('.dungeon-token-shop-injected').textContent;
        expect(text).toContain('Value: 18');
        expect(text).toContain('decompose: 5 Labyrinth Tokens at 60%, after tax, less 50 coins');
    });

    test('subscribes to the shared observer', () => {
        expect(tooltipObserver.subscribers.has('DungeonTokenTooltips')).toBe(true);
    });

    test('a cowbell item tooltip gets its value line', async () => {
        const el = itemTooltip('Cowbell');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.dungeon-token-shop-injected')).not.toBeNull();
        expect(el.dataset.dungeonProcessedItem).toBe('Cowbell');
    });

    test('the cowbell line reads the same side as the other token lines, never the other one', async () => {
        const valueLine = async () => {
            const el = itemTooltip('Cowbell');
            observerState.handler(el);
            await Promise.resolve();
            return el.querySelector('.dungeon-token-shop-injected')?.textContent ?? null;
        };

        book.side = 'ask';
        expect(await valueLine()).toContain('100 gold');
        book.side = 'bid';
        expect(await valueLine()).toContain('90 gold');

        // The chosen side has no listing: unpriced, not read off the ask
        book.bag = { ask: 1000, bid: 0 };
        expect(await valueLine()).toBeNull();

        book.side = 'ask';
        book.bag = { ask: 1000, bid: 900 };
    });

    test('a cowbell collection tooltip gets its value line in the collection content', async () => {
        const el = collectionTooltip('Cowbell');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('[class*="Collection_tooltipContent"] .dungeon-token-shop-injected')).not.toBeNull();
    });

    test('a non-token item is left alone, but marked processed', async () => {
        const el = itemTooltip('Log');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.dungeon-token-shop-injected')).toBeNull();
        expect(el.dataset.dungeonProcessedItem).toBe('Log');
    });

    test('a popper that is not a tooltip is not touched', async () => {
        const el = document.createElement('div');
        el.className = 'MuiPopper-root';
        el.innerHTML = '<div class="ItemTooltipText_name__2JAHA"><span>Cowbell</span></div>';
        document.body.appendChild(el);
        observerState.handler(el);
        await Promise.resolve();
        expect(el.dataset.dungeonProcessedItem).toBeUndefined();
    });

    test('cleanup unsubscribes', () => {
        feature.cleanup();
        expect(tooltipObserver.subscribers.has('DungeonTokenTooltips')).toBe(false);
    });

    // tooltip-observer.js redelivers a popper as freshly "opened" once it has been seen to
    // leave and return to the document (its `open`/`delivered` bookkeeping is cleared on a
    // genuine disconnect — see tooltip-observer.test.js's "notifies subscribers with 'closed'"
    // cases). That is exactly what happens when the game closes one item's tooltip and reopens
    // a new one for the next item hovered, reusing the same popper element instead of building
    // a new one — the fix in commit 6dc52988 ("clear stale tooltip injections when item
    // changes") exists in tooltip-prices.js for this precise reason, keying its "already
    // processed" guard on the item name so a hover of a different item is reprocessed and
    // stale content cleared. This module's guard was `dataset.dungeonProcessed === 'true'`
    // with no item identity in it at all, so once any item had been processed on a given
    // popper element, every later item reusing that element was silently ignored — whatever
    // was injected for the first item stayed on screen under the new item's name.
    test('a reused tooltip element is reprocessed when the game swaps in a different item', async () => {
        const el = itemTooltip('Cowbell');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.dungeon-token-shop-injected')).not.toBeNull();

        // The tooltip closes (removed from the document) and tooltip-observer's removal
        // watcher settles it — flushing its MutationObserver microtask, per
        // tooltip-observer.test.js — before the game reuses the same element for the next item.
        el.remove();
        await Promise.resolve();
        await Promise.resolve();

        const nameEl = el.querySelector('.ItemTooltipText_name__2JAHA span');
        nameEl.textContent = 'Log';
        document.body.appendChild(el);
        observerState.handler(el);
        await Promise.resolve();

        // The stale Cowbell value line must not still be showing under the Log tooltip
        expect(el.querySelector('.dungeon-token-shop-injected')).toBeNull();
    });
});

describe('craft suggestions under a dungeon token', () => {
    const textOf = (html) => {
        const div = document.createElement('div');
        div.innerHTML = html;
        return div.textContent;
    };

    test('nothing when the window is off or the token is not a dungeon one', () => {
        expect(craftSuggestionsHtml(null)).toBe('');
        expect(craftSuggestionsHtml({ status: 'off' })).toBe('');
        expect(craftSuggestionsHtml({ status: 'unknown' })).toBe('');
    });

    test('computing and failed say so', () => {
        expect(textOf(craftSuggestionsHtml({ status: 'computing', dungeon: 'Chimerical Den' }))).toContain(
            'Ranking crafts'
        );
        expect(textOf(craftSuggestionsHtml({ status: 'error', dungeon: 'Chimerical Den' }))).toContain('failed');
    });

    test('lists both kinds with the target level and the valuation it used', () => {
        const text = textOf(
            craftSuggestionsHtml({
                status: 'ok',
                dungeon: 'Chimerical Den',
                targetLevel: 5,
                ownedMode: 'market',
                craft: [{ itemName: 'Griffin Tunic', profitPerUnit: 2_500_000, levelMet: true }],
                enhance: [
                    { itemName: 'Griffin Bulwark <b>', profitPerUnit: 109_700_000, levelMet: false },
                    { itemName: 'Griffin Leather', profitPerUnit: 5_000_000, levelMet: true, estimated: true },
                ],
                recipes: 4,
            })
        );
        expect(text).toContain('Crafts from Chimerical Den inputs:');
        expect(text).toContain('Craft and sell:');
        expect(text).toContain('Griffin Tunic: +2.5M/item');
        expect(text).toContain('Craft, enhance to +5 and sell:');
        // A name is text, never markup
        expect(text).toContain('Griffin Bulwark <b>: +109.7M/item (level too low)');
        // A figure resting on the game's value estimate is marked, as it is in the window
        expect(text).toContain('Griffin Leather: +5.0M/item (price estimated)');
        expect(text).not.toContain('Griffin Tunic: +2.5M/item (price estimated)');
        expect(text).toContain('held drops at sale value');
        expect(text).toContain('Ctrl+K');
    });

    test('a pending block fills itself in when the ranking finishes, without a new hover', () => {
        vi.useFakeTimers();
        const answers = [{ status: 'computing', dungeon: 'Chimerical Den' }];
        const ready = {
            status: 'ok',
            dungeon: 'Chimerical Den',
            targetLevel: 5,
            ownedMode: 'market',
            craft: [{ itemName: 'Griffin Tunic', profitPerUnit: 2_500_000, levelMet: true }],
            enhance: [],
            recipes: 4,
        };
        globalThis.window.Toolasha = { Actions: { craftEnhanceBoard: { suggestionsFor: () => answers[0] } } };
        try {
            const tooltip = document.createElement('div');
            tooltip.dataset.dungeonProcessedItem = 'Chimerical Token';
            const block = document.createElement('div');
            block.innerHTML = craftSuggestionsHtml(answers[0]);
            tooltip.appendChild(block);
            document.body.appendChild(tooltip);

            dungeonTokenTooltips._fillWhenRanked(tooltip, block, '/items/chimerical_token');
            vi.advanceTimersByTime(3000);
            expect(block.textContent).toContain('Ranking crafts');
            answers[0] = ready;
            vi.advanceTimersByTime(1000);
            expect(block.textContent).toContain('Griffin Tunic: +2.5M/item');
            expect(dungeonTokenTooltips.craftTimers.size).toBe(0);
        } finally {
            delete globalThis.window.Toolasha;
            vi.useRealTimers();
        }
    });

    test('a pending block stops checking once its tooltip shows another item, and on cleanup', () => {
        vi.useFakeTimers();
        const suggestionsFor = vi.fn(() => ({ status: 'computing', dungeon: 'Chimerical Den' }));
        globalThis.window.Toolasha = { Actions: { craftEnhanceBoard: { suggestionsFor } } };
        try {
            const tooltip = document.createElement('div');
            tooltip.dataset.dungeonProcessedItem = 'Chimerical Token';
            const block = document.createElement('div');
            tooltip.appendChild(block);
            document.body.appendChild(tooltip);
            dungeonTokenTooltips._fillWhenRanked(tooltip, block, '/items/chimerical_token');
            vi.advanceTimersByTime(1000);
            const seen = suggestionsFor.mock.calls.length;
            tooltip.dataset.dungeonProcessedItem = 'Sinister Token';
            vi.advanceTimersByTime(5000);
            expect(suggestionsFor.mock.calls.length).toBe(seen);

            tooltip.dataset.dungeonProcessedItem = 'Chimerical Token';
            dungeonTokenTooltips._fillWhenRanked(tooltip, block, '/items/chimerical_token');
            feature.cleanup();
            vi.advanceTimersByTime(5000);
            expect(suggestionsFor.mock.calls.length).toBe(seen);
            expect(dungeonTokenTooltips.craftTimers.size).toBe(0);
        } finally {
            delete globalThis.window.Toolasha;
            vi.useRealTimers();
        }
    });

    test('no profitable recipe says how many were looked at', () => {
        const text = textOf(
            craftSuggestionsHtml({
                status: 'ok',
                dungeon: 'Pirate Cove',
                targetLevel: 5,
                ownedMode: 'sunk',
                craft: [],
                enhance: [],
                recipes: 6,
            })
        );
        expect(text).toContain('None of its 6 recipes is profitable right now');
        expect(text).toContain('held drops at 0');
    });

    test('unpriced recipes are an unknown, never counted as unprofitable', () => {
        const base = {
            status: 'ok',
            dungeon: 'Pirate Cove',
            targetLevel: 5,
            ownedMode: 'market',
            craft: [],
            enhance: [],
        };
        const allUnpriced = textOf(craftSuggestionsHtml({ ...base, recipes: 8, unpriced: 8 }));
        expect(allUnpriced).toContain('Its 8 recipes are missing a price, so their profit is unknown.');
        expect(allUnpriced).not.toContain('profitable');
        const some = textOf(craftSuggestionsHtml({ ...base, recipes: 8, unpriced: 3 }));
        expect(some).toContain('None of its 5 priced recipes is profitable right now; 3 more are missing a price.');
    });
});
