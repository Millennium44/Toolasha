/** @vitest-environment happy-dom
 *
 * The Party Loot panel, built rather than reasoned about.
 *
 * The arithmetic belongs to `calculatePlayerStats` and is tested where it lives.
 * What building this catches is the shape of what it is handed: cost figures
 * that are `{ask, bid}` objects rather than numbers, a player with no drops, a
 * drop the market has no price for, and the state the panel spends most of its
 * life in — nothing measured yet.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// Setting `sessions` is a write to the archive, which is what moves its revision
const game = vi.hoisted(() => {
    let sessions = [];
    return {
        data: null,
        revision: 0,
        reads: 0,
        readFails: false,
        held: [],
        get sessions() {
            return sessions;
        },
        set sessions(value) {
            sessions = value;
            this.revision += 1;
        },
        // Storage catching up without any write the revision could hear
        set sessionsSilently(value) {
            sessions = value;
        },
    };
});

// A small live config, extended past the panel's own settings to cover the
// pricing quick-settings row it now mounts: three real settings the row
// reads and writes, plus the change/load subscriptions it (and the row's
// module-level resync) register.
const settings = vi.hoisted(() => ({
    values: {
        profitCalc_pricingMode: 'hybrid',
        profitCalc_patientTickBuy: false,
        profitCalc_patientTickSell: false,
        profitCalc_pricingNaming: false,
        profitCalc_keyPricingMode: 'ask',
        // Iron Cow mode off: the row's Iron Cow lock check reads this key too,
        // and the mock's fallback for anything unlisted is `true`
        ironCow_enabled: false,
    },
    changeCallbacks: {},
}));
vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) => (key in settings.values ? settings.values[key] : true),
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback ?? 'full',
        setSetting: (key, value) => {
            settings.values[key] = value;
            (settings.changeCallbacks[key] || []).forEach((cb) => cb(key, value));
        },
        setSettingValue: (key, value) => {
            settings.values[key] = value;
            (settings.changeCallbacks[key] || []).forEach((cb) => cb(key, value));
        },
        onSettingChange: (key, callback) => {
            settings.changeCallbacks[key] = settings.changeCallbacks[key] || [];
            settings.changeCallbacks[key].push(callback);
            return () => {
                settings.changeCallbacks[key] = (settings.changeCallbacks[key] || []).filter((cb) => cb !== callback);
            };
        },
        onSettingsLoaded: () => () => {},
    },
}));
const market = vi.hoisted(() => ({ loaded: true }));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => market.loaded, getPrice: () => null } }));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => game.data },
}));
vi.mock('../combat-stats/combat-stats-calculator.js', () => ({
    valueOfLoot: () => ({ ask: 0, bid: 0, value: 0 }),
    calculatePlayerStats: (player, duration) => ({
        name: player.name,
        isCurrentPlayer: player.isCurrentPlayer,
        // `.value` is what the panel actually reads (the configured Buy/Sell
        // price); `.ask`/`.bid` ride along because the real shape carries all
        // three, and defaulting `.value` to `player.income` (the same figure
        // `.ask`/`.bid` default to) keeps every test that isn't about pricing
        // itself unaffected by the switch
        income: { bid: player.income ?? 0, ask: player.income ?? 0, value: player.incomeValue ?? player.income ?? 0 },
        consumableCosts: {
            bid: player.consumableCosts ?? 1000,
            ask: player.consumableCosts ?? 1000,
            value: player.consumableCostsValue ?? player.consumableCosts ?? 1000,
        },
        keyCosts: {
            bid: player.keyCosts ?? 500,
            ask: player.keyCosts ?? 500,
            value: player.keyCostsValue ?? player.keyCosts ?? 500,
        },
        dailyProfit: { bid: (player.income ?? 0) * 10, ask: 0, value: (player.incomeValue ?? player.income ?? 0) * 10 },
        lootList: player.lootList || [],
        incomeItems: player.incomeItems || [],
        consumableBreakdown: player.consumableBreakdown || [],
        keyBreakdown: player.keyBreakdown || [],
        duration,
        // Not part of the real return shape — carried only so a test can see
        // what duration the panel actually asked for
        _duration: duration,
    }),
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));
// Mocked outright rather than through importOriginal: the real module is
// exercised by its own tests, and pulling it in here recurses through the mock
// factory while the graph is still being built
vi.mock('../combat-stats/combat-session-history.js', () => ({
    // Like the real one: a read that cannot be made answers with what was held, and says so
    loadSessionsWithStatus: async () => {
        game.reads += 1;
        if (game.readFails) return { sessions: game.held, ok: false };
        game.held = game.sessions;
        return { sessions: game.sessions, ok: true };
    },
    sessionsRevision: () => `rev${game.revision}`,
    // `game.combinedResult` lets one test hand back a specific combined
    // snapshot (an old `combatStartTime`, per-player `durationSeconds`) to
    // check what the panel does with it, without exercising the real merge
    combineSessions: (list) =>
        game.combinedResult ?? (list.length ? { ...list[0], combined: true, sessionCount: list.length } : null),
    describeSession: (session) => `run ${session.key}`,
}));

const { partyLootPanel, buildSessionHistoryRows, SESSION_HISTORY_COLUMNS, buildSummaryText, _partyRuns, _resetView } =
    await import('./party-loot-panel.js');
const { formatKMB } = await import('../../utils/formatters.js');

const CHEST = { itemHrid: '/items/enchanted_chest', itemName: 'Enchanted Chest', count: 2, totalValue: 7_400_000 };
const ODDITY = { itemHrid: '/items/nothing', itemName: 'Unpriced Thing', count: 1, totalValue: 0 };

beforeEach(() => {
    // Which run is being viewed, and the archive read for it, are module state
    // that deliberately outlives the panel — so a test that picks a run leaves
    // the next test looking at it, and one that leaves the archive full leaves
    // the next test's identical read looking unchanged and drawing nothing
    _resetView();
    settings.values = {
        profitCalc_pricingMode: 'hybrid',
        profitCalc_patientTickBuy: false,
        profitCalc_patientTickSell: false,
        profitCalc_pricingNaming: false,
        profitCalc_keyPricingMode: 'ask',
        ironCow_enabled: false,
    };
    game.sessions = [];
    game.held = [];
    game.readFails = false;
    game.combinedResult = undefined;
    game.data = {
        combatStartTime: '2026-08-03T01:00:00Z',
        players: [
            { name: 'Briggsy99', isCurrentPlayer: false, income: 8_300_000, lootList: [CHEST] },
            { name: 'Millennium44', isCurrentPlayer: true, income: 3_700_000, lootList: [CHEST, ODDITY] },
        ],
    };
});

afterEach(() => partyLootPanel.hide());

const text = () => partyLootPanel.panel.textContent;
const FAILED = 'could not be drawn';

/**
 * Let the archive read land and draw again.
 *
 * The panel fires its storage read off `draw` rather than awaiting it, so the
 * picker is always one frame behind the archive. Twice, because the read started
 * by the *previous* draw is what the first render consumes.
 */
const settle = async () => {
    for (let i = 0; i < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        partyLootPanel.render();
    }
};

describe('the panel renders', () => {
    test('a card per character, and none of them fails', () => {
        partyLootPanel.show();

        expect(text()).toContain('Millennium44');
        expect(text()).toContain('Briggsy99');
        expect(text()).toContain('Enchanted Chest');
        expect(text()).not.toContain(FAILED);
    });

    test('yours is first whatever order the party arrived in', () => {
        // The figure you look for should always be on the same line
        partyLootPanel.show();

        expect(text().indexOf('Millennium44')).toBeLessThan(text().indexOf('Briggsy99'));
    });

    test('the costs are objects, and subtracting them naively gives NaN', () => {
        // Which is exactly how the Total Profit tile went wrong once already
        partyLootPanel.show();

        expect(text()).not.toContain('NaN');
    });

    test('the daily rate is not said to be over the session length', () => {
        game.data = { players: [game.data.players[1]], durationSeconds: 5580 };
        partyLootPanel.show();
        [...partyLootPanel.panel.querySelectorAll('[aria-expanded]')]
            .find((heading) => heading.textContent.includes('Millennium44'))
            .click();

        expect(text()).toContain('/day · session 1h 33m');
        expect(text()).not.toContain('/day over');
    });

    test('the party total comes before the characters', () => {
        partyLootPanel.show();

        expect(text()).toContain('Party of 2');
        expect(text().indexOf('Party of 2')).toBeLessThan(text().indexOf('Briggsy99'));
    });

    test('solo there is no party total, because it would be the card below it', () => {
        game.data.players = [game.data.players[1]];
        partyLootPanel.show();

        expect(text()).not.toContain('Party of');
        expect(text()).toContain('Millennium44');
    });

    test('an unpriced drop is shown as unpriced rather than as worthless', () => {
        // Zero is a claim about what it is worth; the market has simply not said
        partyLootPanel.show();

        expect(text()).toContain('Unpriced Thing');
        expect(text()).toContain('—');
    });

    test('a coin-sized count is compacted rather than overflowing its column', () => {
        game.data.players[1].lootList = [
            { itemHrid: '/items/coin', itemName: 'Coin', count: 2_581_181, totalValue: 2_581_181 },
        ];
        partyLootPanel.show();

        expect(text()).toContain('× 2.6M');
        expect(text()).not.toContain('2,581,181');
    });

    test('a character who looted nothing says so', () => {
        game.data.players[0].lootList = [];
        partyLootPanel.show();

        expect(text()).toContain('Nothing dropped yet');
        expect(text()).not.toContain(FAILED);
    });

    test('nothing measured yet says why rather than being blank', () => {
        game.data = null;
        partyLootPanel.show();

        expect(text()).toContain('No run measured yet');
        expect(text()).not.toContain(FAILED);
    });
});

describe('the top bar', () => {
    const archived = (key, start) => ({
        key,
        combatStartTime: start,
        durationSeconds: 3600,
        players: [{ name: 'Millennium44', isCurrentPlayer: true, income: 1_000_000, lootList: [CHEST] }],
    });

    const values = () => [...partyLootPanel.panel.querySelectorAll('option')].map((option) => option.value);

    const choose = (value) => {
        const picker = partyLootPanel.panel.querySelector('select');
        picker.value = value;
        picker.dispatchEvent(new Event('change'));
    };

    test('the live run is what it opens on', () => {
        partyLootPanel.show();

        expect(partyLootPanel.panel.querySelector('select')?.value).toBe('live');
    });

    test('an archived run is offered once it has been read back', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();

        expect(values()).toContain('a|1');
    });

    test('redrawing on the refresh timer does not read the archive again while it has not changed', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        game.reads = 0;
        partyLootPanel.show();
        await settle();
        const afterFirstRead = game.reads;
        expect(afterFirstRead).toBeGreaterThan(0);

        for (let i = 0; i < 10; i++) {
            partyLootPanel.render();
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(game.reads).toBe(afterFirstRead);

        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z'), archived('b|2', '2026-08-02T20:00:00Z')];
        await settle();
        expect(game.reads).toBeGreaterThan(afterFirstRead);
        expect(values()).toContain('combined');
    });

    test('a first read that fails (and so returns nothing) is asked for again on the next draw', async () => {
        // Storage not ready yet: the read fails with nothing held, and no write moves the revision afterwards
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        game.readFails = true;
        partyLootPanel.show();
        await settle();
        const afterFailed = game.reads;
        expect(values()).not.toContain('a|1');

        game.readFails = false;
        await settle();

        expect(game.reads).toBeGreaterThan(afterFailed);
        expect(values()).toContain('a|1');
    });

    test('a failed read after the archive changed keeps the old list and tries again', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();
        expect(values()).toContain('a|1');

        // Another tab archives a run; this tab's read of it fails and hands back the list it held
        game.sessions = [archived('b|2', '2026-08-02T23:00:00Z'), archived('a|1', '2026-08-02T22:00:00Z')];
        game.readFails = true;
        await settle();
        expect(values()).toContain('a|1');
        expect(values()).not.toContain('b|2');

        game.readFails = false;
        await settle();
        expect(values()).toContain('b|2');
    });

    test("after a character switch the departed character's runs are never offered", async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z'), archived('a|2', '2026-08-02T20:00:00Z')];
        partyLootPanel.show();
        await settle();
        choose('combined');
        expect(values()).toContain('a|1');

        // The arriving character's archive: storage not ready yet, so the read fails and hands back what it
        // held, which is the departed character's list. The revision moves with the character.
        game.readFails = true;
        game.revision += 1;
        const { default: dataManager } = await import('../../core/data-manager.js');
        dataManager.emit('character_switched', {});
        await new Promise((resolve) => setTimeout(resolve, 0));
        partyLootPanel.show();

        // The very first draw shows the live run, not an empty view of a run that is not on offer
        expect(text()).toContain('Briggsy99');
        expect(text()).not.toContain('No run measured yet');
        await settle();

        expect(values()).not.toContain('a|1');
        expect(values()).not.toContain('combined');
        expect(text()).not.toContain('Export CSV');
    });

    test('a confirmed empty archive is not read again until it changes', async () => {
        partyLootPanel.show();
        await settle();
        const afterFirst = game.reads;
        partyLootPanel.render();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(game.reads).toBe(afterFirst);
    });

    test('a combined view appears only when there is more than one run', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();
        expect(values()).not.toContain('combined');

        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z'), archived('b|2', '2026-08-02T20:00:00Z')];
        await settle();
        expect(values()).toContain('combined');
    });

    test('a combined view times each player by their own sessions, not the wall-clock span of every run', async () => {
        // Two archived runs a day apart. B only fought in the second one.
        // combineSessions correctly hands back each player's own summed
        // duration (600s for A across both runs, 300s for B in just the one)
        // — the bug was the panel discarding that and re-timing everyone off
        // "now minus the oldest run's combatStartTime" instead, which for an
        // archive spanning a day is a wildly different, wildly wrong number.
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z'), archived('b|2', '2026-08-01T22:00:00Z')];
        game.combinedResult = {
            combined: true,
            sessionCount: 2,
            combatStartTime: '2026-08-01T22:00:00Z', // the older of the two runs
            durationSeconds: 900,
            players: [
                { name: 'A', isCurrentPlayer: true, income: 100, lootList: [], durationSeconds: 600 },
                { name: 'B', isCurrentPlayer: false, income: 50, lootList: [], durationSeconds: 300 },
            ],
        };
        partyLootPanel.show();
        await settle();

        choose('combined');

        const [a, b] = _partyRuns();
        expect(a._duration).toBe(600);
        expect(b._duration).toBe(300);
    });

    test('an archived run is timed by the duration it was archived with, not by the time since it began', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();

        choose('a|1');

        expect(_partyRuns()[0]._duration).toBe(3600);
    });

    test('choosing an archived run shows that run rather than the live one', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();

        choose('a|1');

        // The archived run is solo, so the live run's second character is gone
        expect(text()).not.toContain('Briggsy99');
        expect(text()).toContain('Millennium44');
    });

    test('the export button appears only once there is a history to write', async () => {
        const button = () =>
            [...partyLootPanel.panel.querySelectorAll('button')].find((el) => el.textContent === 'Export CSV');

        partyLootPanel.show();
        // The archive cache outlives the panel, so let the empty read land first
        await settle();
        expect(button()).toBeUndefined();

        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        await settle();
        expect(button()).toBeTruthy();
    });

    test('the copy button appears whenever there is a party on screen, archive or not', async () => {
        const button = () => [...partyLootPanel.panel.querySelectorAll('button')].find((el) => el.textContent === '⧉');

        partyLootPanel.show();
        await settle();
        // No archived sessions at all — still a live party, so still a button
        expect(button()).toBeTruthy();
    });

    test('copy puts the on-screen view on the clipboard, not the whole archive', async () => {
        const written = [];
        vi.spyOn(navigator.clipboard, 'writeText').mockImplementation((value) => {
            written.push(value);
            return Promise.resolve();
        });

        partyLootPanel.show();
        await settle();
        const button = [...partyLootPanel.panel.querySelectorAll('button')].find((el) => el.textContent === '⧉');
        button.click();

        expect(written[0]).toContain('Live Session');
        expect(written[0]).toContain('Briggsy99');
        expect(written[0]).toContain('Enchanted Chest');
    });

    test('the history appears on the first open without waiting for a refresh', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();

        // No manual re-render: the archive read itself must trigger the redraw
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(values()).toContain('a|1');
    });

    test('a combined view falls back to live once there is nothing left to combine', async () => {
        // Combined is only offered while there are two runs to combine, so an
        // archive pruned back below that left the panel viewing a snapshot
        // `combineSessions` returns nothing for: the picker read "Live Session"
        // — its first option, with none marked selected — over a body with no
        // cards in it, and nothing but picking a run put it right
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z'), archived('b|2', '2026-08-02T20:00:00Z')];
        partyLootPanel.show();
        await settle();
        choose('combined');

        game.sessions = [];
        await settle();

        expect(partyLootPanel.panel.querySelector('select').value).toBe('live');
        expect(text()).toContain('Briggsy99');
    });

    test('a chosen run that has since fallen off the list falls back to live', async () => {
        game.sessions = [archived('a|1', '2026-08-02T22:00:00Z')];
        partyLootPanel.show();
        await settle();
        choose('a|1');

        // Twenty runs later it has been pushed out. The panel must not sit on an
        // empty body pointing at a run that no longer exists.
        game.sessions = [];
        await settle();

        expect(partyLootPanel.panel.querySelector('select').value).toBe('live');
        expect(text()).toContain('Briggsy99');
    });
});

describe('the pricing quick-settings row', () => {
    const keySelect = () => [...partyLootPanel.panel.querySelectorAll('select')].find((el) => el.dataset.mwiKeyPricing);

    test('sits in the top bar, alongside the run picker', () => {
        partyLootPanel.show();

        const selects = [...partyLootPanel.panel.querySelectorAll('select')];
        // The run picker, plus the row's Buy/Sell/Key selects
        expect(selects.length).toBe(4);
        expect(keySelect()).toBeTruthy();
    });

    // The re-render is coalesced into a microtask (see `scheduleRerender`), so
    // every test here lets one tick pass before looking at the redrawn panel.
    const tick = () => Promise.resolve();

    test('changing a pricing setting re-renders the panel', async () => {
        partyLootPanel.show();
        const before = text();

        keySelect().value = 'craft';
        keySelect().dispatchEvent(new Event('change'));
        await tick();

        // Nothing here asserts a figure changed (the mocked calculator ignores
        // pricing) — only that the write reached config and the panel is still
        // showing a real render rather than having thrown
        expect(settings.values.profitCalc_keyPricingMode).toBe('craft');
        expect(text()).not.toContain(FAILED);
        expect(text().length).toBeGreaterThan(0);
        expect(text()).toBe(before); // same content, but re-drawn rather than stale
    });

    test('a pricing change made elsewhere (the settings panel, or the sim) also re-renders', async () => {
        partyLootPanel.show();

        // Simulate a write from outside this panel, as the settings panel or
        // the combat simulator's own copy of the row would make
        settings.values.profitCalc_keyPricingMode = 'bid';
        (settings.changeCallbacks.profitCalc_keyPricingMode || []).forEach((cb) =>
            cb('profitCalc_keyPricingMode', 'bid')
        );
        await tick();

        expect(keySelect().value).toBe('bid');
    });

    test('one Buy/Sell choice — which writes both the pricing mode and its patient tick — redraws exactly once', async () => {
        partyLootPanel.show();
        const renderSpy = vi.spyOn(partyLootPanel, 'render');

        // Choosing "Patient +1" writes both `profitCalc_pricingMode` and
        // `profitCalc_patientTickBuy` — two settings, each with its own
        // `onSettingChange` listener on this panel. Before coalescing, that
        // was two full panel redraws for one click.
        const buySelect = [...partyLootPanel.panel.querySelectorAll('select')].find(
            (el) => el.dataset.mwiPricingSide === 'buy'
        );
        buySelect.value = 'patientTick';
        buySelect.dispatchEvent(new Event('change'));
        await tick();

        // Starting from the default 'hybrid' (buy: ask, sell: ask), moving buy
        // to its patient side (bid) while sell stays at ask lands on 'optimistic'
        expect(settings.values.profitCalc_pricingMode).toBe('optimistic');
        expect(settings.values.profitCalc_patientTickBuy).toBe(true);
        expect(renderSpy).toHaveBeenCalledTimes(1);

        renderSpy.mockRestore();
    });
});

describe('the session-history CSV rows', () => {
    // The same arithmetic the cards draw, injected rather than imported so the
    // expected figures are on the page
    const statsFor = (player) => ({
        name: player.name,
        income: { bid: player.income, ask: player.income, value: player.income },
        consumableCosts: { bid: 1000, value: 1000 },
        keyCosts: { bid: 500, value: 500 },
        dailyProfit: { bid: player.income * 10, value: player.income * 10 },
    });

    test('no archive is no rows', () => {
        expect(buildSessionHistoryRows([], statsFor)).toEqual([]);
        expect(buildSessionHistoryRows(null, statsFor)).toEqual([]);
    });

    test('one row per session: start, duration, zone, party size, and each player’s banked figure', () => {
        const sessionList = [
            {
                key: 'Briggsy99,Millennium44|2026-08-02T22:00:00Z',
                combatStartTime: '2026-08-02T22:00:00Z',
                durationSeconds: 3600,
                actionHrid: '/actions/combat/rainbow_bay',
                players: [
                    { name: 'Briggsy99', income: 8_000_000 },
                    { name: 'Millennium44', income: 3_000_000 },
                ],
            },
        ];

        expect(buildSessionHistoryRows(sessionList, statsFor)).toEqual([
            {
                start: '2026-08-02T22:00:00.000Z',
                durationSeconds: 3600,
                zone: 'rainbow bay',
                zoneHrid: '/actions/combat/rainbow_bay',
                partySize: 2,
                players: 'Briggsy99, Millennium44',
                bankedTotal: 8_000_000 - 1500 + (3_000_000 - 1500),
                perPlayerBanked: 'Briggsy99: 7998500; Millennium44: 2998500',
                perPlayerDaily: 'Briggsy99: 80000000; Millennium44: 30000000',
                unpriced: '',
            },
        ]);
    });

    test('a snapshot without players is skipped rather than exported as an empty run', () => {
        expect(buildSessionHistoryRows([{ combatStartTime: '2026-08-02T22:00:00Z', players: [] }], statsFor)).toEqual(
            []
        );
    });

    test('every column names a field the rows carry', () => {
        const [row] = buildSessionHistoryRows(
            [{ combatStartTime: '2026-08-02T22:00:00Z', durationSeconds: 60, players: [{ name: 'A', income: 1 }] }],
            statsFor
        );
        for (const column of SESSION_HISTORY_COLUMNS) {
            expect(row).toHaveProperty(column.key);
        }
    });
});

describe('the plain-text summary', () => {
    const stats = (overrides) => ({
        name: 'Briggsy99',
        income: { bid: 8_000_000, value: 8_000_000 },
        consumableCosts: { bid: 1000, value: 1000 },
        keyCosts: { bid: 500, value: 500 },
        dailyProfit: { bid: 80_000_000, value: 80_000_000 },
        lootList: [CHEST],
        ...overrides,
    });

    test('an empty party is an empty string, not a header with nothing under it', () => {
        expect(buildSummaryText([], 'Live Session')).toBe('');
        expect(buildSummaryText(null, 'Live Session')).toBe('');
    });

    test('carries the label, the banked figure, the rate and every drop', () => {
        const out = buildSummaryText([stats()], 'Live Session');
        expect(out).toContain('Party Loot — Live Session');
        expect(out).toContain('Briggsy99: 7,998,500 coins (80,000,000/day)');
        expect(out).toContain('2 × Enchanted Chest — 7,400,000');
    });

    test('each drop line is valued at the configured price, the same one the banked figure uses', () => {
        const out = buildSummaryText(
            [
                stats({
                    // lootList carries the raw ask; the income item carries the configured value
                    lootList: [{ ...CHEST, itemHrid: '/items/x', itemName: 'Thing', count: 2, totalValue: 1000 }],
                    incomeItems: [{ itemHrid: '/items/x', totalValue: { value: 850 } }],
                }),
            ],
            'Live Session'
        );
        expect(out).toContain('2 × Thing — 850');
        expect(out).not.toContain('— 1,000');
    });

    test('a net built on keys costed from estimated materials is marked, a firm one is not', () => {
        const guessed = buildSummaryText([stats({ keyCosts: { bid: 500, value: 500, estimated: true } })], 'Live');
        expect(guessed).toContain('Briggsy99: ~7,998,500 coins');
        expect(buildSummaryText([stats({ keyCosts: { bid: 500, value: 500, estimated: false } })], 'Live')).toContain(
            'Briggsy99: 7,998,500 coins'
        );
        expect(buildSummaryText([stats()], 'Live')).not.toContain('~');
    });

    test('a player with nothing dropped yet says so rather than showing an empty list', () => {
        const out = buildSummaryText([stats({ lootList: [] })], 'Live Session');
        expect(out).toContain('Nothing dropped yet.');
    });
});

describe('the per-character breakdown', () => {
    // The disclosure control is the name row: a caret plus the name, nothing
    // else on the page matches that shape
    const nameHeading = (name) =>
        [...partyLootPanel.panel.querySelectorAll('div')].find(
            (el) =>
                el.children.length === 2 &&
                /[▸▾]/.test(el.children[0]?.textContent || '') &&
                el.textContent.includes(name)
        );

    const ENTRY_KEY = {
        itemHrid: '/items/pirate_entry_key',
        itemName: 'Pirate Entry Key',
        count: 2,
        pricePerItem: 100_000,
        totalCost: 200_000,
        keyCost: { cheaper: 'buy' },
    };
    const CHEST_KEY = {
        itemHrid: '/items/pirate_chest_key',
        itemName: 'Pirate Chest Key',
        count: 3,
        pricePerItem: 50_000,
        totalCost: 150_000,
        keyCost: { cheaper: 'craft' },
    };

    beforeEach(() => {
        game.data.players[1] = {
            ...game.data.players[1],
            income: 10_000_000,
            consumableCosts: 2_000_000,
            keyCosts: 350_000,
            lootList: [CHEST],
            incomeItems: [
                {
                    itemHrid: CHEST.itemHrid,
                    itemName: 'Enchanted Chest',
                    count: 2,
                    isOpenable: true,
                    unitValue: { bid: 3_700_000, value: 3_700_000 },
                    totalValue: { bid: 7_400_000, value: 7_400_000 },
                },
                {
                    itemHrid: '/items/coin',
                    itemName: 'Coin',
                    count: 2_600_000,
                    isOpenable: false,
                    unitValue: { bid: 1, value: 1 },
                    totalValue: { bid: 2_600_000, value: 2_600_000 },
                },
            ],
            consumableBreakdown: [
                {
                    itemHrid: '/items/coffee',
                    itemName: 'Coffee',
                    count: 20,
                    pricePerItem: 100_000,
                    priceValue: 100_000,
                    totalCost: 2_000_000,
                    totalCostValue: 2_000_000,
                },
            ],
            keyBreakdown: [ENTRY_KEY, CHEST_KEY],
        };
    });

    test('the card opens collapsed, with a caret hinting it expands', () => {
        partyLootPanel.show();

        expect(text()).not.toContain('Income');
        const heading = nameHeading('Millennium44');
        expect(heading.textContent).toContain('▸');
    });

    test('clicking the name expands it into the full breakdown, and clicking again collapses it', () => {
        partyLootPanel.show();

        nameHeading('Millennium44').click();
        expect(text()).toContain('Income');
        expect(text()).toContain('Coffee');
        expect(text()).toContain('Pirate Entry Key');
        expect(nameHeading('Millennium44').textContent).toContain('▾');

        nameHeading('Millennium44').click();
        expect(text()).not.toContain('Coffee');
        expect(nameHeading('Millennium44').textContent).toContain('▸');
    });

    test('the summary lines sum exactly to the banked figure the card shows', () => {
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        // income 10M, consumables 2M, keys 350k → net 7.65M, matching the card
        const banked = 10_000_000 - 2_000_000 - 350_000;
        expect(text()).toContain(formatKMB(10_000_000)); // Loot total
        expect(text()).toContain(formatKMB(2_000_000)); // Consumables
        expect(text()).toContain(formatKMB(350_000)); // Keys
        expect(text()).toContain(formatKMB(banked)); // Net, and the card's own coin line
        // The card's own coin line is the same figure the summary's Net line is
        const cardCoinLine = [...partyLootPanel.panel.querySelectorAll('span')].find((el) =>
            el.textContent.includes(formatKMB(banked))
        );
        expect(cardCoinLine).toBeTruthy();
    });

    test('still sums exactly to the banked figure under a patient-sell setting, where value disagrees with bid', () => {
        // Simulates "Sell: Patient" moving loot income above the raw bid, and
        // "Buy: Patient" moving consumables below the raw ask — `.value` now
        // disagrees with `.bid` on every line, and the breakdown must still
        // foot to the card's own net rather than silently mixing the two.
        game.data.players[1].incomeValue = 11_000_000;
        game.data.players[1].consumableCostsValue = 1_800_000;
        game.data.players[1].keyCostsValue = 350_000;
        game.data.players[1].incomeItems[0].unitValue.value = 4_200_000;
        game.data.players[1].incomeItems[0].totalValue.value = 8_400_000;
        game.data.players[1].incomeItems[1].totalValue.value = 2_600_000;

        partyLootPanel.show();
        nameHeading('Millennium44').click();

        const banked = 11_000_000 - 1_800_000 - 350_000;
        expect(text()).toContain(formatKMB(11_000_000)); // Loot total, at the configured sell price
        expect(text()).toContain(formatKMB(1_800_000)); // Consumables, at the configured buy price
        expect(text()).toContain(formatKMB(banked));
        const cardCoinLine = [...partyLootPanel.panel.querySelectorAll('span')].find((el) =>
            el.textContent.includes(formatKMB(banked))
        );
        expect(cardCoinLine).toBeTruthy();
    });

    test('a Buy/Sell setting change moves the card, not just the daily rate — fails on the raw bid', () => {
        // Before `.value` existed, every one of these readers was pinned to
        // `.bid`: changing the Buy/Sell quick-settings row moved nothing on
        // the card at all. Standing in for that setting change here by simply
        // giving `.value` a different figure than `.bid` is enough to prove
        // the card actually reads the configured price rather than the book.
        game.data.players[1].incomeValue = 12_500_000;
        partyLootPanel.show();

        expect(text()).toContain(formatKMB(12_500_000 - 2_000_000 - 350_000));
        expect(text()).not.toContain(formatKMB(10_000_000 - 2_000_000 - 350_000));
    });

    test('an unpriced drop in the breakdown is shown as unpriced rather than as worth 0', () => {
        game.data.players[1].incomeItems = [
            {
                itemHrid: '/items/mystery_drop',
                itemName: 'Mystery Drop',
                count: 1,
                isOpenable: false,
                unitValue: { bid: 0, value: 0 },
                totalValue: { bid: 0, value: 0 },
            },
        ];
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        expect(text()).toContain('Mystery Drop');
        expect(text()).toContain('—');
    });

    test('keys are split entry vs chest, each labelled crafted or market', () => {
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        expect(text()).toContain('Pirate Entry Key (market)');
        expect(text()).toContain('Pirate Chest Key (crafted)');
    });

    test('a party member (not the current player) is labelled as an estimate', () => {
        game.data.players[0] = {
            ...game.data.players[0],
            income: 1_000_000,
            consumableCosts: 100_000,
            keyCosts: 0,
            consumableBreakdown: [
                {
                    itemHrid: '/items/tea',
                    itemName: 'Tea',
                    count: 5,
                    pricePerItem: 20_000,
                    priceValue: 20_000,
                    totalCost: 100_000,
                    totalCostValue: 100_000,
                },
            ],
        };
        partyLootPanel.show();

        nameHeading('Briggsy99').click();
        expect(text()).toContain('Consumables (estimated)');
    });

    test('the current player is also labelled as an estimate', () => {
        // The current player's counts are a consumption-rate estimate too
        // (rate × duration), not a tally of actual events — see
        // combat-stats-data-collector.js — so the label reads the same for
        // every player.
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        expect(text()).toContain('Consumables (estimated)');
    });

    test('the name heading is keyboard accessible and Enter toggles it like a click', () => {
        partyLootPanel.show();
        const heading = nameHeading('Millennium44');

        expect(heading.getAttribute('role')).toBe('button');
        expect(heading.getAttribute('tabindex')).toBe('0');
        expect(heading.getAttribute('aria-expanded')).toBe('false');

        heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(text()).toContain('Income');
        expect(nameHeading('Millennium44').getAttribute('aria-expanded')).toBe('true');

        nameHeading('Millennium44').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(text()).not.toContain('Income');
    });

    test('expanded state survives a redraw of the live session', () => {
        partyLootPanel.show();
        nameHeading('Millennium44').click();
        expect(text()).toContain('Income');

        // A refresh rebuilds the whole body; the click must not have been forgotten
        partyLootPanel.render();

        expect(text()).toContain('Income');
        expect(nameHeading('Millennium44').textContent).toContain('▾');
    });

    test('an unpriced consumable is shown as unpriced rather than free', () => {
        game.data.players[1].consumableBreakdown = [
            {
                itemHrid: '/items/mystery_tea',
                itemName: 'Mystery Tea',
                count: 4,
                pricePerItem: null,
                priceValue: null,
                totalCost: 0,
                totalCostValue: 0,
            },
        ];
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        expect(text()).toContain('Mystery Tea');
        expect(text()).toContain('—');
    });

    test('an estimated fractional consumable count is shown rounded with ≈, the cost left exact', () => {
        // Live: "Spaceberry Cake 3.676" — the count is a rate-based estimate
        game.data.players[1].consumableBreakdown = [
            {
                itemHrid: '/items/cake',
                itemName: 'Spaceberry Cake',
                count: 3.676,
                pricePerItem: 166,
                priceValue: 166,
                totalCost: 610,
                totalCostValue: 610,
            },
        ];
        partyLootPanel.show();
        nameHeading('Millennium44').click();

        expect(text()).toContain('≈4');
        expect(text()).not.toContain('3.676');
        expect(text()).toContain('610');
    });
});

describe('figures that leave something unpriced out say so', () => {
    const gappy = {
        name: 'You',
        isCurrentPlayer: true,
        income: 5_000_000,
        incomeItems: [{ itemHrid: '/items/odd', unpriced: { ask: false, bid: false, value: true } }],
        consumableBreakdown: [{ itemName: 'Odd Food', priceValue: null, pricePerItem: 5, count: 1 }],
        unpricedKeys: ['/items/odd_key'],
    };
    const whole = { name: 'Ally', income: 1_000_000 };

    // The stubbed calculator passes through only what it lists, so the keys are added after it
    const withKeys = (player) => ({
        name: player.name,
        income: { value: player.income },
        dailyProfit: { value: player.income * 10 },
        incomeItems: player.incomeItems || [],
        consumableBreakdown: player.consumableBreakdown || [],
        unpricedKeys: player.unpricedKeys || [],
        lootList: [],
    });

    const open = (players) => {
        game.data = { durationSeconds: 600, players };
        partyLootPanel.show();
    };
    const text = () => document.querySelector('#toolasha-partyLoot-panel, [id*="partyLoot"]').textContent;

    test('the card, breakdown and party total carry the mark with its reason, and it clears', () => {
        open([gappy, whole]);
        expect(text()).toContain('* Left out: 1 drop type not fully priced, 1 consumable with no price.');
        expect(text()).toContain('/day *');
        expect(text()).toContain('see the cards below');

        game.data = { durationSeconds: 600, players: [{ ...gappy, incomeItems: [], consumableBreakdown: [] }, whole] };
        partyLootPanel.render();
        expect(text()).not.toContain('*');
    });

    test('before the market is downloaded it says so instead of counting unpriced items', () => {
        market.loaded = false;
        try {
            open([gappy]);
            expect(text()).toContain('Market prices are not loaded yet');
            expect(text()).not.toContain('not fully priced');
        } finally {
            market.loaded = true;
        }
    });

    test('the copied text and the exported rows say it too, the numbers staying plain', () => {
        const stats = withKeys(gappy);
        const copied = buildSummaryText([stats], 'Live Session');
        expect(copied).toContain('/day) *');
        expect(copied).toContain(
            '  * Left out: 1 drop type not fully priced, 1 consumable with no price, 1 key type with no price.'
        );
        expect(buildSummaryText([withKeys(whole)], 'Live Session')).not.toContain('*');

        const [row] = buildSessionHistoryRows(
            [{ combatStartTime: '2026-08-02T22:00:00Z', durationSeconds: 60, players: [gappy, whole] }],
            withKeys
        );
        expect(row.bankedTotal).toBe(6_000_000);
        expect(row.unpriced).toBe(
            'You: Left out: 1 drop type not fully priced, 1 consumable with no price, 1 key type with no price.'
        );
    });
});
