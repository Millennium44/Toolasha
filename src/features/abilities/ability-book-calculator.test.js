/**
 * @vitest-environment happy-dom
 *
 * The ability book calculator injected into the Item Dictionary.
 *
 * The arithmetic itself lives in `utils/ability-books.js` and is tested there;
 * this file is about what the calculator does with it at the level 200 cap,
 * where `booksToLevel` returns null (the experience table has nothing past
 * 200) rather than a number of books — and about the Tester shop, which on the
 * test server floors what a book costs and moves where the buy button goes.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: {}, price: null, testerOn: false, shopCost: 0, inventory: [], ironCow: null }));
const calls = vi.hoisted(() => ({ market: [], openShop: 0, filter: [], quantity: [], pending: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        COLOR_ACCENT: '#22c55e',
        COLOR_LOSS: '#f87171',
        getSetting: () => true,
        onSettingChange: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
        getInventory: () => game.inventory,
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => game.price } }));
vi.mock('../../utils/ironcow-valuation.js', () => ({
    ironCowBook: () => game.ironCow,
    cannotBuy: () => game.cannotBuy === true,
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (...args) => calls.market.push(args),
}));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: () => {},
        setQuantity: (...args) => calls.quantity.push(args),
        setPendingCalculation: (fn, options) => calls.pending.push([fn(), options]),
        cleanup: () => {},
    }),
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => game.testerOn,
    testerShopCoinCost: () => game.shopCost,
}));
vi.mock('../../utils/tester-shop-nav.js', () => ({
    findShopTab: () => null,
    openShopTab: async () => null,
    openTesterShopPage: async () => {
        calls.openShop++;
        return document.createElement('div');
    },
    setShopFilter: (...args) => calls.filter.push(args),
}));

const sections = vi.hoisted(() => ({ made: [], updates: [], disposed: [] }));
vi.mock('./book-transmute-section.js', () => ({
    // A stand-in that records what the dictionary asks of it: the section itself has its own tests
    createTransmuteSection: ({ targetHrid }) => {
        if (!sections.covered?.includes(targetHrid)) return null;
        const element = document.createElement('div');
        element.className = 'tillLevelTransmute';
        sections.made.push(targetHrid);
        return {
            element,
            update: (n) => {
                sections.updates.push(n);
                if (sections.failUpdate) throw new Error('section failed');
            },
            refreshDefaults: () => {},
            dispose: () => sections.disposed.push(targetHrid),
        };
    },
    disposeTransmuteSections: () => {},
}));

const { default: abilityBookCalculator } = await import('./ability-book-calculator.js');

/** Each level costs 1,000 more experience than the last, up to the level 200 cap */
const table = [0, 0];
for (let level = 2; level <= 200; level++) table[level] = table[level - 1] + 1000;

beforeEach(() => {
    game.data = {
        levelExperienceTable: table,
        itemDetailMap: { '/items/poke': { name: 'Poke' } },
    };
    game.price = { ask: 100, bid: 90 };
    game.testerOn = false;
    game.shopCost = 0;
    game.inventory = [];
    game.ironCow = null;
    game.cannotBuy = false;
    calls.market.length = 0;
    calls.filter.length = 0;
    calls.quantity.length = 0;
    calls.pending.length = 0;
    calls.openShop = 0;
    document.body.innerHTML = '';
});

/** A bare Item Dictionary panel, standing in for the real modal content */
const panel = () => document.createElement('div');

describe('the level 200 cap', () => {
    test('an ability already at the cap reads as maxed, not as needing zero books', async () => {
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 200, xp: table[200] }, 500, '/items/poke');

        const text = el.textContent;
        expect(text).toContain('max');
        // Not the old behaviour: null coerced to 0 read as "Books needed: 0",
        // which said "buy nothing" rather than "cannot go further"
        expect(text).not.toContain('Books needed: 0');
        expect(text).not.toContain('NaN');
    });

    test('a maxed ability gets no level input to mistype 201 into', async () => {
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 200, xp: table[200] }, 500, '/items/poke');

        expect(el.querySelector('#tillLevelInput')).toBeNull();
    });

    test('an ability one level below the cap still shows a normal calculator', async () => {
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 199, xp: table[199] }, 500, '/items/poke');

        const input = el.querySelector('#tillLevelInput');
        expect(input).not.toBeNull();
        expect(input.value).toBe('200');
        // 1,000 experience to level 200 at 500 a book
        expect(el.textContent).toContain('Books needed: 2');
    });
});

describe('books already in the bag', () => {
    const bag = (count, extra = {}) => ({
        itemHrid: '/items/poke',
        count,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
        ...extra,
    });

    test('held books come off the count, the cost and the quantity the button buys', async () => {
        game.inventory = [bag(1)];
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 199, xp: table[199] }, 500, '/items/poke');

        // 1,000 experience at 500 a book is 2 books; one is already held
        expect(el.textContent).toContain('Books needed: 1');
        expect(el.textContent).toContain('1 held');
        expect(el.textContent).toContain('Cost: 100 / 90');
        el.querySelector('button').click();
        await Promise.resolve();
        expect(calls.quantity[0][0]).toBe(1);
    });

    test('a transmute section that fails never leaves the count on the level before', async () => {
        game.inventory = [bag(3)];
        sections.covered = ['/items/poke'];
        sections.failUpdate = true;
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const el = panel();
            await abilityBookCalculator.injectCalculator(el, { level: 1, xp: 0 }, 500, '/items/poke');
            const input = el.querySelector('#tillLevelInput');
            input.value = '3';
            input.dispatchEvent(new Event('change'));
            // Level 3 is at 2,000: 4 books, 3 held
            expect(el.querySelector('#tillLevelNumber').textContent).toContain('Books needed: 1');
            expect(errors).toHaveBeenCalled();
        } finally {
            sections.failUpdate = false;
            sections.covered = undefined;
            errors.mockRestore();
        }
    });

    test('a retargeted level keeps counting them off', async () => {
        game.inventory = [bag(3)];
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 1, xp: 0 }, 500, '/items/poke');

        const input = el.querySelector('#tillLevelInput');
        input.value = '3';
        input.dispatchEvent(new Event('change'));
        // Level 3 is at 2,000: 4 books, 3 held
        expect(el.querySelector('#tillLevelNumber').textContent).toContain('Books needed: 1');
    });

    test('a listed copy or an empty bag changes nothing', async () => {
        game.inventory = [bag(5, { itemLocationHrid: '/item_locations/market_listing' })];
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 199, xp: table[199] }, 500, '/items/poke');

        expect(el.textContent).toContain('Books needed: 2');
        expect(el.textContent).not.toContain('held');
    });
});

describe('the Tester shop as the buy side', () => {
    /** A calculator one level short of 10: 1,000 experience, 2 books at 500 each */
    const build = async () => {
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 9, xp: table[9] }, 500, '/items/poke');
        return el;
    };

    /** The panel's buy button, whatever it currently calls itself */
    const buyButton = (el) => Array.from(el.querySelectorAll('button')).find((b) => /buy/i.test(b.textContent));

    /** Let the click handler's awaits run out */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    test('a real ability book with no market quote is not costed as free', async () => {
        game.testerOn = false;
        game.shopCost = 0;
        game.price = null;
        game.data.itemDetailMap['/items/puncture'] = {
            hrid: '/items/puncture',
            name: 'Puncture',
            categoryHrid: '/item_categories/ability_book',
            abilityBookDetail: {
                abilityHrid: '/abilities/puncture',
                levelRequirements: [{ skillHrid: '/skills/intelligence', level: 50 }],
                experienceGain: 500,
            },
        };
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 1, xp: 0 }, 500, '/items/puncture');

        expect(el.textContent).toContain('Cost: no market quote');
        expect(el.textContent).not.toContain('Cost: 0 / 0');
    });

    test('with the setting off the cost is the market quote and the button says marketplace', async () => {
        const el = await build();

        // 2 books at ask 100 / bid 90
        expect(el.textContent).toContain('Cost: 200 / 180 (ask / bid)');
        expect(buyButton(el).textContent).toBe('Buy on Marketplace');
    });

    test('with the setting off the button still goes to the marketplace', async () => {
        const el = await build();
        buyButton(el).click();
        await settle();

        expect(calls.market).toEqual([['/items/poke']]);
        expect(calls.openShop).toBe(0);
    });

    test('a book the shop does not sell is untouched by the setting', async () => {
        game.testerOn = true;
        game.shopCost = 0;
        const el = await build();
        buyButton(el).click();
        await settle();

        expect(el.textContent).toContain('Cost: 200 / 180 (ask / bid)');
        expect(buyButton(el).textContent).toBe('Buy on Marketplace');
        expect(calls.market).toEqual([['/items/poke']]);
    });

    test('a book the shop sells cheaper is costed at the shop, and says so', async () => {
        game.testerOn = true;
        game.shopCost = 10;
        const el = await build();

        // Both columns are buy-side, and 10 beats both the ask and the bid
        expect(el.textContent).toContain('Cost: 20 (Tester shop)');
        expect(el.textContent).not.toContain('(ask / bid)');
    });

    test('the shop floors only the column it beats', async () => {
        game.testerOn = true;
        game.shopCost = 95; // under the ask of 100, over the bid of 90
        const el = await build();

        expect(el.textContent).toContain('Cost: 190 / 180 (shop / bid)');
    });

    test('a shop dearer than the market does not raise the cost', async () => {
        game.testerOn = true;
        game.shopCost = 500;
        const el = await build();

        expect(el.textContent).toContain('Cost: 200 / 180 (ask / bid)');
    });

    test('the recomputed cost after a level change keeps the shop floor', async () => {
        game.testerOn = true;
        game.shopCost = 10;
        const el = await build();
        const input = el.querySelector('#tillLevelInput');
        input.value = '11';
        input.dispatchEvent(new Event('change'));

        // Two levels, 2,000 experience, 4 books
        expect(el.textContent).toContain('Books needed: 4');
        expect(el.textContent).toContain('Cost: 40 (Tester shop)');
    });

    test('a book the shop sells routes the button to the Tester tab with the quantity armed', async () => {
        game.testerOn = true;
        game.shopCost = 10;
        const el = await build();
        const button = buyButton(el);
        expect(button.textContent).toBe('Buy in Tester shop');

        button.click();
        await settle();

        expect(calls.openShop).toBe(1);
        expect(calls.filter).toEqual([['Poke']]);
        expect(calls.pending).toEqual([[2, { itemHrid: '/items/poke' }]]);
        // The shop replaces the marketplace, it does not follow it
        expect(calls.market).toEqual([]);
    });

    test('the button presses no buy control of its own on either path', async () => {
        const clicked = [];
        const card = document.createElement('div');
        card.textContent = 'Poke';
        card.addEventListener('click', () => clicked.push('card'));
        const buy = document.createElement('button');
        buy.textContent = 'Buy';
        buy.addEventListener('click', () => clicked.push('buy'));
        document.body.append(card, buy);

        game.testerOn = true;
        game.shopCost = 10;
        const shopPanel = await build();
        buyButton(shopPanel).click();
        await settle();

        game.testerOn = false;
        const marketPanel = await build();
        buyButton(marketPanel).click();
        await settle();

        expect(clicked).toEqual([]);
    });
});

describe('an Iron Cow valuing items at Vendor or Best', () => {
    test('a book is costed at its Iron Cow value, not the order book it cannot trade on', async () => {
        game.price = { ask: 100, bid: 90 };
        game.ironCow = { ask: 7, bid: 7, source: 'vendor' };
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 9, xp: table[9] }, 500, '/items/poke');

        expect(el.textContent).toContain('Cost: 14 (Iron Cow vendor value)');
        expect(el.textContent).not.toContain('200');
    });

    test('a cheaper Tester shop price still floors it', async () => {
        game.ironCow = { ask: 70, bid: 70, source: 'coinify' };
        game.testerOn = true;
        game.shopCost = 20;
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 9, xp: table[9] }, 500, '/items/poke');

        expect(el.textContent).toContain('Cost: 40 (Tester shop)');
    });

    test('no Iron Cow value (a market character, or the Market valuation) keeps the order book', async () => {
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 9, xp: table[9] }, 500, '/items/poke');

        expect(el.textContent).toContain('Cost: 200 / 180 (ask / bid)');
    });
});

describe('an item that is not an ability book', () => {
    const essence = (name) => ({
        name,
        alchemyDetail: {
            bulkMultiplier: 10,
            transmuteSuccessRate: 0.7,
            transmuteDropTable: ['abyssal_essence', 'golem_essence', 'twilight_essence'].map((n) => ({
                itemHrid: `/items/${n}`,
                dropRate: 0.333333,
                minCount: 1,
                maxCount: 1,
            })),
        },
    });
    const gear = (name, hrid) => ({
        name,
        alchemyDetail: {
            bulkMultiplier: 1,
            transmuteSuccessRate: 0.5,
            transmuteDropTable: [
                { itemHrid: hrid, dropRate: 0.9, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/star_fragment', dropRate: 0.1, minCount: 1, maxCount: 1 },
            ],
        },
    });
    beforeEach(() => {
        game.data = {
            levelExperienceTable: table,
            abilityDetailMap: { '/abilities/poke': {} },
            itemDetailMap: {
                '/items/abyssal_essence': essence('Abyssal Essence'),
                '/items/golem_essence': essence('Golem Essence'),
                '/items/twilight_essence': essence('Twilight Essence'),
                '/items/rock': { name: 'Rock' },
                '/items/star_fragment': { name: 'Star Fragment' },
                '/items/gear_a': gear('Gear A', '/items/gear_a'),
                '/items/gear_b': gear('Gear B', '/items/gear_b'),
            },
        };
        sections.covered = ['/items/golem_essence', '/items/star_fragment'];
        sections.made.length = 0;
        sections.updates.length = 0;
        sections.disposed.length = 0;
    });
    const page = (title, listed = []) => {
        const el = panel();
        el.innerHTML =
            `<h1 class="ItemDictionary_title__27cTd">${title}</h1>` +
            `<div class="ItemDictionary_transmutedFrom__x">${listed
                .map(
                    (hrid) =>
                        `<div class="ItemDictionary_item__y"><svg><use href="/static/media/items_sprite.abc.svg#${hrid.split('/').pop()}"></use></svg></div>`
                )
                .join('')}</div>`;
        document.body.appendChild(el);
        return el;
    };

    test('the dictionary moving to another item in the same modal replaces the calculator, or drops it', async () => {
        const el = page('Golem Essence');
        await abilityBookCalculator.handleItemDictionary(el);
        const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
        // The game swaps the item in place (handleOpenItemDictionary): no new modal, only the title changes
        el.querySelector('h1').textContent = 'Star Fragment';
        await flush();
        expect(sections.made).toEqual(['/items/golem_essence', '/items/star_fragment']);
        expect(sections.disposed).toEqual(['/items/golem_essence']);
        expect([...el.querySelectorAll('.tillLevel')].map((c) => c.dataset.itemHrid)).toEqual(['/items/star_fragment']);
        // The handler driven again for the same item (the observer firing too) keeps the one it has
        await abilityBookCalculator.handleItemDictionary(el);
        expect(sections.made).toHaveLength(2);
        // Typing in the calculator is not an item change
        el.querySelector('#tillLevelWant').value = '7';
        el.querySelector('.tillLevel').appendChild(document.createElement('span'));
        await flush();
        expect(sections.made).toHaveLength(2);
        // An item with no transmuting route: the old calculator goes and none comes
        el.querySelector('h1').textContent = 'Rock';
        await flush();
        expect(el.querySelector('.tillLevel')).toBeNull();
        expect(sections.disposed).toEqual(['/items/golem_essence', '/items/star_fragment']);
        // Turning the feature off stops watching
        abilityBookCalculator.disable();
        el.querySelector('h1').textContent = 'Golem Essence';
        await flush();
        expect(el.querySelector('.tillLevel')).toBeNull();
    });

    test('a closed dictionary stops being watched when the next one opens', async () => {
        abilityBookCalculator.disable();
        const first = page('Golem Essence');
        await abilityBookCalculator.handleItemDictionary(first);
        expect(abilityBookCalculator.panelWatchers.has(first)).toBe(true);
        first.remove();
        const second = page('Star Fragment');
        await abilityBookCalculator.handleItemDictionary(second);
        expect([...abilityBookCalculator.panelWatchers.keys()]).toEqual([second]);
    });

    test('an item another item transmutes into gets a Want box and the section, wanting 1 to start', async () => {
        const el = page('Golem Essence');
        await abilityBookCalculator.handleItemDictionary(el);
        expect(sections.made).toEqual(['/items/golem_essence']);
        const want = el.querySelector('#tillLevelWant');
        expect(want.value).toBe('1');
        expect(el.querySelector('.tillLevel .tillLevelTransmute')).not.toBeNull();
        expect(sections.updates).toEqual([1]);
        // No book parts: no level, no buy button
        expect(el.querySelector('#tillLevelInput')).toBeNull();
        expect(el.querySelector('button')).toBeNull();

        // Typing redraws once, after a pause; change and keyup no longer draw on their own
        vi.useFakeTimers();
        try {
            for (const value of ['2', '25']) {
                want.value = value;
                want.dispatchEvent(new Event('input'));
            }
            want.dispatchEvent(new Event('keyup'));
            want.dispatchEvent(new Event('change'));
            expect(sections.updates).toEqual([1]);
            vi.advanceTimersByTime(300);
            expect(sections.updates).toEqual([1, 25]);
            want.value = '0';
            want.dispatchEvent(new Event('input'));
            vi.advanceTimersByTime(300);
            want.value = '';
            want.dispatchEvent(new Event('input'));
            vi.advanceTimersByTime(300);
            expect(sections.updates).toEqual([1, 25, null, null]);
        } finally {
            vi.useRealTimers();
        }

        // A second pass over the same page draws nothing twice
        await abilityBookCalculator.handleItemDictionary(el);
        expect(el.querySelectorAll('.tillLevel')).toHaveLength(1);
    });

    test('an item nothing transmutes into gets nothing', async () => {
        const el = page('Rock');
        await abilityBookCalculator.handleItemDictionary(el);
        expect(el.querySelector('.tillLevel')).toBeNull();
        expect(sections.made).toEqual([]);
    });

    test('a title in another language: the Transmuted From list names the item', async () => {
        const el = page('星光碎片', ['/items/gear_a', '/items/gear_b']);
        await abilityBookCalculator.handleItemDictionary(el);
        expect(sections.made).toEqual(['/items/star_fragment']);
        // The essences list the same three items each, so such a list names no one item: nothing is drawn
        const essences = page('魔像精华', [
            '/items/abyssal_essence',
            '/items/twilight_essence',
            '/items/golem_essence',
        ]);
        await abilityBookCalculator.handleItemDictionary(essences);
        expect(essences.querySelector('.tillLevel')).toBeNull();
    });
});

describe('switching the feature off with a dictionary open', () => {
    test('takes the calculator out of it', async () => {
        const el = panel();
        document.body.appendChild(el);
        await abilityBookCalculator.injectCalculator(el, { level: 1, xp: 0 }, 500, '/items/poke');
        expect(el.querySelector('.tillLevel')).not.toBeNull();

        abilityBookCalculator.disable();

        expect(el.querySelector('.tillLevel')).toBeNull();
    });
});

describe('a character that cannot buy', () => {
    test.each([
        ['cannot buy, no shop', { cannotBuy: true }, false],
        ['cannot buy, shop sells it', { cannotBuy: true, testerOn: true, shopCost: 5 }, true],
        ['can buy', {}, true],
    ])('%s', async (_name, state, offered) => {
        Object.assign(game, state);
        const el = panel();
        await abilityBookCalculator.injectCalculator(el, { level: 9, xp: table[9] }, 500, '/items/poke');

        const shown = [...el.querySelectorAll('button')].filter(
            (b) => /buy/i.test(b.textContent) && b.style.display !== 'none'
        );
        expect(shown).toHaveLength(offered ? 1 : 0);
    });
});
