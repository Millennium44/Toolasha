/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const prices = vi.hoisted(() => ({ buy: {}, sell: {} }));
/** How the mocked runs end */
const runs = vi.hoisted(() => ({ calls: [], impl: null, build: null, sweeps: [], sweep: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => null,
        getInitClientData: () => null,
        characterData: {},
        on: () => {},
        off: () => {},
        getItemDetails: () => null,
        getCurrentCharacterId: () => null,
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: vi.fn((cache) => cache),
    buildGameDataPayload: vi.fn(),
    calculateSimRevenue: vi.fn(),
    recomputeLevelGapDebuffs: vi.fn(),
    getGuildBuffDetailMap: () => ({}),
    guildBuffMaxLevel: () => 20,
    applyGuildBuffLevel: () => [],
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: vi.fn(),
    runLabyrinthSimulation: vi.fn(),
    getMaxWorkers: () => 4,
    plannedWorkerCount: vi.fn(() => 1),
}));
vi.mock('./sim-performance-settings.js', async (importOriginal) => ({
    ...(await importOriginal()),
    maxConcurrentSims: () => 2,
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - rate),
    outputTaxRate: (rate = 0.04) => rate,
    resolveItemPrice: vi.fn((hrid, { enhancementLevel = 0, side = 'sell' } = {}) => {
        const price = prices[side === 'buy' ? 'buy' : 'sell'][`${hrid}|${enhancementLevel}`];
        return price == null ? { price: null, missing: true } : { price, missing: false };
    }),
}));
vi.mock('./weapon-switch.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        buildKitForMatch: vi.fn((...args) => (runs.build ? runs.build(...args) : actual.buildKitForMatch(...args))),
        runZoneSweep: vi.fn((params) => {
            runs.sweeps.push(params);
            return runs.sweep(params);
        }),
        runSwitchSims: vi.fn((params) => {
            runs.calls.push(params);
            return runs.impl(params);
        }),
    };
});

import {
    WeaponSwitchPanel,
    abilityLevelNote,
    budgetLine,
    buyCostText,
    costLineHtml,
    heldState,
    inputSignature,
    kitSaleHtml,
    metricValueHtml,
    netText,
} from './weapon-switch-ui.js';
import { gameData, slasher, inventory, learned, TWO } from './__fixtures__/weapon-switch-fixture.js';

const metric = (dps) => ({ dps, xpPerHour: dps * 10, profitPerHour: dps * 100, deathsPerHour: 0.1 });

let mount;
let panel;
let party;
let data;

function context(hrid) {
    return {
        gameData: data,
        playerDTOs: party,
        playerName: hrid === 'player2' ? 'Bob' : 'Me',
        isSelf: hrid === 'player1',
        items: hrid === 'player1' ? inventory : null,
        abilities: hrid === 'player1' ? learned : null,
        zoneHrid: '/actions/combat/zone',
        difficultyTier: 0,
        hours: 24,
        communityBuffs: {},
        sweepZones: [
            { zoneHrid: '/actions/combat/z1', name: 'Zone One', maxTier: 2 },
            { zoneHrid: '/actions/combat/z2', name: 'Zone Two', maxTier: 1 },
        ],
        sweepHours: 10,
        sweepZonesSource: 'all',
        ownerId: 'c1',
        stillOwner: () => true,
    };
}

const text = () => mount.textContent;
const pick = (hrid) => {
    const select = mount.querySelector('[data-switch-weapon]');
    select.value = hrid;
    select.dispatchEvent(new Event('change', { bubbles: true }));
};
const press = (selector) => mount.querySelector(selector).click();
/** Let the kits build (the page is given back between styles) and the mocked runs settle */
const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
    prices.buy = {};
    prices.sell = {};
    runs.calls = [];
    runs.build = null;
    runs.sweeps = [];
    runs.sweep = null;
    runs.impl = async (params) => ({
        metrics: new Map(params.kits.map((kit, i) => [kit.key, metric(100 + i * 10)])),
        stopped: false,
        hours: 100,
    });
    data = gameData();
    party = [slasher({ hrid: 'player1' }), slasher({ hrid: 'player2' }), slasher({ hrid: 'player3' })];
    mount = document.createElement('div');
    document.body.appendChild(mount);
    panel = new WeaponSwitchPanel({ mount, getContext: context });
});

afterEach(() => {
    panel.detach();
    mount.remove();
});

describe('Switch weapon panel', () => {
    test('lists every weapon by style, the unwearable greyed with why, and says the run length', () => {
        panel.open('player1');
        const trident = mount.querySelector('option[value="/items/blazing_trident"]');
        expect(trident.disabled).toBe(true);
        expect(trident.textContent).toContain('needs Magic 95 (has 50)');
        expect(mount.querySelector('option[value="/items/taurus_slasher"]')).toBeNull();
        expect(text()).toContain('Each kit runs 100 simulated hours');
        expect(mount.querySelector('[data-switch-run="compare"]').disabled).toBe(true);
    });

    test('Compare shows both kits, their figures and the cost, partial and named when unpriced', async () => {
        prices.sell['/items/taurus_slasher|10'] = 10e6;
        prices.sell['/items/maelstrom_plate_body|8'] = 2e6;
        prices.sell['/items/expert_melee_charm|0'] = 1e5;
        prices.buy['/items/kraken_tunic|8'] = 3e6;
        prices.buy['/items/expert_ranged_charm|0'] = 1e5;
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        const table = mount.querySelector('[data-switch-compare]');
        expect(table.textContent).toContain('Current kit');
        expect(table.textContent).toContain('Cursed Bow +10 (bought)');
        // Each new ability at the replaced one's level, with the books it takes; a kept one without a note
        expect(table.textContent).toContain('Critical Aura Lv 50 (+75 books)');
        expect(table.textContent).toContain('Steady Shot Lv 40 (+120 books)');
        expect(table.textContent).toContain('Precision Lv 30');
        expect(table.textContent).not.toContain('Precision Lv 30 (');
        expect(text()).toContain('Critical Aura is held at Lv 20: simulated at Lv 50, 75 books in the cost.');
        expect(table.textContent).toContain('Maelstrom Plate Body +8 → Kraken Tunic +8');
        expect(table.textContent).toContain('— (none to drop)');
        expect(table.textContent).toContain('DPS');
        const cost = mount.querySelector('[data-switch-cost]').textContent;
        // The bow is unpriced: "?" names it, never "buy 0"; the cost is what must be bought, a floor in words
        expect(cost).toContain('buy 3.1M + ? (Cursed Bow +10 unpriced');
        expect(cost).not.toContain('sell');
        expect(cost).toMatch(/: costs at least [\d.]+M$/);
        expect(cost).not.toContain('~');
        // The current kit's sale is shown once, above the result, and never folded into the cost
        expect(mount.querySelector('[data-switch-kit-sale]').textContent).toContain(
            'Selling your current kit: ~11.6M (Taurus Slasher +10, Maelstrom Plate Body +8, Melee Charm)'
        );
        expect(text()).toContain('Match: Equivalent tier');
        // Only the switched player changes; the run asks at least 100 hours itself
        const call = runs.calls[0];
        expect(call.playerHrid).toBe('player1');
        expect(call.kits.map((k) => k.key)).toEqual(['current', 'switched']);
        expect(call.kits[1].dto.equipment[TWO].hrid).toBe('/items/cursed_bow');
    });

    test('the panel sits below the equipment with a height cap, and the result folds away', async () => {
        const equipment = document.createElement('div');
        mount.appendChild(equipment);
        panel.open('player1');
        const el = mount.querySelector('[data-weapon-switch-panel]');
        expect(mount.lastElementChild).toBe(el);
        expect(el.style.maxHeight).toBe('45vh');
        expect(el.style.overflowY).toBe('auto');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-compare]')).not.toBeNull();
        // A result shown takes two thirds of the window, uncapped: the panel is the table's one scroller
        expect(el.style.flexGrow).toBe('2');
        expect(el.style.maxHeight).toBe('none');
        expect(el.style.overflowY).toBe('auto');
        press('[data-switch-results-toggle]');
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
        expect(el.style.maxHeight).toBe('45vh');
        expect(mount.querySelector('[data-switch-results-toggle]').textContent).toBe('Show result ▾');
        press('[data-switch-results-toggle]');
        expect(mount.querySelector('[data-switch-compare]')).not.toBeNull();
    });

    test('every Match mode and zone choice of one player fights the same seed; another player has their own', async () => {
        runs.sweep = async () => ({ figures: new Map(), stopped: false, hours: 100, runs: 0 });
        panel.open('player1');
        const setMatch = (value) => {
            const match = mount.querySelector('[data-switch-match]');
            match.value = value;
            match.dispatchEvent(new Event('change', { bubbles: true }));
        };
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        setMatch('held');
        press('[data-switch-run="compare"]');
        await flush();
        const zones = mount.querySelector('[data-switch-zones]');
        zones.value = 'all';
        zones.dispatchEvent(new Event('change', { bubbles: true }));
        press('[data-switch-run="compare"]');
        await flush();
        expect(runs.calls).toHaveLength(2);
        expect(runs.sweeps).toHaveLength(1);
        const seed = runs.calls[0].seed;
        expect(Number.isFinite(seed)).toBe(true);
        expect(runs.calls[1].seed).toBe(seed);
        expect(runs.sweeps[0].seed).toBe(seed);
        // Changed inputs (forget) draw a new one
        panel.forget('player1');
        setMatch('equivalent');
        zones.value = 'configured';
        mount.querySelector('[data-switch-zones]').value = 'configured';
        mount.querySelector('[data-switch-zones]').dispatchEvent(new Event('change', { bubbles: true }));
        press('[data-switch-run="compare"]');
        await flush();
        expect(runs.calls).toHaveLength(3);
        expect(panel._seedFor('player1')).toBe(runs.calls[2].seed);
        expect(panel._seedFor('player2')).not.toBe(panel._seedFor('player1'));
    });

    test('Held, else +0 shows the bought weapon at +0 like the other modes', async () => {
        panel.open('player1');
        mount.querySelector('[data-switch-match]').value = 'held';
        mount.querySelector('[data-switch-match]').dispatchEvent(new Event('change', { bubbles: true }));
        pick('/items/furious_spear');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-compare]').textContent).toContain('Furious Spear +0 (bought)');
    });

    test('each Match mode is its own result, shown on the row', async () => {
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-compare]')).not.toBeNull();
        const match = mount.querySelector('[data-switch-match]');
        match.value = 'held';
        match.dispatchEvent(new Event('change', { bubbles: true }));
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
        press('[data-switch-run="compare"]');
        await flush();
        expect(text()).toContain('Cursed Bow +7 (held)');
        expect(text()).toContain('Match: Held, else +0');
    });

    test('party of 3, slot 2: results are kept for that player, not shown on another', async () => {
        panel.open('player2');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(runs.calls[0].playerHrid).toBe('player2');
        expect(runs.calls[0].playerDTOs).toHaveLength(3);
        // Not the live character: the inventory's bows are not theirs, so the bow is bought
        expect(text()).toContain('(bought)');
        panel.open('player1');
        expect(mount.querySelector('[data-switch-result]')).toBeNull();
        panel.open('player2');
        pick('/items/cursed_bow');
        expect(mount.querySelector('[data-switch-compare]')).not.toBeNull();
    });

    test('an edited build is a new result', async () => {
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        party[0].equipment['/equipment_types/feet'] = null;
        panel.render();
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
    });

    test('Rank lists one row per style, greys the unwearable, and a stop says how far it got', async () => {
        let release;
        runs.impl = (params) =>
            new Promise((resolve) => {
                params.signal.addEventListener('abort', () =>
                    resolve({ metrics: new Map([['current', metric(100)]]), stopped: true, hours: 100 })
                );
                release = resolve;
            });
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        expect(release).toBeTypeOf('function');
        press('[data-switch-stop]');
        await flush();
        const table = mount.querySelector('[data-switch-rank]');
        expect(table.querySelector('[data-unwearable]').textContent).toContain('Magic 95 (has 50)');
        expect(table.textContent).toContain('Not run (stopped)');
        expect(text()).toContain('Stopped after 1 of');
        // Said once, under the table
        expect(text().match(/Stopped/g)).toHaveLength(1);
        expect(runs.calls[0].signal.aborted).toBe(true);
    });

    // Stop while any one of the kits is still being built, whichever it is: the run must end, never start
    test.each(['one', 'all'])(
        'Stop pressed while a kit is being built ends the run (zones: %s)',
        async (zones) => {
            const actual = await vi.importActual('./weapon-switch.js');
            runs.sweep = async (params) => ({
                figures: new Map(),
                stopped: params.signal.aborted,
                hours: 100,
                runs: 0,
            });
            runs.impl = async (params) => ({ metrics: new Map(), stopped: params.signal.aborted, hours: 100 });
            const setSelect = (selector, value) => {
                const select = mount.querySelector(selector);
                select.value = value;
                select.dispatchEvent(new Event('change', { bubbles: true }));
            };
            // Every style wearable, so the last one in the loop is a build, not a greyed row
            party[0].magicLevel = 100;
            let total = 0;
            for (let hold = 0; hold <= total; hold++) {
                panel.detach();
                mount.remove();
                runs.calls = [];
                runs.sweeps = [];
                mount = document.createElement('div');
                document.body.appendChild(mount);
                panel = new WeaponSwitchPanel({ mount, getContext: context });
                let release = null;
                let count = 0;
                runs.build = async (...args) => {
                    count++;
                    if (hold && count === hold) await new Promise((resolve) => (release = resolve));
                    return actual.buildKitForMatch(...args);
                };
                panel.open('player1');
                press('[data-switch-mode="rank"]');
                if (zones === 'all') setSelect('[data-switch-zones]', 'all');
                press('[data-switch-run="rank"]');
                await flush();
                if (!hold) {
                    total = count;
                    expect(total).toBeGreaterThan(1);
                    continue;
                }
                expect(release).toBeTypeOf('function');
                press('[data-switch-stop]');
                release();
                await flush();
                const started = zones === 'all' ? runs.sweeps : runs.calls;
                // Either it never started, or it started already stopped
                for (const call of started) expect(call.signal.aborted).toBe(true);
                expect(mount.querySelector('[data-switch-stop]')).toBeNull();
                expect(mount.querySelector('[data-switch-run="rank"]')).not.toBeNull();
                expect(text()).not.toContain('Simulating');
            }
            // One pass per kit, so it takes longer than the default limit allows
        },
        30_000
    );

    test('Rank fills each row as its kit finishes, and the button counts what runs', async () => {
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        const button = mount.querySelector('[data-switch-run="rank"]');
        let finish;
        runs.impl = (params) =>
            new Promise((resolve) => {
                params.onProgress({ done: 1, total: params.kits.length, key: 'current', metrics: metric(100) });
                finish = () => resolve({ metrics: new Map(), stopped: false, hours: 100 });
            });
        const label = button.textContent;
        expect(text()).toContain('1 style not offered at this tier or not wearable, listed only');
        press('[data-switch-run="rank"]');
        await flush();
        const kits = runs.calls[0].kits.length;
        // The button counts what is ranked, the tooltip says what the kits are
        expect(label).toBe(`Rank ${kits} kits`);
        expect(button.title).toContain(
            `each of the ${kits - 1} styles with a weapon at this Tier (one-handed and two-handed counted apart), plus your current kit`
        );
        // One kit done, the run still going: its row is filled, the rest wait
        const current = mount.querySelector('[data-switch-rank-row="current"]');
        expect(current.textContent).toContain('100');
        expect(text()).toContain('Waiting');
        finish();
        await flush();
    });

    test('one-handed and two-handed weapons of a style are ranked apart, each naming what is unpriced', async () => {
        // The crossbow is priced and the bow is not: before the split only the crossbow was ever ranked
        prices.buy['/items/sundering_crossbow|10'] = 5e6;
        let finish;
        runs.impl = (params) =>
            new Promise((resolve) => {
                finish = () =>
                    resolve({
                        metrics: new Map(params.kits.map((kit) => [kit.key, metric(100)])),
                        stopped: false,
                        hours: 100,
                    });
            });
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        const count = Number(mount.querySelector('[data-switch-run="rank"]').textContent.match(/\d+/)[0]);
        press('[data-switch-run="rank"]');
        await flush();
        const row = (key) => mount.querySelector(`[data-switch-rank-row="${key}"]`);
        const sent = runs.calls[0].kits;
        expect(sent).toHaveLength(count);
        expect(new Set(sent.map((kit) => kit.key)).size).toBe(count);
        for (const waiting of [true, false]) {
            expect(row('ranged:main_hand').textContent).toContain('Sundering Crossbow');
            expect(row('ranged:main_hand').textContent).toContain('Ranged, one-handed');
            expect(row('ranged:two_hand').textContent).toContain('Cursed Bow');
            expect(row('ranged:two_hand').textContent).toMatch(/Unpriced: [^]*Cursed Bow/);
            expect(row('slash:main_hand').textContent).toContain('Regal Sword');
            // The worn two-hander names its hand, since the one-handed row of its style sits beside it
            expect(row('current').textContent).toContain('two-handed');
            if (waiting) {
                expect(row('ranged:two_hand').textContent).toContain('Waiting');
                finish();
                await flush();
                expect(row('ranged:two_hand').textContent).not.toContain('Waiting');
            }
        }
    });

    test('a finished ranking orders by DPS with the switch cost', async () => {
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        const rows = [...mount.querySelectorAll('[data-switch-rank-row]:not([data-unwearable])')];
        expect(rows.length).toBe(runs.calls[0].kits.length);
        expect(rows.at(-1).getAttribute('data-switch-rank-row')).toBe('current');
        // Nothing is priced here: each switch's net is unknown, never a bare "~0"
        const cell = rows[0].querySelector('[data-switch-cost-cell]');
        expect(cell.textContent).toBe('unknown *');
        expect(cell.getAttribute('title')).toContain('Unpriced: ');
        // One sale line above the table, whatever number of rows replace the same pieces
        expect(mount.querySelectorAll('[data-switch-kit-sale]')).toHaveLength(1);
        expect(mount.querySelector('[data-switch-kit-sale]').textContent).toContain('Selling your current kit: ');
    });

    test('closing mid-run aborts the run and removes the panel', async () => {
        runs.impl = (params) => new Promise(() => params);
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        press('[data-switch-close]');
        expect(runs.calls[0].signal.aborted).toBe(true);
        expect(mount.querySelector('[data-weapon-switch-panel]')).toBeNull();
        expect(panel.isOpen()).toBe(false);
    });

    test('no other weapon, and no wearable one, each say so', () => {
        data.itemDetailMap = Object.fromEntries(
            Object.entries(data.itemDetailMap).filter(
                ([hrid, item]) =>
                    hrid === '/items/taurus_slasher' ||
                    hrid === '/items/blazing_trident' ||
                    !['/equipment_types/two_hand', '/equipment_types/main_hand'].includes(item?.equipmentDetail?.type)
            )
        );
        panel.open('player1');
        expect(mount.querySelector('[data-switch-none-wearable]')).not.toBeNull();
        data.itemDetailMap = { '/items/taurus_slasher': data.itemDetailMap['/items/taurus_slasher'] };
        panel.render();
        expect(mount.querySelector('[data-switch-empty]').textContent).toContain('No other weapon');
    });

    test('a ranking with every other style unwearable runs nothing and says so', async () => {
        party[0] = { ...party[0], rangedLevel: 1, magicLevel: 1, meleeLevel: 1, attackLevel: 1, defenseLevel: 1 };
        for (const item of Object.values(data.itemDetailMap)) {
            if (['/equipment_types/two_hand', '/equipment_types/main_hand'].includes(item?.equipmentDetail?.type)) {
                item.equipmentDetail.levelRequirements = [{ skillHrid: '/skills/melee', level: 50 }];
            }
        }
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        expect(runs.calls).toHaveLength(0);
        expect(text()).toContain('No style can be simulated');
    });
});

describe('figures resting on something unpriced, and what a result is keyed by', () => {
    test('profit marks follow the results table: drops only at least, costs only at most, both unknown', () => {
        const profit = { key: 'profit', read: (m) => m.profitPerHour * 24, fmt: (v) => String(v) };
        const m = (extra) => ({ profitPerHour: 1, ...extra });
        const drop = metricValueHtml(profit, m({ unpriced: ['/items/a'] }));
        expect(drop).toContain('data-unpriced-floor');
        expect(drop).toContain('≥');
        const cost = metricValueHtml(profit, m({ unpriced: ['/items/c'], unpricedCost: ['/items/c'] }));
        expect(cost).toContain('≤');
        const both = metricValueHtml(profit, m({ unpriced: ['/items/a', '/items/c'], unpricedCost: ['/items/c'] }));
        expect(both).toContain('data-unpriced-profit');
        expect(both).not.toContain('≤');
        expect(metricValueHtml(profit, m({}))).toBe('24');
    });

    test('a profit with an unpriced running cost is marked at most, and Match shows on each ranking row', async () => {
        runs.impl = async (params) => ({
            metrics: new Map(
                params.kits.map((kit) => [kit.key, { ...metric(100), unpricedCost: ['/items/ranged_coffee'] }])
            ),
            stopped: false,
            hours: 100,
        });
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        const row = mount.querySelector('[data-switch-rank-row="current"]');
        expect(row.querySelector('[data-unpriced-ceiling]').textContent).toContain('≤');
        expect(row.textContent).toContain('Match: Equivalent tier');
    });

    test('a pricing or community buff change is a new result', async () => {
        const base = context;
        let basis = ['hybrid', false, false];
        let buffs = {};
        panel = new WeaponSwitchPanel({
            mount,
            getContext: (hrid) => ({ ...base(hrid), priceBasis: basis, communityBuffs: buffs }),
        });
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-compare]')).not.toBeNull();
        basis = ['conservative', false, false];
        panel.render();
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
        basis = ['hybrid', false, false];
        buffs = { comExp: 1 };
        panel.render();
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
    });
});

describe('ability level labels', () => {
    test('held as it is, books bought on top, books from the bag, or books the game data does not give', () => {
        expect(abilityLevelNote({ level: 35, heldLevel: 35, books: 0 })).toBe('held');
        expect(abilityLevelNote({ level: 60, heldLevel: 35, books: 50 })).toBe('+50 books');
        expect(abilityLevelNote({ level: 1, heldLevel: 0, books: 1 })).toBe('+1 book');
        expect(abilityLevelNote({ level: 1, heldLevel: 0, books: 0 })).toBe('books in the bag');
        expect(abilityLevelNote({ level: 60, heldLevel: 0, books: null })).toBe('books unknown');
    });

    test('the budget line lists the levels the budget bought', () => {
        const line = budgetLine(
            {
                value: 11.616e6,
                partial: false,
                overBudget: false,
                level: 0,
                abilities: [
                    { hrid: '/abilities/critical_aura', level: 94, held: true, heldLevel: 20, books: 185 },
                    { hrid: '/abilities/steady_shot', level: 10, held: true, heldLevel: 10, books: 0 },
                ],
            },
            gameData()
        );
        expect(line).toContain('pieces matched at +0.');
        expect(line).toContain('Critical Aura Lv 94 (+185 books), Steady Shot Lv 10 (held)');
    });
});

describe('a failure while building kits', () => {
    test('Compare and Rank show the error in the panel and can be run again', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        runs.build = () => {
            throw new RangeError('Invalid array length');
        };
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-status]').textContent).toBe('Compare failed: Invalid array length');
        expect(mount.querySelector('[data-switch-run="compare"]').disabled).toBe(false);
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        expect(mount.querySelector('[data-switch-status]').textContent).toBe('Rank failed: Invalid array length');
        expect(runs.calls).toEqual([]);
        errors.mockRestore();
    });
});

describe('a run the panel has moved on from, or cannot draw', () => {
    test('one failing sim stops the other lanes, so no kit still queued is run', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        runs.impl = async () => {
            throw new Error('worker died');
        };
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        press('[data-switch-run="rank"]');
        await flush();
        expect(mount.querySelector('[data-switch-status]').textContent).toBe('Simulation error: worker died');
        // runSwitchSims' lanes read this signal before taking the next kit
        expect(runs.calls[0].signal.aborted).toBe(true);
        errors.mockRestore();
    });

    test('the run length line reads the hours of the zones chosen', () => {
        panel._getContext = (hrid) => ({ ...context(hrid), hours: 300, sweepHours: 150 });
        panel.open('player1');
        expect(text()).toContain('Each kit runs 300 simulated hours');
        const zones = mount.querySelector('[data-switch-zones]');
        zones.value = 'all';
        zones.dispatchEvent(new Event('change', { bubbles: true }));
        expect(text()).toContain('Each kit runs 150 simulated hours');
    });

    test('a result that throws while drawing says so and the run buttons come back', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        runs.impl = async () => ({
            metrics: new Map([
                ['current', metric(100)],
                [
                    'switched',
                    {
                        get dps() {
                            throw new Error('bad figure');
                        },
                    },
                ],
            ]),
            stopped: false,
            hours: 100,
        });
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-draw-error]').textContent).toBe(
            'Result could not be drawn: bad figure'
        );
        expect(mount.querySelector('[data-switch-run="compare"]').disabled).toBe(false);
        errors.mockRestore();
    });

    test("opening another player mid-build drops the first player's build: nothing runs or is filed", async () => {
        const actual = await vi.importActual('./weapon-switch.js');
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        runs.build = async (...args) => {
            await gate;
            return actual.buildKitForMatch(...args);
        };
        panel.open('player1');
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-status]').textContent).toBe('Building kits…');
        panel.open('player2');
        release();
        await flush();
        expect(runs.calls).toEqual([]);
        expect(mount.querySelector('[data-switch-result]')).toBeNull();
        expect(mount.querySelector('[data-switch-status]')).toBeNull();
        // Player 2 can run at once
        runs.build = null;
        pick('/items/cursed_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(runs.calls).toHaveLength(1);
        expect(runs.calls[0].playerHrid).toBe('player2');
    });
});

describe('the switch cost in words', () => {
    const cost = (fields) => ({
        buy: 0,
        learn: 0,
        sell: 0,
        net: 0,
        unpricedBuys: [],
        unpricedBooks: [],
        unpricedSells: [],
        sold: [],
        kept: [],
        partial: 'none',
        ...fields,
    });
    const line = (c) => {
        const div = document.createElement('div');
        div.innerHTML = costLineHtml(c);
        return div.textContent;
    };

    test('the cost is what must be bought: the sale of the worn kit is never in it', () => {
        const c = cost({
            sell: 14.4e9,
            net: -14.4e9,
            unpricedBuys: ['Taurus Slasher ★ +10'],
            sold: ['Soul Hunter Crossbow +10'],
            partial: 'atLeast',
        });
        // Nothing priced: unknown, with "?" naming the piece
        expect(line(c)).toBe('Switch cost: buy ? (Taurus Slasher ★ +10 unpriced), level abilities 0: unknown');
        expect(buyCostText(c, true)).toBe('unknown');
        const held = cost({ sell: 82.7e9, net: -82.7e9, soldValues: [{ name: 'Trident', value: 82.7e9 }] });
        expect(buyCostText(held)).toBe('costs nothing');
        const both = cost({ buy: 2e6, learn: 1e6, sell: 9e9, net: 3e6 - 9e9 });
        expect(buyCostText(both)).toBe('costs 3.0M');
        expect(line(both)).toBe('Switch cost: buy 2.0M, level abilities 1.0M: costs 3.0M');
    });

    test('an unpriced buy or book makes the cost a floor; an unpriced sale changes nothing in it', () => {
        const floor = cost({ buy: 5e6, net: 5e6, unpricedBooks: ['Puncture book'], partial: 'atLeast' });
        expect(buyCostText(floor)).toBe('costs at least 5.0M');
        expect(buyCostText(floor, true)).toBe('costs ≥ 5.0M');
        expect(line(floor)).toContain('level abilities ? (Puncture book unpriced)');
        const saleUnpriced = cost({ buy: 5e6, net: 5e6, unpricedSells: ['Bow +10'], partial: 'atMost' });
        expect(buyCostText(saleUnpriced)).toBe('costs 5.0M');
        // netText keeps its words for a net (the budget and older callers)
        expect(netText(cost({ sell: 3e6, net: -3e6, sold: ['Bow'] }))).toBe('gains 3.0M');
        expect(netText(cost({ unpricedBuys: ['A +0'], unpricedSells: ['B +10'], partial: 'both' }))).toBe('unknown');
    });

    test('the sale line: each piece once across rows, "?" for unpriced ones, kept pieces named', () => {
        const html = (costs) => {
            const div = document.createElement('div');
            div.innerHTML = kitSaleHtml(costs);
            return div.textContent;
        };
        const a = cost({ soldValues: [{ name: 'Trident ★ +20', value: 82.7e9 }], kept: ['Charm'] });
        const b = cost({
            soldValues: [
                { name: 'Trident ★ +20', value: 82.7e9 },
                { name: 'Shield +10', value: 1e9 },
            ],
            unpricedSells: ['Body +8'],
        });
        const text = html([a, b, null]);
        expect(text).toContain('Selling your current kit: ~83.7B (Trident ★ +20, Shield +10) + ? (Body +8 unpriced)');
        expect(text).toContain('Cannot be sold, kept: Charm');
        expect(html([cost({})])).toBe('');
    });
});

describe('Tier', () => {
    const setTier = (value) => {
        const select = mount.querySelector('[data-switch-tier]');
        select.value = String(value);
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };

    test('Rank offers Best you can wear (default), Same as worn and each item level; Compare hides it', async () => {
        panel.open('player1');
        expect(mount.querySelector('[data-switch-tier]')).toBeNull();
        expect(text()).toContain("follow the picked weapon's tier");
        // Compare's gear follows the picked 85 bow, not the worn 95 plate
        pick('/items/vampiric_bow');
        press('[data-switch-run="compare"]');
        await flush();
        expect(mount.querySelector('[data-switch-compare]').textContent).toContain('→ Revenant Tunic');
        press('[data-switch-mode="rank"]');
        const options = [...mount.querySelectorAll('[data-switch-tier] option')].map((o) => o.textContent);
        expect(options).toEqual([
            'Best you can wear',
            'Same as worn',
            'Item level 85',
            'Item level 90',
            'Item level 95',
        ]);
        expect(mount.querySelector('[data-switch-tier]').value).toBe('best');
    });

    test('a fixed item level ranks that tier, greys a style with none there, and is its own result', async () => {
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        setTier(85);
        // Only ranged has a weapon at 85: the button counts what runs
        expect(mount.querySelector('[data-switch-run="rank"]').textContent).toBe('Rank 2 kits');
        const setZones = (value) => {
            const zones = mount.querySelector('[data-switch-zones]');
            zones.value = value;
            zones.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setZones('all');
        expect(mount.querySelector('[data-switch-sweep-size]').textContent).toContain('× 2 kits: up to 10 runs');
        expect(mount.querySelector('[data-switch-sweep-size]').title).toContain('every zone (none ticked');
        setZones('configured');
        press('[data-switch-run="rank"]');
        await flush();
        const table = mount.querySelector('[data-switch-rank]');
        expect(table.querySelector('[data-switch-rank-row="stab"]').textContent).toContain(
            'Not offered: no weapon of this style at item level 85'
        );
        expect(table.querySelector('[data-switch-rank-row="ranged"]').textContent).toContain('Vampiric Bow');
        expect(table.querySelector('[data-switch-rank-row="ranged"]').textContent).toContain('Tier: Item level 85');
        // Best you can wear has no result yet; back to 85 shows the one run
        setTier('best');
        expect(mount.querySelector('[data-switch-rank]')).toBeNull();
        setTier(85);
        expect(mount.querySelector('[data-switch-rank]')).not.toBeNull();
        expect(runs.calls).toHaveLength(1);
    });
});

describe('Zones: all zones, best for each kit', () => {
    const setSelect = (selector, value) => {
        const select = mount.querySelector(selector);
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const fig = (zone, tier, profit, xp) => ({
        zoneHrid: `/actions/combat/${zone}`,
        tier,
        metrics: { ...metric(100), profitPerHour: profit, xpPerHour: xp },
    });

    test('offers the configured zone or all zones, with the sort and how many runs it can take', () => {
        panel.open('player1');
        expect([...mount.querySelectorAll('[data-switch-zones] option')].map((o) => o.textContent)).toEqual([
            'Configured zone',
            'All zones — best for each kit',
        ]);
        expect(mount.querySelector('[data-switch-sort]')).toBeNull();
        setSelect('[data-switch-zones]', 'all');
        expect([...mount.querySelectorAll('[data-switch-sort] option')].map((o) => o.textContent)).toEqual([
            'Score',
            'Profit',
            'XP',
            'DPS',
        ]);
        expect(mount.querySelector('[data-switch-sort]').value).toBe('score');
        // 3 + 2 tiers, two kits, the All Zones hours floored at 100: one line, the details in its tooltip
        const size = mount.querySelector('[data-switch-sweep-size]');
        expect(size.textContent).toBe('2 zones × 2 kits: up to 10 runs of 100 h ⓘ');
        expect(size.style.whiteSpace).toBe('nowrap');
        expect(size.title).toContain('2 zones (5 zone tiers) × 2 kits: up to 10 runs of 100 h');
        expect(size.title).toContain('single monsters and dungeons are left out');
    });

    test('Compare fills each kit as its zones finish, shows its best zone, and the sort re-reads the same runs', async () => {
        let finish;
        runs.sweep = (params) =>
            new Promise((resolve) => {
                params.onKitDone('current', [fig('z1', 0, 50, 900), fig('z2', 1, 80, 100)]);
                finish = () => {
                    params.onKitDone('switched', [fig('z1', 2, 70, 2000), fig('z2', 0, 90, 10)]);
                    resolve({ figures: new Map(), stopped: false, hours: 100, runs: 5 });
                };
            });
        panel.open('player1');
        setSelect('[data-switch-zones]', 'all');
        pick('/items/cursed_bow');
        setSelect('[data-switch-sort]', 'profit');
        press('[data-switch-run="compare"]');
        await flush();
        expect(runs.calls).toEqual([]);
        expect(runs.sweeps).toHaveLength(1);
        expect(runs.sweeps[0].zones.map((z) => z.zoneHrid)).toEqual(['/actions/combat/z1', '/actions/combat/z2']);
        expect(text()).toContain('Best zone: Zone Two T1');
        expect(text()).toContain('Simulating zones');
        finish();
        await flush();
        expect(text()).toContain('Best zone (Profit)');
        expect(text()).toContain('Best zone: Zone Two T0');
        expect(text()).toContain("the two kits' best zones can differ");
        setSelect('[data-switch-sort]', 'xp');
        expect(text()).toContain('Best zone: Zone One T0');
        expect(text()).toContain('Best zone: Zone One T2');
        expect(runs.sweeps).toHaveLength(1);
        // The configured zone is another result
        setSelect('[data-switch-zones]', 'configured');
        expect(mount.querySelector('[data-switch-compare]')).toBeNull();
    });

    test('only dungeons ticked: the label says every zone runs and the ticked boxes are left out', () => {
        panel.detach();
        panel = new WeaponSwitchPanel({
            mount,
            getContext: (hrid) => ({ ...context(hrid), sweepZonesSource: 'all', sweepZonesIgnored: 1 }),
        });
        panel.open('player1');
        setSelect('[data-switch-zones]', 'all');
        const size = mount.querySelector('[data-switch-sweep-size]');
        expect(size.title).not.toContain('none ticked');
        expect(size.title).toContain('dungeons or single monsters, which this leaves out');
        expect(size.textContent).toContain('2 zones (ticked ones left out)');
    });

    test('a kit that never wins a fight says so and ranks below kits that win, even at a loss', async () => {
        runs.sweep = async (params) => {
            const never = {
                ...fig('z1', 0, 0, 0),
                metrics: { ...metric(100), profitPerHour: 0, xpPerHour: 0, encountersPerHour: 0 },
            };
            const losing = {
                ...fig('z1', 0, -50, 5),
                metrics: { ...metric(100), profitPerHour: -50, xpPerHour: 5, encountersPerHour: 3 },
            };
            params.onKitDone('current', [never]);
            params.onKitDone(params.kits[1].key, [losing]);
            return { figures: new Map(), stopped: false, hours: 100, runs: 2 };
        };
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        setSelect('[data-switch-zones]', 'all');
        setSelect('[data-switch-sort]', 'profit');
        press('[data-switch-run="rank"]');
        await flush();
        const rows = [...mount.querySelectorAll('[data-switch-rank-row]')];
        expect(rows[0].dataset.switchRankRow).toBe(runs.sweeps[0].kits[1].key);
        expect(rows[0].querySelector('[data-switch-never-wins]')).toBeNull();
        expect(rows[1].dataset.switchRankRow).toBe('current');
        expect(rows[1].querySelector('[data-switch-never-wins]').textContent).toContain('Never wins a fight');
    });

    test('the Score is marked at least when a drop in its zone has no price', () => {
        const score = { key: 'score', read: (m) => m.score, fmt: (v) => String(Math.round(v)) };
        expect(metricValueHtml(score, { score: 40, unpriced: ['/items/a'] })).toContain('≥');
        expect(metricValueHtml(score, { score: 40, unpriced: ['/items/c'], unpricedCost: ['/items/c'] })).toContain(
            '≤'
        );
        expect(metricValueHtml(score, { score: 40 })).toBe('40');
    });

    test('by Score: one pool across kits picks the zone, orders the rows and fills a Score column', async () => {
        const scales = [];
        panel.detach();
        panel = new WeaponSwitchPanel({
            mount,
            // The host scores on the scale picked in All Zones
            getContext: (hrid) => ({
                ...context(hrid),
                scoreZones: (rows) => {
                    scales.push(rows.length);
                    for (const row of rows) row.score = row.totalXP;
                    return rows;
                },
            }),
        });
        runs.sweep = async (params) => {
            params.onKitDone('current', [fig('z1', 0, 900, 10), fig('z2', 0, 5, 40)]);
            params.onKitDone(params.kits[1].key, [fig('z1', 0, 1, 70), fig('z2', 1, 800, 20)]);
            return { figures: new Map(), stopped: false, hours: 100, runs: 4 };
        };
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        setSelect('[data-switch-zones]', 'all');
        press('[data-switch-run="rank"]');
        await flush();
        const table = () => mount.querySelector('[data-switch-rank]');
        const heads = () => [...table().querySelectorAll('th')].map((th) => th.textContent);
        const first = () => table().querySelector('[data-switch-rank-row]');
        expect(heads()).toEqual([
            '#',
            'Weapon (style)',
            'Score',
            'DPS',
            'XP/hr',
            'Profit/day',
            'Deaths',
            'Switch cost',
        ]);
        expect(scales.at(-1)).toBe(4);
        expect(first().dataset.switchRankRow).toBe(runs.sweeps[0].kits[1].key);
        expect(first().textContent).toContain('Best zone: Zone One T0');
        expect(first().cells[2].textContent).toBe('70');
        // Every row fills the table's width, waiting and greyed ones too
        for (const row of table().querySelectorAll('[data-switch-rank-row]')) {
            expect([...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(8);
        }
        setSelect('[data-switch-sort]', 'profit');
        expect(heads()).not.toContain('Score');
        expect(first().dataset.switchRankRow).toBe('current');
        for (const row of table().querySelectorAll('[data-switch-rank-row]')) {
            expect([...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(7);
        }
        expect(runs.sweeps).toHaveLength(1);
    });

    test('a book dropping during the run keeps the table, with a line that the costs are older', async () => {
        // The character's own bag, as the host gives it for the player's own sheet
        let books = 87;
        const gameData = {
            ...context('player1').gameData,
            itemDetailMap: { ...context('player1').gameData.itemDetailMap, '/items/arrows': { abilityBookDetail: {} } },
        };
        panel.detach();
        panel = new WeaponSwitchPanel({
            mount,
            getContext: (hrid) => ({
                ...context(hrid),
                gameData,
                items: [{ itemHrid: '/items/arrows', count: books }],
            }),
        });
        runs.sweep = async (params) => {
            books++;
            for (const kit of params.kits) params.onKitDone(kit.key, [fig('z1', 0, 10, 10)]);
            return { figures: new Map(), stopped: false, hours: 100, runs: 2 };
        };
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        setSelect('[data-switch-zones]', 'all');
        press('[data-switch-run="rank"]');
        await flush();
        expect(mount.querySelector('[data-switch-rank]')).not.toBeNull();
        expect(mount.querySelector('[data-switch-held-changed]').textContent).toContain('books');
        books--;
        panel.render();
        expect(mount.querySelector('[data-switch-rank]')).not.toBeNull();
        expect(mount.querySelector('[data-switch-held-changed]')).toBeNull();
    });

    test('Rank stopped mid-sweep: a kit part way says best of how many zones; one never started waits', async () => {
        runs.sweep = (params) =>
            new Promise((resolve) => {
                params.onKitDone('current', [fig('z1', 0, 50, 1), fig('z2', 0, 60, 1)]);
                params.signal.addEventListener('abort', () =>
                    resolve({
                        figures: new Map([
                            ['current', []],
                            [params.kits[1].key, [fig('z1', 0, 40, 1)]],
                        ]),
                        stopped: true,
                        hours: 100,
                        runs: 3,
                    })
                );
            });
        panel.open('player1');
        press('[data-switch-mode="rank"]');
        setSelect('[data-switch-zones]', 'all');
        press('[data-switch-run="rank"]');
        await flush();
        press('[data-switch-stop]');
        await flush();
        const key = runs.sweeps[0].kits[1].key;
        const row = mount.querySelector(`[data-switch-rank-row="${key}"]`);
        expect(row.textContent).toContain('Best zone: Zone One T0 (stopped: best of 1 of 2 zones)');
        expect(text()).toContain('Not run (stopped)');
        expect(text().match(/Stopped/g)).toHaveLength(1);
    });
});

describe('inputSignature', () => {
    test('a change to the held items or abilities changes what is held, not the key of the run', () => {
        const base = {
            playerDTOs: [{ name: 'A' }],
            zoneHrid: '/z',
            items: [{ itemHrid: '/items/a', count: 1 }],
            abilities: [],
        };
        const loot = { ...base, items: [{ itemHrid: '/items/a', count: 2 }] };
        expect(inputSignature(loot)).toBe(inputSignature(base));
        const same = heldState({ ...base, items: [{ itemHrid: '/items/a', count: 1 }] });
        expect(heldState(base)).toBe(same);
        expect(heldState({ ...base, items: [{ itemHrid: '/items/a', count: 2 }] })).not.toBe(same);
        expect(heldState({ ...base, abilities: [{ abilityHrid: '/abilities/x', level: 3 }] })).not.toBe(same);
    });

    test('drops, coins and ability experience while playing do not change it; gear and books do', () => {
        const gameData = {
            itemDetailMap: {
                '/items/bow': { equipmentDetail: {} },
                '/items/book': { abilityBookDetail: {} },
                '/items/coin': {},
                '/items/log': {},
            },
        };
        const base = {
            gameData,
            playerDTOs: [{ name: 'A' }],
            zoneHrid: '/z',
            items: [
                { itemHrid: '/items/coin', count: 100 },
                { itemHrid: '/items/bow', count: 1, enhancementLevel: 3 },
                { itemHrid: '/items/book', count: 2 },
            ],
            abilities: [{ abilityHrid: '/abilities/x', level: 3, experience: 10 }],
        };
        const playing = {
            ...base,
            items: [
                { itemHrid: '/items/log', count: 5 },
                { itemHrid: '/items/book', count: 2 },
                { itemHrid: '/items/coin', count: 900 },
                { itemHrid: '/items/bow', count: 1, enhancementLevel: 3 },
            ],
            abilities: [{ abilityHrid: '/abilities/x', level: 3, experience: 99 }],
        };
        expect(heldState(playing)).toBe(heldState(base));
        const bought = { ...base, items: [...base.items, { itemHrid: '/items/bow', count: 1, enhancementLevel: 3 }] };
        expect(heldState(bought)).not.toBe(heldState(base));
        const listed = {
            ...base,
            items: [
                ...base.items,
                {
                    itemHrid: '/items/bow',
                    count: 1,
                    enhancementLevel: 3,
                    itemLocationHrid: '/item_locations/marketplace',
                },
            ],
        };
        expect(heldState(listed)).toBe(heldState(base));
    });
});
