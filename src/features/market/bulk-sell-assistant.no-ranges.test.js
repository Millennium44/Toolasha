/** @vitest-environment happy-dom
 *
 * What Bulk Sell does with an order book while the game has its price ranges off, on the real band module: every
 * bid can be sold into, so the player is kept out of the ones nobody would mean to take.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    buildEnhancedOrderBooksNoRanges,
    buildOrderBooksNoRanges,
    buildOrderBooksUpdated,
} from '../../__fixtures__/wire/market.js';

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const SPEAR = '/items/furious_spear_refined';

const settings = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({ handlers: new Map(), details: {}, listings: [], lastBooks: null }));
const opened = vi.hoisted(() => []);
/** Whether the game shows no Sell button to insta-sell with */
const instant = vi.hoisted(() => ({ missing: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key],
        getSettingValue: (key, fallback) => settings[key] ?? fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => game.handlers.set(event, handler),
        off: () => {},
        getMarketItemValues: () => ({
            marketValuesVersion: 1,
            marketItemValues: { [CHEESE]: { 0: 1000 }, [MILK]: { 0: 50 } },
        }),
        getItemDetails: () => null,
        getInitClientData: () => ({ itemDetailMap: game.details }),
        getInventory: () => [],
        getMarketListings: () => game.listings,
        getLastOrderBooks: () => game.lastBooks,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'char',
        isItemLocked: () => false,
        isItemFavorite: () => false,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, register: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({
    default: { tryGet: async () => ({ found: false, value: null }), get: async () => null, set: async () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
    marksOf: () => [],
    picksShown: () => true,
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    calculateQueuedMaterialsForAction: () => new Map(),
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    ensureReservationsLoaded: async () => {},
    reservationsReadable: () => true,
    reservedElsewhere: () => 0,
    reservationDetail: () => ({ total: 0, byOwner: [] }),
}));
// No React here: the press lands on the button itself
vi.mock('../../utils/react-click.js', () => ({
    clickThroughReact: (button) => {
        button.click();
        return 'react';
    },
}));
vi.mock('./marketplace-shortcuts.js', () => ({
    default: {
        clickInstantActionButton: (label) => {
            opened.push(`now:${label}`);
            return instant.missing ? Promise.reject(new Error('Timeout')) : new Promise(() => {});
        },
        clickListingButton: (label) => {
            opened.push(`list:${label}`);
            return Promise.resolve();
        },
        findQuantityInput: (modal) => modal.querySelector('div[class*="MarketplacePanel_quantityInputs"] input'),
    },
}));

const { default: bulkSell } = await import('./bulk-sell-assistant.js');
const { default: autoFillPrice } = await import('./auto-fill-price.js');
const { nextPriceDown, setTradedAverageSource, _resetMarketValues } = await import('../../utils/market-values.js');

const arrive = (message) => game.handlers.get('market_item_order_books_updated')(message);
const milkBook = () => buildOrderBooksNoRanges().marketItemOrderBooks.orderBooks[0];
const book = (asks, bids) => ({
    asks: asks.map(([price, quantity]) => ({ price, quantity })),
    bids: bids.map(([price, quantity]) => ({ price, quantity })),
});

beforeEach(() => {
    for (const key of ['SupplyRatio', 'QueueDays', 'MinListingValue', 'MaxSpreadPct', 'MinPatientPremium']) {
        settings[`market_bulkSell${key}`] = 0;
    }
    settings.market_bulkSellVendorCheck = false;
    settings.fillMarketOrderPrice = true;
    settings.market_autoFillSellStrategy = 'match';
    settings.market_priceChecks = true;
    settings.market_skipLowSellOffers = false;
    game.listings = [];
    game.lastBooks = null;
    game.details = {};
    opened.length = 0;
    instant.missing = false;
    bulkSell.state = 'preparing';
    bulkSell._opSeq = 1;
    bulkSell._overrideSeq = null;
    bulkSell.queue = [];
    bulkSell.current = { itemHrid: MILK, enhancementLevel: 0, count: 5 };
});
afterEach(() => {
    bulkSell.state = 'idle';
    bulkSell.current = null;
    _resetMarketValues();
});

describe('Bulk Sell while the price ranges are off', () => {
    test('a bid outside the old guess is sold into, with no word about a range', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        // On a guess of 40 to 60 around 50 the 72 bid was "above the tradable range"
        const { decision } = bulkSell._evaluateBook(milkBook());
        expect(decision.warning).toMatch(/above the tradable range/);

        arrive(buildOrderBooksNoRanges());
        const off = bulkSell._evaluateBook(milkBook());
        expect(off.decision).toMatchObject({ insta: true, price: 72 });
        expect(off.decision.warning).toBeUndefined();
    });

    test('a real low bid counts, where the old guess would have thrown it out', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        bulkSell.current.itemHrid = CHEESE;
        const falling = book([[700, 10]], [[650, 100]]);
        expect(bulkSell._evaluateBook(falling).insta).toBe(false);
        arrive(buildOrderBooksNoRanges());
        expect(bulkSell._evaluateBook(falling).decision).toMatchObject({ insta: true, price: 650 });
    });

    test('an ask above the old guess is what a listing goes in at', () => {
        arrive(buildOrderBooksNoRanges());
        expect(bulkSell._evaluateBook(milkBook()).decision).toMatchObject({ insta: false, price: 84 });
        bulkSell._decideAndOpen(milkBook());
        expect(opened).toEqual(['list:+ New Sell Listing']);
    });

    test('with price checks off every offer is followed as it is, with no warning, and the skip setting does nothing', () => {
        settings.market_priceChecks = false;
        settings.market_skipLowSellOffers = true;
        settings.market_autoFillSellStrategy = 'undercut';
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 50 };
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        const listed = bulkSell._evaluateBook(
            book(
                [
                    [3, 10],
                    [990, 10],
                ],
                []
            )
        ).decision;
        // The offer of 3 is followed, not passed over: the strip names the form's price, one under it
        expect(listed).toMatchObject({ insta: false, price: 2 });
        expect(listed.warning).toBeUndefined();

        settings.market_bulkSellMinListingValue = 1_000_000;
        const sold = bulkSell._evaluateBook(book([[1050, 10]], [[2, 1000]])).decision;
        expect(sold).toMatchObject({ insta: true, price: 2 });
        expect(sold.warning).toBeUndefined();
    });

    test('a bid at a sliver of the usual price is never sold into, and the walk down the book stops above it', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 50 };
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        expect(bulkSell._evaluateBook(book([[1050, 10]], [[1, 1000]])).insta).toBe(false);

        const walked = bulkSell._evaluateBook(
            book(
                [[1050, 10]],
                [
                    [990, 10],
                    [900, 10],
                    [1, 1000],
                ]
            )
        );
        expect(walked.decision).toMatchObject({ insta: true, price: 900 });
        expect(walked.decision.reason).toContain('book still short');
    });

    test('only such bids and no asks: skipped, and the reason says why', () => {
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 50 };
        const skip = vi.spyOn(bulkSell, '_skip').mockImplementation(() => {});
        arrive(buildOrderBooksNoRanges());
        bulkSell._decideAndOpen(book([], [[1, 1000]]));
        expect(skip).toHaveBeenLastCalledWith('only bids far below the usual price');
        bulkSell._decideAndOpen(book([], []));
        expect(skip).toHaveBeenLastCalledWith('no orders');
        bulkSell._decideAndOpen(null);
        expect(skip).toHaveBeenLastCalledWith('no orders');
        skip.mockRestore();
    });

    test('a lone silly ask does not make a small stack worth listing, and a listing beside one is warned about', () => {
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
        const silly = book([[1_000_000_000, 1]], [[990, 100]]);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        settings.market_bulkSellMinListingValue = 1_000_000;
        // Sold at once, and still told: the book does not agree with itself
        const sold = bulkSell._evaluateBook(silly);
        expect(sold.decision).toMatchObject({ insta: true, price: 990 });
        expect(sold.decision.warning).toMatch(/far above the usual price/);

        settings.market_bulkSellMinListingValue = 0;
        const listed = bulkSell._evaluateBook(silly);
        expect(listed.decision).toMatchObject({ insta: false, price: 1_000_000_000 });
        expect(listed.decision.warning).toMatch(/far above the usual price/);
    });

    test('the strip prints the warning before a listing, and when an insta-sell falls back to one', async () => {
        vi.spyOn(bulkSell, '_watchClose').mockImplementation(() => {});
        vi.spyOn(bulkSell, '_render').mockImplementation(() => {});
        const silly = book([[1_000_000_000, 1]], [[990, 100]]);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        for (const fallsBack of [false, true]) {
            opened.length = 0;
            instant.missing = fallsBack;
            settings.market_bulkSellMinListingValue = fallsBack ? 1_000_000 : 0;
            bulkSell.state = 'preparing';
            bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5, name: 'Cheese' };
            bulkSell._decideAndOpen(silly);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(opened.at(-1)).toBe('list:+ New Sell Listing');
            expect(opened).toHaveLength(fallsBack ? 2 : 1);
            expect(bulkSell.state).toBe('awaiting_confirm');
            const { headline, detail, urgent } = bulkSell._statusParts();
            expect(urgent).toBe(true);
            expect(headline).toMatch(/^⚠ .*List/);
            expect(detail).toContain('far above the usual price: check the price before you sell');
        }
        vi.restoreAllMocks();
    });

    test('the vendor is weighed against what the ask is worth, not what it says', () => {
        settings.market_bulkSellVendorCheck = true;
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
        game.details = { [CHEESE]: { sellPrice: 5000 } };
        const vendor = vi.spyOn(bulkSell, '_openVendorSell').mockReturnValue(true);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[1_000_000_000, 1]], [])))).toBe(true);
        vendor.mockRestore();
    });

    describe('a book that would sell at a sliver of the worth', () => {
        const at = (hrid, count = 5) => {
            settings.market_bulkSellMinListingValue = 1e12;
            bulkSell.current = { itemHrid: hrid, enhancementLevel: 0, count, name: 'Thing' };
            arrive(buildOrderBooksNoRanges());
        };

        test('two agreeing sides near nothing do not outvote the trades: listed, never sold at 2', () => {
            settings.market_skipLowSellOffers = true;
            at(CHEESE);
            setTradedAverageSource(() => 1000);
            const { decision } = bulkSell._evaluateBook(
                book(
                    [
                        [3, 1],
                        [1000, 900],
                    ],
                    [[2, 100000]]
                )
            );
            expect(decision).toMatchObject({ insta: false, price: 1000 });
            expect(decision.warning).toMatch(/far lower sell offer was skipped/);
        });

        test('an average pushed down by a few cheap trades does not lower the floor', () => {
            at(CHEESE);
            setTradedAverageSource(() => 2);
            const { decision } = bulkSell._evaluateBook(book([[1000, 10]], [[2, 100000]]));
            expect(decision).toMatchObject({ insta: false, price: 1000 });
            expect(decision.warning).toMatch(/recent trades and the game’s own value are far apart/);
        });

        test('a lone bid or ask with nothing to judge it by is followed, and the strip says so', () => {
            for (const [lone, expected] of [
                [book([], [[2, 100]]), { insta: true, price: 2 }],
                [book([[2, 100]], []), { insta: false, price: 2 }],
            ]) {
                at(SPEAR);
                bulkSell.decision = bulkSell._evaluateBook(lone).decision;
                expect(bulkSell.decision).toMatchObject(expected);
                bulkSell.state = 'awaiting_confirm';
                const { headline, detail, urgent } = bulkSell._statusParts();
                expect(urgent).toBe(true);
                expect(headline).toMatch(/^⚠ /);
                expect(detail).toContain('Nothing says what this usually sells for: check the price before you sell');
            }
        });

        test('nor does the vendor buy it because the only ask is a sliver', () => {
            at(CHEESE);
            settings.market_bulkSellVendorCheck = true;
            game.details = { [CHEESE]: { sellPrice: 5 } };
            const vendor = vi.spyOn(bulkSell, '_openVendorSell').mockReturnValue(true);
            expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[3, 1]], [])))).toBe(false);
            // With nothing to judge by the vendor is weighed against the ask as it is, and the doubt goes along
            at(SPEAR);
            game.details = { [SPEAR]: { sellPrice: 5 } };
            expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[3, 1]], [])))).toBe(true);
            expect(vendor).toHaveBeenLastCalledWith(5, 2, expect.stringMatching(/nothing says/));
            vendor.mockRestore();
        });
    });

    describe('a lowest ask at a sliver of the worth is passed over, with the skip setting on', () => {
        beforeEach(() => {
            settings.market_skipLowSellOffers = true;
        });
        const cheese = (count = 5) => {
            bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count, name: 'Cheese' };
            arrive(buildOrderBooksNoRanges());
        };
        const listed = (asks, bids = []) => bulkSell._evaluateBook(book(asks, bids)).decision;
        const SKIPPED = 'a far lower sell offer was skipped: check the price before you sell';

        test.each([
            ['one such ask', [[3, 1]]],
            [
                'several',
                [
                    [3, 1],
                    [4, 2],
                    [5, 40],
                ],
            ],
        ])('%s: the next ask decides, undercut only as the player lists', (_label, low) => {
            cheese();
            const asks = [...low, [990, 10], [1000, 10]];
            expect(listed(asks)).toMatchObject({ insta: false, price: 990, warning: SKIPPED });
            settings.market_autoFillSellStrategy = 'undercut';
            expect(listed(asks)).toMatchObject({ insta: false, price: nextPriceDown(990), warning: SKIPPED });
            expect(nextPriceDown(990)).toBeLessThan(990);
            // The strategy belongs to the fill: with that off nothing undercuts
            settings.fillMarketOrderPrice = false;
            expect(listed(asks)).toMatchObject({ price: 990 });
        });

        test('nothing else on the book: the usual price, the higher of the average and the value', () => {
            cheese();
            expect(listed([[3, 1]])).toMatchObject({ insta: false, price: 1000, warning: SKIPPED });
            setTradedAverageSource(() => 2);
            expect(listed([[3, 1]], [[2, 9]])).toMatchObject({ insta: false, price: 1000 });
            // Snapped down onto the price grid, which steps by 4 here
            setTradedAverageSource(() => 1101.5);
            expect(listed([[3, 1]])).toMatchObject({ price: 1100 });
        });

        test('my own ask down there is passed over like any other, and my own next one is matched', () => {
            settings.market_autoFillSellStrategy = 'undercut';
            cheese();
            const mine = (id) => ({
                id,
                status: '/market_listing_status/active',
                isSell: true,
                orderQuantity: 10,
                filledQuantity: 0,
            });
            const rows = {
                asks: [
                    { listingId: 1, price: 3, quantity: 1 },
                    { listingId: 2, price: 990, quantity: 1 },
                ],
                bids: [],
            };
            game.listings = [mine(1)];
            expect(bulkSell._evaluateBook(rows).decision.price).toBe(nextPriceDown(990));
            game.listings = [mine(1), mine(2)];
            expect(bulkSell._evaluateBook(rows).decision.price).toBe(990);
        });

        test('a next ask far above the usual price is not followed either: the usual price stands', () => {
            cheese();
            const { price, warning } = listed([
                [3, 1],
                [1_000_000, 1],
            ]);
            expect(price).toBe(1000);
            expect(warning).toBe(SKIPPED);
        });

        test('with the ranges on, or nothing to judge by, the lowest ask is followed as before', () => {
            const asks = [
                [3, 1],
                [990, 10],
            ];
            cheese();
            arrive(buildOrderBooksUpdated());
            // The band's own clamp, and no word about a skipped offer
            const on = bulkSell._evaluateBook(book(asks, []));
            expect(on.decision.price).toBe(on.askPrice);
            expect(on.decision).not.toHaveProperty('warning');
            expect(on.decision).not.toHaveProperty('listFloor');
            arrive(buildOrderBooksNoRanges());
            bulkSell.current.itemHrid = SPEAR;
            expect(listed(asks)).toMatchObject({ insta: false, price: 3 });
        });

        describe('in the form', () => {
            /** The game's listing form: the price is text until clicked, and Enter is what makes a draft the price */
            const gameForm = (
                kind = 'Sell Listing',
                { best = 3, level = null, short = false, snap = 1, wakeMs = 0 } = {}
            ) => {
                const modal = document.createElement('div');
                modal.className = 'Modal_modalContainer__1';
                modal.innerHTML = `<div class="MarketplacePanel_header__1">${kind}</div>
                    <div class="Item_itemContainer__1"><svg><use href="/s.svg#cheese"></use></svg></div>
                    ${level === null ? '' : `<div><div>Enhancement Level</div><div><input type="text" value="${level}"></div></div>`}
                    <div>Best Sell Offer: <span class="MarketplacePanel_bestPrice__1">${best}</span></div>
                    <div class="MarketplacePanel_inputContainer__1"><div class="MarketplacePanel_quantityInputs__1"><input value="1"></div></div>
                    <div class="MarketplacePanel_inputContainer__1"><div class="MarketplacePanel_priceInputs__1">
                        <div class="MarketplacePanel_buttonContainer__1"><button>-</button></div>
                        <div class="MarketplacePanel_input__1"></div>
                        <div class="MarketplacePanel_buttonContainer__1"><button>+</button></div>
                    </div></div>
                    <button class="Button_sell__1">Post Sell Listing</button>`;
                const cell = modal.querySelector('.MarketplacePanel_input__1');
                const form = { modal, price: best, sold: [] };
                form.setBest = (value) => {
                    best = value;
                };
                form.setPrice = (value) => {
                    form.price = value;
                    draw();
                };
                const draw = () => {
                    // The sleeping control abbreviates the price; only the woken input has it exactly
                    const text = short ? `${(form.price / 1e6).toFixed(2)}M` : form.price;
                    cell.innerHTML = `<div class="MarketplacePanel_priceDisplay__1">${text}</div>`;
                    const display = cell.firstChild;
                    display.addEventListener('click', () => {
                        const wake = () => {
                            if (display.isConnected) cell.innerHTML = `<input value="${form.price}">`;
                        };
                        // Infinity: a control that never gives its input up
                        if (!wakeMs) wake();
                        else if (Number.isFinite(wakeMs)) setTimeout(wake, wakeMs);
                    });
                };
                cell.addEventListener('keydown', (event) => {
                    if (event.key !== 'Enter') return;
                    form.price = Number(cell.querySelector('input').value);
                    form.price -= form.price % snap;
                    // The game may work the quantity out again for a new price
                    modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '1';
                    draw();
                });
                modal.querySelector('.MarketplacePanel_bestPrice__1').addEventListener('click', () => {
                    form.price = best - (best % snap);
                    draw();
                });
                modal
                    .querySelector('.Button_sell__1')
                    .addEventListener('click', () =>
                        form.sold.push([
                            Number(modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value),
                            form.price,
                        ])
                    );
                // The game's own step button
                modal.querySelector('.MarketplacePanel_buttonContainer__1 button').addEventListener('click', () => {
                    form.price = nextPriceDown(form.price);
                    draw();
                });
                draw();
                document.body.appendChild(modal);
                return form;
            };
            /** The step's form as it opens, seen by both features that fill it */
            const open = async (count = 25) => {
                cheese(count);
                const low = book(
                    [
                        [3, 1],
                        [4, 1],
                        [5, 1],
                        [990, 10],
                    ],
                    []
                );
                game.lastBooks = { marketItemOrderBooks: { itemHrid: CHEESE, orderBooks: [low] } };
                bulkSell._decideAndOpen(low);
                await vi.advanceTimersByTimeAsync(0);
                expect(bulkSell.state).toBe('awaiting_confirm');
                const form = gameForm();
                bulkSell._onModal(form.modal);
                autoFillPrice.handleOrderModal(form.modal);
                return form;
            };

            const confirm = async () => {
                bulkSell._onConfirmClick();
                await vi.advanceTimersByTimeAsync(20);
            };

            beforeEach(() => {
                vi.useFakeTimers();
                vi.spyOn(bulkSell, '_watchClose').mockImplementation(() => {});
                vi.spyOn(bulkSell, '_render').mockImplementation(() => {});
                vi.spyOn(bulkSell, '_syncLiveCountForConfirm').mockReturnValue(true);
                bulkSell.confirmNote = '';
                bulkSell._confirmedStep = null;
            });
            afterEach(() => {
                bulkSell._clearTransient();
                autoFillPrice.timerRegistry.clearAll();
                vi.restoreAllMocks();
                vi.useRealTimers();
                document.body.innerHTML = '';
            });

            test.each([
                ['match', true, 990],
                ['undercut', true, 988],
                ['match', false, 990],
            ])('fill set to %s (on: %s): a stack of 25 is posted at %i', async (strategy, fillOn, price) => {
                settings.market_autoFillSellStrategy = strategy;
                settings.fillMarketOrderPrice = fillOn;
                const form = await open();
                await vi.advanceTimersByTimeAsync(1000);
                expect(form.price).toBe(price);
                expect(bulkSell._statusParts().headline).toContain(`List 25× Cheese @ ${price}`);
                await confirm();
                expect(form.sold).toEqual([[25, price]]);
            });

            test('Confirm pressed before the price is in sells nothing, and the next press sells at it', async () => {
                const form = await open();
                await vi.advanceTimersByTimeAsync(130);
                expect(form.price).toBe(3);
                await confirm();
                expect(form.sold).toEqual([]);
                expect(bulkSell.confirmNote).toMatch(/the form still says 3, not 990; press again/);
                await vi.advanceTimersByTimeAsync(1000);
                await confirm();
                expect(form.sold).toEqual([[25, 990]]);
            });

            test('a price the player types stays, even down there, and Confirm takes it', async () => {
                const form = await open();
                await vi.advanceTimersByTimeAsync(130);
                form.modal.querySelector('.MarketplacePanel_priceDisplay__1').click();
                const input = form.modal.querySelector('.MarketplacePanel_priceInputs__1 input');
                input.value = '7';
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                await vi.advanceTimersByTimeAsync(2000);
                expect(form.price).toBe(7);
                form.modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '25';
                await confirm();
                expect(form.sold).toEqual([[25, 7]]);
            });

            describe('the button that takes the skipped offer', () => {
                const stripButton = () => {
                    const box = document.createElement('div');
                    bulkSell._renderOverrideButton(box);
                    return box.querySelector('button');
                };

                test('fills the open form and the step, and the watchers leave it', async () => {
                    settings.market_autoFillSellStrategy = 'undercut';
                    const form = await open();
                    await vi.advanceTimersByTimeAsync(1000);
                    expect(form.price).toBe(988);
                    const button = stripButton();
                    expect(button.type).toBe('button');
                    expect(button.textContent).toBe('Use 2');
                    expect(form.modal.querySelector('.mwi-sell-price-note button')).toBeNull();
                    button.click();
                    await vi.advanceTimersByTimeAsync(2000);
                    expect(form.price).toBe(2);
                    expect(bulkSell.decision).toMatchObject({ insta: false, price: 2 });
                    expect(bulkSell.decision.listFloor).toBeUndefined();
                    expect(bulkSell._statusParts().headline).toContain('@ 2');
                    expect(bulkSell._statusParts().detail).toMatch(/lowest sell offer is far below/i);
                    expect(bulkSell._statusParts().detail).not.toMatch(/skipped/);
                    expect(stripButton()).toBeNull();
                    await confirm();
                    expect(form.sold).toEqual([[25, 2]]);
                });

                test('the same step’s form opened again keeps it, and the next step is guarded again', async () => {
                    const form = await open();
                    await vi.advanceTimersByTimeAsync(1000);
                    stripButton().click();
                    await vi.advanceTimersByTimeAsync(500);
                    form.modal.remove();
                    const again = gameForm();
                    bulkSell._onModal(again.modal);
                    autoFillPrice.handleOrderModal(again.modal);
                    await vi.advanceTimersByTimeAsync(1000);
                    expect(again.price).toBe(3);

                    const { current, _book: kept } = bulkSell;
                    bulkSell._clearTransient();
                    Object.assign(bulkSell, { state: 'preparing', current });
                    const next = bulkSell._evaluateBook(kept).decision;
                    expect(next).toMatchObject({ price: 990, listFloor: expect.any(Number) });
                });

                test('a bigger stack keeps the override a listing, and never sells into a far too low bid', async () => {
                    await open();
                    await vi.advanceTimersByTimeAsync(1000);
                    stripButton().click();
                    settings.market_bulkSellMinListingValue = 1e12;
                    const low = { asks: [{ price: 3, quantity: 1 }], bids: [{ price: 2, quantity: 100000 }] };
                    expect(bulkSell._evaluateBook(low).decision).toMatchObject({ insta: false, price: 3 });
                });

                test('a book that moved redraws and fills nothing', async () => {
                    const form = await open();
                    await vi.advanceTimersByTimeAsync(1000);
                    const button = stripButton();
                    game.lastBooks.marketItemOrderBooks.orderBooks[0].asks[0].price = 2;
                    button.click();
                    await vi.advanceTimersByTimeAsync(500);
                    expect(form.price).toBe(990);
                    expect(bulkSell.decision.listFloor).toEqual(expect.any(Number));
                    expect(stripButton().textContent).toBe('Use 2');
                });

                test('the setting switched off takes the button away', async () => {
                    await open();
                    await vi.advanceTimersByTimeAsync(1000);
                    settings.market_skipLowSellOffers = false;
                    expect(stripButton()).toBeNull();
                });
            });

            test.each([
                ['match', 990],
                ['undercut', 988],
            ])('price auto-fill arriving late (%s) does not leave the form at the bait', async (strategy, price) => {
                settings.market_autoFillSellStrategy = strategy;
                cheese(25);
                const low = book(
                    [
                        [3, 1],
                        [990, 10],
                    ],
                    []
                );
                game.lastBooks = { marketItemOrderBooks: { itemHrid: CHEESE, orderBooks: [low] } };
                bulkSell._decideAndOpen(low);
                await vi.advanceTimersByTimeAsync(0);
                const form = gameForm();
                bulkSell._onModal(form.modal);
                await vi.advanceTimersByTimeAsync(400);
                autoFillPrice.handleOrderModal(form.modal);
                await vi.advanceTimersByTimeAsync(1500);
                expect(form.price).toBe(price);
            });

            describe('the form posts what the strip says, or nothing', () => {
                /** The step decided on one book, with its form opening when the game's newest offer is `best` */
                const start = async (rows, { count = 25, level = 0, best, later, ...look } = {}) => {
                    bulkSell.current = { itemHrid: CHEESE, enhancementLevel: level, count, name: 'Cheese' };
                    const decided = book(rows.asks, rows.bids ?? []);
                    const orderBooks = [];
                    orderBooks[level] = decided;
                    game.lastBooks = { marketItemOrderBooks: { itemHrid: CHEESE, orderBooks } };
                    bulkSell._decideAndOpen(decided);
                    await vi.advanceTimersByTimeAsync(0);
                    if (later) orderBooks[level] = book(later, rows.bids ?? []);
                    const form = gameForm('Sell Listing', {
                        best: best ?? (later ?? rows.asks)[0][0],
                        level: level || null,
                        ...look,
                    });
                    autoFillPrice.handleOrderModal(form.modal);
                    bulkSell._onModal(form.modal);
                    return form;
                };
                const settle = () => vi.advanceTimersByTimeAsync(1500);
                const type = async (form, price) => {
                    form.modal.querySelector('.MarketplacePanel_priceDisplay__1').click();
                    const input = form.modal.querySelector('.MarketplacePanel_priceInputs__1 input');
                    input.value = String(price);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                    await settle();
                    form.modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '25';
                };
                const useButton = () => {
                    const box = document.createElement('div');
                    bulkSell._renderOverrideButton(box);
                    return box.querySelector('button');
                };
                const vendorPays = (price, checked = true) => {
                    settings.market_bulkSellVendorCheck = checked;
                    game.details = { [CHEESE]: { sellPrice: price } };
                };

                beforeEach(() => {
                    settings.market_skipLowSellOffers = false;
                    arrive(buildOrderBooksNoRanges());
                });

                test.each([
                    [1, true, 0],
                    [400, true, 0],
                    [400, false, 0],
                    [400, true, 5],
                ])(
                    'an ask of %i under the vendor’s 500 (check %s, +%i) is never posted',
                    async (ask, checked, level) => {
                        vendorPays(500, checked);
                        setTradedAverageSource(() => 1000);
                        const form = await start({ asks: [[ask, 1]] }, { level });
                        await settle();
                        expect(bulkSell._statusParts()).toMatchObject({
                            headline: '⚠ Cheese: the lowest sell offer, after tax, is below what the vendor pays',
                            detail: expect.stringContaining('Type a price in the form, or press Skip.'),
                            urgent: true,
                        });
                        await confirm();
                        await settle();
                        await confirm();
                        expect(form.sold).toEqual([]);
                        expect(bulkSell.confirmNote).toContain(
                            'after tax, is below what the vendor pays; type a price in the form, or Skip'
                        );
                        await type(form, 900);
                        await confirm();
                        expect(form.sold).toEqual([[25, 900]]);
                    }
                );

                test('undercut never steps onto a refused bid: strip, form and sale are all the ask', async () => {
                    settings.market_autoFillSellStrategy = 'undercut';
                    const form = await start({ asks: [[3, 1]], bids: [[2, 100000]] });
                    await settle();
                    expect(bulkSell._statusParts().headline).toMatch(/List 25× Cheese @ 3$/);
                    expect(form.price).toBe(3);
                    await confirm();
                    expect(form.sold).toEqual([[25, 3]]);
                });

                test('a crossed book: an ask under a refused bid is posted only as a typed price', async () => {
                    const form = await start({ asks: [[3, 3]], bids: [[5, 100]] });
                    await settle();
                    await confirm();
                    expect(form.sold).toEqual([]);
                    expect(bulkSell.confirmNote).toContain('at or under a buy offer far below the usual price');
                });

                test('a bid arriving over the price before the press stops it', async () => {
                    const form = await start({ asks: [[400, 3]], bids: [[2, 100]] });
                    await settle();
                    game.lastBooks.marketItemOrderBooks.orderBooks[0] = book([[400, 3]], [[450, 100]]);
                    await confirm();
                    expect(form.sold).toEqual([]);
                    expect(bulkSell.confirmNote).toContain('a buy offer of 450');
                });

                test.each([
                    ['match', 990],
                    ['undercut', 988],
                ])(
                    'a bait arriving before the form opens (%s): nothing but the strip’s price',
                    async (strategy, price) => {
                        settings.market_autoFillSellStrategy = strategy;
                        const form = await start(
                            { asks: [[990, 10]] },
                            {
                                later: [
                                    [3, 1],
                                    [990, 10],
                                ],
                            }
                        );
                        await vi.advanceTimersByTimeAsync(130);
                        await confirm();
                        expect(form.sold).toEqual([]);
                        await settle();
                        expect(form.price).toBe(price);
                        expect(bulkSell._statusParts().headline).toMatch(new RegExp(`@ ${price}$`));
                        await confirm();
                        expect(form.sold).toEqual([[25, price]]);
                    }
                );

                test('match, skipping, a bait above a group that drops before the form opens', async () => {
                    settings.market_skipLowSellOffers = true;
                    const group = [
                        [400, 1],
                        [401, 1],
                        [402, 1],
                        [403, 1],
                        [404, 1],
                    ];
                    const form = await start({ asks: [[1, 1], ...group] }, { later: [[3, 1], ...group] });
                    await settle();
                    expect(form.price).toBe(400);
                    await confirm();
                    expect(form.sold).toEqual([[25, 400]]);
                });

                test('Confirm straight after "Use N" posts nothing old, then posts N', async () => {
                    settings.market_skipLowSellOffers = true;
                    const form = await start({
                        asks: [
                            [3, 1],
                            [990, 10],
                        ],
                    });
                    await settle();
                    useButton().click();
                    await confirm();
                    expect(form.sold).toEqual([]);
                    await settle();
                    await confirm();
                    expect(form.sold).toEqual([[25, 3]]);
                });

                test('price auto-fill arriving after the override, on a newer book, is written over', async () => {
                    settings.market_skipLowSellOffers = true;
                    cheese(25);
                    const decided = book(
                        [
                            [3, 1],
                            [990, 10],
                        ],
                        []
                    );
                    game.lastBooks = { marketItemOrderBooks: { itemHrid: CHEESE, orderBooks: [decided] } };
                    bulkSell._decideAndOpen(decided);
                    await vi.advanceTimersByTimeAsync(0);
                    const form = gameForm('Sell Listing', { best: 1 });
                    bulkSell._onModal(form.modal);
                    await settle();
                    useButton().click();
                    await vi.advanceTimersByTimeAsync(100);
                    autoFillPrice.handleOrderModal(form.modal);
                    await settle();
                    expect(form.price).toBe(3);
                });

                test('Stop leaves an open form the player’s own, with its button', async () => {
                    settings.market_skipLowSellOffers = true;
                    settings.market_autoFillSellStrategy = 'undercut';
                    const form = await start({
                        asks: [
                            [300, 1],
                            [990, 10],
                        ],
                    });
                    await settle();
                    bulkSell._clearTransient();
                    bulkSell.state = 'idle';
                    await settle();
                    expect(form.modal.dataset.mwiBulkSell).toBeUndefined();
                    expect(form.modal.querySelector('.mwi-sell-price-note button')?.textContent).toBe('Use 299');
                });

                test('the setting switched on mid step waits for the next step', async () => {
                    settings.market_autoFillSellStrategy = 'undercut';
                    const form = await start({
                        asks: [
                            [300, 3],
                            [990, 10],
                        ],
                    });
                    await vi.advanceTimersByTimeAsync(10);
                    settings.market_skipLowSellOffers = true;
                    await settle();
                    expect(bulkSell._statusParts().headline).toMatch(/@ 299$/);
                    expect(form.price).toBe(299);
                    await confirm();
                    expect(form.sold).toEqual([[25, 299]]);
                });

                test('a price the form draws abbreviated is still posted', async () => {
                    const form = await start({ asks: [[4_032_000, 3]] }, { short: true });
                    await settle();
                    await confirm();
                    expect(form.sold).toEqual([[25, 4_032_000]]);
                });

                test.each([
                    ['+3, ask at the usual 930', 930, 930, 900, 3],
                    ['+3, ask under the usual but not under its floor', 930, 600, 900, 3],
                    ['an ask whose after-tax price equals the vendor’s', 1000, 100, 96, 0],
                    ['after tax exactly the vendor’s, at the usual', 100, 100, 96, 0],
                ])('a junk sale posts on the first press: %s', async (label, usual, ask, vendor, level) => {
                    vendorPays(vendor, false);
                    setTradedAverageSource(() => usual);
                    const form = await start({ asks: [[ask, 40]] }, { level, count: 7 });
                    await settle();
                    form.modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '7';
                    await confirm();
                    // The third book is under the floor, and equal to the vendor is not below it
                    expect(form.sold).toEqual([[7, ask]]);
                });

                /** A click the player made, which a test cannot otherwise raise */
                const realClick = (element) => {
                    const event = new MouseEvent('click', { bubbles: true });
                    Object.defineProperty(event, 'isTrusted', { get: () => true });
                    element.dispatchEvent(event);
                };

                test.each([
                    ['the player’s click', true, 3],
                    ['a script’s click', false, 990],
                ])('the game’s Best Sell price after %s', async (_label, trusted, price) => {
                    const form = await start({ asks: [[990, 10]] });
                    await settle();
                    game.lastBooks.marketItemOrderBooks.orderBooks[0] = book([[990, 10]], []);
                    const best = form.modal.querySelector('.MarketplacePanel_bestPrice__1');
                    // The newest offer by the time of the click
                    form.setBest(3);
                    if (trusted) realClick(best);
                    else best.click();
                    await settle();
                    expect(form.price).toBe(price);
                    await confirm();
                    expect(form.sold).toEqual([[25, price]]);
                });

                test('"Use N" shows under the vendor’s pay, and only its press posts it', async () => {
                    settings.market_skipLowSellOffers = true;
                    vendorPays(500, false);
                    const form = await start({
                        asks: [
                            [3, 1],
                            [400, 1],
                            [401, 1],
                            [402, 1],
                            [403, 1],
                            [404, 1],
                        ],
                    });
                    await settle();
                    await confirm();
                    await settle();
                    await confirm();
                    expect(form.sold).toEqual([]);
                    expect(useButton().textContent).toBe('Use 3');
                    useButton().click();
                    await settle();
                    expect(bulkSell._statusParts().detail).toContain('after tax, is below what the vendor pays');
                    form.modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '25';
                    await confirm();
                    expect(form.sold).toEqual([[25, 3]]);
                });

                test('an ask off the price grid is held at the price the game takes', async () => {
                    const form = await start({ asks: [[1001, 3]] }, { snap: 4 });
                    await settle();
                    await confirm();
                    expect(form.sold).toEqual([[25, 1000]]);
                });

                test.each([
                    ['wakes late on another price its short text hides', 100, []],
                    ['never wakes', Infinity, [[25, 4_030_000]]],
                ])('an abbreviated price field that %s', async (_label, wakeMs, sold) => {
                    const form = await start({ asks: [[4_032_000, 3]] }, { short: true, wakeMs });
                    await settle();
                    // Within the last shown digit of the strip's price, and not it
                    form.setPrice(4_030_000);
                    await confirm();
                    expect(form.sold).toEqual([]);
                    await vi.advanceTimersByTimeAsync(600);
                    if (sold.length) {
                        // The short figure goes onto the strip first; the next press posts it
                        expect(form.sold).toEqual([]);
                        await confirm();
                        await vi.advanceTimersByTimeAsync(600);
                    }
                    expect(form.sold).toEqual(sold);
                    if (!sold.length) {
                        expect(bulkSell.confirmNote).toContain('the form still says 4,030,000, not 4,032,000');
                    }
                });

                test('the buttons are readable, and big enough for a finger', async () => {
                    vi.stubGlobal('matchMedia', () => ({ matches: true }));
                    window.matchMedia = () => ({ matches: true });
                    bulkSell._overrideButton = null;
                    settings.market_skipLowSellOffers = true;
                    settings.market_autoFillSellStrategy = 'undercut';
                    const form = await start({
                        asks: [
                            [300, 1],
                            [990, 10],
                        ],
                    });
                    await settle();
                    const strip = useButton();
                    bulkSell._clearTransient();
                    bulkSell.state = 'idle';
                    await settle();
                    for (const button of [strip, form.modal.querySelector('.mwi-sell-price-note button')]) {
                        expect(button.style.fontSize).toBe('13px');
                        expect(button.style.minHeight).toBe('32px');
                    }
                    vi.unstubAllGlobals();
                });

                test.each([
                    ['an ordinary book', [[1000, 10]], [[950, 1]], 0],
                    ['a crossed book', [[1000, 10]], [[1100, 1]], 0],
                    ['a low ask under the vendor’s pay', [[950, 10]], [[940, 5]], 0],
                    ['an enhanced item', [[1000, 10]], [], 5],
                ])('ranges on, %s: nothing is held or refused', async (_label, asks, bids, level) => {
                    vendorPays(5000, false);
                    settings.market_skipLowSellOffers = true;
                    settings.market_autoFillSellStrategy = 'undercut';
                    arrive(buildOrderBooksUpdated());
                    bulkSell.current = { itemHrid: CHEESE, enhancementLevel: level, count: 3, name: 'Cheese' };
                    const before = bulkSell._evaluateBook(book(asks, bids)).decision;
                    const form = await start({ asks, bids }, { level, count: 3 });
                    arrive(buildOrderBooksUpdated());
                    await settle();
                    expect(bulkSell.decision.price).toBe(before.price);
                    expect(bulkSell.decision).not.toHaveProperty('exact');
                    expect(bulkSell.decision).not.toHaveProperty('blocked');
                    form.modal.querySelector('.MarketplacePanel_quantityInputs__1 input').value = '3';
                    await confirm();
                    // One price under would sit on the buy offer of a crossed book, so the form is not stepped there
                    const crossed = bids[0]?.[0] >= nextPriceDown(asks[0][0]);
                    expect(form.price).toBe(crossed ? asks[0][0] : nextPriceDown(asks[0][0]));
                    expect(form.sold).toEqual([[3, form.price]]);
                });
            });

            test('an insta-sell that falls back to a listing goes in at the same price', async () => {
                settings.market_bulkSellMinListingValue = 1e12;
                instant.missing = true;
                cheese();
                bulkSell._decideAndOpen(
                    book(
                        [
                            [3, 1],
                            [990, 10],
                        ],
                        [[900, 100]]
                    )
                );
                await vi.advanceTimersByTimeAsync(0);
                expect(opened.at(-1)).toBe('list:+ New Sell Listing');
                expect(bulkSell.decision).toMatchObject({ insta: false, price: 990, warning: SKIPPED });
                const form = gameForm();
                bulkSell._onModal(form.modal);
                await vi.advanceTimersByTimeAsync(1000);
                expect(form.price).toBe(990);
            });
        });
    });

    describe('with the skip setting off', () => {
        test('a 1-coin bait is followed, and the strip says so before Confirm', () => {
            bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5, name: 'Cheese' };
            arrive(buildOrderBooksNoRanges());
            bulkSell.decision = bulkSell._evaluateBook(
                book(
                    [
                        [1, 1],
                        [990, 10],
                    ],
                    []
                )
            ).decision;
            expect(bulkSell.decision).toMatchObject({ insta: false, price: 1 });
            expect(bulkSell.decision.listFloor).toBeUndefined();
            bulkSell.state = 'awaiting_confirm';
            expect(bulkSell._statusParts()).toMatchObject({
                headline: expect.stringMatching(/^⚠ .*List 5× Cheese @ 1$/),
                detail: expect.stringContaining(
                    'The lowest sell offer is far below the usual price: check the price before you sell'
                ),
                urgent: true,
            });
            expect(bulkSell._statusParts().detail).not.toContain('skipped');
            expect(bulkSell._unskippedOffer()).toBeNull();
        });

        test('the vendor does not get a dear item because of a bait ask', () => {
            settings.market_bulkSellVendorCheck = true;
            bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
            game.details = { [CHEESE]: { sellPrice: 5 } };
            arrive(buildOrderBooksNoRanges());
            const vendor = vi.spyOn(bulkSell, '_openVendorSell').mockReturnValue(true);
            expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[1, 1]], [])))).toBe(false);
            vendor.mockRestore();
        });
    });

    test('a thin enhanced item with one bid and nothing to judge it by is left as quoted', () => {
        settings.market_bulkSellMinListingValue = 1e12;
        bulkSell.current = { itemHrid: SPEAR, enhancementLevel: 0, count: 1 };
        const message = buildEnhancedOrderBooksNoRanges();
        arrive(message);
        const levels = message.marketItemOrderBooks.orderBooks;
        expect(bulkSell._evaluateBook(levels[0]).decision).toMatchObject({ insta: true, price: 852000000 });
        bulkSell.current.enhancementLevel = 1;
        expect(bulkSell._evaluateBook(levels[1])).toBeNull();
        bulkSell.current.enhancementLevel = 12;
        expect(bulkSell._evaluateBook(levels[12]).decision).toMatchObject({ insta: true, price: 1500000000 });
    });

    test('back on, the range rules return', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        arrive(buildOrderBooksNoRanges());
        const back = buildOrderBooksUpdated();
        arrive(back);
        expect(bulkSell._evaluateBook(milkBook()).decision.warning).toMatch(/above the tradable range/);
    });
});
