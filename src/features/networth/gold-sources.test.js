/* global process */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { learnServerClock, resetServerClock } from '../../core/server-clock.js';
import {
    attributeGoldSources,
    alchemySessionNet,
    enhancementSessionNet,
    marketplaceByDay,
    dailyCloses,
    daysBetween,
    lootEntryValue,
    combatSessionLootValue,
    ownCombatPlayer,
    splitDropKey,
    localDayId,
    dayStart,
    categoryBreakdown,
    categoryDelta,
    marketMovement,
    tradeCorrections,
    taskCompletionValue,
    chestOpeningDayValue,
    dayEnd,
    windowStart,
    SOURCE_META,
    DEFAULT_SESSION_CAP,
    combatConsumablesByDay,
} from './gold-sources.js';
import {
    createSession,
    extendSession,
    foldSessions,
    getSessionDuration,
    planSessionMerge,
    SessionState,
} from '../enhancement/enhancement-session.js';

const DAY = 24 * 60 * 60 * 1000;

/** 2026-08-20T12:00:00Z and the two days around it */
const D18 = Date.parse('2026-08-18T12:00:00Z');
const D19 = Date.parse('2026-08-19T12:00:00Z');
const D20 = Date.parse('2026-08-20T12:00:00Z');

/** A pricer over a small item table */
const priceTable = {
    '/items/cheese:0': 100,
    '/items/milk:0': 40,
    '/items/log:0': 10,
    '/items/sword:0': 1000,
    '/items/sword:5': 9000,
    '/items/apple:0': 7,
    '/items/coffee:0': 25,
    '/items/prime_catalyst:0': 500,
};
const price = (itemHrid, enhancementLevel = 0) => priceTable[`${itemHrid}:${enhancementLevel || 0}`] ?? null;

describe('day helpers', () => {
    test('localDayId and daysBetween walk whole local days', () => {
        expect(localDayId(D20)).toBe('2026-08-20');
        expect(daysBetween(D18, D20)).toEqual(['2026-08-18', '2026-08-19', '2026-08-20']);
    });

    test('splitDropKey separates an enhancement level from the hrid', () => {
        expect(splitDropKey('/items/sword::5')).toEqual({ itemHrid: '/items/sword', enhancementLevel: 5 });
        expect(splitDropKey('/items/milk')).toEqual({ itemHrid: '/items/milk', enhancementLevel: 0 });
    });

    test('lootEntryValue prices every drop in an entry', () => {
        const entry = { drops: { '/items/milk': 3, '/items/sword::5': 1 } };
        expect(lootEntryValue(entry, price)).toBe(3 * 40 + 9000);
    });

    test('dailyCloses keeps the last snapshot of each day', () => {
        const closes = dailyCloses([
            { t: D20 - 3600_000, total: 100 },
            { t: D20, total: 250 },
            { t: D19, total: 50 },
        ]);
        expect(closes).toEqual({ '2026-08-19': 50, '2026-08-20': 250 });
    });
});

describe('combat session loot', () => {
    const session = {
        players: [
            { isCurrentPlayer: false, loot: { a: { itemHrid: '/items/cheese', count: 100 } } },
            {
                isCurrentPlayer: true,
                loot: { a: { itemHrid: '/items/milk', count: 2 }, b: { itemHrid: '/items/milk', count: 3 } },
            },
        ],
    };

    test('ownCombatPlayer picks the flagged player, and the only one when nothing is flagged', () => {
        expect(ownCombatPlayer(session).isCurrentPlayer).toBe(true);
        expect(ownCombatPlayer({ players: [{ name: 'solo' }] }).name).toBe('solo');
        expect(ownCombatPlayer(null)).toBeNull();
    });

    test('ownCombatPlayer picks the flagged player regardless of slot', () => {
        const flaggedButSecond = {
            players: [
                { name: 'Slot0', isCurrentPlayer: false },
                { name: 'Slot1', isCurrentPlayer: true },
            ],
        };
        expect(ownCombatPlayer(flaggedButSecond).name).toBe('Slot1');
    });

    test('an unflagged party run is not credited to slot 0', () => {
        // Before the fix this fell back to players[0] and the loot row silently
        // credited this account with slot 0's drops in any unflagged party run.
        const unflaggedParty = {
            players: [
                { name: 'Slot0', loot: { a: { itemHrid: '/items/cheese', count: 100 } } },
                { name: 'Slot1', loot: { a: { itemHrid: '/items/milk', count: 2 } } },
            ],
        };
        expect(ownCombatPlayer(unflaggedParty)).toBeNull();
        expect(combatSessionLootValue(unflaggedParty, price)).toEqual({ value: 0, items: 0 });
    });

    test('two slots of one item are added rather than one overwriting the other', () => {
        expect(combatSessionLootValue(session, price)).toEqual({ value: 5 * 40, items: 2 });
    });

    test('an unpriced drop is worth nothing but still counts as a recorded entry', () => {
        const unpriced = {
            players: [{ isCurrentPlayer: true, loot: { a: { itemHrid: '/items/never_listed', count: 900 } } }],
        };
        expect(combatSessionLootValue(unpriced, price)).toEqual({ value: 0, items: 1 });
    });

    test('coin drops are coins - face value, no market lookup', () => {
        // The pricer knows no price for coin, which used to value every combat
        // coin drop at nothing and leave it in the residual
        const coins = { players: [{ isCurrentPlayer: true, loot: { a: { itemHrid: '/items/coin', count: 900 } } }] };
        expect(combatSessionLootValue(coins, price)).toEqual({ value: 900, items: 1 });
    });

    test('loot log coin drops are face value too, so the row cannot jump with its source', () => {
        const entry = { drops: { '/items/coin::0': 250, '/items/milk::0': 1 } };
        expect(lootEntryValue(entry, price)).toBe(250 + 40);
    });

    test('a run with no loot map at all records no entries', () => {
        expect(combatSessionLootValue({ players: [{ isCurrentPlayer: true }] }, price)).toEqual({ value: 0, items: 0 });
    });
});

describe('alchemySessionNet', () => {
    test('outputs less the inputs every attempt consumed', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/milk',
            totalAttempts: 10,
            results: { '/items/cheese': { count: 4 } },
        };
        // 4 cheese at 100 minus 10 milk at 40
        expect(alchemySessionNet(session, price)).toBe(400 - 400);
    });

    test('a run that produced less than it ate is negative, not zero', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/milk',
            totalAttempts: 10,
            results: { '/items/cheese': { count: 1 } },
        };
        expect(alchemySessionNet(session, price)).toBe(100 - 400);
    });

    test('coinify coins and catalysts both count', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/log',
            totalAttempts: 5,
            totalCoinsEarned: 900,
            primeCatalystUsed: 1,
        };
        expect(alchemySessionNet(session, price)).toBe(900 - 5 * 10 - 500);
    });

    test('an unpriceable output falls back to the value recorded at the time', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/log',
            totalAttempts: 1,
            results: { '/items/unknown_thing': { count: 2, totalValue: 777 } },
        };
        expect(alchemySessionNet(session, price)).toBe(777 - 10);
    });

    test('an unpriceable input is not a free one — the session is not valued at all', () => {
        // `price()` has no entry for the input, so num(null) used to fall
        // through to zero cost and the whole output read as pure profit
        const session = {
            startTime: D20,
            inputItemHrid: '/items/unknown_input',
            totalAttempts: 10,
            results: { '/items/cheese': { count: 4 } },
        };
        expect(alchemySessionNet(session, price)).toBeNull();
    });

    test('bulk consumption is charged per copy, not per attempt', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/milk',
            totalAttempts: 10,
            bulkMultiplier: 5,
            totalCoinsEarned: 3000,
        };
        // 10 attempts x 5 copies x 40
        expect(alchemySessionNet(session, price)).toBe(3000 - 2000);
    });

    test('a session with no recorded bulk uses the item bulk, then one', () => {
        const session = { startTime: D20, inputItemHrid: '/items/milk', totalAttempts: 10, totalCoinsEarned: 3000 };
        expect(alchemySessionNet(session, price, price, () => 5)).toBe(1000);
        expect(alchemySessionNet(session, price, price, () => null)).toBe(3000 - 400);
    });

    test('a spent catalyst with no price sends the session to the residual, not a free catalyst', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/milk',
            totalAttempts: 1,
            totalCoinsEarned: 900,
            catalystOfCoinificationUsed: 2,
        };
        expect(alchemySessionNet(session, price)).toBeNull();
        expect(alchemySessionNet({ ...session, catalystOfCoinificationUsed: 0 }, price)).toBe(860);
    });

    test('catalysts are read from the record every tracker keeps, once', () => {
        const session = {
            startTime: D20,
            kind: 'transmute',
            inputItemHrid: '/items/log',
            totalAttempts: 10,
            totalSuccesses: 6,
            results: { '/items/cheese': { count: 60 } },
        };
        const gross = 6000 - 100;
        // Two catalysts swapped mid-run
        const swapped = { '/items/prime_catalyst': 4, '/items/coffee': 2 };
        expect(alchemySessionNet({ ...session, catalystsUsed: swapped }, price)).toBe(gross - 4 * 500 - 2 * 25);
        expect(alchemySessionNet({ ...session, catalystsUsed: { '/items/new_catalyst': 1 } }, price)).toBeNull();
        // Coinify and decompose keep the same count in both places
        const both = { kind: 'decompose', catalystsUsed: { '/items/prime_catalyst': 3 }, primeCatalystUsed: 3 };
        expect(alchemySessionNet({ ...session, ...both }, price)).toBe(gross - 1500);
        // From before catalysts were recorded: the one it started with, per success. Recorded and empty is none
        const predicted = { ...session, predictedCatalystHrid: '/items/prime_catalyst' };
        expect(alchemySessionNet(predicted, price)).toBe(gross - 3000);
        expect(alchemySessionNet({ ...predicted, catalystsUsed: {} }, price)).toBe(gross);
    });

    test('no attempts means no input cost even when the input has no price', () => {
        const session = {
            startTime: D20,
            inputItemHrid: '/items/unknown_input',
            totalAttempts: 0,
            totalCoinsEarned: 50,
        };
        expect(alchemySessionNet(session, price)).toBe(50);
    });
});

describe('enhancementSessionNet', () => {
    test('value gained less what the run cost', () => {
        const session = { itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 3000 };
        expect(enhancementSessionNet(session, price)).toBe(9000 - 1000 - 3000);
    });

    test('a run that cost more than it added is a loss', () => {
        const session = { itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 50000 };
        expect(enhancementSessionNet(session, price)).toBe(9000 - 1000 - 50000);
    });

    test('a run that consumed an unpriced input is not valued: its cost leaves that input out', () => {
        const run = { itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 3000 };
        expect(enhancementSessionNet({ ...run, hasUnpricedInput: true }, price)).toBeNull();
        // Sessions recorded before the flag show it as units with no cost
        const legacyMaterial = { materialCosts: { '/items/cheese': { count: 4, totalCost: 0 } } };
        expect(enhancementSessionNet({ ...run, ...legacyMaterial }, price)).toBeNull();
        expect(enhancementSessionNet({ ...run, mirrorCount: 2, mirrorCost: 0 }, price)).toBeNull();
        expect(enhancementSessionNet({ ...run, protectionCount: 3, protectionCost: 0 }, price)).toBeNull();
        // The per-item breakdown form of an unpriced protection
        const breakdown = { '/items/mirror_of_protection': { count: 2, totalCost: 0 } };
        expect(
            enhancementSessionNet(
                { ...run, protectionCount: 2, protectionCost: 0, protectionBreakdown: breakdown },
                price
            )
        ).toBeNull();
        // A legacy mirror kept in the protection fields, with no cost
        const legacyMirror = { '/items/philosophers_mirror': { count: 1, totalCost: 0 } };
        expect(
            enhancementSessionNet(
                { ...run, protectionCount: 1, protectionCost: 0, protectionBreakdown: legacyMirror },
                price
            )
        ).toBeNull();
        // A fully priced one still is
        const priced = { materialCosts: { '/items/cheese': { count: 4, totalCost: 80 } } };
        expect(enhancementSessionNet({ ...run, ...priced }, price)).toBe(9000 - 1000 - 3000);
        const pricedProtection = { protectionCount: 3, protectionCost: 600 };
        expect(enhancementSessionNet({ ...run, ...pricedProtection }, price)).toBe(9000 - 1000 - 3000);
    });

    test('a protection entry with units and no cost is unpriced even when the total cost is positive', () => {
        const run = { itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 3000 };
        const mixed = {
            '/items/mirror_of_protection': { count: 3, totalCost: 600 },
            '/items/crushed_pearl': { count: 2, totalCost: 0 },
        };
        expect(
            enhancementSessionNet(
                { ...run, protectionCount: 5, protectionCost: 600, protectionBreakdown: mixed },
                price
            )
        ).toBeNull();
        const allPriced = {
            '/items/mirror_of_protection': { count: 3, totalCost: 600 },
            '/items/crushed_pearl': { count: 2, totalCost: 100 },
        };
        expect(
            enhancementSessionNet(
                { ...run, protectionCount: 5, protectionCost: 700, protectionBreakdown: allPriced },
                price
            )
        ).toBe(9000 - 1000 - 3000);
    });

    test('an item with no price at one of its levels is not valued at all', () => {
        const session = { itemHrid: '/items/sword', startLevel: 0, currentLevel: 20, totalCost: 10 };
        expect(enhancementSessionNet(session, price)).toBeNull();
    });

    test('an unpriced base level falls back to its cost basis, the one net worth carries it at', () => {
        // A craftable item nobody lists: no market at +0, a real market at +5.
        // Net worth values the unpriced base at its material cost, so the run
        // measured against that basis is exactly the net worth movement.
        const marketOnly = (itemHrid, level) => (level === 5 ? 9000 : null);
        const basis = (itemHrid, level) => (level === 0 ? 2000 : null);
        const session = { itemHrid: '/items/handmade_cape', startLevel: 0, currentLevel: 5, totalCost: 3000 };

        expect(enhancementSessionNet(session, marketOnly)).toBeNull();
        expect(enhancementSessionNet(session, marketOnly, basis)).toBe(9000 - 2000 - 3000);
    });

    test('a high level the basis pricer declines still nulls the session', () => {
        // The basis pricer only answers at level 0 — a material cost is a
        // base-item figure — so an unpriced +20 is not mis-valued at it
        const marketOnly = () => null;
        const basis = (itemHrid, level) => (level === 0 ? 2000 : null);
        const session = { itemHrid: '/items/handmade_cape', startLevel: 0, currentLevel: 20, totalCost: 10 };

        expect(enhancementSessionNet(session, marketOnly, basis)).toBeNull();
    });

    test('a run that went nowhere on an unpriced item is its cost, not unvaluable', () => {
        // Start and end both at the basis: the item's valuation did not move,
        // and the account is down exactly what the run spent
        const basis = (itemHrid, level) => (level === 0 ? 2000 : null);
        const session = { itemHrid: '/items/handmade_cape', startLevel: 0, currentLevel: 0, totalCost: 500 };

        expect(enhancementSessionNet(session, () => null, basis)).toBe(-500);
    });
});

describe('marketplaceByDay', () => {
    test('each side of a trade counts its gap to the valuation on the day it fills, tax apart', () => {
        // Cheese carried at 100: bought at 90, sold at 120
        const fills = [
            { t: D18, itemHrid: '/items/cheese', side: 'buy', quantity: 10, price: 90, coins: 900 },
            { t: D20, itemHrid: '/items/cheese', side: 'sell', quantity: 10, price: 120, coins: 1140 },
        ];
        const byDay = marketplaceByDay(fills, 0.05, price);
        expect(byDay['2026-08-18'].value).toBe(100);
        expect(byDay['2026-08-20'].value).toBe(200);
        expect(byDay['2026-08-20'].tax).toBe(60);
    });

    test('buying at an ask above the valuation is a loss the day it fills, not nothing', () => {
        const fills = [{ t: D20, itemHrid: '/items/cheese', side: 'buy', quantity: 1, price: 110, coins: 110 }];
        expect(marketplaceByDay(fills, 0.05, price)['2026-08-20'].value).toBe(-10);
    });

    test('a sell with no recorded buy still counts what it raised against the valuation', () => {
        const fills = [{ t: D20, itemHrid: '/items/cheese', side: 'sell', quantity: 5, price: 100, coins: 475 }];
        const byDay = marketplaceByDay(fills, 0.05, price);
        expect(byDay['2026-08-20'].value).toBe(0);
        expect(byDay['2026-08-20'].tax).toBe(25);
    });

    test('an item net worth cannot value is counted and left out, and its tax still counts', () => {
        const fills = [
            { t: D20, itemHrid: '/items/mystery', side: 'sell', quantity: 2, price: 500, coins: 950 },
            { t: D20, itemHrid: '/items/mystery', side: 'buy', quantity: 1, price: 400, coins: 400 },
        ];
        const day = marketplaceByDay(fills, 0.05, price)['2026-08-20'];
        expect(day).toEqual({ value: 0, tax: 50, unpriced: 2 });
    });
});

describe('attributeGoldSources', () => {
    const actionType = (hrid) =>
        ({
            '/actions/combat/cow': '/action_types/combat',
            '/actions/milking/cow': '/action_types/milking',
            '/actions/cooking/pie': '/action_types/cooking',
        })[hrid] || null;

    const base = {
        from: D19,
        to: D20 + 3600_000,
        price,
        marketTax: 0.05,
        actionType,
        series: [
            { t: D18, total: 0 },
            { t: D19, total: 5000 },
            { t: D20, total: 25000 },
        ],
    };

    test('combat and gathering are read from the loot log and kept apart', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(D20).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { '/items/log': 10 },
                },
                {
                    startTime: new Date(D20).toISOString(),
                    actionHrid: '/actions/milking/cow',
                    drops: { '/items/milk': 5 },
                },
            ],
        });

        expect(result.totals.sources.combat).toBe(100);
        expect(result.totals.sources.gathering).toBe(200);
    });

    test('production loot entries are ignored, so the recorder is not double counted', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(D20).toISOString(),
                    actionHrid: '/actions/cooking/pie',
                    drops: { '/items/cheese': 100 },
                },
            ],
            productionDays: [{ d: '2026-08-20', outputValue: 10000, inputValue: 4000 }],
        });

        expect(result.totals.sources.combat).toBe(0);
        expect(result.totals.sources.gathering).toBe(0);
        expect(result.totals.sources.production).toBe(6000);
    });

    test('a gathering entry is spread over the span it ran, less any time offline', () => {
        // A foraging queue begun ten days before the 20th, the loot log opened
        // at noon on the 20th: booked to its start day it sat outside the
        // window. 10.5 days at 1,000 a day, and six hours of the 20th offline
        const start = dayStart('2026-08-20') - 10 * DAY;
        const end = dayStart('2026-08-20') + 12 * 3600_000;
        const offline = [dayStart('2026-08-20'), dayStart('2026-08-20') + 6 * 3600_000];
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(start).toISOString(),
                    endTime: new Date(end).toISOString(),
                    actionHrid: '/actions/milking/cow',
                    drops: { '/items/milk': 262.5 },
                },
            ],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [offline] }],
        });

        const perDay = Object.fromEntries(result.days.map((row) => [row.day, row.sources.gathering]));
        expect(perDay['2026-08-19']).toBeCloseTo(1000, 6);
        // Twelve hours of the 20th ran, six of them offline
        expect(perDay['2026-08-20']).toBeCloseTo(250, 6);
    });

    test('the residual is the measured change minus what was explained, and is never spread', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(D20).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { '/items/cheese': 50 },
                },
            ],
        });

        // The window covers the 19th and the 20th, so the change is measured
        // from the 18th's close: 0 -> 25000, of which 5000 is explained
        expect(result.totals.delta).toBe(25000);
        expect(result.totals.explained).toBe(5000);
        expect(result.totals.residual).toBe(20000);
        // Nothing was moved into the source rows to close the gap
        expect(result.totals.sources.combat).toBe(5000);
    });

    test('a day with no snapshot has no delta and no residual rather than an invented one', () => {
        const result = attributeGoldSources({
            ...base,
            from: D18,
            series: [
                { t: D18, total: 1000 },
                { t: D20, total: 4000 },
            ],
            productionDays: [{ d: '2026-08-19', outputValue: 500, inputValue: 0 }],
        });

        const quiet = result.days.find((row) => row.day === '2026-08-19');
        expect(quiet.delta).toBeNull();
        expect(quiet.residual).toBeNull();
        expect(quiet.sources.production).toBe(500);
        // The window's own delta is still measured end to end
        expect(result.totals.delta).toBe(3000);
    });

    test('a history that starts inside the window leaves the opening day out of the explained total', () => {
        // The first snapshot is the 19th's close, so the window's change runs from there to the 20th's
        // close and holds none of the 19th's own activity. The 19th's 500 of production is on its bar but
        // not in the total, or it would be taken off a residual that never contained it
        const result = attributeGoldSources({
            ...base,
            series: [
                { t: D19, total: 5000 },
                { t: D20, total: 25000 },
            ],
            productionDays: [
                { d: '2026-08-19', outputValue: 500, inputValue: 0 },
                { d: '2026-08-20', outputValue: 300, inputValue: 0 },
            ],
        });

        expect(result.totals.delta).toBe(20000);
        expect(result.days.find((row) => row.day === '2026-08-19').sources.production).toBe(500);
        expect(result.totals.sources.production).toBe(300);
        expect(result.totals.explained).toBe(300);
        expect(result.totals.residual).toBe(19700);
    });

    test('days after the last close stay out of the explained total', () => {
        const result = attributeGoldSources({
            ...base,
            from: D18,
            series: [
                { t: D18, total: 0 },
                { t: D19, total: 5000 },
            ],
            productionDays: [
                { d: '2026-08-19', outputValue: 200, inputValue: 0 },
                { d: '2026-08-20', outputValue: 900, inputValue: 0 },
            ],
        });

        expect(result.totals.delta).toBe(5000);
        expect(result.totals.sources.production).toBe(200);
        expect(result.totals.residual).toBe(4800);
    });

    describe('which days the totals cover', () => {
        const prod = [
            { d: '2026-08-18', outputValue: 1, inputValue: 0 },
            { d: '2026-08-19', outputValue: 1, inputValue: 0 },
            { d: '2026-08-20', outputValue: 1, inputValue: 0 },
        ];
        const covered = (series, from = D18, to = D20 + 3600_000) =>
            attributeGoldSources({ from, to, series, price, productionDays: prod }).totals.coveredDays;

        test('history starting inside the window', () => {
            expect(
                covered([
                    { t: D19, total: 1 },
                    { t: D20, total: 2 },
                ])
            ).toEqual({ first: '2026-08-20', last: '2026-08-20' });
        });

        test('days after the last close', () => {
            expect(
                covered([
                    { t: D18 - DAY, total: 1 },
                    { t: D19, total: 2 },
                ])
            ).toEqual({ first: '2026-08-18', last: '2026-08-19' });
        });

        test('both at once', () => {
            expect(
                covered([
                    { t: D18, total: 1 },
                    { t: D19, total: 2 },
                ])
            ).toEqual({ first: '2026-08-19', last: '2026-08-19' });
        });

        test('full coverage and no measured change say nothing', () => {
            expect(
                covered([
                    { t: D18 - DAY, total: 1 },
                    { t: D20, total: 2 },
                ])
            ).toBeNull();
            expect(covered([{ t: D19, total: 1 }])).toBeNull();
            expect(covered([])).toBeNull();
        });
    });

    test('costs come through negative', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [{ isCurrentPlayer: true, consumables: [{ itemHrid: '/items/coffee', consumed: 8 }] }],
                },
            ],
            tradeFills: [{ t: D20, itemHrid: '/items/cheese', side: 'sell', quantity: 5, price: 100, coins: 475 }],
        });

        expect(result.totals.sources.consumables).toBe(-200);
        expect(result.totals.sources.marketTax).toBe(-25);
    });

    test('a multi-day session spreads its loot across the days it ran, by time', () => {
        // A run starting LOCAL noon of D19 and lasting 48h: a quarter of it
        // on D19, half on D20, a quarter on D21 — only D19+D20 are in the window
        const session = run(dayStart('2026-08-19') + 12 * 3600_000, { '/items/cheese': 100 });
        session.durationSeconds = 48 * 3600;

        const result = attributeGoldSources({
            ...base,
            to: D20 + 12 * 3600_000,
            combatSessions: [session],
        });

        // cheese prices at 100 in the base pricer: 100 × 100 = 10,000 total,
        // 25% on D19 and 50% on D20 land in the window
        const perDay = Object.fromEntries(result.days.map((row) => [row.day, row.sources.combat]));
        expect(perDay['2026-08-19']).toBeCloseTo(2500, 0);
        expect(perDay['2026-08-20']).toBeCloseTo(5000, 0);
    });

    test('a run the loot log saw part of counts once, and never more than it dropped', () => {
        // One 24h run, noon D19 to noon D20, evenly split by time (50/50) —
        // but the loot log, opened until 18:00 on D19, saw MOST of the run's
        // value there (90 of the 100 cheese), not the 50 a time-split would
        // guess. Spreading the run's whole total over both days on top of the
        // log would claim 14,000 from a run that dropped 10,000 (9555ba799).
        //
        // The log's entry and the archived run read the same running total,
        // so they are two points on one curve: 9,000 by 18:00 on D19, 10,000
        // by noon D20. The run is worth what the more complete one saw, and
        // the log's reading puts its share on the day it was seen.
        const start = dayStart('2026-08-19') + 12 * 3600_000;
        const session = run(start, { '/items/cheese': 100 });
        session.durationSeconds = 24 * 3600;

        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(start, { '/items/cheese': 90 }, start + 6 * 3600_000)],
            combatSessions: [session],
        });

        const perDay = Object.fromEntries(result.days.map((row) => [row.day, row.sources.combat]));
        // 9,000 by 18:00, then the last 1,000 over the 18 hours to noon D20
        expect(perDay['2026-08-19']).toBeCloseTo(9000 + (1000 * 6) / 18, 6);
        expect(perDay['2026-08-20']).toBeCloseTo((1000 * 12) / 18, 6);
        expect(result.totals.sources.combat).toBeCloseTo(10000, 6);
        expect(result.combatBasis.uncoveredDays).toBe(0);
    });

    test('a long-running live session still pays into today even though it started before the window', () => {
        const session = run(D18, { '/items/cheese': 100 });
        session.durationSeconds = (D20 + 3600_000 - D18) / 1000;

        const result = attributeGoldSources({
            ...base,
            combatSessions: [session],
        });

        expect(result.totals.sources.combat).toBeGreaterThan(0);
    });

    test('what an alchemy run made while offline is left to the offline row', () => {
        // Ten hours at a steady net of 100 an hour, four of them offline; the offline row has those four
        const start = dayStart('2026-08-20') + 3600_000;
        const at = (hour) => start + hour * 3600_000;
        const session = {
            startTime: start,
            lastActivityTime: at(10),
            inputItemHrid: '/items/log',
            totalAttempts: 100,
            results: { '/items/cheese': { count: 20 } },
        };
        const alchemy = (offline, over = {}) =>
            attributeGoldSources({
                from: D18,
                to: D20,
                price,
                alchemySessions: [{ ...session, ...over }],
                productionDays: [{ d: '2026-08-20', offlineProfit: 400 }],
                combatLootDays: [{ d: '2026-08-20', runs: {}, offline }],
            }).totals.sources;
        expect(alchemy([])).toMatchObject({ alchemy: 1000, offline: 400 });
        expect(alchemy([[at(3), at(7)]]).alchemy).toBeCloseTo(600, 6);
        expect(alchemy([[at(-2), at(-1)]]).alchemy).toBe(1000);
        // A session with no recorded end is its start instant, which was online
        expect(alchemy([[at(3), at(7)]], { lastActivityTime: undefined }).alchemy).toBe(1000);

        // Recorded exactly, the four hours leave with what they made: 18 of the 20 cheese on 40 of the 100 logs
        const gap = { from: at(3), to: at(7), totalAttempts: 40, results: { '/items/cheese': { count: 18 } } };
        const value = (attempts, cheese) => cheese * price('/items/cheese', 0) - attempts * price('/items/log', 0);
        const online = value(60, 2);
        expect(alchemy([[at(3), at(7)]], { offlineGaps: [gap] }).alchemy).toBeCloseTo(online, 6);
        expect(alchemy([[at(3), at(7)]], { offlineGaps: [gap, gap] }).alchemy).toBeCloseTo(online, 6);
        // A login the offline row does not hold keeps its part here
        expect(alchemy([], { offlineGaps: [gap] }).alchemy).toBe(1000);
        // A second window with no record of its own still goes by time: two of the six online hours
        expect(
            alchemy(
                [
                    [at(3), at(7)],
                    [at(8), at(10)],
                ],
                { offlineGaps: [gap] }
            ).alchemy
        ).toBeCloseTo((online * 4) / 6, 6);
        // A hand-lowered import holding fewer attempts than the gap: by time again
        const lowered = { offlineGaps: [gap], totalAttempts: 30 };
        expect(alchemy([[at(3), at(7)]], lowered).alchemy).toBeCloseTo(value(30, 20) * 0.6, 6);
    });

    test('offline income is its own row', () => {
        const result = attributeGoldSources({
            ...base,
            productionDays: [{ d: '2026-08-20', outputValue: 0, inputValue: 0, offlineProfit: 1234 }],
        });
        expect(result.totals.sources.offline).toBe(1234);
        expect(result.totals.sources.production).toBe(0);
    });

    test('a merged run with an unpriced input is unvalued whole, not booked leg by leg against a partial cost', () => {
        const result = attributeGoldSources({
            ...base,
            enhancementSessions: [
                {
                    startTime: D20,
                    pastActiveSpans: [{ start: D20, end: D20 + 3600_000, startLevel: 0, endLevel: 5, cost: 500 }],
                    segmentStartTime: D20 + 7200_000,
                    segmentStartLevel: 5,
                    segmentStartCost: 500,
                    lastUpdateTime: D20 + 9000_000,
                    itemHrid: '/items/sword',
                    startLevel: 0,
                    currentLevel: 5,
                    totalCost: 1000,
                    hasUnpricedInput: true,
                },
            ],
        });

        expect(result.unpricedEnhancementSessions).toBe(1);
        expect(result.partlyPricedEnhancementSessions).toBe(0);
        expect(result.totals.sources.enhancement).toBe(0);
    });

    test('unpriceable enhancement runs are counted, not silently valued at zero', () => {
        const result = attributeGoldSources({
            ...base,
            enhancementSessions: [
                { startTime: D20, itemHrid: '/items/sword', startLevel: 0, currentLevel: 20, totalCost: 10 },
                { startTime: D20, itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 1000 },
            ],
        });

        expect(result.unpricedEnhancementSessions).toBe(1);
        expect(result.totals.sources.enhancement).toBe(9000 - 1000 - 1000);
    });

    test('the enhancement row reaches the cost-basis fallback the alchemy row gets', () => {
        const result = attributeGoldSources({
            ...base,
            basisPrice: (itemHrid, level) =>
                itemHrid === '/items/handmade_cape' && level === 0 ? 2000 : price(itemHrid, level),
            enhancementSessions: [
                // No market at +0; the basis prices it where net worth does
                { startTime: D20, itemHrid: '/items/handmade_cape', startLevel: 0, currentLevel: 0, totalCost: 700 },
            ],
        });

        expect(result.unpricedEnhancementSessions).toBe(0);
        expect(result.totals.sources.enhancement).toBe(-700);
    });

    test('unpriceable alchemy inputs are counted, not silently valued at zero', () => {
        const result = attributeGoldSources({
            ...base,
            alchemySessions: [
                // No price for the input: this run's gross output must not
                // read as pure profit
                {
                    startTime: D20,
                    inputItemHrid: '/items/unknown_input',
                    totalAttempts: 10,
                    results: { '/items/cheese': { count: 4 } },
                },
                {
                    startTime: D20,
                    inputItemHrid: '/items/milk',
                    totalAttempts: 10,
                    results: { '/items/cheese': { count: 4 } },
                },
            ],
        });

        expect(result.unpricedAlchemySessions).toBe(1);
        // Only the priceable session (400 cheese out - 400 milk in = 0) counts
        expect(result.totals.sources.alchemy).toBe(0);
    });

    describe('sessions are spread over the days they ran', () => {
        // Six hours of the run on the 19th and eighteen on the 20th, measured
        // from local midnight so the split is the same wherever the test runs
        const d20Start = dayStart(localDayId(D20));
        const spanStart = d20Start - 6 * 3600_000;
        const spanEnd = d20Start + 18 * 3600_000;
        const perDay = (result, key) => Object.fromEntries(result.days.map((row) => [row.day, row.sources[key]]));

        /** An alchemy run netting 800 out - 400 in = 400 */
        const alchemyRun = (extra) => ({
            startTime: spanStart,
            inputItemHrid: '/items/milk',
            totalAttempts: 10,
            results: { '/items/cheese': { count: 8 } },
            ...extra,
        });

        test('an alchemy run that crossed midnight splits by the time it spent each side', () => {
            const result = attributeGoldSources({
                ...base,
                alchemySessions: [alchemyRun({ lastActivityTime: spanEnd })],
            });

            expect(perDay(result, 'alchemy')).toEqual({ '2026-08-19': 100, '2026-08-20': 300 });
            expect(result.totals.sources.alchemy).toBe(400);
        });

        test('an alchemy session with no recorded end still books to its start day, whole', () => {
            const result = attributeGoldSources({ ...base, alchemySessions: [alchemyRun()] });

            expect(perDay(result, 'alchemy')).toEqual({ '2026-08-19': 400, '2026-08-20': 0 });
        });

        test('an enhancement run spreads over its span, by its last attempt', () => {
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        lastUpdateTime: spanEnd,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 5,
                        totalCost: 1000,
                    },
                ],
            });

            // 9000 - 1000 - 1000 = 7000, quartered onto the 19th
            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 1750, '2026-08-20': 5250 });
        });

        test('a resumed or merged enhancement run spreads over its active stretches, not the gap between them', () => {
            // Four hours on the 19th, idle overnight, four more hours on the 20th (10:00-14:00)
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        pastActiveSpans: [{ start: spanStart, end: spanStart + 4 * 3600_000 }],
                        segmentStartTime: d20Start + 10 * 3600_000,
                        lastUpdateTime: d20Start + 14 * 3600_000,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 5,
                        totalCost: 1000,
                    },
                ],
            });

            // 7000 net, half the active time on each day — not 6/22 of the start..end span on the 19th
            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 3500, '2026-08-20': 3500 });
        });

        test('a merged or resumed run books each leg its own net, on its own days', () => {
            // An hour on the 19th that spent 1,000 for no gain; an hour on the 20th that spent 100
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        pastActiveSpans: [
                            { start: spanStart, end: spanStart + 3600_000, startLevel: 0, endLevel: 0, cost: 1000 },
                        ],
                        segmentStartTime: d20Start + 10 * 3600_000,
                        segmentStartLevel: 0,
                        segmentStartCost: 1000,
                        lastUpdateTime: d20Start + 11 * 3600_000,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 0,
                        totalCost: 1100,
                    },
                ],
            });

            // Not -550 each, the whole net shared out by duration
            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': -1000, '2026-08-20': -100 });
        });

        test('a merged session extended after a pause keeps each leg on its own day', () => {
            const HOUR = 3600_000;
            // #7: 18:00-19:00 on the 19th, +0 → +0 for 1,000. #8: 20:00-21:00, +0 → +5 for 1,000,
            // reaching its +5 target. Merged, then extended to +10 at 01:00 on the 20th — a
            // four-hour pause — and spends 500 by 02:00 without moving off +5.
            const seven = createSession('/items/sword', 'Sword', 0, 5, 0);
            Object.assign(seven, {
                id: 'session_7',
                state: SessionState.COMPLETED,
                startTime: spanStart,
                lastUpdateTime: spanStart + HOUR,
                endTime: spanStart + HOUR,
                lastAttempt: { attemptNumber: 10, level: 0, timestamp: spanStart + HOUR, actionId: 'a7' },
                currentLevel: 0,
                coinCost: 1000,
                totalCost: 1000,
                totalAttempts: 10,
            });
            const eight = createSession('/items/sword', 'Sword', 0, 5, 0);
            Object.assign(eight, {
                id: 'session_8',
                state: SessionState.COMPLETED,
                startTime: spanStart + 2 * HOUR,
                lastUpdateTime: spanStart + 3 * HOUR,
                endTime: spanStart + 3 * HOUR,
                lastAttempt: { attemptNumber: 10, level: 5, timestamp: spanStart + 3 * HOUR, actionId: 'a8' },
                currentLevel: 5,
                coinCost: 1000,
                totalCost: 1000,
                totalAttempts: 10,
            });
            const merged = foldSessions(planSessionMerge([seven, eight]).ordered);

            extendSession(merged, 10, d20Start + HOUR);
            merged.coinCost += 500;
            merged.totalCost += 500;
            merged.lastUpdateTime = d20Start + 2 * HOUR;

            // Three hours of enhancing, not the seven from 20:00 on the 19th
            expect(getSessionDuration(merged)).toBe(3 * 3600);

            const result = attributeGoldSources({ ...base, enhancementSessions: [merged] });
            // The 19th: -1,000 and 9,000 - 1,000 - 1,000; the 20th: the extension's 500
            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 6000, '2026-08-20': -500 });
        });

        test('a leg that cannot be priced is left out alone; the valued legs are still booked', () => {
            // The 19th's leg climbed +0 → +5 for 1,000 (net 7,000). The 20th's leg went on to +7,
            // a level with no price: that leg alone is left out, and the session is partly valued.
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        pastActiveSpans: [
                            { start: spanStart, end: spanStart + 3600_000, startLevel: 0, endLevel: 5, cost: 1000 },
                        ],
                        segmentStartTime: d20Start + 10 * 3600_000,
                        segmentStartLevel: 5,
                        segmentStartCost: 1000,
                        lastUpdateTime: d20Start + 11 * 3600_000,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 7,
                        totalCost: 1400,
                    },
                ],
            });

            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 7000, '2026-08-20': 0 });
            expect(result.partlyPricedEnhancementSessions).toBe(1);
            expect(result.unpricedEnhancementSessions).toBe(0);
        });

        test('a session none of whose legs can be priced is unpriced, as before', () => {
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        pastActiveSpans: [
                            { start: spanStart, end: spanStart + 3600_000, startLevel: 0, endLevel: 7, cost: 1000 },
                        ],
                        segmentStartTime: d20Start + 10 * 3600_000,
                        segmentStartLevel: 7,
                        segmentStartCost: 1000,
                        lastUpdateTime: d20Start + 11 * 3600_000,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 8,
                        totalCost: 1400,
                    },
                ],
            });

            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 0, '2026-08-20': 0 });
            expect(result.unpricedEnhancementSessions).toBe(1);
            expect(result.partlyPricedEnhancementSessions).toBe(0);
        });

        test("a fresh resume's spending lands on the day it was spent, not on the old leg's days", () => {
            // The 19th's leg climbed +0 → +5 for 1,000 (net 7,000). Resumed on the 20th, the new
            // stretch has spent 500 before any attempt moved its clock: a zero-length stretch.
            const resumedAt = d20Start + 10 * 3600_000;
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    {
                        startTime: spanStart,
                        pastActiveSpans: [
                            { start: spanStart, end: spanStart + 3600_000, startLevel: 0, endLevel: 5, cost: 1000 },
                        ],
                        segmentStartTime: resumedAt,
                        segmentStartLevel: 5,
                        segmentStartCost: 1000,
                        lastUpdateTime: resumedAt,
                        itemHrid: '/items/sword',
                        startLevel: 0,
                        currentLevel: 5,
                        totalCost: 1500,
                    },
                ],
            });

            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 7000, '2026-08-20': -500 });
        });

        test('a legacy enhancement session without either stamp books to its start day, whole', () => {
            const result = attributeGoldSources({
                ...base,
                enhancementSessions: [
                    { startTime: spanStart, itemHrid: '/items/sword', startLevel: 0, currentLevel: 5, totalCost: 1000 },
                ],
            });

            expect(perDay(result, 'enhancement')).toEqual({ '2026-08-19': 7000, '2026-08-20': 0 });
        });

        test('a run that began before the window still pays the days of it that are inside', () => {
            const result = attributeGoldSources({
                ...base,
                // Two days before the window opens, still going on the 20th
                alchemySessions: [alchemyRun({ startTime: d20Start - 2 * DAY, lastActivityTime: d20Start + 2 * DAY })],
            });

            // Four days of run, so a quarter each; the two in the window are paid
            expect(result.totals.sources.alchemy).toBe(200);
        });

        test('an unpriceable run is counted once when any of its days is in the window', () => {
            const result = attributeGoldSources({
                ...base,
                alchemySessions: [
                    alchemyRun({
                        // Begins before the window and runs into it
                        startTime: d20Start - 2 * DAY,
                        lastActivityTime: spanEnd,
                        inputItemHrid: '/items/unknown_input',
                    }),
                ],
            });

            expect(result.unpricedAlchemySessions).toBe(1);
        });

        test('a run that ended before the window opened is not counted at all', () => {
            const result = attributeGoldSources({
                ...base,
                alchemySessions: [
                    alchemyRun({
                        startTime: d20Start - 5 * DAY,
                        lastActivityTime: d20Start - 4 * DAY,
                        inputItemHrid: '/items/unknown_input',
                    }),
                ],
            });

            expect(result.unpricedAlchemySessions).toBe(0);
            expect(result.totals.sources.alchemy).toBe(0);
        });
    });

    test('coverage reports when each recording starts', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                { startTime: new Date(D18).toISOString(), actionHrid: '/actions/combat/cow', drops: {} },
                { startTime: new Date(D20).toISOString(), actionHrid: '/actions/combat/cow', drops: {} },
            ],
            productionDays: [{ d: '2026-08-19', outputValue: 1, inputValue: 0 }],
        });

        expect(result.coverage.combat).toBe(D18);
        expect(result.coverage.production).toBe(dayStart('2026-08-19'));
        expect(result.coverage.alchemy).toBeNull();
    });

    test('combat and gathering coverage are split the way the attribution splits them', () => {
        // Both live in the loot log, so answering both with the log's earliest
        // entry claimed combat had been recorded since a date on which only
        // foraging had — coverage for a source that had never been seen
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                { startTime: new Date(D18).toISOString(), actionHrid: '/actions/milking/cow', drops: {} },
                { startTime: new Date(D20).toISOString(), actionHrid: '/actions/combat/cow', drops: {} },
            ],
        });

        expect(result.coverage.gathering).toBe(D18);
        expect(result.coverage.combat).toBe(D20);
    });

    test('gathering coverage is null when only combat has ever been logged', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [{ startTime: new Date(D20).toISOString(), actionHrid: '/actions/combat/cow', drops: {} }],
        });

        expect(result.coverage.gathering).toBeNull();
    });

    test('offline sessions flagged partial are counted in the window only', () => {
        const result = attributeGoldSources({
            ...base,
            productionDays: [
                {
                    d: '2026-08-19',
                    offlineProfit: 500,
                    offlineSessions: { a: 300, b: 200 },
                    offlinePartial: { b: true },
                },
                { d: '2026-08-01', offlineProfit: 5, offlineSessions: { c: 5 }, offlinePartial: { c: true } },
                { d: '2026-08-18', offlineProfit: 7 },
            ],
        });
        expect(result.partialOfflineSessions).toBe(1);
    });

    test('production actions nothing could be priced for are counted and reported', () => {
        const result = attributeGoldSources({
            ...base,
            productionDays: [
                { d: '2026-08-19', outputValue: 100, inputValue: 40, actions: 2, unpricedActions: 7 },
                // Outside the window, so its uncounted actions are not this window's
                { d: '2026-08-01', outputValue: 0, inputValue: 0, unpricedActions: 3 },
            ],
        });

        expect(result.unpricedProductionActions).toBe(7);
    });

    /** An archived run, its loot map keyed the way the game keys it */
    const run = (t, loot, { partyLoot = null, consumables = [] } = {}) => ({
        combatStartTime: new Date(t).toISOString(),
        players: [
            {
                isCurrentPlayer: true,
                loot: Object.fromEntries(
                    Object.entries(loot).map(([itemHrid, count], index) => [String(index), { itemHrid, count }])
                ),
                consumables,
            },
            ...(partyLoot
                ? [
                      {
                          isCurrentPlayer: false,
                          loot: Object.fromEntries(
                              Object.entries(partyLoot).map(([itemHrid, count], index) => [
                                  `p${index}`,
                                  { itemHrid, count },
                              ])
                          ),
                          consumables: [],
                      },
                  ]
                : []),
        ],
    });

    /** A combat loot log entry, and when its drops were last current */
    const combatEntry = (t, drops, end = null) => ({
        startTime: new Date(t).toISOString(),
        ...(end === null ? {} : { endTime: new Date(end).toISOString() }),
        actionHrid: '/actions/combat/cow',
        drops,
    });

    test('a run the loot log and the archive both hold counts once, never both', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(D20, { '/items/cheese': 10 })],
            // The same day's run is in the history too; adding it would count
            // the same drops twice
            combatSessions: [run(D20, { '/items/cheese': 10 })],
        });

        expect(result.totals.sources.combat).toBe(1000);
        expect(result.combatBasis.lootLogDays).toBe(1);
        expect(result.combatBasis.sessionDays).toBe(0);
    });

    test('a day the loot log missed falls back to the run’s own loot', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [],
            combatSessions: [run(D20, { '/items/cheese': 3, '/items/log': 2 })],
        });

        expect(result.totals.sources.combat).toBe(3 * 100 + 2 * 10);
        expect(result.combatBasis.sessionDays).toBe(1);
        expect(result.combatBasis.lootLogDays).toBe(0);
    });

    test('the fallback counts only this character’s loot, not the party’s', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [run(D20, { '/items/cheese': 1 }, { partyLoot: { '/items/cheese': 50 } })],
        });

        expect(result.totals.sources.combat).toBe(100);
    });

    test('each run counts the most any recording of it saw, whichever that was', () => {
        // The 20th's run is in the loot log at 10 cheese and in the archive at
        // 999: one run, read twice, the log's copy stale. It used to be the
        // loot log's day outright and read 1,000
        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(D20, { '/items/cheese': 10 })],
            combatSessions: [run(D19, { '/items/log': 5 }), run(D20, { '/items/cheese': 999 })],
        });

        expect(result.totals.sources.combat).toBe(99900 + 50);
        // Both raised the 20th's total — the log to its 1,000, the archive the rest
        expect(result.combatBasis.lootLogDays).toBe(1);
        expect(result.combatBasis.sessionDays).toBe(2);
        expect(result.combatBasis.uncoveredDays).toBe(0);
    });

    test('a loot log entry worth nothing does not hide what the run’s own record saw', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(D20, {})],
            combatSessions: [run(D20, { '/items/cheese': 10 })],
        });

        expect(result.totals.sources.combat).toBe(1000);
        expect(result.combatBasis.lootLogDays).toBe(0);
        expect(result.combatBasis.sessionDays).toBe(1);
    });

    test('runs with an empty loot map leave a counted gap rather than a confident zero', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [{ isCurrentPlayer: true, loot: {}, consumables: [] }],
                },
            ],
        });

        expect(result.totals.sources.combat).toBe(0);
        expect(result.combatBasis.emptySessions).toBe(1);
        expect(result.combatBasis.combatRan).toBe(true);
        // Both days of the window are uncovered — the run recorded no loot and
        // the loot log recorded nothing at all
        expect(result.combatBasis.uncoveredDays).toBe(2);
    });

    test('an unflagged party run credits neither loot nor consumables to slot 0', () => {
        // A snapshot from before the isCurrentPlayer flag existed, recorded on a
        // party run. Before the fix, ownCombatPlayer fell back to players[0] and
        // this account's ledger picked up someone else's cheese and coffee.
        const result = attributeGoldSources({
            ...base,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [
                        {
                            name: 'Slot0',
                            loot: { a: { itemHrid: '/items/cheese', count: 100 } },
                            consumables: [{ itemHrid: '/items/coffee', consumed: 8 }],
                        },
                        { name: 'Slot1', loot: {}, consumables: [] },
                    ],
                },
            ],
        });

        // Both the loot row and the consumables row go through ownCombatPlayer
        // and must agree: this run is unattributed on both, not just one
        expect(result.totals.sources.combat).toBe(0);
        expect(result.totals.sources.consumables).toBe(0);
        expect(result.combatBasis.emptySessions).toBe(1);
    });

    test('consumables alone are enough to prove combat ran on an unrecorded day', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [{ isCurrentPlayer: true, consumables: [{ itemHrid: '/items/coffee', consumed: 8 }] }],
                },
            ],
        });

        expect(result.totals.sources.consumables).toBe(-200);
        expect(result.combatBasis.combatRan).toBe(true);
        expect(result.combatBasis.uncoveredDays).toBe(2);
    });

    test('a character that never fought has no gap, because it has no combat', () => {
        const result = attributeGoldSources({ ...base, combatSessions: [], lootEntries: [] });
        expect(result.combatBasis.combatRan).toBe(false);
        expect(result.combatBasis.uncoveredDays).toBe(0);
    });

    test('the retained-run bound is reported so the fallback’s reach is not overstated', () => {
        const sessions = [];
        for (let i = 0; i < 20; i += 1) sessions.push(run(D20 - i * 60_000, { '/items/log': 1 }));
        const result = attributeGoldSources({ ...base, combatSessions: sessions, sessionCap: 20 });

        expect(result.combatBasis.sessionsHeld).toBe(20);
        expect(result.combatBasis.sessionCap).toBe(20);
        // Twenty runs all landed on the 20th, so the 19th is still uncovered
        expect(result.combatBasis.uncoveredDays).toBe(1);
    });

    test('the row notes name the real bound, not a number written into the prose', () => {
        for (const key of ['combat', 'consumables']) {
            expect(SOURCE_META[key].note).toContain(`${DEFAULT_SESSION_CAP} most recent`);
            expect(SOURCE_META[key].note).not.toMatch(/twenty/i);
        }
    });

    test('the run in progress does not count toward the archive bound', () => {
        // 49 archived runs plus the live one is 50 entries in the list, but the archive still has room
        const archived = [];
        for (let i = 0; i < 49; i += 1) archived.push(run(D20 - (i + 1) * 60_000, { '/items/log': 1 }));
        const live = run(D20, { '/items/log': 1 });
        const result = attributeGoldSources({
            ...base,
            combatSessions: [...archived, live],
            archivedSessionCount: 49,
            sessionCap: 50,
        });

        expect(result.combatBasis.sessionsHeld).toBe(49);
        expect(result.combatBasis.capReached).toBe(false);
    });

    test('a full archive is capped whether or not a run is in progress', () => {
        const archived = [];
        for (let i = 0; i < 50; i += 1) archived.push(run(D20 - (i + 1) * 60_000, { '/items/log': 1 }));
        const full = attributeGoldSources({ ...base, combatSessions: archived, sessionCap: 50 });
        expect(full.combatBasis.capReached).toBe(true);
        const withLive = attributeGoldSources({
            ...base,
            combatSessions: [...archived, run(D20, { '/items/log': 1 })],
            archivedSessionCount: 50,
            sessionCap: 50,
        });
        expect(withLive.combatBasis.capReached).toBe(true);
    });

    test('combat coverage falls back to the oldest archived run when the loot log is silent', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [],
            combatSessions: [run(D19, { '/items/log': 1 }), run(D20, { '/items/log': 1 })],
        });

        expect(result.coverage.combat).toBe(D19);
        expect(result.combatBasis.lastLootLog).toBeNull();
    });

    test('the loot log’s last recording is reported for the coverage line', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(D19, { '/items/log': 1 }), combatEntry(D20, { '/items/log': 1 })],
        });

        expect(result.combatBasis.lastLootLog).toBe(D20);
    });

    test('consumables attribution is untouched by the loot fallback', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [combatEntry(D20, { '/items/cheese': 10 })],
            combatSessions: [
                run(D20, { '/items/cheese': 10 }, { consumables: [{ itemHrid: '/items/coffee', consumed: 8 }] }),
            ],
        });

        expect(result.totals.sources.consumables).toBe(-200);
        expect(result.totals.sources.combat).toBe(1000);
    });

    describe('combat drops that used to go missing', () => {
        const HOUR = 3600_000;
        const iso = (t) => new Date(t).toISOString();
        const withDuration = (session, seconds) => ({ ...session, durationSeconds: seconds });
        /** A live recorder reading of a run's running total */
        const reading = (t, loot) => ({ t, loot });
        /** One day's recorder row for one run, as unbroken stretches of readings */
        const liveRow = (d, start, stretches, offline = null) => ({
            d,
            runs: { [iso(start)]: { stretches: stretches.map(([first, last]) => ({ first, last })) } },
            ...(offline ? { offline } : {}),
        });
        const perDay = (result) => Object.fromEntries(result.days.map((row) => [row.day, row.sources.combat]));

        test('a loot log opened for the first hour of a ten-hour run no longer hides the other nine', () => {
            // The log entry is the game's first-hour snapshot of the run; the
            // day used to be the loot log's, and read 1,000 of 10,000
            const start = dayStart('2026-08-20') + 6 * HOUR;
            const result = attributeGoldSources({
                ...base,
                lootEntries: [combatEntry(start, { '/items/cheese': 10 }, start + HOUR)],
                combatSessions: [withDuration(run(start, { '/items/cheese': 100 }), 10 * 3600)],
            });

            expect(result.totals.sources.combat).toBeCloseTo(10000, 6);
        });

        test('a second run the same day counts though the loot log saw only the first', () => {
            // The day used to be the loot log's the moment it held one combat
            // entry, and the unlogged evening run was thrown away
            const morning = dayStart('2026-08-20') + 8 * HOUR;
            const evening = dayStart('2026-08-20') + 14 * HOUR;
            const result = attributeGoldSources({
                ...base,
                lootEntries: [combatEntry(morning, { '/items/cheese': 10 }, morning + 2 * HOUR)],
                combatSessions: [
                    withDuration(run(morning, { '/items/cheese': 10 }), 2 * 3600),
                    withDuration(run(evening, { '/items/log': 500 }), 6 * 3600),
                ],
            });

            expect(result.totals.sources.combat).toBeCloseTo(1000 + 5000, 6);
        });

        test('a loot log entry is spread over the span it ran, not booked to the day it began', () => {
            // An AFK grind begun eleven days before the 20th, the loot log
            // opened at noon on the 20th: the whole run used to land on its
            // start day, outside the window, and combat read 0
            const start = dayStart('2026-08-20') - 11 * DAY;
            const end = dayStart('2026-08-20') + 12 * HOUR;
            // 11.5 days at 10,000 a day
            const result = attributeGoldSources({
                ...base,
                lootEntries: [combatEntry(start, { '/items/cheese': 1150 }, end)],
            });

            expect(perDay(result)['2026-08-19']).toBeCloseTo(10000, 6);
            expect(perDay(result)['2026-08-20']).toBeCloseTo(5000, 6);
        });

        test('the live feed splits a run across midnight exactly where the tab watched it', () => {
            // The archived run alone would split this 40/60 by time; the feed
            // read 30 cheese at midnight and 50 by six in the morning
            const start = dayStart('2026-08-20') - 4 * HOUR;
            const midnight = dayStart('2026-08-20');
            const result = attributeGoldSources({
                ...base,
                combatLootDays: [
                    liveRow('2026-08-19', start, [
                        [reading(start + 60_000, {}), reading(midnight - 1000, { '/items/cheese': 30 })],
                    ]),
                    liveRow('2026-08-20', start, [
                        [
                            reading(midnight + 1000, { '/items/cheese': 30 }),
                            reading(midnight + 6 * HOUR, { '/items/cheese': 50 }),
                        ],
                    ]),
                ],
                combatSessions: [withDuration(run(start, { '/items/cheese': 50 }), 10 * 3600)],
            });

            expect(perDay(result)['2026-08-19']).toBeCloseTo(3000, 6);
            expect(perDay(result)['2026-08-20']).toBeCloseTo(2000, 6);
            expect(result.totals.sources.combat).toBeCloseTo(5000, 6);
            expect(result.combatBasis.liveDays).toBe(2);
        });

        test('the loot log adds only the tail the live feed did not see', () => {
            // The tab watched 08:00-10:00 (20 cheese); the run went on to 14:00
            // and the loot log, opened afterwards, saw all 60. Adding the two
            // would claim 80
            const start = dayStart('2026-08-20') + 8 * HOUR;
            const result = attributeGoldSources({
                ...base,
                combatLootDays: [
                    liveRow('2026-08-20', start, [
                        [reading(start + 60_000, {}), reading(start + 2 * HOUR, { '/items/cheese': 20 })],
                    ]),
                ],
                lootEntries: [combatEntry(start, { '/items/cheese': 60 }, start + 6 * HOUR)],
            });

            expect(result.totals.sources.combat).toBeCloseTo(6000, 6);
            expect(result.combatBasis.liveDays).toBe(1);
            expect(result.combatBasis.lootLogDays).toBe(1);
        });

        test('combat that ran while offline is left to the offline row, which already counts it', () => {
            // Watched 01:00-05:00 (40 cheese), offline 05:00-09:00, watched
            // again 09:00-10:00. The 40 cheese the run gained across the
            // offline window are in the Welcome Back summary's item delta
            const start = dayStart('2026-08-20') + HOUR;
            const logout = start + 4 * HOUR;
            const login = logout + 4 * HOUR;
            const result = attributeGoldSources({
                ...base,
                combatLootDays: [
                    liveRow(
                        '2026-08-20',
                        start,
                        [
                            [reading(start, {}), reading(logout, { '/items/cheese': 40 })],
                            [reading(login, { '/items/cheese': 80 }), reading(login + HOUR, { '/items/cheese': 90 })],
                        ],
                        [[logout, login]]
                    ),
                ],
            });

            expect(result.totals.sources.combat).toBeCloseTo(4000 + 1000, 6);
            expect(result.combatBasis.offlineCombat).toBeCloseTo(4000, 6);
        });

        test('food eaten while offline is left to the offline row too', () => {
            const start = dayStart('2026-08-20') + HOUR;
            const session = withDuration(
                run(start, {}, { consumables: [{ itemHrid: '/items/coffee', consumed: 8 }] }),
                8 * 3600
            );
            const result = attributeGoldSources({
                ...base,
                combatSessions: [session],
                combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [[start + 4 * HOUR, start + 8 * HOUR]] }],
            });

            // Half the run was offline, so half its 200 of coffee is the offline row's
            expect(result.totals.sources.consumables).toBeCloseTo(-100, 6);
        });

        test('an entry lying across a different run is set aside, not added on top of it', () => {
            // A loot log entry whose start matches no run, inside the span of
            // an archived one: one action cannot be two runs, and adding it
            // would count that run's drops again
            const start = dayStart('2026-08-20') + 2 * HOUR;
            const result = attributeGoldSources({
                ...base,
                lootEntries: [combatEntry(start + 3 * HOUR, { '/items/cheese': 40 }, start + 5 * HOUR)],
                combatSessions: [withDuration(run(start, { '/items/cheese': 100 }), 8 * 3600)],
            });

            expect(result.totals.sources.combat).toBeCloseTo(10000, 6);
            expect(result.combatBasis.ambiguousEntries).toBe(1);
        });

        test('a loot log entry nothing else recorded counts whole over its own span', () => {
            const start = dayStart('2026-08-20') + 2 * HOUR;
            const result = attributeGoldSources({
                ...base,
                lootEntries: [combatEntry(start, { '/items/cheese': 40 }, start + 5 * HOUR)],
                combatSessions: [withDuration(run(start + 6 * HOUR, { '/items/log': 100 }), 3600)],
            });

            expect(result.totals.sources.combat).toBeCloseTo(4000 + 1000, 6);
            expect(result.combatBasis.ambiguousEntries).toBe(0);
        });

        test('the live record reaching back past the window start lifts the run-cap warning', () => {
            const sessions = [];
            for (let i = 0; i < 20; i += 1) sessions.push(run(D20 - i * 60_000, { '/items/log': 1 }));
            const liveStart = D18;
            const result = attributeGoldSources({
                ...base,
                combatSessions: sessions,
                sessionCap: 20,
                combatLootDays: [liveRow('2026-08-18', liveStart, [[reading(liveStart, {}), reading(liveStart, {})]])],
            });

            expect(result.combatBasis.capReached).toBe(false);
            expect(result.combatBasis.liveSince).toBe(liveStart);
        });
    });

    test('activity outside the window is left out entirely', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(D18 - 5 * DAY).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { '/items/cheese': 1000 },
                },
            ],
        });
        expect(result.totals.sources.combat).toBe(0);
    });
});

describe('gathering recorded live beside the loot log', () => {
    const HOUR = 3600_000;
    const MIDNIGHT = dayStart('2026-08-20');
    const MILKING = '/actions/milking/cow';
    const base = {
        from: D19,
        to: D20 + HOUR,
        price,
        actionType: (hrid) => (hrid === MILKING ? '/action_types/milking' : null),
    };
    /** A live stretch of the recorder, on the day it was watched */
    const live = (d, from, to, gained, id = '7') => ({
        d,
        gathering: { [id]: { a: MILKING, stretches: [{ from, to, gained }] } },
    });
    /** A milking loot log entry */
    const entry = (start, end, drops) => ({
        startTime: new Date(start).toISOString(),
        endTime: new Date(end).toISOString(),
        actionHrid: MILKING,
        drops,
    });
    const perDay = (result) => Object.fromEntries(result.days.map((row) => [row.day, row.sources.gathering]));

    test('a completion recorded live counts on the day it was watched, with no loot log at all', () => {
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { '/items/milk': 10 })],
        });
        expect(perDay(result)['2026-08-20']).toBe(400);
        expect(result.coverage.gathering).toBe(MIDNIGHT + HOUR);
    });

    test('drops both recordings saw count once, never added together', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [entry(MIDNIGHT, MIDNIGHT + 2 * HOUR, { '/items/milk': 10 })],
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR / 2, MIDNIGHT + HOUR, { '/items/milk': 10 })],
        });
        expect(result.totals.sources.gathering).toBeCloseTo(400, 6);
    });

    test('the loot log adds only what the live record missed, over the time nobody watched', () => {
        // An entry from 23:00 on the 19th to 01:00 on the 20th; the tab watched
        // only the hour after midnight. The 800 the log saw beyond it belongs to
        // the unwatched hour, which is the 19th
        const result = attributeGoldSources({
            ...base,
            lootEntries: [entry(MIDNIGHT - HOUR, MIDNIGHT + HOUR, { '/items/milk': 30 })],
            itemFlowDays: [live('2026-08-20', MIDNIGHT, MIDNIGHT + HOUR, { '/items/milk': 10 })],
        });
        expect(perDay(result)['2026-08-19']).toBeCloseTo(800, 6);
        expect(perDay(result)['2026-08-20']).toBeCloseTo(400, 6);
    });

    test('a stale loot log entry adds nothing to what the live record already holds', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [entry(MIDNIGHT, MIDNIGHT + HOUR, { '/items/milk': 5 })],
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR / 4, MIDNIGHT + 3 * HOUR, { '/items/milk': 40 })],
        });
        expect(result.totals.sources.gathering).toBeCloseTo(1600, 6);
    });

    test('another action’s loot log entry is not taken for the live record’s', () => {
        const result = attributeGoldSources({
            ...base,
            actionType: () => '/action_types/milking',
            lootEntries: [
                { ...entry(MIDNIGHT, MIDNIGHT + HOUR, { '/items/milk': 5 }), actionHrid: '/actions/milking/goat' },
            ],
            itemFlowDays: [live('2026-08-20', MIDNIGHT, MIDNIGHT + HOUR, { '/items/milk': 10 })],
        });
        expect(result.totals.sources.gathering).toBeCloseTo(600, 6);
    });

    test('what the loot log saw in offline time is left to the offline row', () => {
        const offline = [MIDNIGHT - HOUR, MIDNIGHT];
        const result = attributeGoldSources({
            ...base,
            lootEntries: [entry(MIDNIGHT - HOUR, MIDNIGHT + HOUR, { '/items/milk': 30 })],
            itemFlowDays: [live('2026-08-20', MIDNIGHT, MIDNIGHT + HOUR, { '/items/milk': 10 })],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [offline] }],
        });
        expect(perDay(result)['2026-08-19']).toBe(0);
        expect(result.totals.sources.gathering).toBeCloseTo(400, 6);
    });

    test('nor is it counted here when the connection dropped too briefly to end the live stretch', () => {
        // One milk every 30 s from 1:00 to 2:00, the connection down 1:20 to 1:28. The stretch runs on across
        // it, first completion to last, and the log opened afterwards holds all 120
        const minute = 60_000;
        const start = MIDNIGHT + HOUR;
        const drop = [start + 20 * minute, start + 28 * minute];
        const day = {
            ...base,
            lootEntries: [entry(start, start + HOUR, { '/items/milk': 120 })],
            itemFlowDays: [live('2026-08-20', start + minute / 2, start + HOUR, { '/items/milk': 104 })],
        };
        const booked = (...offline) =>
            attributeGoldSources({ ...day, combatLootDays: [{ d: '2026-08-20', runs: {}, offline }] }).totals.sources
                .gathering;
        expect(booked(drop)).toBeCloseTo(104 * 40, 6);
        // Two drops in the same stretch
        expect(booked([drop[0], drop[0] + 4 * minute], [drop[1], drop[1] + 4 * minute])).toBeCloseTo(104 * 40, 6);
        // With no login in the Offline row the log's figure still counts whole
        expect(booked()).toBeCloseTo(120 * 40, 6);
    });

    test('the wait around a drop between two stretches is not time that gathered anything', () => {
        const minute = 60_000;
        const start = MIDNIGHT + HOUR;
        const row = live('2026-08-20', start, start + 20 * minute, { '/items/milk': 40 });
        const stretches = row.gathering['7'].stretches;
        stretches.push({ from: start + 32 * minute, to: start + HOUR, gained: { '/items/milk': 56 } });
        const result = attributeGoldSources({
            ...base,
            lootEntries: [entry(start, start + HOUR, { '/items/milk': 120 })],
            itemFlowDays: [row],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [[start + 20.5 * minute, start + 31.5 * minute]] }],
        });
        expect(result.totals.sources.gathering).toBeCloseTo(96 * 40, 6);
    });
});

describe('dungeon keys', () => {
    const KEY = '/items/pirate_entry_key';
    const base = { from: D19, to: D20 + 3600_000 };

    test('keys spent are a cost at today’s price, on the day they were taken, and not a consumable', () => {
        const result = attributeGoldSources({
            ...base,
            price: (itemHrid) => (itemHrid === KEY ? 2_000_000 : null),
            itemFlowDays: [{ d: '2026-08-20', keys: { [KEY]: 3 } }],
        });
        const day = result.days.find((row) => row.day === '2026-08-20');
        expect(day.sources.dungeonKeys).toBe(-6_000_000);
        expect(result.totals.sources.consumables).toBe(0);
        expect(result.coverage.dungeonKeys).toBe(dayStart('2026-08-20'));
    });

    test('a key the market cannot price costs what net worth carried it at', () => {
        const result = attributeGoldSources({
            ...base,
            price: () => null,
            holdingPrice: (itemHrid) => (itemHrid === KEY ? 1_500_000 : null),
            itemFlowDays: [{ d: '2026-08-20', keys: { [KEY]: 1 } }],
        });
        expect(result.totals.sources.dungeonKeys).toBe(-1_500_000);
    });
});

describe('skilling drinks', () => {
    test('drinks used up skilling are a cost, and the combat consumables row is untouched by them', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price: (itemHrid) => (itemHrid === '/items/foraging_tea' ? 900 : null),
            itemFlowDays: [{ d: '2026-08-20', drinks: { '/items/foraging_tea': 40 } }],
        });
        expect(result.totals.sources.skillingDrinks).toBe(-36_000);
        expect(result.totals.sources.consumables).toBe(0);
        expect(result.totals.sources.dungeonKeys).toBe(0);
    });
});

describe('an archived run beside live stamps on a device whose clock is wrong', () => {
    afterEach(() => {
        resetServerClock();
        vi.useRealTimers();
    });

    test.each([
        [0, 'learned'],
        [3_600_000, 'learned'],
        [-3_600_000, 'learned'],
        [3_600_000, 'not yet learned'],
        [3_600_000, 'learned when recorded, not since the reload'],
    ])('100 units eaten are counted once (skew %i, offset %s)', (skew, offset) => {
        const server = Date.parse('2026-08-05T10:00:00.000Z');
        const RUN = 2 * 3_600_000;
        vi.useFakeTimers();
        vi.setSystemTime(server + RUN + skew);
        resetServerClock();
        if (offset === 'learned') learnServerClock(server + RUN);
        // As the collector writes it: last seen on the device clock, and the length as far as it knew it
        const durationSeconds = (offset === 'not yet learned' ? RUN + skew : RUN) / 1000;

        const { byDay } = combatConsumablesByDay({
            liveDays: [
                {
                    combatConsumables: {
                        stretches: [{ from: server + skew, to: server + RUN + skew, used: { '/items/donut': 100 } }],
                    },
                },
            ],
            sessions: [
                {
                    combatStartTime: new Date(server).toISOString(),
                    durationSeconds,
                    timestamp: server + RUN + skew,
                    players: [{ name: 'me', consumables: [{ itemHrid: '/items/donut', consumed: 100 }] }],
                },
            ],
            price: () => 1,
        });

        expect([...byDay.values()].reduce((sum, value) => sum + value, 0)).toBeCloseTo(100, 6);
    });
});

describe('combat consumables recorded live beside the archived runs', () => {
    const HOUR = 3600_000;
    const MIDNIGHT = dayStart('2026-08-20');
    const COFFEE = '/items/coffee';
    const base = { from: D19, to: D20 + HOUR, price };

    /** A live stretch of the recorder, on the day it was watched */
    const live = (d, from, to, used) => ({
        d,
        combatConsumables: { stretches: [{ from, to, r: String(from), used }] },
    });
    /** An archived run and its own estimate of what it burned */
    const archived = (t, seconds, consumed) => ({
        combatStartTime: new Date(t).toISOString(),
        durationSeconds: seconds,
        players: [{ isCurrentPlayer: true, loot: {}, consumables: [{ itemHrid: COFFEE, consumed }] }],
    });
    const perDay = (result) => Object.fromEntries(result.days.map((row) => [row.day, row.sources.consumables]));

    test('a drink recorded live is a cost on the day it was drunk, with no archived run at all', () => {
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { [COFFEE]: 8 })],
        });
        expect(perDay(result)['2026-08-20']).toBe(-200);
        expect(result.coverage.consumables).toBe(MIDNIGHT + HOUR);
    });

    test('a run both recordings saw counts once, at the larger figure, never added together', () => {
        // The same hour: the live record counted 8 coffees, the run's own
        // estimate says 8 as well. One of them answers for it, not both
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { [COFFEE]: 8 })],
            combatSessions: [archived(MIDNIGHT + HOUR, 3600, 8)],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-200, 6);
    });

    test('the run adds only what the live record did not see', () => {
        // The tab watched 5 of the run's 8 coffees; the missing 3 are the
        // archive's to add, and nothing more
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { [COFFEE]: 5 })],
            combatSessions: [archived(MIDNIGHT + HOUR, 3600, 8)],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-200, 6);
    });

    test('a live record larger than the run’s estimate is not trimmed down to it', () => {
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { [COFFEE]: 12 })],
            combatSessions: [archived(MIDNIGHT + HOUR, 3600, 8)],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-300, 6);
    });

    test('a run the archive has rolled over still counts, from the live record alone', () => {
        // Yesterday's grind is off the end of the twenty-run archive; the live
        // record is all that is left of it, and it is enough
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [
                live('2026-08-19', dayStart('2026-08-19') + HOUR, dayStart('2026-08-19') + 2 * HOUR, { [COFFEE]: 4 }),
                live('2026-08-20', MIDNIGHT + HOUR, MIDNIGHT + 2 * HOUR, { [COFFEE]: 8 }),
            ],
            combatSessions: [archived(MIDNIGHT + HOUR, 3600, 8)],
        });
        expect(perDay(result)['2026-08-19']).toBe(-100);
        expect(perDay(result)['2026-08-20']).toBeCloseTo(-200, 6);
    });

    test('what was eaten while offline stays with the offline row', () => {
        // An eight-hour run, half of it offline: the live record saw nothing
        // then, and the archive's share of the offline window is left alone
        const start = MIDNIGHT + HOUR;
        const result = attributeGoldSources({
            ...base,
            to: dayStart('2026-08-21'),
            combatSessions: [archived(start, 8 * 3600, 8)],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [[start + 4 * HOUR, start + 8 * HOUR]] }],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-100, 6);
    });

    test('an offline stretch the live record cannot see is not charged twice', () => {
        // The tab watched the run's first four hours and counted 4 coffees;
        // the next four were offline and are the offline row's. The archive's
        // 8 has nothing left to add: 4 watched plus 4 ceded to offline
        const start = MIDNIGHT + HOUR;
        const result = attributeGoldSources({
            ...base,
            to: dayStart('2026-08-21'),
            itemFlowDays: [live('2026-08-20', start, start + 4 * HOUR, { [COFFEE]: 4 })],
            combatSessions: [archived(start, 8 * 3600, 8)],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [[start + 4 * HOUR, start + 8 * HOUR]] }],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-100, 6);
    });

    test('nor is food eaten in a drop too brief to end the live stretch', () => {
        const start = MIDNIGHT + HOUR;
        const drop = [start + HOUR / 2, start + HOUR / 2 + 8 * 60_000];
        const result = attributeGoldSources({
            ...base,
            itemFlowDays: [live('2026-08-20', start + 60_000, start + HOUR, { [COFFEE]: 52 })],
            combatSessions: [archived(start, 3600, 60)],
            combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [drop] }],
        });
        expect(result.totals.sources.consumables).toBeCloseTo(-52 * 25, 6);
    });
});

describe('the marketplace row at today’s valuation', () => {
    const base = { from: D19, to: D20 + 3600_000, price, marketTax: 0.05 };

    test('an input bought and crafted away is never counted twice between the two rows', () => {
        // 10 cheese carried at 100, bought for 900 and crafted into 2,000 of output:
        // the account paid 900 and gained 2,000, so 1,100 in all
        const result = attributeGoldSources({
            ...base,
            tradeFills: [{ t: D20, itemHrid: '/items/cheese', side: 'buy', quantity: 10, price: 90, coins: 900 }],
            productionDays: [{ d: '2026-08-20', outputValue: 2000, inputValue: 1000 }],
        });
        expect(result.totals.sources.marketplace).toBe(100);
        expect(result.totals.sources.production).toBe(1000);
        expect(result.totals.explained).toBe(1100);
    });

    test('a fill on an item the market cannot price is valued at net worth’s own figure, or counted', () => {
        const result = attributeGoldSources({
            ...base,
            holdingPrice: (itemHrid) => (itemHrid === '/items/relic' ? 1000 : null),
            tradeFills: [
                { t: D20, itemHrid: '/items/relic', side: 'buy', quantity: 1, price: 800, coins: 800 },
                { t: D20, itemHrid: '/items/mystery', side: 'buy', quantity: 1, price: 800, coins: 800 },
            ],
        });
        expect(result.totals.sources.marketplace).toBe(200);
        expect(result.unpricedMarketFills).toBe(1);
    });
});

describe('gains the market cannot price are worth what net worth carries them at', () => {
    const window = {
        from: D19,
        to: D20 + 3600_000,
        price,
        actionType: (hrid) => (hrid === '/actions/combat/cow' ? '/action_types/combat' : null),
        // Net worth's own fallback: a chest at its expected value, a task token
        // at the task shop
        holdingPrice: (itemHrid) => ({ '/items/rare_chest': 5000, '/items/task_token': 30000 })[itemHrid] ?? null,
    };

    test('a combat drop with no order book counts at its net worth valuation, not at nothing', () => {
        const result = attributeGoldSources({
            ...window,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [{ isCurrentPlayer: true, loot: { a: { itemHrid: '/items/rare_chest', count: 2 } } }],
                },
            ],
        });
        expect(result.totals.sources.combat).toBe(10000);
    });

    test('task tokens count at the value net worth gives them', () => {
        const result = attributeGoldSources({
            ...window,
            taskCompletions: [{ completedAt: D20, coins: 100, tokens: 2, items: [] }],
        });
        expect(result.totals.sources.tasks).toBe(100 + 60000);
    });

    test('a chest’s unquoted contents are no longer an unpriced gap', () => {
        const result = attributeGoldSources({
            ...window,
            carriedAt: (itemHrid) => (itemHrid === '/items/purple_chest' ? { value: 1000, partial: false } : null),
            chestDays: [
                {
                    d: '2026-08-20',
                    openings: { '/items/purple_chest': { count: 1, gained: { '/items/rare_chest': 1 } } },
                },
            ],
        });
        expect(result.totals.sources.chests).toBe(5000 - 1000);
        expect(result.unpricedChestItems).toBe(0);
    });

    test('the market still wins wherever it has a price', () => {
        const result = attributeGoldSources({
            ...window,
            holdingPrice: () => 999_999,
            combatSessions: [
                {
                    combatStartTime: new Date(D20).toISOString(),
                    players: [{ isCurrentPlayer: true, loot: { a: { itemHrid: '/items/cheese', count: 1 } } }],
                },
            ],
        });
        expect(result.totals.sources.combat).toBe(100);
    });
});

describe('task rerolls', () => {
    const window = { from: D19, to: D20 + 3600_000, price };

    test('what rerolling cost is booked, negative, on the day the task left the board', () => {
        const result = attributeGoldSources({
            ...window,
            holdingPrice: (itemHrid) => (itemHrid === '/items/cowbell' ? 25_000 : null),
            taskRerolls: [
                { taskId: 'a', retiredAt: D20, goldSpent: 70_000, cowbellsSpent: 3 },
                // Retired before the window: not this window's spending
                { taskId: 'b', retiredAt: D18 - DAY, goldSpent: 10_000, cowbellsSpent: 0 },
            ],
        });

        const perDay = Object.fromEntries(result.days.map((row) => [row.day, row.sources.taskRerolls]));
        expect(perDay['2026-08-20']).toBe(-(70_000 + 3 * 25_000));
        expect(result.totals.sources.taskRerolls).toBe(-(70_000 + 3 * 25_000));
        expect(result.coverage.taskRerolls).toBe(D18 - DAY);
    });

    test('cowbells count for nothing when net worth leaves them out', () => {
        // Spending a cowbell net worth does not count moves net worth by nothing
        const result = attributeGoldSources({
            ...window,
            holdingPrice: () => null,
            taskRerolls: [{ taskId: 'a', retiredAt: D20, goldSpent: 10_000, cowbellsSpent: 4 }],
        });
        expect(result.totals.sources.taskRerolls).toBe(-10_000);
    });
});

describe('alchemy side drops from the loot log', () => {
    const start = dayStart('2026-08-20') + 3600_000;
    const at = (hour) => start + hour * 3600_000;
    const CRATE = '/items/medium_artisans_crate';
    const ESSENCE = '/items/alchemy_essence';
    /** Ten hours of transmuting logs: 200 essence, 2 crates, and the cheese the session has */
    const entry = (over = {}) => ({
        actionHrid: '/actions/alchemy/transmute',
        startTime: new Date(at(0)).toISOString(),
        endTime: new Date(at(10)).toISOString(),
        primaryItemHash: '1::/item_locations/inventory::/items/log::0',
        drops: { [`${ESSENCE}::0`]: 200, [`${CRATE}::0`]: 2, '/items/cheese::0': 20 },
        ...over,
    });
    const session = {
        kind: 'transmute',
        startTime: at(0),
        lastActivityTime: at(10),
        inputItemHrid: '/items/log',
        totalAttempts: 100,
        results: { '/items/cheese': { count: 20 } },
    };
    const RUN = 2000 - 1000;
    const carried = { [ESSENCE]: { value: 5, partial: false }, [CRATE]: { value: 300, partial: true } };
    const run = (over = {}) =>
        attributeGoldSources({
            from: D19,
            to: D20 + 12 * 3600_000,
            price,
            lootEntries: [entry()],
            alchemySessions: [session],
            alchemyOutputsOf: () => ['/items/cheese'],
            carriedAt: (hrid) => carried[hrid] ?? null,
            ...over,
        });

    test.each([
        ['beside the session, whose own output is not added again', {}, RUN + 1000 + 600],
        [
            'two copies of one action are one',
            { lootEntries: [entry({ endTime: new Date(at(4)).toISOString(), drops: { [ESSENCE]: 80 } }), entry()] },
            RUN + 1600,
        ],
        [
            'an essence in the input’s own table is the session’s',
            { alchemyOutputsOf: () => ['/items/cheese', ESSENCE] },
            RUN + 600,
        ],
        [
            'an essence the session has in its results',
            {
                alchemySessions: [
                    { ...session, results: { ...session.results, [ESSENCE]: { count: 200, totalValue: 0 } } },
                ],
            },
            RUN + 600,
        ],
        ['a run with no session still has its side drops', { alchemySessions: [] }, 1600],
        [
            'time spent offline is the offline row’s',
            { alchemySessions: [], combatLootDays: [{ d: '2026-08-20', runs: {}, offline: [[at(5), at(10)]] }] },
            800,
        ],
        ['an input whose table is not known', { alchemyOutputsOf: () => null }, RUN],
        [
            'an unrefined item, which no session records',
            { lootEntries: [entry({ actionHrid: '/actions/alchemy/unrefine' })] },
            RUN,
        ],
    ])('%s', (_name, over, expected) => {
        expect(run(over).totals.sources.alchemy).toBeCloseTo(expected, 6);
    });

    test('a crate held at a minimum and an unpriced one are named, never 0 in silence', () => {
        expect(run().minimumSourceItems.alchemy).toEqual([CRATE]);
        const bare = run({ carriedAt: () => null });
        expect(bare.unpricedSourceItems.alchemy).toEqual([ESSENCE, CRATE]);
        expect(bare.totals.sources.alchemy).toBe(RUN);
    });
});

describe('the Alchemy row by action', () => {
    const start = dayStart('2026-08-20') + 3600_000;
    const session = (kind, cheese, over = {}) => ({
        kind,
        startTime: start,
        lastActivityTime: start + 3600_000,
        inputItemHrid: '/items/log',
        totalAttempts: 10,
        results: { '/items/cheese': { count: cheese } },
        ...over,
    });
    const entry = {
        actionHrid: '/actions/alchemy/decompose',
        startTime: new Date(start).toISOString(),
        endTime: new Date(start + 3600_000).toISOString(),
        primaryItemHash: '1::/item_locations/inventory::/items/log::0',
        drops: { '/items/alchemy_essence::0': 50 },
    };
    const NONE = { transmute: 0, decompose: 0, coinify: 0, other: 0 };

    test.each([
        [
            'two runs of one kind and a losing one',
            [session('transmute', 5), session('transmute', 6), session('coinify', 0)],
            [],
            {},
            { transmute: 900, coinify: -100 },
        ],
        ['a side drop goes with its own action', [session('decompose', 2)], [entry], {}, { decompose: 100 + 250 }],
        ['a session that does not say its kind', [session(undefined, 2)], [], {}, { other: 100 }],
        [
            'a run across midnight is in the window by its part',
            [session('transmute', 2, { startTime: dayStart('2026-08-20') - 3600_000, lastActivityTime: start })],
            [],
            { from: D20 },
            { transmute: 50 },
        ],
        [
            'a day before the first net worth reading',
            [session('transmute', 2, { startTime: D18, lastActivityTime: D18 }), session('coinify', 3)],
            [],
            {
                from: D18,
                series: [
                    { t: D19, total: 1 },
                    { t: D20, total: 2 },
                ],
            },
            { coinify: 200 },
        ],
    ])('adds up to the row: %s', (_name, alchemySessions, lootEntries, over, expected) => {
        const { totals } = attributeGoldSources({
            from: D19,
            to: D20 + 12 * 3600_000,
            price,
            alchemySessions,
            lootEntries,
            alchemyOutputsOf: () => ['/items/cheese'],
            carriedAt: () => ({ value: 5, partial: false }),
            ...over,
        });
        expect(totals.alchemyKinds).toEqual({ ...NONE, ...expected });
        const sum = Object.values(totals.alchemyKinds).reduce((total, value) => total + value, 0);
        expect(sum).toBeCloseTo(totals.sources.alchemy, 6);
    });
});

describe('what a later price change puts into the marketplace row', () => {
    const BOOTS = '/items/boots';
    const HOUR = 3600_000;
    const DAY = 24 * HOUR;
    /** Boots +10 stand at 590 now */
    const value = (hrid, level) => (hrid === BOOTS && level === 10 ? 590 : 50);
    /** A trade `hours` after noon on the first day */
    const buy = (price, quantity = 1, hours = 0, over = {}) => ({
        t: D20 + hours * HOUR,
        side: 'buy',
        itemHrid: BOOTS,
        enhancementLevel: 10,
        quantity,
        price,
        coins: price * quantity,
        ...over,
    });
    const sell = (price, quantity, hours) => buy(price, quantity, hours, { side: 'sell' });
    /** Six days of records; each move of Boots +10 is `[hour of the reading after it, old price, new price]` */
    const records = (moves, over = {}) =>
        [-3, -2, -1, 0, 1, 2].map((day) => {
            const from = dayStart(localDayId(D20)) + day * DAY;
            const steps = moves
                .map(([hour, oldPrice, newPrice]) => {
                    const through = D20 + hour * HOUR;
                    return { from: through - HOUR, through, oldPrice, newPrice };
                })
                .filter((step) => step.through > from && step.through <= from + DAY);
            const items = steps.length > 0 ? [{ hrid: BOOTS, level: 10, steps }] : [];
            return { from, through: from + DAY, whole: true, items, ...over };
        });
    const jump = [24, 342, 590];

    // Coins by days after the first one, and how far off they and the recorded moves can be
    test.each([
        ['bought, and the price jumped the day after', [buy(342)], records([jump]), { 0: 248 }],
        ['bought three hours before a jump on the same day', [buy(342)], records([[3, 342, 590]]), { 0: 248 }],
        ['bought after the jump', [buy(590)], records([[-1, 342, 590]]), { 0: 0 }],
        ['bought in the hour of the jump', [buy(342, 3)], records([[0.5, 342, 590]]), { 0: 0 }, 744],
        [
            'bought and sold in the hour of the jump',
            [buy(342), sell(590, 1, 0.2)],
            records([[0.5, 342, 590]]),
            { 0: 0 },
            248,
        ],
        ['another level of it', [buy(50, 1, 0, { enhancementLevel: 9 })], records([jump]), { 0: 0 }],
        ['no records', [buy(342)], undefined, {}],
        ['old stock sold before the jump', [sell(342, 5, 0)], records([jump]), { 0: -1240 }],
        [
            'old stock sold out, and bought again at another price',
            [sell(342, 2, 0), buy(500, 2, 30)],
            records([
                [-20, 300, 342],
                [40, 500, 590],
            ]),
            { 0: -496, 1: 180 },
        ],
        [
            'three bought, two sold before the jump',
            [buy(342, 3), sell(342, 2, 20)],
            records([jump]),
            { 0: 744, 1: -496 },
        ],
        [
            'bought and sold again with no move in between',
            [buy(100, 2), sell(130, 2, 3)],
            records([
                [-20, 80, 90],
                [40, 500, 590],
            ]),
            { 0: 0 },
        ],
        [
            'two rises and a fall',
            [buy(400, 2)],
            records([
                [5, 400, 700],
                [30, 700, 800],
                [40, 800, 590],
            ]),
            { 0: 380 },
        ],
        [
            'a day in between that did not list it',
            [sell(100, 2, 0)],
            records(
                [
                    [-40, 80, 100],
                    [40, 500, 590],
                ],
                { whole: false }
            ),
            { 0: -980 },
            800,
            0,
        ],
    ])('%s', (_name, fills, prices, coins, unsure = 0, unsureMoves = unsure) => {
        const byDay = tradeCorrections(fills, prices, value, D20);
        const dayOf = (after) => localDayId(D20 + Number(after) * DAY);
        expect(Object.fromEntries([...byDay].map(([day, entry]) => [day, entry.coins]))).toEqual(
            Object.fromEntries(Object.entries(coins).map(([after, amount]) => [dayOf(after), amount]))
        );
        const total = (key) => [...byDay.values()].reduce((sum, entry) => sum + entry[key], 0);
        expect([total('unsure'), total('unsureMoves'), total('unseen')]).toEqual([unsure, unsureMoves, 0]);
    });

    test('a trade that no list and no earlier price says anything of is counted as not followed', () => {
        const byDay = tradeCorrections([buy(500, 2)], records([], { whole: false }), value, D20);
        expect(byDay.get(localDayId(D20))).toMatchObject({ coins: 0, unsure: 0, unseen: 1000, traded: 1000 });
    });

    test('the parts add up to the change, and a record of another change is not used', () => {
        const series = [
            { t: D19, total: 1000 },
            { t: D20 + 3600_000, total: 1300 },
        ];
        const record = (net, over = {}) => ({
            days: [{ day: localDayId(D20), repriced: 248, own: 5, apart: 2, split: { net, exact: true } }],
            prices: records([jump]),
            totals: {
                repriced: 248,
                own: 5,
                apart: 2,
                movers: [{ hrid: BOOTS, level: 10, change: 248, oldPrice: 342, newPrice: 590 }],
                ownWhy: ['version'],
                missingDays: [],
                split: { net, exact: true },
                ...over,
            },
        });
        const attribute = (net, over) =>
            attributeGoldSources({
                from: D20,
                to: D20 + 7200_000,
                series,
                price: value,
                tradeFills: [buy(342)],
                repriced: record(net, over),
            });
        const { totals, days } = attribute(300);
        for (const { parts } of [totals, days[0]]) {
            expect(parts).toMatchObject({ net: 300, earned: 248, moved: 248, overlap: 248, own: 5, apart: 2 });
            const { earned, moved, overlap, settingChange, own, apart, notExplained } = parts;
            expect(earned + moved - overlap + settingChange + own + apart + notExplained).toBe(300);
        }
        expect(totals.residual).toBe(totals.parts.notExplained);

        const other = attribute(299 - 1000).totals;
        expect(other.parts).toMatchObject({ moved: null, own: 0, overlap: 248 });
        // What the price did after the buy is in the marketplace row, recorded in this window or not
        expect(other.parts.notExplained).toBe(300);
        expect(other.movers).toEqual([]);

        // A few minutes of a longer window are not used either, in the totals or in the days
        const early = attribute(300, { tooShort: true, pending: true, recordedSince: D20 });
        expect(early.totals).toMatchObject({ pricesPending: true, recordedSince: null, movers: [] });
        for (const { parts } of [early.totals, early.days[0]]) {
            expect(parts).toMatchObject({ moved: null, overlap: 248, notExplained: 300 });
        }
        expect(attribute(300, { recordedSince: D20 }).totals).toMatchObject({
            pricesPending: false,
            recordedSince: D20,
        });
    });
});

describe('the Labyrinth row', () => {
    const start = dayStart('2026-08-20') + 3 * 3600_000;
    const at = (hour) => start + hour * 3600_000;
    const iso = (t) => new Date(t).toISOString();
    const BOX = '/items/purdoras_box_combat';
    const TOKEN = '/items/labyrinth_token';
    const TORCH = '/items/expert_torch';
    const TEA = '/items/expert_tea_crate';
    const worth = { [BOX]: 1000, [TOKEN]: 10, [TORCH]: 5, [TEA]: 100 };
    const boxes = (count) => ({ [BOX]: count });

    /** Live readings of one run, `[t, loot]`, each its own stretch */
    const live = (begun, ...readings) =>
        readings.map(([t, loot]) => ({
            d: localDayId(t),
            runs: { [`labyrinth|${begun}`]: { stretches: [{ first: { t, loot }, last: { t, loot } }] } },
        }));
    const away = (from, to) => ({ d: localDayId(to), runs: {}, offline: [[from, to]] });
    /** A finished run: 100 torches and a tea crate taken, 10 torches back, so 550 spent */
    const run = (over = {}) => ({
        key: iso(start),
        startTrusted: true,
        endedAt: at(6),
        spent: { torch: 90, shroud: 0, beacon: 0 },
        left: { torch: 10, shroud: 0, beacon: 0 },
        itemHrids: { torch: TORCH, shroud: null, beacon: null },
        crates: { tea: TEA, coffee: '', food: '' },
        loot: boxes(4),
        ...over,
    });
    const entry = (from, to, drops) => ({
        actionHrid: '/actions/labyrinth/explore',
        startTime: iso(from),
        endTime: iso(to),
        drops: Object.fromEntries(Object.entries(drops).map(([hrid, count]) => [`${hrid}::0`, count])),
    });
    const attribute = ({ days = [], runs = [], log = [], ...over } = {}) =>
        attributeGoldSources({
            from: D19,
            to: dayEndOf('2026-08-20'),
            price,
            combatLootDays: days,
            labyrinthRuns: runs,
            lootEntries: log,
            carriedAt: (hrid) => (hrid in worth ? { value: worth[hrid], partial: false } : null),
            ...over,
        });
    const dayEndOf = (day) => dayStart(day) + 24 * 3600_000 - 1;

    test.each([
        [
            'three records of one run',
            { days: live(start, [at(5), boxes(3)]), runs: [run()], log: [entry(at(1), at(6), boxes(4))] },
            4000 - 550,
        ],
        [
            'two log entries inside one run: the larger',
            { runs: [run({ loot: undefined })], log: [entry(at(1), at(2), boxes(2)), entry(at(3), at(5), boxes(5))] },
            5000 - 550,
        ],
        [
            'an entry after the known run ended is another run',
            { runs: [run()], log: [entry(at(7), at(9), boxes(2))] },
            4000 - 550 + 2000,
        ],
        [
            'an entry across the start of a known run is set aside',
            { runs: [run()], log: [entry(at(-1), at(6), boxes(9))] },
            4000 - 550,
        ],
        [
            'an unknown run stopped and queued again, two entries that open together: the larger',
            { log: [entry(at(1), at(2), boxes(2)), entry(at(1), at(5), boxes(5))] },
            5000,
        ],
        [
            'two overlapping entries of an unknown run: the larger',
            { log: [entry(at(1), at(3), boxes(2)), entry(at(2), at(5), boxes(3))] },
            3000,
        ],
        [
            'one run filed under both spellings of its start',
            {
                runs: [
                    run(),
                    run({ key: iso(start).replace('Z', '000001Z'), spent: { torch: 40 }, left: { torch: 60 } }),
                ],
            },
            4000 - 550,
        ],
        ['a run still going, none of its supplies yet', { days: live(start, [at(1), {}], [at(2), boxes(2)]) }, 2000],
        [
            'what came while offline is the offline row’s',
            { days: [...live(start, [at(2), boxes(1)], [at(6), boxes(5)]), away(at(2), at(6))] },
            1000,
        ],
        [
            'ended unseen while offline: what came back is the offline row’s too',
            {
                days: [...live(start, [at(2), boxes(1)]), away(at(2.1), at(8))],
                runs: [
                    run({
                        endedAt: at(2),
                        endedByInference: true,
                        loot: boxes(1),
                        spent: { torch: 40 },
                        left: { torch: 60 },
                    }),
                ],
            },
            1000 - 600,
        ],
        [
            'ended unseen, never offline: the unspent supplies count as back',
            { runs: [run({ endedByInference: true })] },
            4000 - 550,
        ],
        [
            'entered while offline: its supplies are the offline row’s',
            { days: [...live(start, [at(1), boxes(3)]), away(at(-1), at(1))], runs: [run()] },
            1000 + 50,
        ],
        [
            'a token net worth leaves out',
            { runs: [run({ loot: { [TOKEN]: 700 } })], leftOut: (hrid) => hrid === TOKEN },
            -550,
        ],
        ['a token net worth counts', { runs: [run({ loot: { [TOKEN]: 700 } })] }, 7000 - 550],
        ['nothing recorded', {}, 0],
        ['a run whose rewards nobody recorded is no loss', { runs: [run({ loot: undefined })] }, 0],
        [
            'runs only the log saw, after one not seen to its end: each its own',
            {
                days: live(start, [at(2), boxes(3)]),
                log: [entry(at(8), at(12), boxes(4)), entry(at(14), at(20), boxes(2))],
            },
            9000,
        ],
        [
            'the same, the first filed by inference',
            {
                runs: [run({ endedAt: at(2), endedByInference: true, loot: boxes(3) })],
                log: [entry(at(8), at(12), boxes(4)), entry(at(14), at(20), boxes(2))],
            },
            9000 - 550,
        ],
        [
            'the ledger saw it for longer than the live record did: a log entry in between is that run',
            {
                days: live(start, [at(2), boxes(1)]),
                runs: [run({ endedAt: at(6), endedByInference: true })],
                log: [entry(at(3), at(6), boxes(4))],
            },
            4000 - 550,
        ],
        [
            'the ledger saw it after the offline stretch: its supplies came back later',
            {
                days: [...live(start, [at(2), boxes(4)]), away(at(2.1), at(4))],
                runs: [run({ endedAt: at(6), endedByInference: true })],
            },
            4000 - 550,
        ],
        [
            'an entry that opened while the run was seen, and outlasts it, is that run',
            {
                days: live(start, [at(2), boxes(3)]),
                log: [entry(at(1), at(5), boxes(4)), entry(at(4), at(6), boxes(5))],
            },
            5000,
        ],
        [
            'ended while the connection was down, the end read just after the login',
            {
                days: [...live(start, [at(2), boxes(1)]), away(at(2.1), at(8))],
                runs: [run({ endedAt: at(8) + 20_000, loot: boxes(1) })],
            },
            1000 - 600,
        ],
        [
            'still going at the login after an offline stretch: what came back later is its own',
            {
                days: [...live(start, [at(2), boxes(1)], [at(4), boxes(1)]), away(at(2.1), at(4))],
                runs: [run({ endedAt: at(6), loot: boxes(1) })],
            },
            1000 - 550,
        ],
        [
            'two copies, one from the door and one that saw the end: the fuller of each, never the sum',
            {
                runs: [
                    run({
                        key: iso(start).replace('Z', '000001Z'),
                        spent: { torch: 60 },
                        left: { torch: 40 },
                        endedAt: at(3),
                        endedByInference: true,
                        loot: boxes(1),
                    }),
                    run({ startTrusted: false, spent: { torch: 30 }, crates: undefined }),
                ],
            },
            4000 - 300 - 100,
        ],
        [
            'an entry of a short run that opened just before the next one started',
            {
                days: [...live(start, [start + 30_000, boxes(5)]), ...live(start + 100_000, [at(2), boxes(1)])],
                log: [entry(start + 10_000, start + 50_000, boxes(5))],
            },
            6000,
        ],
    ])('%s', (_name, input, expected) => {
        const result = attribute(input);
        expect(result.totals.sources.labyrinth).toBeCloseTo(expected, 6);
        expect(result.totals.sources.combat).toBe(0);
        expect(result.unpricedSourceItems.labyrinth).toEqual([]);
    });

    test('a run across midnight pays each day what it brought there, supplies at its start and end', () => {
        const midnight = dayStart('2026-08-20');
        const begun = midnight - 2 * 3600_000;
        const result = attribute({
            days: live(begun, [midnight - 1, boxes(1)], [midnight, boxes(1)]),
            runs: [run({ key: iso(begun), endedAt: midnight + 3600_000 })],
        });
        const perDay = result.days.map((row) => Math.round(row.sources.labyrinth));
        expect(perDay).toEqual([1000 - 500 - 100, 3000 + 50]);
    });

    test('opening the boxes it brought adds only the luck: what is held in the end is what came out', () => {
        const { sources, chests } = attribute({
            runs: [run()],
            chestDays: [{ d: '2026-08-20', openings: { [BOX]: { count: 4, gained: { '/items/cheese': 30 } } } }],
        }).totals;
        expect(chests).toEqual({ loot: 3000, worth: 4000 });
        expect(sources).toMatchObject({ labyrinth: 4000 - 550, chests: 3000 - 4000 });
    });

    test('an unpriced reward is named, and runs short of rewards or supplies are counted', () => {
        const { unpricedSourceItems, labyrinthBasis } = attribute({
            days: live(at(8), [at(9), boxes(1)]),
            runs: [
                run({ loot: { ...boxes(1), '/items/purity_rune': 1 } }),
                run({ key: iso(at(7)), endedAt: at(7.5), crates: undefined }),
                run({ key: iso(at(10)), endedAt: at(11), loot: undefined }),
            ],
        });
        expect(unpricedSourceItems.labyrinth).toEqual(['/items/purity_rune']);
        expect(labyrinthBasis).toEqual({
            runs: 4,
            noRewards: 1,
            partRewards: 1,
            noSupplies: 1,
            partSupplies: 1,
            ambiguousEntries: 0,
        });
    });
});

describe('residual decomposition by asset category', () => {
    // `inventory` holds the coins as well, the way the tracker stores it
    const open = { t: D19, total: 900, gold: 100, inventory: 400, equipment: 300, listings: 0, house: 200 };
    const close = { t: D20, total: 1450, gold: 150, inventory: 800, equipment: 300, listings: 50, house: 300 };
    const without = (snapshot, field) => {
        const { [field]: _gone, ...rest } = snapshot;
        return rest;
    };

    test.each([
        ['the coins count once and the parts add up', open, close, { gold: 50, items: 400, fixed: 100, sum: 550 }],
        [
            'coins spent on stock',
            open,
            { ...close, total: 900, gold: 0, inventory: 400, listings: 0, house: 200 },
            { gold: -100, items: 100, fixed: 0, sum: 0 },
        ],
        [
            'coins stated on one close only',
            without(open, 'gold'),
            close,
            { gold: null, items: null, fixed: 100, sum: null },
        ],
    ])('%s', (_name, before, after, expected) => {
        expect(categoryBreakdown(before, after)).toEqual({ ...expected, total: after.total - before.total });
    });

    test('a field present on one close and missing on the other makes its group null', () => {
        const partial = { ...close };
        delete partial.house;
        const breakdown = categoryBreakdown(open, partial);
        expect(breakdown.fixed).toBeNull();
        // The measurable groups still report, and the sum refuses to
        expect(breakdown.gold).toBe(50);
        expect(breakdown.items).toBe(400);
        expect(breakdown.sum).toBeNull();
    });

    test('a field missing from both closes is skipped, not counted as a zero', () => {
        // Neither close carries guildShrines — an account with no shrines,
        // which is not the same as one whose shrines did not move
        expect(categoryDelta(open, close, ['house', 'guildShrines'])).toBe(100);
        // Nothing measurable at all is null rather than zero
        expect(categoryDelta(open, close, ['guildShrines'])).toBeNull();
    });

    test('there is no breakdown without two snapshots', () => {
        expect(categoryBreakdown(null, close)).toBeNull();
        expect(categoryBreakdown(open, null)).toBeNull();
    });

    test('the categories and the total may differ, and both are reported', () => {
        // `total` carries assets excluded from net worth; the fields do not
        const breakdown = categoryBreakdown(open, { ...close, total: 2000 });
        expect(breakdown.sum).toBe(550);
        expect(breakdown.total).toBe(1100);
    });

    test('the attribution carries a breakdown per day and for the window', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price,
            series: [
                { t: D18, total: 1000, gold: 100, inventory: 400, equipment: 300, listings: 0, house: 200 },
                { t: D19, total: 1200, gold: 200, inventory: 500, equipment: 300, listings: 0, house: 200 },
                { t: D20, total: 1600, gold: 150, inventory: 800, equipment: 300, listings: 50, house: 300 },
            ],
        });

        expect(result.days[0].categories).toMatchObject({ gold: 100, items: 0, fixed: 0 });
        expect(result.days[1].categories).toMatchObject({ gold: -50, items: 400, fixed: 100 });
        expect(result.totals.categories).toMatchObject({ gold: 50, items: 400, fixed: 100, sum: 550 });
    });

    test('a day with only one close has no breakdown at all', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price,
            series: [{ t: D20, total: 1600, gold: 150, inventory: 800, equipment: 0, listings: 0, house: 0 }],
        });
        expect(result.days[0].categories).toBeNull();
        expect(result.days[0].delta).toBeNull();
    });
});

describe('market movement over the detail snapshots', () => {
    const HOUR = 3600_000;

    test('prices the shares held right through the window', () => {
        const movement = marketMovement([
            { t: D20, items: { '/items/cheese:0': { count: 10, value: 1000 } } },
            { t: D20 + 24 * HOUR, items: { '/items/cheese:0': { count: 10, value: 1500 } } },
        ]);
        // 10 held × (150 − 100)
        expect(movement.value).toBe(500);
        expect(movement.hours).toBe(24);
        expect(movement.heldItems).toBe(1);
    });

    test('only the shares held through both ends count', () => {
        const movement = marketMovement([
            { t: D20, items: { '/items/cheese:0': { count: 10, value: 1000 } } },
            { t: D20 + HOUR, items: { '/items/cheese:0': { count: 30, value: 4500 } } },
        ]);
        // min(10, 30) × (150 − 100); the twenty bought inside the window
        // changed hands at a price this has no record of
        expect(movement.value).toBe(500);
    });

    test('an item that appeared or disappeared contributes nothing', () => {
        const movement = marketMovement([
            { t: D20, items: { '/items/milk:0': { count: 5, value: 200 } } },
            { t: D20 + HOUR, items: { '/items/cheese:0': { count: 5, value: 900 } } },
        ]);
        expect(movement.value).toBe(0);
        expect(movement.heldItems).toBe(0);
    });

    test('coins never revalue and are skipped', () => {
        const movement = marketMovement([
            { t: D20, items: { '/items/coin:0': { count: 100, value: 100 } } },
            { t: D20 + HOUR, items: { '/items/coin:0': { count: 500, value: 500 } } },
        ]);
        expect(movement.value).toBe(0);
        expect(movement.heldItems).toBe(0);
    });

    test('houses and the other non-market holdings are skipped too', () => {
        const movement = marketMovement([
            { t: D20, items: { 'house:/house_rooms/kitchen': { count: 4, value: 400 } } },
            { t: D20 + HOUR, items: { 'house:/house_rooms/kitchen': { count: 4, value: 800 } } },
        ]);
        expect(movement.heldItems).toBe(0);
    });

    test('a zero count cannot make a unit price and is skipped', () => {
        const movement = marketMovement([
            { t: D20, items: { '/items/cheese:0': { count: 0, value: 0 } } },
            { t: D20 + HOUR, items: { '/items/cheese:0': { count: 10, value: 1500 } } },
        ]);
        expect(movement.heldItems).toBe(0);
    });

    test('fewer than two usable snapshots is null, never a zero', () => {
        expect(marketMovement([])).toBeNull();
        expect(marketMovement([{ t: D20, items: {} }])).toBeNull();
        expect(marketMovement(undefined)).toBeNull();
        // Two at the same instant span nothing to measure a drift over
        expect(
            marketMovement([
                { t: D20, items: {} },
                { t: D20, items: {} },
            ])
        ).toBeNull();
    });

    test('the attribution reports it beside the days without folding it in', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price,
            detailSnapshots: [
                { t: D20, items: { '/items/cheese:0': { count: 10, value: 1000 } } },
                { t: D20 + HOUR, items: { '/items/cheese:0': { count: 10, value: 1500 } } },
            ],
        });
        expect(result.marketMovement.value).toBe(500);
        // Not a source, and in no day's explained figure
        expect(result.totals.explained).toBe(0);
    });
});

describe('task rewards', () => {
    const taskPrice = (itemHrid) =>
        ({ '/items/task_token': 300, '/items/cheese': 100 })[itemHrid] ?? priceTable[`${itemHrid}:0`] ?? null;

    test('coins at face value, tokens and items at market', () => {
        const value = taskCompletionValue(
            { coins: 5000, tokens: 2, items: [{ itemHrid: '/items/cheese', count: 3 }] },
            taskPrice
        );
        expect(value).toBe(5000 + 600 + 300);
    });

    test('an unpriceable reward item adds nothing rather than breaking the row', () => {
        expect(taskCompletionValue({ coins: 100, tokens: 0, items: [{ itemHrid: '/items/mystery' }] }, taskPrice)).toBe(
            100
        );
    });

    test('claims are bucketed by the local day they were claimed on', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price: taskPrice,
            series: [
                { t: D18, total: 0 },
                { t: D20, total: 100000 },
            ],
            taskCompletions: [
                { completedAt: D19, coins: 1000, tokens: 1, items: [] },
                { completedAt: D20, coins: 2000, tokens: 0, items: [] },
                // Outside the window entirely
                { completedAt: D18, coins: 999999, tokens: 0, items: [] },
            ],
        });

        expect(result.days[0].sources.tasks).toBe(1300);
        expect(result.days[1].sources.tasks).toBe(2000);
        expect(result.totals.sources.tasks).toBe(3300);
        expect(result.coverage.tasks).toBe(D18);
    });
});

describe('chest openings', () => {
    const chestPrice = (itemHrid) =>
        ({ '/items/purple_chest': 1000, '/items/cheese': 100, '/items/milk': 40 })[itemHrid] ?? null;

    test('the loot, less what the chests themselves were worth', () => {
        const day = chestOpeningDayValue(
            { d: '2026-08-20', openings: { '/items/purple_chest': { count: 3, gained: { '/items/cheese': 40 } } } },
            chestPrice
        );
        expect(day).toMatchObject({ value: 4000 - 3000, loot: 4000, worth: 3000 });
        expect(day.unpricedItems).toBe(0);
        expect(day.unpricedChests).toBe(0);
    });

    test('an unlucky day is negative, because the chests already carried their expectation', () => {
        const day = chestOpeningDayValue(
            { d: '2026-08-20', openings: { '/items/purple_chest': { count: 3, gained: { '/items/milk': 10 } } } },
            chestPrice
        );
        expect(day.value).toBe(400 - 3000);
    });

    test('coins out of a chest are face value', () => {
        const day = chestOpeningDayValue(
            { d: '2026-08-20', openings: { '/items/purple_chest': { count: 1, gained: { '/items/coin': 5000 } } } },
            chestPrice
        );
        expect(day.value).toBe(5000 - 1000);
    });

    test('a chest with no price of its own is left out whole, not reported as gross income', () => {
        const day = chestOpeningDayValue(
            { d: '2026-08-20', openings: { '/items/mystery_chest': { count: 2, gained: { '/items/cheese': 50 } } } },
            chestPrice
        );
        expect(day.value).toBe(0);
        expect(day.unpricedChests).toBe(2);
    });

    test('an unpriceable drop is counted and left out of the figure', () => {
        const day = chestOpeningDayValue(
            {
                d: '2026-08-20',
                openings: { '/items/purple_chest': { count: 1, gained: { '/items/relic': 1, '/items/cheese': 20 } } },
            },
            chestPrice
        );
        expect(day.value).toBe(2000 - 1000);
        expect(day.unpricedItems).toBe(1);
    });

    test('the attribution buckets the rows by their own day and discloses the gaps', () => {
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price: chestPrice,
            series: [
                { t: D18, total: 0 },
                { t: D20, total: 100000 },
            ],
            chestDays: [
                {
                    d: localDayId(D19),
                    openings: { '/items/purple_chest': { count: 1, gained: { '/items/cheese': 20 } } },
                },
                { d: localDayId(D20), openings: { '/items/mystery_chest': { count: 4, gained: {} } } },
                { d: localDayId(D18), openings: { '/items/purple_chest': { count: 99, gained: {} } } },
            ],
        });

        expect(result.days[0].sources.chests).toBe(1000);
        expect(result.days[1].sources.chests).toBe(0);
        expect(result.unpricedChests).toBe(4);
        // The out-of-window day is neither counted nor disclosed
        expect(result.totals.sources.chests).toBe(1000);
        expect(result.coverage.chests).toBe(dayStart(localDayId(D18)));
    });
});

describe('the deeper cost-basis fallback', () => {
    test('an alchemy input with no market price is valued at its material cost', () => {
        const session = {
            startTime: 1000,
            totalAttempts: 10,
            totalCoinsEarned: 5_000_000,
            inputItemHrid: '/items/culinary_cape',
            enhancementLevel: 0,
            results: {},
        };
        const price = () => null;
        const basis = (hrid) => (hrid === '/items/culinary_cape' ? 300_000 : null);

        // Without the basis it is unvaluable and lands in the residual
        expect(alchemySessionNet(session, price)).toBeNull();
        // With it: 5M earned minus 10 capes at their 300K material cost
        expect(alchemySessionNet(session, price, basis)).toBe(2_000_000);
    });

    test('an item transmuted back into itself nets only the real loss', () => {
        // Three transmutes that returned two capes lost ONE cape, not three —
        // the returned capes must be credited at the same material-cost basis
        // the consumed ones were charged at
        const session = {
            startTime: 1000,
            totalAttempts: 3,
            totalCoinsEarned: 0,
            inputItemHrid: '/items/culinary_cape',
            enhancementLevel: 0,
            results: { '/items/culinary_cape': { count: 2, totalValue: 0 } },
        };
        const price = () => null;
        const basis = (hrid) => (hrid === '/items/culinary_cape' ? 74_000_000 : null);

        expect(alchemySessionNet(session, price, basis)).toBe(-74_000_000);
    });

    test('an unpriced output of a different kind gets the basis credit too', () => {
        // Cape-cycling yields OTHER unpriced capes; without the symmetric
        // basis the whole yield read as zero
        const session = {
            startTime: 1000,
            totalAttempts: 1,
            totalCoinsEarned: 0,
            inputItemHrid: '/items/culinary_cape',
            enhancementLevel: 0,
            results: { '/items/artificer_cape': { count: 1, totalValue: 0 } },
        };
        const price = () => null;
        const basis = (hrid) =>
            hrid === '/items/culinary_cape' ? 74_000_000 : hrid === '/items/artificer_cape' ? 70_000_000 : null;

        expect(alchemySessionNet(session, price, basis)).toBe(-4_000_000);
    });

    test('a chest with no market price is netted against its expected value', () => {
        const row = {
            d: '2026-08-28',
            openings: { '/items/purdoras_box_combat': { count: 3, gained: { '/items/coin': 900_000 } } },
        };
        const price = (hrid) => (hrid === '/items/coin' ? 1 : null);
        const carried = (hrid) => (hrid === '/items/purdoras_box_combat' ? { value: 220_000, partial: false } : null);

        expect(chestOpeningDayValue(row, price).unpricedChests).toBe(3);
        const day = chestOpeningDayValue(row, price, carried);
        expect(day.unpricedChests).toBe(0);
        expect(day.value).toBe(900_000 - 3 * 220_000);
    });
});

describe('window edges across a daylight-saving change', () => {
    const originalTZ = process.env.TZ;
    afterEach(() => {
        if (originalTZ === undefined) delete process.env.TZ;
        else process.env.TZ = originalTZ;
    });

    test('the end of a 23-hour day is still that day', () => {
        process.env.TZ = 'America/New_York';
        // 2026-03-08 is the spring-forward day
        expect(localDayId(dayEnd('2026-03-08'))).toBe('2026-03-08');
        expect(localDayId(dayEnd('2026-03-08') + 1)).toBe('2026-03-09');
    });

    test('the end of a 25-hour day is its last millisecond', () => {
        process.env.TZ = 'America/New_York';
        // 2026-11-01 is the fall-back day
        expect(localDayId(dayEnd('2026-11-01'))).toBe('2026-11-01');
        expect(localDayId(dayEnd('2026-11-01') + 1)).toBe('2026-11-02');
    });

    test('a week ending just after midnight still covers seven local days', () => {
        process.env.TZ = 'America/New_York';
        // 00:30 on 2026-03-09, the morning after spring-forward
        const to = new Date(2026, 2, 9, 0, 30).getTime();
        expect(localDayId(windowStart(to, 7))).toBe('2026-03-03');
        expect(daysBetween(windowStart(to, 7), to)).toHaveLength(7);
    });

    test('a week ending late on a day after fall-back still covers seven local days', () => {
        process.env.TZ = 'America/New_York';
        const to = new Date(2026, 10, 3, 23, 30).getTime();
        expect(localDayId(windowStart(to, 7))).toBe('2026-10-28');
        expect(daysBetween(windowStart(to, 7), to)).toHaveLength(7);
    });
});

describe('chest openings spend their chest key', () => {
    const market = {
        '/items/pirate_chest': 1000,
        '/items/pirate_refinement_chest': 500,
        '/items/pirate_chest_key': 300,
        '/items/purple_chest': 1000,
        '/items/cheese': 100,
    };
    const price = (hrid) => market[hrid] ?? null;
    const keyOf = (hrid) =>
        ({
            '/items/pirate_chest': '/items/pirate_chest_key',
            '/items/pirate_refinement_chest': '/items/pirate_chest_key',
        })[hrid] ?? null;
    const carriedOf = (pricer) => (hrid) => (pricer(hrid) === null ? null : { value: pricer(hrid), partial: false });
    const open = (chest, count = 2) => ({
        d: '2026-08-20',
        openings: { [chest]: { count, gained: { '/items/cheese': 40 } } },
    });

    test('a dungeon chest opening subtracts the value of its key', () => {
        const day = chestOpeningDayValue(open('/items/pirate_chest'), price, carriedOf(price), keyOf);
        expect(day.value).toBe(4000 - 2000 - 2 * 300);
        expect(day.unpricedKeys).toBe(0);
    });

    test('a refinement chest is charged a chest key too', () => {
        const day = chestOpeningDayValue(open('/items/pirate_refinement_chest'), price, carriedOf(price), keyOf);
        expect(day.value).toBe(4000 - 1000 - 2 * 300);
    });

    test('a treasure chest with no key is unchanged', () => {
        const day = chestOpeningDayValue(open('/items/purple_chest'), price, carriedOf(price), keyOf);
        expect(day.value).toBe(4000 - 2000);
        expect(day.unpricedKeys).toBe(0);
    });

    test('an unpriced key is counted, never booked as free', () => {
        const noKey = (hrid) => (hrid === '/items/pirate_chest_key' ? null : price(hrid));
        const day = chestOpeningDayValue(open('/items/pirate_chest', 3), noKey, carriedOf(noKey), keyOf);
        expect(day.unpricedKeys).toBe(3);
        expect(day.value).toBe(4000 - 3000);
    });

    test('a chest carried at 0 is taken off at 0, and only its key is a cost', () => {
        const carried = (hrid) => ({ value: hrid === '/items/pirate_chest' ? 0 : market[hrid], partial: false });
        const day = chestOpeningDayValue(open('/items/pirate_chest', 3), price, carried, keyOf);
        expect(day.value).toBe(4000 - 3 * 300);
        expect(day).toMatchObject({ unpricedChests: 0, unpricedKeys: 0, partlyPricedChests: 0 });
    });

    test('a chest or key carried at a minimum is taken off at it and counted once', () => {
        const partly = (which) => (hrid) => ({ value: market[hrid], partial: which.includes(hrid) });
        const row = open('/items/pirate_chest', 3);
        for (const which of [
            ['/items/pirate_chest'],
            ['/items/pirate_chest_key'],
            ['/items/pirate_chest', '/items/pirate_chest_key'],
        ]) {
            const day = chestOpeningDayValue(row, price, partly(which), keyOf);
            expect(day.value).toBe(4000 - 3 * (1000 + 300));
            expect(day.partlyPricedChests).toBe(3);
        }
    });
});

describe('chest key charge through the attribution', () => {
    test('a chest is taken off at what net worth carried it at, and a minimum is disclosed for the window', () => {
        // Net worth carried each chest at its contents (450) less the key as bought (150), and the key in the bag
        // at the bid (50): each opening lost 350
        const chest = '/items/pirate_chest';
        const market = (hrid) => ({ '/items/cheese': 100, '/items/pirate_chest_key': 50 })[hrid] ?? null;
        const opening = { [chest]: { count: 3, gained: { '/items/cheese': 40 } } };
        const result = (partial) =>
            attributeGoldSources({
                from: D19,
                to: D20 + 3600_000,
                price: market,
                basisPrice: (hrid) => (hrid === chest ? 450 : market(hrid)),
                carriedAt: (hrid) =>
                    hrid === chest ? { value: 300, partial } : { value: market(hrid), partial: false },
                chestKeyOf: (hrid) => (hrid === chest ? '/items/pirate_chest_key' : null),
                chestDays: [
                    { d: localDayId(D18), openings: opening },
                    { d: localDayId(D19), openings: opening },
                ],
            });
        expect(result(false).totals.sources.chests).toBe(4000 - 3 * (300 + 50));
        expect(result(false).partlyPricedChests).toBe(0);
        // The figure is the same, and only the opening inside the window is disclosed
        expect(result(true).totals.sources.chests).toBe(4000 - 3 * (300 + 50));
        expect(result(true).partlyPricedChests).toBe(3);
        expect(result(true).unpricedChests).toBe(0);
    });

    test('a chest with a real market quote is charged its key', () => {
        const chest = '/items/pirate_chest';
        const market = (hrid) => ({ '/items/cheese': 100, [chest]: 450, '/items/pirate_chest_key': 150 })[hrid] ?? null;
        const result = attributeGoldSources({
            from: D19,
            to: D20 + 3600_000,
            price: market,
            chestKeyOf: (hrid) => (hrid === chest ? '/items/pirate_chest_key' : null),
            series: [
                { t: D18, total: 0 },
                { t: D20, total: 100000 },
            ],
            chestDays: [{ d: localDayId(D19), openings: { [chest]: { count: 2, gained: { '/items/cheese': 40 } } } }],
        });

        expect(result.totals.sources.chests).toBe(4000 - 2 * 450 - 2 * 150);
    });
});

describe('items a priced row counted at nothing are named, per row', () => {
    const HOUR = 3600_000;
    const MIDNIGHT = dayStart('2026-08-20');
    const base = {
        from: D19,
        to: D20 + HOUR,
        price,
        actionType: (hrid) => (hrid === '/actions/combat/cow' ? '/action_types/combat' : '/action_types/milking'),
    };
    const GHOST = '/items/ghost_relic';
    const HERB = '/items/mystery_herb';
    const KEY = '/items/pirate_entry_key';
    const archived = (t, loot, consumables = []) => ({
        combatStartTime: new Date(t).toISOString(),
        durationSeconds: 3600,
        players: [
            {
                isCurrentPlayer: true,
                loot: Object.fromEntries(
                    Object.entries(loot).map(([hrid, count], index) => [String(index), { itemHrid: hrid, count }])
                ),
                consumables,
            },
        ],
    });

    test('a window with every item priced names nothing, and a day with no recordings is unaffected', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [archived(MIDNIGHT + HOUR, { '/items/cheese': 4, '/items/coin': 50 })],
            itemFlowDays: [{ d: '2026-08-20', keys: {}, drinks: { '/items/coffee': 2 } }],
        });
        expect(result.unpricedSourceItems).toEqual({
            alchemy: [],
            labyrinth: [],
            combat: [],
            gathering: [],
            tasks: [],
            consumables: [],
            dungeonKeys: [],
            skillingDrinks: [],
        });
        expect(attributeGoldSources(base).unpricedSourceItems.combat).toEqual([]);
    });

    test('an unpriced combat drop beside priced ones and coin is named once however many runs dropped it', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [
                archived(MIDNIGHT + HOUR, { '/items/cheese': 4, [GHOST]: 2, '/items/coin': 50 }),
                archived(MIDNIGHT + 3 * HOUR, { [GHOST]: 1, '/items/milk': 1 }),
            ],
            lootEntries: [
                {
                    startTime: new Date(MIDNIGHT + 5 * HOUR).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { [GHOST]: 9, '/items/coin': 7 },
                },
            ],
        });
        expect(result.unpricedSourceItems.combat).toEqual([GHOST]);
        // The priced ones still count in full
        expect(result.totals.sources.combat).toBeGreaterThan(0);
    });

    test('a +N drop priced only at +0 is its own unpriced item', () => {
        const result = attributeGoldSources({
            ...base,
            lootEntries: [
                {
                    startTime: new Date(MIDNIGHT + HOUR).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { '/items/sword::5': 1, '/items/sword::7': 1 },
                },
            ],
        });
        expect(result.unpricedSourceItems.combat).toEqual(['/items/sword+7']);
    });

    test('a run outside the window names nothing', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [archived(D18 - 10 * DAY, { [GHOST]: 2 })],
            lootEntries: [
                {
                    startTime: new Date(D18 - 10 * DAY).toISOString(),
                    actionHrid: '/actions/combat/cow',
                    drops: { [HERB]: 2 },
                },
            ],
            itemFlowDays: [{ d: '2026-08-01', keys: { [KEY]: 2 } }],
        });
        expect(result.unpricedSourceItems.combat).toEqual([]);
        expect(result.unpricedSourceItems.dungeonKeys).toEqual([]);
    });

    test('the live combat feed, gathering, drinks, keys and combat consumables each name their own', () => {
        const result = attributeGoldSources({
            ...base,
            price: (hrid) => (hrid === '/items/cheese' ? 100 : null),
            combatLootDays: [
                {
                    d: '2026-08-20',
                    runs: {
                        [new Date(MIDNIGHT + HOUR).toISOString()]: {
                            stretches: [
                                {
                                    first: { t: MIDNIGHT + HOUR, loot: { '/items/cheese': 1 } },
                                    last: { t: MIDNIGHT + 2 * HOUR, loot: { '/items/cheese': 5, [GHOST]: 1 } },
                                },
                            ],
                        },
                    },
                },
            ],
            itemFlowDays: [
                {
                    d: '2026-08-20',
                    keys: { [KEY]: 1 },
                    drinks: { '/items/foraging_tea': 3 },
                    gathering: {
                        7: {
                            a: '/actions/milking/cow',
                            stretches: [{ from: MIDNIGHT, to: MIDNIGHT + HOUR, gained: { [HERB]: 4 } }],
                        },
                    },
                    combatConsumables: {
                        stretches: [{ from: MIDNIGHT, to: MIDNIGHT + HOUR, used: { '/items/donut': 2 } }],
                    },
                },
            ],
            taskCompletions: [
                {
                    completedAt: MIDNIGHT + 2 * HOUR,
                    coins: 100,
                    tokens: 3,
                    items: [{ itemHrid: '/items/task_crate', count: 1 }],
                },
            ],
        });
        const named = result.unpricedSourceItems;
        expect(named.combat).toEqual([GHOST]);
        expect(named.gathering).toEqual([HERB]);
        expect(named.dungeonKeys).toEqual([KEY]);
        expect(named.skillingDrinks).toEqual(['/items/foraging_tea']);
        expect(named.consumables).toEqual(['/items/donut']);
        expect(named.tasks).toEqual(['/items/task_crate', '/items/task_token']);
    });

    test('an item net worth can still carry is priced, not named', () => {
        const result = attributeGoldSources({
            ...base,
            holdingPrice: (hrid) => (hrid === GHOST ? 300 : null),
            combatSessions: [archived(MIDNIGHT + HOUR, { [GHOST]: 2 })],
        });
        expect(result.unpricedSourceItems.combat).toEqual([]);
    });

    test('an archived run names its unpriced consumable', () => {
        const result = attributeGoldSources({
            ...base,
            combatSessions: [archived(MIDNIGHT + HOUR, { '/items/cheese': 1 }, [{ itemHrid: HERB, consumed: 3 }])],
        });
        expect(result.unpricedSourceItems.consumables).toEqual([HERB]);
    });
});
