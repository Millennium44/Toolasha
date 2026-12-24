/** @vitest-environment happy-dom */

/**
 * The per-player panel.
 *
 * The arithmetic it draws is `guild-trial-damage.js`' and is tested there; what
 * is worth asserting here is the ranking, the shares, the two tabs, and — most
 * of all — that a panel with nothing to show says which flavour of nothing it
 * is rather than drawing an empty table that reads as zero damage.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    breakdown: null,
    loadouts: {},
    seen: [],
    restarts: 0,
    traceStatus: null,
    stored: new Map(),
}));

// The pure parts of the damage module are the real ones — `estimateDamageSplit`
// is what the Damage tab now draws, and a stub of it would be testing the stub
vi.mock('./guild-trial-damage.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: { breakdown: () => game.breakdown },
}));
vi.mock('./guild-loadout-capture.js', () => ({
    guildLoadoutCapture: {
        forPlayer: (name) => game.loadouts[name] || null,
        seen: () => game.seen,
    },
}));
vi.mock('./guild-trial-recorder.js', () => ({
    guildTrialRecorder: {
        session: null,
        restart: () => {
            game.restarts += 1;
        },
    },
    SNAPSHOT_MS: 15_000,
    RECONCILE_WAIT_MS: 120_000,
}));
// Saved trials, and panel geometry / the remembered tab, live in IndexedDB;
// an in-memory map stands in for both — same store, same shape `storage.js`
// itself keeps for a JSON key
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        get: async (key, _store, fallback) => (game.stored.has(key) ? game.stored.get(key) : fallback),
        tryGet: async (key) => ({ found: game.stored.has(key), value: game.stored.get(key) ?? null }),
        getJSON: async (key, _store, fallback) => (game.stored.has(key) ? game.stored.get(key) : fallback),
        set: async (key, value) => {
            game.stored.set(key, value);
            return true;
        },
        setJSON: async (key, value) => {
            game.stored.set(key, value);
            return true;
        },
        delete: async (key) => game.stored.delete(key),
    },
}));
// The trace's own wording is the real thing — `traceGapWarning` is what the
// panel draws, and a stub of it would be testing the stub. Only the singleton's
// status is driven, since it otherwise reads a live websocket stream.
vi.mock('./guild-trial-trace.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: { status: () => game.traceStatus },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: vi.fn(),
    unregisterFloatingPanel: vi.fn(),
    bringPanelToFront: vi.fn(),
}));

// Real: position/tab persistence goes through it, and a stub would be testing
// the stub. `_resetCaches` clears its module-level cache between tests — the
// same reason `_resetMeterHistory`/`_resetTrialHistory` exist below.
const { _resetCaches: _resetGeometryCaches, allGeometry } = await import('../../utils/panel-geometry.js');

const {
    classTagHTML,
    damageOverCeiling,
    damageTypeOf,
    guildTrialScoreboard,
    modalStatsForBreakdown,
    PANEL_CLASS,
    scoreboardRows,
    scoreboardText,
    trialAbilityLabel,
    TYPE_COLORS,
} = await import('./guild-trial-scoreboard.js');

/**
 * A breakdown as the damage module reports one.
 * @param {Object} overrides - Fields to override
 * @returns {Object} The breakdown
 */
function breakdown(overrides = {}) {
    return {
        measured: true,
        active: true,
        reason: 'the monster says it is a trial',
        seconds: 100,
        fights: 3,
        totalDamage: 1_000_000,
        partyDps: 10_000,
        players: [
            { index: '0', name: 'Tib', damage: 600_000, deaths: 0 },
            { index: '1', name: 'Moo', damage: 400_000, deaths: 1 },
            { index: '2', name: 'Ada', damage: 0, deaths: 0 },
        ],
        support: {
            players: [
                { index: '0', name: 'Tib', healingDone: 0, damageTaken: 200_000 },
                { index: '2', name: 'Ada', healingDone: 150_000, damageTaken: 0, manaOuts: 3, emptyManaMs: 240_000 },
            ],
            unattributedHealing: 25_000,
        },
        ...overrides,
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    game.breakdown = breakdown();
    game.loadouts = {};
    game.seen = [];
    game.restarts = 0;
    game.traceStatus = null;
    game.stored = new Map();
    // `panel-geometry.js` caches what it reads at module scope, so a position
    // or tab saved by one test would otherwise go on being "restored" by
    // every test after it in this file, `game.stored` reset or not
    _resetGeometryCaches();
    document.body.innerHTML = '';
});

afterEach(() => {
    guildTrialScoreboard.close();
    // A panel remembers which tab you left it on, which is right for a panel
    // and wrong for the next test
    guildTrialScoreboard.tab = 'damage';
    guildTrialScoreboard.noteForecast(null);
    guildTrialScoreboard.noteContext(null);
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('damageOverCeiling', () => {
    const withCeiling = (hp, fights = 5) => ({ damageCeiling: { hp, fights } });

    test('flags a total that runs past the bosses’ combined health', () => {
        const over = damageOverCeiling(withCeiling(3_000_000), 3_600_000);
        expect(over).toMatchObject({ ceiling: 3_000_000, fights: 5 });
        expect(over.overBy).toBeCloseTo(0.2, 5);
    });

    test('a total within the ceiling (and its margin) is not flagged', () => {
        expect(damageOverCeiling(withCeiling(3_924_375), 3_691_499)).toBeNull();
        // just over the raw ceiling but inside the 2% rounding margin
        expect(damageOverCeiling(withCeiling(1_000_000), 1_010_000)).toBeNull();
    });

    test('no ceiling to check means no verdict', () => {
        expect(damageOverCeiling({ damageCeiling: { hp: 0 } }, 5_000_000)).toBeNull();
        expect(damageOverCeiling({}, 5_000_000)).toBeNull();
        expect(damageOverCeiling(null, 5_000_000)).toBeNull();
    });
});

describe('scoreboardRows', () => {
    test('ranks by damage, with shares and rates', () => {
        const { rows, total, perSecond } = scoreboardRows(breakdown(), 'damage');

        expect(rows.map((row) => row.name)).toEqual(['Tib', 'Moo']);
        expect(rows[0]).toMatchObject({ rank: 1, value: 600_000 });
        expect(rows[0].share).toBeCloseTo(60, 6);
        expect(rows[0].perSecond).toBeCloseTo(6000, 6);
        expect(total).toBe(1_000_000);
        expect(perSecond).toBeCloseTo(10_000, 6);
    });

    test('a player with nothing on this tab is not a rank', () => {
        // Ada healed and did no damage; a zero-length bar is not a row
        expect(scoreboardRows(breakdown(), 'damage').rows.some((row) => row.name === 'Ada')).toBe(false);
    });

    test('the unnamed members join the game rows on screen, and count in the total', () => {
        const report = breakdown({
            encounter: 'badger',
            reported: { Tib: { damage: 500, healing: 0, taken: 0 } },
            reportedUnnamed: { 'Unnamed — before names were known (2 players)': { damage: 700, healing: 0, taken: 0 } },
        });
        const { rows, total } = scoreboardRows(report, 'damage', modalStatsForBreakdown(report));
        expect(rows.map((row) => row.name)).toEqual(['Unnamed — before names were known (2 players)', 'Tib']);
        expect(total).toBe(1200);
        // What is copied is what is on screen, so the two never give different totals
        const copied = scoreboardText(report, 'damage', null, modalStatsForBreakdown(report));
        expect(copied).toContain('1,200 total');
        expect(copied).toContain('Unnamed — before names were known (2 players) — 700');
    });

    test('game-reported rows carry the measured delta, for the on-screen comparison', () => {
        // The game credited Tib 500k; the stream measured 600k — 20% over.
        const modalStats = [
            { name: 'Tib', damage: 500_000, healing: 0, damageTaken: 0 },
            { name: 'Moo', damage: 400_000, healing: 0, damageTaken: 0 },
        ];
        const { rows, source } = scoreboardRows(breakdown(), 'damage', modalStats);
        expect(source).toBe('game');
        const tib = rows.find((row) => row.name === 'Tib');
        expect(tib.value).toBe(500_000);
        expect(tib.measuredValue).toBe(600_000);
        expect(tib.measuredDeltaPct).toBeCloseTo(20, 6);
    });

    test('the rendered row shows the measured number itself, not just its error', () => {
        // The delta alone says how far the stream ran from the game's figure but
        // hides what the stream actually read — the before-number the comparison
        // is about. Both belong on the row.
        const html = guildTrialScoreboard._rowHTML({
            rank: 1,
            name: 'Tib',
            value: 500_000,
            share: 55.6,
            perSecond: null,
            measured: true,
            measuredValue: 600_000,
            measuredDeltaPct: 20,
        });
        expect(html).toContain('meas 600.0K · +20%');

        // With no game figure to compare against, the absolute stands alone
        const bare = guildTrialScoreboard._rowHTML({
            rank: 2,
            name: 'Moo',
            value: 0,
            share: 0,
            perSecond: null,
            measured: true,
            measuredValue: 226_100,
            measuredDeltaPct: null,
        });
        // The comparison span ends at the absolute — no dangling delta
        expect(bare).toContain('meas 226.1K</span>');
    });

    test('the wire stats are preferred over the scraped modal', () => {
        const report = breakdown({
            encounter: 'badger',
            trialNames: ['Trial Badger'],
            reported: { Tib: { damage: 500_000, healing: 0, taken: 0 } },
        });
        const stats = modalStatsForBreakdown(report, { getCombatStats: () => [{ name: 'Ghost', damage: 1 }] });
        expect(stats).toEqual([{ name: 'Tib', damage: 500_000, healing: 0, damageTaken: 0 }]);
    });

    test('the healing tab is the same shape from the support tally', () => {
        const { rows, total } = scoreboardRows(breakdown(), 'healing');

        expect(rows.map((row) => row.name)).toEqual(['Ada']);
        expect(rows[0]).toMatchObject({ rank: 1, value: 150_000, share: 100 });
        expect(total).toBe(150_000);
    });

    test('no clock is no rate, and no breakdown is no rows', () => {
        const still = scoreboardRows(breakdown({ seconds: 0 }), 'damage');
        expect(still.perSecond).toBeNull();
        expect(still.rows[0].perSecond).toBeNull();

        expect(scoreboardRows(null, 'damage').rows).toEqual([]);
        expect(scoreboardRows(undefined, 'healing').total).toBe(0);
    });

    test('the game modal, when present, is preferred over the stream and marked as its source', () => {
        // The stream saw a fraction (Tib 600K); the modal is the full trial.
        const modal = [
            { name: 'Estevao', damage: 1_052_000, healing: 0, damageTaken: 226_000 },
            { name: 'MillenniumTestIC', damage: 221_000, healing: 118_000, damageTaken: 220_000 },
        ];
        const dmg = scoreboardRows(breakdown(), 'damage', modal);
        expect(dmg.source).toBe('game');
        expect(dmg.rows.map((row) => row.name)).toEqual(['Estevao', 'MillenniumTestIC']);
        expect(dmg.rows[0]).toMatchObject({ value: 1_052_000, perSecond: null });
        expect(dmg.total).toBe(1_273_000);

        // The Taken tab is modal-only ground: the stream barely captures it.
        const taken = scoreboardRows(breakdown(), 'taken', modal);
        expect(taken.rows.map((row) => row.value)).toEqual([226_000, 220_000]);

        // Healing comes off the modal's healing column.
        const heal = scoreboardRows(breakdown(), 'healing', modal);
        expect(heal.rows).toEqual([expect.objectContaining({ name: 'MillenniumTestIC', value: 118_000 })]);
    });

    test('game rows are a rate over the whole fight, on every tab, with the basis on the header', () => {
        // Watched from tier 10 (the stream's 100 s), a 58-minute fight the game
        // ended: its totals divided by 100 s would read ~35× too fast
        const hour = Date.parse('2026-09-13T22:00:00Z');
        const ended = breakdown({
            source: 'spectated',
            active: false,
            endedByGame: true,
            endedAt: hour + 58 * 60_000,
            fightStartMs: hour + 31 * 60_000,
            tierStarts: { 10: hour + 31 * 60_000 },
        });
        const modal = [
            { name: 'Tib', damage: 3_480_000, healing: 348_000, damageTaken: 174_000 },
            { name: 'Moo', damage: 1_740_000, healing: 0, damageTaken: 0 },
        ];

        const dmg = scoreboardRows(ended, 'damage', modal);
        expect(dmg.rows[0].perSecond).toBeCloseTo(1000, 6);
        expect(dmg.perSecond).toBeCloseTo(1500, 6);
        expect(dmg.rows[0].rateNote).toContain('~58m fight');
        expect(scoreboardRows(ended, 'healing', modal).rows[0].perSecond).toBeCloseTo(100, 6);
        expect(scoreboardRows(ended, 'taken', modal).rows[0].perSecond).toBeCloseTo(50, 6);
        expect(scoreboardText(ended, 'damage', null, modal)).toContain('1,500/s over the ~58m fight');

        // The board: every row a rate, and the header saying over what
        game.breakdown = { ...ended, encounter: 'badger', reported: { Tib: { damage: 3_480_000 } } };
        guildTrialScoreboard.open();
        const panel = document.querySelector(`.${PANEL_CLASS}`).textContent;
        expect(panel).toContain('trial damage · game stats · per second over the ~58m fight');
        expect(panel).toContain('1.0K/s');
        expect(panel).not.toContain('—/s');
    });

    test('with no span known a game row keeps its dash, and its tooltip says why', () => {
        const { rows } = scoreboardRows(breakdown(), 'damage', [
            { name: 'Tib', damage: 1, healing: 0, damageTaken: 0 },
        ]);
        expect(rows[0].perSecond).toBeNull();
        const html = guildTrialScoreboard._rowHTML(rows[0]);
        expect(html).toContain('—/s');
        expect(html).toContain('No per-second figure: the game’s end-of-trial totals state no duration');
    });

    test('without the modal the Taken tab falls back to the stream support tally', () => {
        const taken = scoreboardRows(breakdown(), 'taken');
        expect(taken.rows[0]).toMatchObject({ name: 'Tib', value: 200_000 });
        expect(taken.source).toBeNull();
    });
});

describe('modalStatsForBreakdown', () => {
    const capturedAt = 1_000_000;
    const modal = {
        getStats: (name) => (name === 'Trial Swarm' ? { kind: 'combat', at: capturedAt } : null),
        getCombatStats: (name) =>
            name === 'Trial Swarm' ? [{ name: 'Estevao', damage: 1_052_000, healing: 0, damageTaken: 226_000 }] : null,
    };

    test('joins the breakdown encounter to the modal trial name', () => {
        const bd = { encounter: 'swarm', trialNames: ['Trial Jellyfish', 'Trial Swarm'], endedAt: capturedAt - 5000 };
        expect(modalStatsForBreakdown(bd, modal)).toEqual([
            { name: 'Estevao', damage: 1_052_000, healing: 0, damageTaken: 226_000 },
        ]);
    });

    test('a capture from before the fight ended is an earlier trial’s, not this one’s', () => {
        // The game's Stats panel opened mid-fight shows the last finished trial
        const running = { encounter: 'swarm', trialNames: ['Trial Swarm'], endedAt: null };
        expect(modalStatsForBreakdown(running, modal)).toBeNull();
        // …and one captured before this fight ended stays that trial's
        const ended = { encounter: 'swarm', trialNames: ['Trial Swarm'], endedAt: capturedAt + 60_000 };
        expect(modalStatsForBreakdown(ended, modal)).toBeNull();
    });

    test('is null when no encounter, or no modal captured for that trial', () => {
        expect(modalStatsForBreakdown({ trialNames: ['Trial Swarm'] }, modal)).toBeNull();
        expect(modalStatsForBreakdown({ encounter: 'jellyfish', trialNames: ['Trial Jellyfish'] }, modal)).toBeNull();
    });
});

describe('damageTypeOf', () => {
    test('comes off the captured loadout, not off the name', () => {
        game.loadouts = {
            Tib: { stats: { damageType: '/damage_types/fire' } },
            Moo: { stats: { combatStyleHrids: ['/combat_styles/ranged'] } },
        };

        expect(damageTypeOf('Tib')).toBe('fire');
        expect(damageTypeOf('Moo')).toBe('ranged');
        expect(TYPE_COLORS.fire).toBeTruthy();
    });

    test('a player whose loadout has never been seen is unknown, not physical', () => {
        expect(damageTypeOf('Nobody')).toBeNull();
    });
});

describe('scoreboardText', () => {
    test('a line with no rate yet still closes the bracket it opens', () => {
        const text = scoreboardText({ ...breakdown(), seconds: 0 }, 'damage');
        const lines = text.split('\n').filter((line) => /^\d+\. /.test(line));
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(line).toMatch(/ — [\d,]+ \([\d.]+%\)/);
    });

    test('one line per player, with the totals and the estimate warning', () => {
        const text = scoreboardText(breakdown(), 'damage');

        expect(text).toContain('1,000,000 total');
        expect(text).toContain('estimated from the battle feed');
        expect(text).toContain('1. Tib — 600,000');
        expect(text).toContain('60.0%');
    });

    test('the healing summary carries what could not be attributed', () => {
        const text = scoreboardText(breakdown(), 'healing');
        expect(text).toContain('Unattributed: 25,000');
    });

    test('nothing measured is a reason rather than an empty list', () => {
        const text = scoreboardText(
            { measured: false, reason: 'the monsters are not this week’s encounter' },
            'damage'
        );
        expect(text).toContain('nothing measured');
        expect(text).toContain('not this week');
    });

    test('a split that covers part of the party says so', () => {
        // Two of seven earned a damage row; the copied stats must not read as a
        // claim the other five did nothing
        const text = scoreboardText(
            breakdown({
                source: 'spectated',
                participants: 7,
                roster: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} },
            }),
            'damage'
        );
        expect(text).toContain('2 of 7 players attributed');
        expect(text).toContain('lower bound');
    });

    test('a full party carries no coverage caveat', () => {
        const text = scoreboardText(breakdown({ source: 'spectated', participants: 2 }), 'damage');
        expect(text).not.toContain('players attributed');
    });

    test('kills ride on each line, and the team total names what nobody was credited with', () => {
        const text = scoreboardText(
            breakdown({
                players: [
                    { index: '0', name: 'Tib', damage: 600_000, kills: 2 },
                    { index: '1', name: 'Moo', damage: 400_000, kills: 1 },
                ],
                team: { damage: 1_003_000, attributed: 1_000_000, unattributed: 3000, kills: 4, unownedKills: 1 },
            }),
            'damage'
        );
        expect(text).toContain('1. Tib — 600,000 (6,000/s, 60.0%) · 2 kills');
        expect(text).toContain('2. Moo — 400,000 (4,000/s, 40.0%) · 1 kill');
        expect(text).toContain('Team total: 1,003,000 (all health the monsters lost) · 4 kills');
        expect(text).toContain('Unattributed: 3,000');
    });

    test('nothing unattributed is no unattributed line', () => {
        const text = scoreboardText(
            breakdown({ team: { damage: 1_000_000, attributed: 1_000_000, unattributed: 0 } }),
            'damage'
        );
        expect(text).toContain('Team total: 1,000,000');
        expect(text).not.toContain('Unattributed');
    });

    test('game stats rows keep the stream’s kills by name', () => {
        const text = scoreboardText(
            breakdown({ players: [{ index: '0', name: 'Tib', damage: 600_000, kills: 2 }] }),
            'damage',
            null,
            [{ name: 'Tib', damage: 700_000, healing: 0, damageTaken: 0 }]
        );
        expect(text).toContain('1. Tib — 700,000 (100.0%) · 2 kills');
    });
});

describe('trialAbilityLabel', () => {
    const detailMap = {
        '/abilities/spike_shell': { name: 'Spike Shell' },
        '/abilities/retribution': { name: 'Retribution' },
    };

    test('a reflect row reads as the reflect ability, marked as its reflect', () => {
        expect(trialAbilityLabel('reflect:/abilities/spike_shell', detailMap)).toBe('Spike Shell (reflect)');
        expect(trialAbilityLabel('reflect:/abilities/retribution', detailMap)).toBe('Retribution (reflect)');
        expect(trialAbilityLabel('reflect:/abilities/spike_shell')).toBe('spike shell (reflect)');
    });

    test('every other row reads as it always did', () => {
        expect(trialAbilityLabel('/abilities/spike_shell', detailMap)).toBe('Spike Shell');
        expect(trialAbilityLabel('auto', detailMap)).toBe('Auto attack');
    });
});

describe('kills and the team total on the panel', () => {
    const text = () => document.querySelector(`.${PANEL_CLASS}`)?.textContent || '';

    test('a row carries its kills, and the team line its unattributed share', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            players: [
                { index: '0', name: 'Tib', damage: 600_000, kills: 2 },
                { index: '1', name: 'Moo', damage: 400_000, kills: 0 },
            ],
            team: { damage: 1_003_000, attributed: 1_000_000, unattributed: 3000, kills: 3, unownedKills: 1 },
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('⚔ 2');
        expect(text()).not.toContain('⚔ 0');
        expect(text()).toContain('Team total 1.0M');
        expect(text()).toContain('3 kills (1 on shared ticks)');
        expect(text()).toContain('Unattributed 3.0K');
        expect(text()).not.toContain('could not be drawn');
    });

    test('no unattributed damage draws no unattributed sentence', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            team: { damage: 1_000_000, attributed: 1_000_000, unattributed: 0, kills: 0, unownedKills: 0 },
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('Team total 1.0M');
        expect(text()).not.toContain('Unattributed');
    });

    test('the healing tab carries no team damage line', () => {
        game.breakdown = breakdown({ source: 'spectated', team: { damage: 1_000_000, unattributed: 5 } });
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="healing"]').click();

        expect(text()).not.toContain('Team total');
    });
});

describe('the panel', () => {
    /** @returns {string} The panel's text */
    const text = () => document.querySelector(`.${PANEL_CLASS}`)?.textContent || '';

    test('opens, ranks, and closes', () => {
        guildTrialScoreboard.open();

        expect(document.querySelector(`.${PANEL_CLASS}`)).toBeTruthy();
        expect(text()).toContain('Tib');
        expect(text()).toContain('party dps');

        guildTrialScoreboard.close();
        expect(document.querySelector(`.${PANEL_CLASS}`)).toBeNull();
    });

    test('a spectated split that covers part of the party says how much', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            participants: 7,
            roster: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} },
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('2 of 7 players');
        expect(text()).toContain('lower bound');
    });

    test('a fully covered party gets no coverage caveat', () => {
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        guildTrialScoreboard.open();

        expect(text()).not.toContain('of 2 players');
    });

    test('the healing tab switches what is ranked', () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="healing"]').click();

        expect(text()).toContain('Ada');
        expect(text()).toContain('party hps');
        expect(text()).toContain('unattributed');
    });

    test('regeneration is its own line, not part of the unattributed bucket', () => {
        // The live complaint: 333 seconds of "0 party hps" over "22.7K
        // unattributed — regeneration, or two healers on one tick", when most
        // of it was the trial's own flat regen. The two are different claims.
        game.breakdown = breakdown({
            support: {
                players: [{ index: '2', name: 'Ada', healingDone: 150_000, damageTaken: 0 }],
                unattributedHealing: 2_000,
                regenHealing: 20_700,
            },
        });
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="healing"]').click();

        expect(text()).toContain('20.7K regeneration');
        expect(text()).toContain('2.0K unattributed');
        // The old lump that read as a failure is gone
        expect(text()).not.toContain('two healers on one tick');
    });

    test('a player name reaches the mana line as text, not as markup', () => {
        // Every name this panel interpolates goes through `escapeText` — except
        // the mana line and the unestimated list, which built their strings by
        // hand and dropped a wire-supplied name straight into `innerHTML`.
        game.breakdown = breakdown({
            support: {
                players: [{ index: '0', name: '<img src=x onerror=alert(1)>', healingDone: 0, manaOuts: 2 }],
            },
        });
        guildTrialScoreboard.open();

        const panel = document.querySelector(`.${PANEL_CLASS}`);
        expect(panel.querySelector('img')).toBeNull();
        expect(text()).toContain('<img src=x onerror=alert(1)> 2×');
    });

    test('an unestimated member reaches the no-build line as text too', () => {
        game.breakdown = { measured: false, reason: 'nothing watched', players: [], seconds: 0 };
        game.seen = [{ name: 'Tib', at: 1, stats: { autoAttackDamage: 300, attackInterval: 3e9 } }];
        guildTrialScoreboard.noteContext({ members: ['Tib', '<img src=x onerror=alert(1)>'] });
        guildTrialScoreboard.open();

        const panel = document.querySelector(`.${PANEL_CLASS}`);
        expect(panel.querySelector('img')).toBeNull();
        expect(text()).toContain('<img src=x onerror=alert(1)>');
    });

    test('it says why it is empty rather than drawing zeroes', () => {
        game.breakdown = {
            measured: false,
            reason: 'the monsters are not this week’s trial encounter',
            players: [],
            seconds: 0,
        };
        guildTrialScoreboard.open();

        expect(text()).toContain('Nothing to show yet');
        expect(text()).toContain('not this week');
    });

    test('with no measurement but captured builds, the Damage tab estimates the split', () => {
        // Nothing has been watched, so no measurement has arrived. The tab
        // says what to do about that and shows the estimate meanwhile
        game.breakdown = { measured: false, reason: 'simulated', players: [], seconds: 0 };
        game.seen = [
            { name: 'Tib', at: 1, stats: { attackInterval: 3_000_000_000, autoAttackDamage: 0.6 } },
            { name: 'Moo', at: 2, stats: { attackInterval: 3_000_000_000, autoAttackDamage: 0.3 } },
        ];
        guildTrialScoreboard.noteContext({ trialName: 'Trial Chameleon', members: ['Tib', 'Moo', 'Ada'] });
        guildTrialScoreboard.open();

        expect(text()).toContain('Estimated from builds');
        expect(text()).toContain('only while the In Progress');
        expect(text()).toContain('est. party dps');
        expect(text()).toContain('2/3 builds');
        // Nobody is dropped for having no sheet — they are named
        expect(text()).toContain('Ada');
        expect(text()).toContain('No build captured');
        // And it never reads as a measurement
        expect(text()).toContain('estimated');
        expect(text()).not.toContain('Nothing to show yet');
    });

    test('the Healing tab explains the mechanic instead of promising a measurement', () => {
        game.breakdown = { measured: false, reason: 'simulated', players: [], seconds: 0 };
        game.seen = [{ name: 'Tib', at: 1, stats: { attackInterval: 3_000_000_000, autoAttackDamage: 0.6 } }];
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="healing"]').click();

        expect(text()).toContain('No healing has been watched');
        expect(text()).toContain('fight view has been opened');
        // A build cannot predict healing, so there is no estimate to offer here
        expect(text()).not.toContain('Estimated from builds');
    });

    test('a measured panel says where its figures came from', () => {
        guildTrialScoreboard.open();
        expect(text()).toContain('Attributed off this client’s own battle feed');
    });

    test('a watched trial is measured, and the panel prefers it over the estimate', () => {
        game.breakdown = breakdown({ source: 'spectated', seconds: 45 });
        game.seen = [{ name: 'Tib', at: 1, stats: { attackInterval: 3_000_000_000, autoAttackDamage: 0.6 } }];
        guildTrialScoreboard.noteContext({ trialName: 'Trial Chameleon', members: ['Tib', 'Moo'] });
        guildTrialScoreboard.open();

        expect(text()).toContain('Measured from the trial fight — 45s watched');
        // Observed live: the stream keeps flowing while other tabs are browsed,
        // so the caption claims the gap rule rather than an open-view rule
        expect(text()).toContain('a gap in the stream pauses these');
        expect(text()).not.toContain('Estimated from builds');
    });

    test('every row is measured, and the counter-confirmed one is named', () => {
        // The server groups each tick by actor, so every row's damage is
        // attributed off the stream. When counters cover only *some* of the
        // party, saying which rows they cover is worth doing — it names a
        // subset without calling anybody else's row a guess
        game.breakdown = breakdown({
            source: 'spectated',
            seconds: 60,
            participants: 2,
            countedNames: ['Player20'],
            players: [
                { index: '19', name: 'Player20', damage: 600_000, deaths: 0, measured: true },
                { index: '4', name: 'Player01', damage: 400_000, deaths: 0, measured: true },
            ],
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('ticks the server groups by actor');
        expect(text()).toContain('Player20 carries own attack counters');
        // No row is second-class any more
        expect(text()).not.toContain('partial');
    });

    test('a counted name with markup in it is escaped, not injected as an element', () => {
        // `countedNames` is player-controlled text off the wire like any other
        // name in this panel — an in-game name can legally contain '<', '>' and
        // '&', and `_ownRowNote` interpolates it straight into the innerHTML.
        const hostileName = '<img src=x onerror="window.__pwned = true">';
        game.breakdown = breakdown({
            source: 'spectated',
            seconds: 60,
            participants: 2,
            countedNames: [hostileName],
            players: [{ index: '19', name: hostileName, damage: 600_000, deaths: 0, measured: true }],
        });
        guildTrialScoreboard.open();

        const panel = document.querySelector(`.${PANEL_CLASS}`);
        // No <img> (or any other markup the name supplied) actually landed in
        // the DOM — an unescaped interpolation would have created one, and its
        // onerror would have run as soon as the (invalid, src=x) image failed
        // to load.
        expect(panel.querySelector('img')).toBeNull();
        expect(window.__pwned).toBeUndefined();
        // The escaped text is still legible in the note, just inert
        expect(panel.innerHTML).toContain('&lt;img src=x onerror=');
        expect(text()).toContain('carries own attack counters');
    });

    test('the counter note stays silent when the counters cover the whole party', () => {
        // The game changed what it streams: action counters used to arrive for
        // the viewer's unit alone and now arrive for every present player, so
        // `countedNames` is the whole roster — 57 of 57 in the replayed trial.
        // The sentence then reads "…and 55 more carry own attack counters that
        // confirm it directly", which asserts every row is directly confirmed:
        // the exact claim the note was written to avoid making, and one the
        // attribution does not support.
        game.breakdown = breakdown({
            source: 'spectated',
            seconds: 60,
            participants: 3,
            countedNames: ['Tib', 'Moo', 'Ada'],
        });
        guildTrialScoreboard.open();

        expect(text()).not.toContain('attack counters');
        expect(text()).not.toContain('confirm it directly');
        // The rest of the caption is untouched — this drops a claim, not a panel
        expect(text()).toContain('Measured from the trial fight');
    });

    test('an unknown party size is not a subset either', () => {
        // Without a party size "these rows and not the others" cannot be
        // established, so the note has nothing it can honestly say
        game.breakdown = breakdown({ source: 'spectated', seconds: 60, countedNames: ['Tib'], players: [] });
        guildTrialScoreboard.open();

        expect(text()).not.toContain('attack counters');
    });

    test('a slot nobody could name is said to be in the unnamed row', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            nameCoverage: { named: 1, of: 2, placeholders: ['Player 3'], bySource: {} },
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('1 of 2 units could be named');
        expect(text()).toContain('the other 1 is counted in the “Unnamed — before names were known” row');
    });

    test('the unnamed row draws with its player count, and totals are the rows summed', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            players: [
                { index: 'Tib', name: 'Tib', damage: 900, measured: true },
                {
                    index: 'Unnamed — before names were known',
                    name: 'Unnamed — before names were known (45 players)',
                    damage: 100,
                    measured: true,
                    unnamed: true,
                    unnamedPlayers: 45,
                },
            ],
            totalDamage: 1000,
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('Unnamed — before names were known (45 players)');
        expect(text()).not.toContain('Player ');
    });

    test('watched with nothing attributed yet is its own message, not "nothing to show"', () => {
        // Between fights, or a view opened moments ago: the stream is live and
        // the table simply has not seen a hit land yet
        game.breakdown = {
            measured: false,
            source: 'spectated',
            splitFromCounters: false,
            reason: 'watched',
            players: [],
            seconds: 30,
        };
        guildTrialScoreboard.open();

        expect(text()).toContain('no damage has been attributed yet');
        expect(text()).toContain('Healing tab come from the same ticks');
        expect(text()).not.toContain('Nothing to show yet');
    });

    test('a damage row opens to its per-ability breakdown, and shuts again', () => {
        game.breakdown = breakdown({
            players: [
                {
                    index: '0',
                    name: 'Tib',
                    damage: 600_000,
                    deaths: 0,
                    abilities: [
                        { action: '/abilities/fireball', damage: 400_000, hits: 10, crits: 2, misses: 1 },
                        { action: 'auto', damage: 200_000, hits: 50, crits: 5, misses: 5 },
                    ],
                },
                { index: '1', name: 'Moo', damage: 400_000, deaths: 1, abilities: [] },
            ],
        });
        guildTrialScoreboard.open();

        // Collapsed: the affordance is there, the abilities are not
        expect(text()).toContain('▸');
        expect(text()).not.toContain('fireball');

        document.querySelector('[data-player="tib"]').click();

        // The same figures the DPS panel's breakdown prints, ranked, with the
        // share of Tib's own total — no client data in the test, so the label
        // falls back to the hrid's slug
        expect(text()).toContain('▾');
        expect(text()).toContain('fireball');
        expect(text()).toContain('400.0K (66.7%)');
        expect(text()).toContain('4000.0/s'); // 400K over the 100s watched
        expect(text()).toContain('Auto attack');

        document.querySelector('[data-player="tib"]').click();
        expect(text()).not.toContain('fireball');
    });

    test('a reflect has its own breakdown row, named for the reflect', () => {
        game.breakdown = breakdown({
            players: [
                {
                    index: '0',
                    name: 'Tib',
                    damage: 600_000,
                    abilities: [
                        { action: '/abilities/spike_shell', damage: 350_000, hits: 40, crits: 0, misses: 0 },
                        { action: 'reflect:/abilities/spike_shell', damage: 250_000, hits: 0, crits: 0, misses: 0 },
                    ],
                },
            ],
        });
        guildTrialScoreboard.open();
        document.querySelector('[data-player="tib"]').click();

        expect(text()).toContain('spike shell (reflect)');
        expect(text()).toContain('250.0K (41.7%)');
        expect(text()).not.toContain('reflect:/abilities');
    });

    test('a player the stream never split says so instead of an empty box', () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-player="moo"]').click();

        expect(text()).toContain('No breakdown captured for Moo');
        expect(text()).not.toContain('undefined');
    });

    test('the breakdown is the damage tab’s — the other tabs have no split to open', () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="healing"]').click();

        expect(document.querySelector('[data-player]')).toBeNull();
        expect(text()).not.toContain('▸');
    });

    test('“end and start new” goes through the recorder, not a second mechanism', () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-action="restart"]').click();

        expect(game.restarts).toBe(1);
    });

    test('copy puts the plain-text summary on the clipboard', () => {
        const written = [];
        vi.spyOn(navigator.clipboard, 'writeText').mockImplementation((value) => {
            written.push(value);
            return Promise.resolve();
        });

        guildTrialScoreboard.open();
        document.querySelector('[data-action="copy"]').click();

        expect(written[0]).toContain('1. Tib — 600,000');
    });

    test('the expected tier is echoed from the trials feature, not recomputed', () => {
        guildTrialScoreboard.noteForecast({ tier: 6, source: 'measured', limitedBy: 'time' });
        guildTrialScoreboard.open();

        expect(text()).toContain('Expected to reach');
        expect(text()).toContain('T6');
        expect(text()).toContain('measured rate');
    });

    test('a forecast that is too early to say reads as a sentence, not a tier that is too early', () => {
        guildTrialScoreboard.noteForecast({
            tier: 21,
            source: 'estimated',
            limitedBy: 'time',
            range: { low: 0, high: 21, point: 21, early: true },
        });
        guildTrialScoreboard.open();

        expect(text()).toContain('Too early to say what tier it will reach in the hour');
        expect(text()).not.toContain('a tier that is too early');
        expect(text()).not.toContain('Expected to reach');
    });

    test('an enraged forecast says so here too, without calling it a wall', () => {
        guildTrialScoreboard.noteForecast({ tier: 3, source: 'estimated', limitedBy: 'time', enragedFrom: 3 });
        guildTrialScoreboard.open();

        expect(text()).toContain('with the boss fully enraged by then');
        expect(text()).toContain('estimated from captured loadouts');
        expect(text()).not.toContain('walled');
    });

    test('no forecast is no row rather than an empty one', () => {
        guildTrialScoreboard.noteForecast(null);
        guildTrialScoreboard.noteContext(null);
        guildTrialScoreboard.open();

        expect(text()).not.toContain('Expected to reach');
    });

    test('running dry gets a line, not a tab', () => {
        guildTrialScoreboard.open();
        expect(text()).toContain('Ran out of mana');
        expect(text()).toContain('Ada 3×');
    });

    test('the guild report is copied from the same plumbing as the stats', () => {
        const written = [];
        Object.defineProperty(navigator, 'clipboard', {
            value: {
                writeText: (value) => {
                    written.push(value);
                    return Promise.resolve();
                },
            },
            configurable: true,
        });

        guildTrialScoreboard.noteContext({
            trialName: 'Trial Chameleon',
            tier: 4,
            tiersCleared: 3,
            shortfall: { remaining: 112_000, total: 669_500, unit: 'HP' },
        });
        guildTrialScoreboard.open();
        document.querySelector('[data-action="report"]').click();

        expect(written[0]).toContain('Trial Chameleon — cleared 3 tiers');
        expect(written[0]).toContain('83% into T4');
        expect(written[0]).toContain('died 1×');
        expect(written[0]).not.toMatch(/<[a-z]/i);
    });

    // A character/guild switch (guild-trials.js's `_forgetCharacter`) calls
    // `guildTrialScoreboard.close?.()` but has no way to know the arriving
    // character's trial context yet — `noteContext`/`noteForecast` are only
    // refreshed by the Trials-tab DOM scan, which may not run again until the
    // new guild's tab is actually viewed. `close()` must let go of the
    // departed guild's context and forecast itself, or a report copied (or a
    // reopened panel) right after the switch mixes the new guild's fresh
    // breakdown with the old guild's trial name and roster.
    test('closing lets go of the previous trial’s context and forecast', () => {
        guildTrialScoreboard.noteContext({ trialName: 'Trial Chameleon', members: ['Tib', 'Moo'] });
        guildTrialScoreboard.noteForecast({ tier: 6, source: 'measured', limitedBy: 'time' });
        guildTrialScoreboard.open();

        guildTrialScoreboard.close();

        // Simulates the arriving guild's own trial, with no context pushed yet
        expect(guildTrialScoreboard.reportText()).not.toContain('Trial Chameleon');
        // With no loadouts seen and no roster, the estimate has nobody left to
        // report as unestimated — if the old roster survived, 'Tib' and 'Moo'
        // would still show up here with no build behind them
        expect(guildTrialScoreboard._estimate().unestimated).not.toContain('Tib');
    });

    test('toggling twice leaves nothing behind', () => {
        guildTrialScoreboard.toggle();
        expect(document.querySelectorAll(`.${PANEL_CLASS}`)).toHaveLength(1);

        guildTrialScoreboard.toggle();
        expect(document.querySelectorAll(`.${PANEL_CLASS}`)).toHaveLength(0);

        // And opening again does not stack a second panel
        guildTrialScoreboard.open();
        guildTrialScoreboard.open();
        expect(document.querySelectorAll(`.${PANEL_CLASS}`)).toHaveLength(1);
    });
});

describe('Escape, position and the remembered tab', () => {
    // Storage and the geometry cache are already reset in the top-level
    // `beforeEach` — nothing extra needed here

    test('Escape closes it, like every other floating panel', () => {
        guildTrialScoreboard.open();
        expect(document.querySelector(`.${PANEL_CLASS}`)).toBeTruthy();

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

        expect(document.querySelector(`.${PANEL_CLASS}`)).toBeNull();
    });

    test('a dragged position is remembered across a close and reopen', async () => {
        guildTrialScoreboard.open();
        const header = document.querySelector(`.${PANEL_CLASS}__header`);

        header.dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 100, bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 140, bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));

        const draggedLeft = document.querySelector(`.${PANEL_CLASS}`).style.left;
        expect(draggedLeft).toBe('60px');

        guildTrialScoreboard.close();
        guildTrialScoreboard.open();

        await vi.waitFor(() => {
            expect(document.querySelector(`.${PANEL_CLASS}`).style.left).toBe(draggedLeft);
        });
    });

    test('a plain click on the header does not overwrite the saved position', async () => {
        guildTrialScoreboard.open();
        document
            .querySelector(`.${PANEL_CLASS}__header`)
            .dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 100, bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 140, bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        guildTrialScoreboard.close();

        // Reopen at the restored position, then just click the header — no move
        guildTrialScoreboard.open();
        await vi.waitFor(() => expect(document.querySelector(`.${PANEL_CLASS}`).style.left).toBe('60px'));
        document
            .querySelector(`.${PANEL_CLASS}__header`)
            .dispatchEvent(new PointerEvent('pointerdown', { clientX: 5, clientY: 5, bubbles: true }));
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        guildTrialScoreboard.close();

        guildTrialScoreboard.open();
        await vi.waitFor(() => {
            expect(document.querySelector(`.${PANEL_CLASS}`).style.left).toBe('60px');
        });
    });

    test('a touch drag of the header moves the panel and saves the same shape the mouse drag did', async () => {
        guildTrialScoreboard.open();
        const header = document.querySelector(`.${PANEL_CLASS}__header`);
        header.dispatchEvent(
            new PointerEvent('pointerdown', {
                clientX: 100,
                clientY: 100,
                pointerId: 7,
                pointerType: 'touch',
                bubbles: true,
            })
        );
        document.dispatchEvent(
            new PointerEvent('pointermove', { clientX: 130, clientY: 150, pointerId: 7, bubbles: true })
        );
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, bubbles: true }));
        expect(document.querySelector(`.${PANEL_CLASS}`).style.top).toBe('50px');
        const all = await allGeometry();
        expect(all.guildTrialScoreboard.left).toBe(30);
        expect(all.guildTrialScoreboard.top).toBe(50);
    });

    test('the chosen tab is remembered across a close and reopen', async () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="taken"]').click();
        guildTrialScoreboard.close();

        guildTrialScoreboard.open();
        await vi.waitFor(() => expect(guildTrialScoreboard.tab).toBe('taken'));
    });

    test('being left on History reopens on History', async () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-history-toggle]').click();
        expect(guildTrialScoreboard.mode).toBe('list');
        guildTrialScoreboard.close();

        guildTrialScoreboard.open();
        await vi.waitFor(() => expect(guildTrialScoreboard.mode).toBe('list'));
    });

    test('a note appears only when the live tally survived a refresh or a reconnect', () => {
        guildTrialScoreboard.open();
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).not.toContain('page refresh');
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).not.toContain('reconnect');
        guildTrialScoreboard.close();

        game.breakdown = breakdown({ restored: { savedAt: 1, at: 2 }, reconnects: 0 });
        guildTrialScoreboard.open();
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).toContain('Continued after a page refresh');
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).not.toContain('reconnect');
        guildTrialScoreboard.close();

        game.breakdown = breakdown({ restored: null, reconnects: 2 });
        guildTrialScoreboard.open();
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).not.toContain('page refresh');
        expect(document.querySelector(`.${PANEL_CLASS}`).textContent).toContain('2 reconnects');
    });
});

describe('a trial the game ended without sending its totals', () => {
    const endedByGame = (ago, overrides = {}) =>
        breakdown({
            source: 'spectated',
            active: false,
            endedByGame: true,
            endedAt: Date.now() - ago,
            ...overrides,
        });
    const panelText = () => document.querySelector(`.${PANEL_CLASS}`).textContent;

    test('the live board says how to fetch them, and stops saying it once they are in', () => {
        game.breakdown = endedByGame(5 * 60_000);
        guildTrialScoreboard.open();
        expect(panelText()).toContain('These figures are estimates. Open Stats in the game to confirm them.');
        guildTrialScoreboard.close();

        game.breakdown = endedByGame(5 * 60_000, {
            encounter: 'badger',
            reported: { Tib: { damage: 600_000, healing: 0, taken: 0 } },
        });
        guildTrialScoreboard.open();
        expect(panelText()).not.toContain('Open Stats in the game to confirm');
    });

    test('not while the totals are still on their usual way, nor for a fight still running', () => {
        game.breakdown = endedByGame(10_000);
        guildTrialScoreboard.open();
        expect(panelText()).not.toContain('Open Stats in the game to confirm');
        guildTrialScoreboard.close();

        game.breakdown = breakdown({ source: 'spectated', endedAt: null, endedByGame: false });
        guildTrialScoreboard.open();
        expect(panelText()).not.toContain('Open Stats in the game to confirm');
    });
});

describe('the class chip on a board row', () => {
    test('a verdict draws its short label and says it is an inference', () => {
        const html = classTagHTML({ key: 'ranged', label: 'Ranged', short: 'RANGED' });

        expect(html).toContain('>RANGED<');
        expect(html).toContain('inferred from what this player was seen casting');
    });

    test('nothing known draws nothing', () => {
        expect(classTagHTML(null)).toBe('');
        expect(classTagHTML({ label: 'Tank' })).toBe('');
    });

    test('only letters reach the markup', () => {
        // The label comes from this fork's own bucket table, and is stripped
        // anyway — a board row is an HTML string, and nothing off the wire may
        // reach it through a field that is supposed to be a fixed word
        expect(classTagHTML({ short: '<img onerror=x>' })).toBe('');
    });
});

describe('the trace recording warning', () => {
    /** @returns {string} The panel's text */
    const text = () => document.querySelector(`.${PANEL_CLASS}`)?.textContent || '';

    const tracing = (overrides) => ({ running: true, gapsOver5s: 1, maxGapMs: 40_000, ...overrides });

    test('one line when a capture is running and the feed went quiet', () => {
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        game.traceStatus = tracing();
        guildTrialScoreboard.open();

        expect(text()).toContain('recording gap 40s — attribution may undercount');
    });

    test('calmer wording, not the warning color, once the totals are the game’s own', () => {
        game.breakdown = breakdown({
            source: 'spectated',
            participants: 2,
            encounter: 'swarm',
            reported: { Tib: { damage: 500_000 }, Moo: { damage: 400_000 } },
        });
        game.traceStatus = tracing({ maxGapMs: 9 * 60_000 });
        guildTrialScoreboard.open();

        expect(text()).toContain("live chart missing 9m; totals are from the game's stats");
        expect(text()).not.toContain('attribution may undercount');
    });

    test('nothing while the trace feature is off', () => {
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        game.traceStatus = null;
        guildTrialScoreboard.open();

        expect(text()).not.toContain('recording gap');
    });

    test('nothing for a trace held but no longer running', () => {
        // The held trace describes a recording these numbers did not come from
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        game.traceStatus = tracing({ running: false });
        guildTrialScoreboard.open();

        expect(text()).not.toContain('recording gap');
    });

    test('nothing while the recording is clean', () => {
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        game.traceStatus = tracing({ gapsOver5s: 0, maxGapMs: 900 });
        guildTrialScoreboard.open();

        expect(text()).not.toContain('recording gap');
    });

    test('player rows carry the color and class marker, and the bar takes the player’s color', async () => {
        const { playerColor } = await import('../../utils/player-colors.js');
        const html = guildTrialScoreboard._rowHTML({ name: 'Estevao', rank: 1, value: 100, perSecond: 10, share: 50 });
        expect(html).toContain('data-toolasha-player="Estevao"');
        expect(html).toContain(`${playerColor('Estevao')}44`);
    });

    test('the DPS graph is drawn on the Damage tab and not on the others', () => {
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        guildTrialScoreboard.open();
        try {
            expect(document.querySelector('[data-trial-graph]')).not.toBeNull();

            guildTrialScoreboard.tab = 'healing';
            guildTrialScoreboard.render();
            expect(document.querySelector('[data-trial-graph]')).toBeNull();
        } finally {
            guildTrialScoreboard.tab = 'damage';
        }
    });

    test('is about the trace, not the damage module’s coverage accounting', () => {
        // A fully covered attribution is still short by whatever the feed
        // missed, and the two must not be read as one claim
        game.breakdown = breakdown({ source: 'spectated', participants: 2 });
        game.traceStatus = tracing();
        guildTrialScoreboard.open();

        const shown = text();
        expect(shown).toContain('recording gap');
        expect(shown).not.toContain('of 2 players');
    });
});

describe('healing by caster', () => {
    const text = () => document.querySelector(`.${PANEL_CLASS}`)?.textContent || '';

    /** Ada is the certain healer; Bex only earns credit in the by-caster view */
    const casterBreakdown = (overrides = {}) =>
        breakdown({
            source: 'spectated',
            support: {
                players: [
                    { index: '2', name: 'Ada', healingDone: 150_000, healingByCaster: 180_000, damageTaken: 0 },
                    { index: '3', name: 'Bex', healingDone: 0, healingByCaster: 40_000, damageTaken: 0 },
                ],
                unattributedHealing: 75_000,
                unplacedCasterHealing: 5_000,
                regenHealing: 20_000,
            },
            ...overrides,
        });

    test('ranks the by-caster figure, leaving the Healing tab’s certain one alone', () => {
        expect(scoreboardRows(casterBreakdown(), 'casters').rows.map((row) => [row.name, row.value])).toEqual([
            ['Ada', 180_000],
            ['Bex', 40_000],
        ]);
        expect(scoreboardRows(casterBreakdown(), 'healing').rows.map((row) => [row.name, row.value])).toEqual([
            ['Ada', 150_000],
        ]);
    });

    test('game stats rows are compared against the by-caster figure', () => {
        const { rows } = scoreboardRows(casterBreakdown(), 'casters', [
            { name: 'Ada', damage: 0, healing: 200_000, damageTaken: 0 },
        ]);
        expect(rows[0]).toMatchObject({ name: 'Ada', value: 200_000, measuredValue: 180_000 });
        expect(rows[0].measuredDeltaPct).toBeCloseTo(-10, 6);
    });

    test('a tab beside Healing, which says what it is and what it could not place', () => {
        game.breakdown = casterBreakdown();
        guildTrialScoreboard.open();
        const tab = document.querySelector('[data-tab="casters"]');
        expect(tab.textContent).toBe('By caster');
        expect(tab.previousElementSibling.dataset.tab).toBe('healing');

        tab.click();
        expect(text()).toContain('Bex');
        expect(text()).toContain('party hps · by caster');
        expect(text()).toContain('credited to whoever could have cast it');
        expect(text()).toContain('5.0K had no caster in sight');
        expect(text()).toContain('20.0K regeneration');
        // The certain view's bucket is that view's to name
        expect(text()).not.toContain('75.0K unattributed');
        expect(text()).not.toContain('could not be drawn');
    });

    test('copied, it names itself and its remainder', () => {
        const copied = scoreboardText(casterBreakdown(), 'casters');
        expect(copied).toContain('Trial healing by caster');
        expect(copied).toContain('2. Bex — 40,000');
        expect(copied).toContain('No caster in sight: 5,000');
        expect(copied).not.toContain('Unattributed: 75,000');
    });
});

const { buildTrialEntry, sampleTrialHistory, thinTrialBreakdown, _resetTrialHistory } =
    await import('./trial-history.js');
const { saveHistoryEntry, loadHistoryIndex, _resetMeterHistory } = await import('../combat/meter-history.js');
const { savedTrialText } = await import('./guild-trial-scoreboard.js');

describe('saved trials', () => {
    const panelText = () => document.querySelector(`.${PANEL_CLASS}`)?.textContent || '';
    const panel = (selector) => document.querySelector(`.${PANEL_CLASS} ${selector}`);

    /** A finished trial with the game's totals, as the history saves one */
    const savedTrial = () =>
        buildTrialEntry(
            {
                at: 9000,
                firstSeenAt: 1000,
                characterId: 'default',
                classes: {},
                graph: null,
                breakdown: thinTrialBreakdown(
                    breakdown({
                        source: 'spectated',
                        encounter: '/monsters/badger',
                        bossName: 'Badger',
                        seconds: 400,
                        tier: 3,
                        tierStarts: { 1: 1000, 3: 2000 },
                        endedAt: 8000,
                        endedByGame: true,
                        players: [
                            { index: '0', name: 'Sav', damage: 650_000, kills: 2, abilities: [] },
                            { index: '1', name: 'Kit', damage: 280_000, abilities: [] },
                        ],
                        reported: {
                            Sav: { damage: 700_000, healing: 0, taken: 5 },
                            Kit: { damage: 300_000, healing: 90_000, taken: 9 },
                        },
                    })
                ),
            },
            true
        );

    beforeEach(() => {
        game.stored = new Map();
        _resetMeterHistory();
        _resetTrialHistory();
    });

    test('History in the header lists saved trials; one opens read-only with its own figures', async () => {
        await saveHistoryEntry(savedTrial(), 'default');
        guildTrialScoreboard.open();
        expect(panelText()).toContain('Tib');

        panel('[data-history-toggle]').click();
        await vi.waitFor(() => expect(panelText()).toContain('Badger T1–T3'));
        expect(panelText()).toContain('game totals');

        panel('[data-history-open]').click();
        await vi.waitFor(() => expect(panel('[data-history-banner]')).not.toBeNull());
        expect(panelText()).toContain('Viewing saved trial');
        expect(panelText()).toContain('Sav');
        expect(panelText()).toContain('game stats');
        expect(panelText()).not.toContain('Tib');
        // Live-only actions are not offered on a saved trial
        expect(panel('[data-action="restart"]')).toBeNull();
        expect(panel('[data-action="report"]')).toBeNull();

        // The five-second refresh keeps it on screen
        vi.advanceTimersByTime(5000);
        expect(panel('[data-history-banner]')).not.toBeNull();

        panel('[data-tab="healing"]').click();
        expect(panelText()).toContain('Kit');
        expect(panel('[data-history-banner]')).not.toBeNull();
        panel('[data-tab="damage"]').click();

        panel('[data-action="live"]').click();
        expect(panel('[data-history-banner]')).toBeNull();
        expect(panelText()).toContain('Tib');
        expect(panel('[data-action="restart"]')).not.toBeNull();
        expect(panelText()).not.toContain('could not be drawn');
    });

    test('End & start new saves the trial being thrown away first', async () => {
        game.breakdown = breakdown({ source: 'spectated', encounter: '/monsters/badger' });
        sampleTrialHistory(Date.now(), { characterId: 'default', session: null, classes: {} });
        guildTrialScoreboard.open();
        panel('[data-action="restart"]').click();

        expect(game.restarts).toBe(1);
        await vi.waitFor(async () => expect(await loadHistoryIndex('trial', 'default')).toHaveLength(1));
        expect((await loadHistoryIndex('trial', 'default'))[0].finished).toBe(false);
    });

    test('a name being typed is not redrawn away by the refresh', async () => {
        await saveHistoryEntry(savedTrial(), 'default');
        guildTrialScoreboard.open();
        panel('[data-history-toggle]').click();
        await vi.waitFor(() => expect(panel('[data-history-rename]')).not.toBeNull());

        panel('[data-history-rename]').click();
        const input = panel('[data-history-label]');
        input.focus();
        input.value = 'Our best';
        vi.advanceTimersByTime(5000);
        expect(panel('[data-history-label]')).toBe(input);
        expect(input.value).toBe('Our best');
    });

    test('a saved trial copies with the totals it carries, not the live stats modal', () => {
        const text = savedTrialText(savedTrial());
        expect(text).toContain('Saved trial — Badger T1–T3');
        expect(text).toContain("Trial damage — 1,000,000 total, from the game's post-trial stats");
        expect(text).toContain('Trial healing — 90,000 total');
    });
});

describe('resizing the panel', () => {
    const panelEl = () => document.querySelector(`.${PANEL_CLASS}`);
    const grips = () => panelEl().querySelectorAll('.toolasha-resize-grip');

    function dragGrip(dx, dy) {
        const el = panelEl();
        el.getBoundingClientRect = () => ({
            width: parseFloat(el.style.width) || 320,
            height: parseFloat(el.style.height) || 300,
            left: 0,
            top: 0,
        });
        grips()[0].dispatchEvent(
            new PointerEvent('pointerdown', { clientX: 0, clientY: 0, pointerId: 3, bubbles: true })
        );
        document.dispatchEvent(
            new PointerEvent('pointermove', { clientX: dx, clientY: dy, pointerId: 3, bubbles: true })
        );
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, bubbles: true }));
    }

    test('has one grip on the outer panel, and it survives a redraw of the body', () => {
        guildTrialScoreboard.open();
        expect(grips()).toHaveLength(1);
        expect(grips()[0].parentElement).toBe(panelEl());
        guildTrialScoreboard.render();
        document.querySelector('[data-tab="taken"]').click();
        expect(grips()).toHaveLength(1);
    });

    test('320px and 70vh are opening sizes: a drag lifts the height cap and saves the size', async () => {
        guildTrialScoreboard.open();
        expect(panelEl().style.width).toBe('320px');
        expect(panelEl().style.maxHeight).toBe('70vh');
        dragGrip(80, 400);
        expect(panelEl().style.maxHeight).toBe('none');
        const all = await allGeometry();
        expect(all.guildTrialScoreboard).toMatchObject({ width: 400, height: 700 });
    });

    test('the cap is lifted once the first drag moves, not on press, and a tap saves no size', async () => {
        guildTrialScoreboard.open();
        const capBefore = panelEl().style.maxHeight;
        expect(capBefore).not.toBe('none');
        grips()[0].dispatchEvent(
            new PointerEvent('pointerdown', { clientX: 0, clientY: 0, pointerId: 3, bubbles: true })
        );
        expect(panelEl().style.maxHeight).toBe(capBefore);
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, bubbles: true }));
        expect(panelEl().style.maxHeight).toBe(capBefore);
        const all = await allGeometry();
        expect(all.guildTrialScoreboard?.width).toBeUndefined();

        grips()[0].dispatchEvent(
            new PointerEvent('pointerdown', { clientX: 0, clientY: 0, pointerId: 4, bubbles: true })
        );
        document.dispatchEvent(
            new PointerEvent('pointermove', { clientX: 30, clientY: 30, pointerId: 4, bubbles: true })
        );
        expect(panelEl().style.maxHeight).toBe('none');
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4, bubbles: true }));
    });

    test('a saved size is restored and lifts the cap', async () => {
        guildTrialScoreboard.open();
        dragGrip(80, 400);
        guildTrialScoreboard.close();
        guildTrialScoreboard.open();
        await vi.waitFor(() => expect(panelEl().style.width).toBe('400px'));
        await vi.waitFor(() => expect(panelEl().style.maxHeight).toBe('none'));
        expect(panelEl().style.height).toBe('700px');
    });

    test('double-clicking the grip resets only the size', async () => {
        guildTrialScoreboard.open();
        document.querySelector('[data-tab="taken"]').click();
        dragGrip(80, 400);
        grips()[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        await vi.waitFor(async () => {
            const saved = (await allGeometry()).guildTrialScoreboard;
            expect(saved.width).toBeUndefined();
            expect(saved.height).toBeUndefined();
        });
        expect((await allGeometry()).guildTrialScoreboard.tab).toBe('taken');
        expect(panelEl().style.width).toBe('320px');
        expect(panelEl().style.height).toBe('');
        expect(panelEl().style.maxHeight).toBe('70vh');
    });

    test('closing removes the grip and reopening does not duplicate it', () => {
        guildTrialScoreboard.open();
        const old = panelEl();
        guildTrialScoreboard.close();
        expect(old.querySelector('.toolasha-resize-grip')).toBeNull();
        guildTrialScoreboard.open();
        expect(grips()).toHaveLength(1);
    });
});
