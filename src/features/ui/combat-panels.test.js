/**
 * @vitest-environment happy-dom
 *
 * The four combat panels, built rather than reasoned about.
 *
 * They compute nothing — they read four collectors and lay the result out. So
 * the only failure mode is reading a field that is not there, which is exactly
 * what the Ability Book panel shipped with and what building them catches.
 */

import { describe, test, expect, afterEach, vi, beforeEach } from 'vitest';

const geometry = vi.hoisted(() => ({ width: null }));
const state = vi.hoisted(() => ({
    dps: {},
    luck: null,
    stats: null,
    breakdown: { seconds: 0, players: [] },
    taken: null,
    actions: [],
    actionDetail: null,
    filtering: true,
    inventory: [],
    openable: {},
    settings: {},
    battle: null,
    equipment: null,
    itemDetailMap: {},
    abilityDetailMap: {},
    // One object for the whole file, mutated rather than replaced: the panel
    // loads the snapshot once and caches the reference, so a reassigned object
    // would never be seen again
    snapshot: { savedAt: 0, zones: [] },
    characterId: 'char1',
    /** event -> handlers the module registered on the data manager (at import) */
    listeners: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key, fallback) => state.settings[key] ?? fallback ?? false,
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getCurrentActions: () => state.actions,
        getActionDetails: () => state.actionDetail,
        getInitClientData: () => ({
            combatMonsterDetailMap: { '/monsters/rat': { name: 'Rat' } },
            itemDetailMap: state.itemDetailMap,
            abilityDetailMap: state.abilityDetailMap,
        }),
        getItemDetails: (hrid) => ({ name: hrid, isOpenable: Boolean(state.openable[hrid]) }),
        // The Record button's state reaches storage through the character key,
        // to put back the record target the last session was using
        getCurrentCharacterId: () => state.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        on: (event, handler) => {
            (state.listeners[event] ||= []).push(handler);
        },
        get battleData() {
            return state.battle;
        },
        get characterEquipment() {
            return state.equipment;
        },
    },
}));
vi.mock('../../utils/all-zones-snapshot.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, loadAllZonesSnapshot: async () => state.snapshot };
});
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => null,
        setJSON: async () => {},
        // Reached through the character key, for the record target
        get: async (_key, _store, fallback) => fallback ?? null,
        set: async () => true,
        delete: async () => true,
        isQuotaExceeded: () => false,
    },
}));
const openFlag = vi.hoisted(() => vi.fn());

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: (panel, id, fallback) => {
        panel.style.width = `${geometry.width ?? fallback.width}px`;
    },
    saveGeometry: () => {},
    saveOpenState: openFlag,
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrices: () => ({ ask: 400000, bid: 380000 }),
    getItemPrice: () => null,
    getItemPriceInfo: (hrid) =>
        hrid === '/items/bag_of_10_cowbells' && state.customBag !== undefined
            ? { price: state.customBag, estimated: false, source: 'custom' }
            : { price: 400000, estimated: false, source: 'market' },
}));
vi.mock('../../features/combat/combat-dps.js', () => ({
    default: {
        get dps() {
            return state.dps.dps ?? null;
        },
        get dtps() {
            return state.dps.dtps ?? null;
        },
        get damage() {
            return state.dps.damage ?? 0;
        },
        get taken() {
            return state.dps.taken ?? 0;
        },
        get seconds() {
            return state.dps.seconds ?? 0;
        },
        get partySize() {
            return state.dps.partySize ?? 1;
        },
    },
}));
vi.mock('../../features/combat/combat-drop-luck.js', () => ({
    default: {
        get lastResult() {
            return state.luck;
        },
    },
    formatOrdinal: (value) => `${Math.round(value * 100)}th`,
    describeLuck: () => 'about average',
}));
vi.mock('../../features/combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => state.stats },
}));
vi.mock('../../features/combat/damage-tracker.js', () => ({
    HIT_TAPE_MS: 60_000,
    recentHits: () => [],
    default: {},
    damageBreakdown: () => state.breakdown,
    actionLabel: (action) => (action === 'auto' ? 'Auto attack' : action),
    isFilteringNonDamaging: () => state.filtering,
    setFilterNonDamaging: (value) => {
        state.filtering = value;
    },
    resetDamageTracker: () => {
        state.reset = true;
    },
}));

vi.mock('../../features/combat/damage-taken-tracker.js', () => ({
    default: {},
    takenBreakdown: () => state.taken,
}));

const { dpsPanel, deathsPanel, profitPanel, combatProfitView } = await import('./combat-panels.js');
const { default: marketAPI } = await import('../../api/marketplace.js');
const { calculatePlayerStats } = await import('../combat-stats/combat-stats-calculator.js');
const { salesTaxNetted, setSalesTaxNetted } = await import('../../features/combat-stats/sales-tax-view.js');

const panels = () => [dpsPanel, deathsPanel, profitPanel];
const FAILED = 'could not be drawn';

beforeEach(() => {
    state.dps = { dps: 4000, dtps: 500, damage: 1_000_000, taken: 125_000, seconds: 250, partySize: 2 };
    state.filtering = true;
    state.inventory = [];
    state.openable = {};
    state.settings = {};
    state.battle = null;
    state.equipment = null;
    state.itemDetailMap = {};
    state.abilityDetailMap = {};
    state.characterId = 'char1';
    // Mutated in place — see the hoisted comment
    state.snapshot.savedAt = Date.parse('2026-08-01T00:00:00Z');
    state.snapshot.zones.length = 0;
    state.snapshot.zones.push({
        zoneHrid: '/actions/combat/rats',
        zoneName: 'Rats',
        difficultyTier: 0,
        profitPerHour: 1_000_000,
    });
    state.breakdown = {
        seconds: 300,
        players: [
            {
                index: '0',
                name: 'You',
                damage: 900000,
                hits: 90,
                crits: 18,
                misses: 10,
                accuracy: 0.9,
                critRate: 0.2,
                dps: 3000,
                abilities: [{ action: 'auto', damage: 900000, hits: 90, crits: 18, misses: 10 }],
                enemies: [
                    {
                        name: 'Rat',
                        damage: 600000,
                        hits: 60,
                        crits: 12,
                        misses: 6,
                        dps: 2000,
                        abilities: [{ action: 'auto', damage: 600000, hits: 60, crits: 12, misses: 6 }],
                    },
                ],
            },
        ],
        logging: 400,
        enemies: [
            {
                name: 'Rat',
                damage: 600000,
                hits: 60,
                crits: 12,
                misses: 6,
                kills: 20,
                maxHP: 2400,
                dps: 2000,
            },
            { name: 'Wolf', damage: 300000, hits: 30, crits: 6, misses: 4, kills: 5, maxHP: 8800, dps: 1000 },
        ],
    };
    state.taken = {
        seconds: 300,
        encounters: 40,
        players: [
            { index: '0', name: 'You', damage: 3400, regen: 3600, hits: 60, misses: 5, dps: 11.3, hps: 12 },
            { index: '1', name: 'Ally', damage: 900, regen: 400, hits: 20, misses: 2, dps: 3, hps: 1.3 },
        ],
        enemies: [
            {
                name: 'Veyes',
                damage: 3100,
                hits: 50,
                min: 66,
                max: 88,
                players: [
                    { index: '0', name: 'You', damage: 2800, hits: 44, min: 66, max: 88 },
                    { index: '1', name: 'Ally', damage: 300, hits: 6, min: 40, max: 60 },
                ],
            },
            {
                name: 'Unknown Enemy',
                damage: 8,
                hits: 1,
                min: 8,
                max: 8,
                players: [{ index: '0', name: 'You', damage: 8, hits: 1, min: 8, max: 8 }],
            },
        ],
        waves: [
            { name: 'Veyes x2', encounters: 1, damage: 171, average: 171, min: 83, max: 88 },
            { name: 'Eye x2 + Veyes', encounters: 2, damage: 230, average: 115, min: 49, max: 66 },
        ],
    };
    state.actions = [{ actionHrid: '/actions/combat/rats' }];
    state.actionDetail = {
        combatZoneInfo: {
            fightInfo: {
                randomSpawnInfo: {
                    maxSpawnCount: 1,
                    maxTotalStrength: 10,
                    spawns: [{ combatMonsterHrid: '/monsters/rat', rate: 1, strength: 1 }],
                },
            },
        },
    };
    state.luck = { percentile: 0.51, income: 5_000_000, expected: 4_000_000, battles: 300, hasBonuses: true };
    state.stats = {
        durationSeconds: 3600,
        totalEncounters: 400,
        players: [
            // Coins, because they are revenue at face value and so need no
            // market to price — the calculator here is the real one
            { name: 'Ally', deathCount: 2, loot: { a: { itemHrid: '/items/coin', count: 500_000 } } },
            {
                name: 'You',
                isCurrentPlayer: true,
                deathCount: 4,
                loot: { a: { itemHrid: '/items/coin', count: 2_000_000 } },
                dailyIncome: { ask: 100, bid: 80 },
                dailyProfit: { ask: 60, bid: 40 },
                dailyConsumableCosts: 30,
                dailyKeyCosts: 10,
            },
        ],
    };
});

afterEach(() => {
    for (const panel of panels()) panel.hide();
});

describe('every panel draws', () => {
    test('with data, and none of them fails', () => {
        for (const panel of panels()) {
            panel.show();
            expect(panel.panel.textContent).not.toContain(FAILED);
        }
    });

    test('with nothing loaded, and still none of them fails', () => {
        // The state every panel is in for the first minute of a session
        state.dps = {};
        state.luck = null;
        state.stats = null;
        state.breakdown = { seconds: 0, logging: 0, players: [], enemies: [] };
        // Null rather than empty: before its feature has started, the tracker is
        // not there to be asked at all
        state.taken = null;

        for (const panel of panels()) {
            panel.show();
            expect(panel.panel.textContent).not.toContain(FAILED);
            expect(panel.panel.textContent.length).toBeGreaterThan(0);
        }
    });

    test('opening one twice does not build a second', () => {
        dpsPanel.show();
        dpsPanel.show();
        expect(document.querySelectorAll('#toolasha-dpsPanel-panel')).toHaveLength(1);
    });

    test('hiding takes it off the page and stops its clock', () => {
        dpsPanel.show();
        dpsPanel.hide();
        expect(document.querySelector('#toolasha-dpsPanel-panel')).toBeNull();
        expect(dpsPanel.refreshId).toBeNull();
    });

    test('a panel that throws says so instead of showing an empty box', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        state.stats = {
            players: [
                {
                    isCurrentPlayer: true,
                    get name() {
                        throw new Error('deliberate');
                    },
                },
            ],
        };
        deathsPanel.show();
        expect(deathsPanel.panel.textContent).toContain('deliberate');
    });
});

/** The first player row, whichever way its arrow is pointing */
const dpsPlayerRow = () =>
    [...dpsPanel.panel.querySelectorAll('div')].find((el) => /^[\u25b6\u25bc]/.test(el.textContent));

/** Shut every open row — the panel remembers them between openings, as it should */
function collapseDpsRows() {
    for (let guard = 0; guard < 10; guard += 1) {
        const open = [...dpsPanel.panel.querySelectorAll('div')].find((el) => el.textContent.startsWith('\u25bc'));
        if (!open) return;
        open.click();
    }
}

describe('what the panels add over their tiles', () => {
    test('the header DPS is the attributed total, not the health-diff tile’s own figure', () => {
        // `state.dps.dps` (4000) is a different measurement with its own clock —
        // it never resets alongside this panel and would drift from the table
        // over a long run. The header must read the same 900,000 over 300s
        // (3000.0) the table's own player row adds up to.
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('DPS 3000.0');
        expect(dpsPanel.panel.textContent).not.toContain('DPS 4000.0');
    });

    test('the header reads unmeasured, not a number, before there is enough of a run', () => {
        state.breakdown = {
            ...state.breakdown,
            seconds: 1,
            players: state.breakdown.players.map((player) => ({ ...player, dps: null })),
        };
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('DPS —');
    });

    test('the party card says who out-damages whom, from the tracker the header reads', () => {
        // 900,000 over 300 s dealt is 3,000 a second; the `combatDPS` figures (4,000 against 500) are not read
        state.breakdown = { ...state.breakdown, taken: 30_000, takenSeconds: 300 };
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('dealing 30.0× what you take');
        expect(dpsPanel.panel.textContent).toContain('Taken per second100');
        expect(dpsPanel.panel.textContent).toContain('Time fighting5m');

        state.breakdown = { ...state.breakdown, taken: 1_800_000 };
        dpsPanel.refresh();
        expect(dpsPanel.panel.textContent).toContain('taking 2.0× what you deal');
    });

    test('a run carried on from an older save claims no exchange, its damage taken covering less of it', () => {
        state.breakdown = { ...state.breakdown, taken: 3000, takenSeconds: 30, splitPartial: true };
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('Taken per second100');
        expect(dpsPanel.panel.textContent).toContain('Exchange—');
    });

    test('damage taken over too little fighting is unknown, not zero', () => {
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('Taken per second—');
    });

    test('counter-attacks leave the row they are filed in, and a reflect shows its splats', () => {
        const [you] = state.breakdown.players;
        you.abilities = [
            { action: 'auto', damage: 800000, hits: 80, crits: 16, misses: 10 },
            { action: '/abilities/retribution', damage: 100000, hits: 0, crits: 0, misses: 0, reflects: 12 },
        ];
        you.counters = { auto: { parry: { damage: 200000, hits: 20, crits: 4, misses: 2 } } };
        dpsPanel.show();
        collapseDpsRows();
        dpsPanel.bodyEl.querySelector('[title*="per-ability"]').click();
        const rows = [...dpsPanel.bodyEl.children].map((row) => [...row.children].map((cell) => cell.textContent));
        const named = (name) => rows.find((cells) => cells[0] === `• ${name}`);

        expect(named('Auto attack').slice(2, 4)).toEqual(['600.0K (66.7%)', '68']);
        expect(named('Parry counters').slice(2, 4)).toEqual(['200.0K (22.2%)', '22']);
        expect(named('/abilities/retribution').slice(2, 7)).toEqual(['100.0K (11.1%)', '↩ 12', '—', '—', '—']);
        collapseDpsRows();
    });

    test('session time is split per player once somebody has died, and adds up', () => {
        state.breakdown = {
            ...state.breakdown,
            time: {
                session: 400,
                wait: 60,
                players: [
                    { name: 'You', deadInFight: 20, deadInWait: 10 },
                    { name: 'Ally', deadInFight: 0, deadInWait: 0 },
                ],
            },
        };
        dpsPanel.show();
        const text = dpsPanel.panel.textContent;
        expect(text).toContain('Time since first battle 6m 40s');
        expect(text).toContain('Youfighting 4m 40s · waiting to respawn 50s · dead 30s · not measured 40s');
        expect(text).toContain('Allyfighting 5m 00s · waiting to respawn 1m 00s · not measured 40s');
    });

    test('DPs lays it out as a table, with the columns it uses', () => {
        dpsPanel.show();
        const text = dpsPanel.panel.textContent;

        expect(text).toContain('Character / Ability');
        expect(text).toContain('Atks');
        expect(text).toContain('Crit');
        expect(text).toContain('You');
        // Ninety hits against ten misses, written as DPs writes it
        expect(text).toContain('90 (90.0%)');
    });

    test('the abilities are behind the row rather than always on it', () => {
        // A table that lists every ability of every player at once is a wall,
        // which is why DPs makes the player row the thing you open
        dpsPanel.show();
        collapseDpsRows();
        expect(dpsPanel.panel.textContent).not.toContain('Auto attack');

        dpsPlayerRow().click();
        expect(dpsPanel.panel.textContent).toContain('Auto attack');
    });

    test('an opened row stays open when the panel repaints', () => {
        // It repaints every couple of seconds; a row that shuts itself while
        // you are reading it is worse than one that never opened
        dpsPanel.show();
        collapseDpsRows();
        dpsPlayerRow().click();

        dpsPanel.refresh();
        expect(dpsPanel.panel.textContent).toContain('Auto attack');
    });

    test('and carries the non-damaging filter DPs has, in the header', () => {
        dpsPanel.show();
        const toggle = [...dpsPanel.panel.querySelectorAll('button')].find((b) =>
            b.textContent.startsWith('Filter Nondamage')
        );
        expect(toggle.textContent).toContain('Enabled');

        toggle.click();
        expect(state.filtering).toBe(false);
        state.filtering = true;
    });

    test('the enemies sit under the player who fought them', () => {
        // Collapsing a player takes their enemies with them, as DPs does it:
        // one player kiting while another burns the boss is two fights, and a
        // party-wide enemy row averages them into neither
        // Asserted on the row rather than the panel text: the enemy-HP card
        // below names the same monsters, and that card is party-level on purpose
        const ratRow = () =>
            [...dpsPanel.panel.querySelectorAll('div')].find((el) => /^[\u25b6\u25bc]\s+Rat/.test(el.textContent));

        dpsPanel.show();
        collapseDpsRows();
        expect(ratRow()).toBeUndefined();

        dpsPlayerRow().click();
        expect(ratRow()).toBeTruthy();
    });

    test('the health bars give a second reading the attribution cannot drift from', () => {
        // 20 rats at 2.4K plus 5 wolves at 8.8K is 92K of health, over 300s of
        // battle time and 400s of logging
        dpsPanel.show();
        const text = dpsPanel.panel.textContent;

        expect(text).toContain('DPS based off enemy HPs');
        expect(text).toContain('306.7'); // 92,000 / 300
        expect(text).toContain('230.0'); // 92,000 / 400
        expect(text).toContain('25'); // enemies killed
        expect(text).toContain('20 kills × 2.4K HP = 48.0K');
    });

    test('health the monsters spent on their own abilities is not in the health bars figure', () => {
        const [rat, wolf] = state.breakdown.enemies;
        state.breakdown = { ...state.breakdown, enemies: [{ ...rat, selfPaid: 6000 }, wolf] };
        dpsPanel.show();
        const text = dpsPanel.panel.textContent;

        expect(text).toContain('286.7'); // 86,000 / 300
        expect(text).toContain('20 kills × 2.4K HP − 6.0K spent on its own abilities = 42.0K');
    });

    test('with nothing dead it says so rather than dividing by nothing', () => {
        state.breakdown = { ...state.breakdown, enemies: [{ name: 'Rat', damage: 10, hits: 1, kills: 0, maxHP: 0 }] };
        dpsPanel.show();

        expect(dpsPanel.panel.textContent).toContain('no health bars to count');
    });

    test('an enemy row opens to what was used against it', () => {
        // The question an enemy row raises: is it tanky, or is the wrong thing
        // being pointed at it
        dpsPanel.show();
        collapseDpsRows();
        dpsPlayerRow().click();

        const rat = [...dpsPanel.panel.querySelectorAll('div')].find((el) => el.textContent.startsWith('▶  Rat'));
        rat.click();

        // The player's own ability row and the one used against the rat
        expect(dpsPanel.panel.textContent.match(/Auto attack/g).length).toBeGreaterThan(1);
        collapseDpsRows();
    });

    test('a width remembered from before the table is widened to fit it', () => {
        // The panel was 440 wide when it was a stack of cards; a table at that
        // width is a column of ellipses, and nothing else would widen it again
        dpsPanel.hide();
        geometry.width = 320;
        dpsPanel.show();

        expect(parseFloat(dpsPanel.panel.style.width)).toBeGreaterThanOrEqual(460);
        geometry.width = null;
    });

    test('a name too long for its column is still readable', () => {
        // The first column is the one that truncates first and the only cell
        // you cannot infer from the others
        dpsPanel.show();
        const cell = [...dpsPanel.panel.querySelectorAll('span')].find((el) => el.textContent.includes('You'));

        expect(cell.title).toContain('You');
    });

    test('and a Reset, as DPs has', () => {
        state.reset = false;
        dpsPanel.show();
        [...dpsPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Reset').click();

        expect(state.reset).toBe(true);
    });

    test('with nothing attributed it says why rather than showing zeroes', () => {
        state.breakdown = { seconds: 0, logging: 0, players: [], enemies: [] };
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).toContain('needs a cast to start');
    });

    test('IHurt leads with deaths per player and for the party', () => {
        // A party figure says the group is dying and not who, and "who" is the
        // whole question when one member is under-geared for the zone
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Session Deaths:');
        expect(text).toContain('Session Deaths/hr:');
        expect(text).toContain('Ally');
        expect(text).toContain('You');
        // Two plus four across an hour
        expect(text).toContain('6');
    });

    test('damage taken and healed are shown side by side, never netted', () => {
        // A net figure of −200 describes both a comfortable zone and one you
        // barely survive; the pair is what tells them apart
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Total dmg');
        expect(text).toContain('Total regen');
        expect(text).toContain('Damage/s');
        expect(text).toContain('Regen/s');
    });

    test('deaths come from the server even when the tracker has never seen the player', () => {
        // Two sources for one number is two numbers that eventually disagree
        state.taken = { seconds: 0, encounters: 0, players: [], enemies: [], waves: [] };
        deathsPanel.show();

        expect(deathsPanel.panel.textContent).toContain('Ally');
        expect(deathsPanel.panel.textContent).not.toContain(FAILED);
    });

    test('it breaks the damage down by what dealt it, with hit ranges', () => {
        // An average of forty with a maximum of two hundred is a zone that kills
        // you, and the average alone says it is comfortable
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Enemy Damage to Party:');
        expect(text).toContain('Veyes');
        expect(text).toContain('[66-88]');
    });

    test('and by wave, so a composition can be recognised again', () => {
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Damage Profiles');
        expect(text).toContain('Eye x2 + Veyes');
        expect(text).toContain('Avg/Encounter');
    });

    /**
     * The "Enemy Damage to Party" heading, found by the arrow it is wearing.
     * @param {string} arrow - `▼` for open, `▶` for closed
     * @returns {HTMLElement}
     */
    const hurtSectionHeader = (arrow) =>
        [...deathsPanel.panel.querySelectorAll('div')].find((element) =>
            element.textContent.startsWith(`${arrow}Enemy Damage to Party:`)
        );

    test('the sections start open, since collapsed there is nothing to read', () => {
        deathsPanel.show();
        expect(deathsPanel.panel.textContent).toContain('▼');
    });

    test('a section closes and stays closed through a repaint', () => {
        deathsPanel.show();
        hurtSectionHeader('▼').click();

        expect(deathsPanel.panel.textContent).not.toContain('[66-88]');
        deathsPanel.refresh();
        expect(deathsPanel.panel.textContent).not.toContain('[66-88]');

        // Open again: which sections are open is remembered for the panel's
        // life, so a test that closes one closes it for every test after it too
        hurtSectionHeader('▶').click();
        expect(deathsPanel.panel.textContent).toContain('[66-88]');
    });

    test('an unattributed hit is named rather than dropped', () => {
        // Dropping it would make the enemy totals disagree with the party total
        deathsPanel.show();
        expect(deathsPanel.panel.textContent).toContain('Unknown Enemy');
    });

    test('it counts kills against what the zone owed', () => {
        // Seven Rats is a lot or a little depending entirely on how often the
        // zone spawns them, and nobody carries that number around
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Encounters & Kills:');
        expect(text).toContain('Kills: 25');
        expect(text).toContain('Actual: 20');
        expect(text).toContain('Expected:');
        expect(text).toMatch(/[+-]\d+\.\d%/);
    });

    test('a monster the zone spawns but which has not died is still listed', () => {
        // A rare spawn you have not seen once is what somebody checking this is
        // looking for, and an absent row reads as "not in this zone"
        state.breakdown.enemies = [
            { name: 'Wolf', damage: 1, hits: 1, crits: 0, misses: 0, kills: 3, maxHP: 100, dps: 1 },
        ];
        deathsPanel.show();

        expect(deathsPanel.panel.textContent).toContain('Rat');
    });

    test('off a modelled zone it shows the counts and no comparison', () => {
        // Rather than comparing against zero, which would call every kill
        // infinitely lucky
        state.actionDetail = null;
        deathsPanel.show();
        const text = deathsPanel.panel.textContent;

        expect(text).toContain('Actual: 20');
        expect(text).not.toContain('Expected:');
    });

    test('and it says why an attacker can be unknown', () => {
        deathsPanel.show();
        expect(deathsPanel.panel.textContent).toContain('auto-attack spends none');
    });

    test('with nothing having hit the party it says so rather than showing nothing', () => {
        state.taken = { seconds: 0, encounters: 0, players: [], enemies: [], waves: [] };
        deathsPanel.show();

        expect(deathsPanel.panel.textContent).toContain('Nothing has hit the party yet');
    });

    /**
     * The profit panel's case-cycling button, labelled with the first word of
     * whichever of the four cases is in force.
     * @returns {HTMLElement}
     */
    const modeButton = () =>
        [...profitPanel.panel.querySelectorAll('button')].find((b) =>
            ['Lazy', 'Mid', 'Patient', 'Ask'].includes(b.textContent.split(' ')[0])
        );

    /**
     * Click the case around until it is back on `label`.
     *
     * The panel remembers the case for the rest of its life, which is right for
     * a panel and wrong for a test: left where it landed it becomes the case the
     * next test starts from, and the panel opens on whichever ran first.
     *
     * @param {string} label - The button label to stop on
     * @returns {void}
     */
    const restoreProfitMode = (label) => {
        for (let laps = 0; laps < 4 && modeButton().textContent !== label; laps++) modeButton().click();
    };

    test('Profit names the three cases HWhat names', () => {
        profitPanel.show();
        const text = profitPanel.panel.textContent;

        expect(text).toContain('Lazy Profit');
        expect(text).toContain('Mid Profit');
        expect(text).toContain('Revenue (Bid) - Cost (Ask)');
    });

    test('and costs the weekly tax in cowbell bags', () => {
        profitPanel.show();
        const text = profitPanel.panel.textContent;

        expect(text).toContain('Pay the MooPass');
        expect(text).toContain('25 bags');
    });

    test('each case shows its working, not just its conclusion', () => {
        // "55.6M/day" is a conclusion. The sum beneath it is the same
        // conclusion with the revenue and the cost visible, which is what says
        // whether a bad number is a revenue problem or a cost problem.
        profitPanel.show();
        const text = profitPanel.panel.textContent;

        expect(text).toContain('coin/day');
        expect(text).toMatch(/-?[\d.]+[KMB]? - -?[\d.]+[KMB]? = -?[\d.]+[KMB]?/);
    });

    test('Costs Off drops the cost side rather than zeroing it', () => {
        profitPanel.show();
        const button = [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Costs On');
        expect(button).toBeTruthy();

        button.click();
        const text = profitPanel.panel.textContent;
        expect(text).toContain('Costs Off');
        expect(text).not.toContain('Cost (Ask)');

        // Put it back, since the panel remembers between openings
        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Costs Off').click();
    });

    test('the mode button cycles the headline through every case and back', () => {
        profitPanel.show();

        // Whichever case the panel happens to be showing, one click moves it on
        // and a full lap brings it back — which is the whole contract, and the
        // only reading of it that does not assume a starting case
        const started = modeButton().textContent;
        modeButton().click();
        expect(modeButton().textContent).not.toBe(started);

        restoreProfitMode(started);
        expect(modeButton().textContent).toBe(started);
    });

    test('the fourth corner of the book is there too', () => {
        // Bid-Ask, Bid-Bid and Ask-Bid have names; Ask - Ask is the one that
        // does not, and leaving it out leaves the set incomplete
        profitPanel.show();
        const text = profitPanel.panel.textContent;

        expect(text).toContain('Ask - Ask');
        expect(text).toContain('Revenue (Ask) - Cost (Ask)');
        // Each named case says which corner it is, so the set reads as a set
        expect(text).toContain('(Bid - Bid)');
    });

    test('a custom bag price prices the weekly tax, and 0 is free', () => {
        try {
            state.customBag = 1_000_000;
            profitPanel.show();
            expect(profitPanel.panel.textContent).toContain('25.0M  (25 of 25 bags)');

            state.customBag = 0;
            profitPanel.hide();
            profitPanel.show();
            expect(profitPanel.panel.textContent).toContain('0  (25 of 25 bags)');
            expect(profitPanel.panel.textContent).not.toContain('No market price for a Bag');
        } finally {
            delete state.customBag;
        }
    });

    test('the tax counts what is already in the bag', () => {
        // 25 bags a week is the price of a MooPass, not the price of *your*
        // MooPass — cowbells accumulate, and charging for all 25 overstates it
        state.inventory = [
            { itemHrid: '/items/cowbell', count: 50 },
            { itemHrid: '/items/bag_of_10_cowbells', count: 5 },
        ];
        profitPanel.show();

        // 50 loose plus 5 bags is 100 cowbells, so 15 bags are still owed
        expect(profitPanel.panel.textContent).toContain('15 of 25 bags');
    });

    test('Moopass On subtracts it from every case', () => {
        profitPanel.show();
        const before = profitPanel.panel.textContent;
        expect(before).toContain('Moopass Off');

        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Moopass Off').click();
        const after = profitPanel.panel.textContent;

        expect(after).toContain('Moopass On');
        expect(after).toContain('Paying the MooPass');
        // Three terms in the sum now, not two
        expect(after).toMatch(/-?[\d.]+[KMB]? - -?[\d.]+[KMB]? - -?[\d.]+[KMB]? = -?[\d.]+[KMB]?/);

        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Moopass On').click();
    });

    test('the Tax button flips whether income is netted of the market sale tax', () => {
        const wasNetted = salesTaxNetted();
        try {
            setSalesTaxNetted(true);
            profitPanel.show();
            expect(profitPanel.panel.textContent).toContain('Tax On');

            [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Tax On').click();
            expect(salesTaxNetted()).toBe(false);
            expect(profitPanel.panel.textContent).toContain('Tax Off');

            [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Tax Off').click();
            expect(salesTaxNetted()).toBe(true);
        } finally {
            setSalesTaxNetted(wasNetted);
        }
    });

    test('the tile is told which reading the panel is showing', () => {
        // The tile used to be hard-wired to bid revenue less every cost, which
        // is one of four readings and not necessarily the one on screen
        profitPanel.show();
        const lazy = combatProfitView(state.stats);
        expect(lazy).toBeTruthy();

        const started = modeButton().textContent;
        modeButton().click();

        expect(combatProfitView(state.stats).title).not.toBe(lazy.title);

        // The chosen case is remembered between openings, so it has to go back
        restoreProfitMode(started);
    });

    test('nothing to read from is nothing rather than a row of zeroes', () => {
        expect(combatProfitView(null)).toBeNull();
    });

    test('the tile carries the tax only when the panel is counting it', () => {
        profitPanel.show();
        expect(combatProfitView(state.stats).tax).toBe(0);

        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Moopass Off').click();
        expect(combatProfitView(state.stats).tax).toBeGreaterThan(0);

        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === 'Moopass On').click();
    });

    test('Profit lists every character, not only you', () => {
        // Loot is rolled per character against their own drop gear, so a party
        // does not split a zone evenly — and the panel only ever asked the
        // calculator about the current player
        profitPanel.show();
        const text = profitPanel.panel.textContent;

        expect(text).toContain('Per player');
        expect(text).toContain('Ally');
        expect(text).toContain('You');
    });

    test('and puts you first, whatever order the party arrived in', () => {
        // The collector lists Ally first; the panel is read by one person
        profitPanel.show();
        const rows = [...profitPanel.panel.querySelectorAll('div')].filter((element) =>
            element.textContent.startsWith('You')
        );
        const allies = [...profitPanel.panel.querySelectorAll('div')].filter((element) =>
            element.textContent.startsWith('Ally')
        );

        expect(rows.length).toBeGreaterThan(0);
        expect(allies.length).toBeGreaterThan(0);
        expect(
            rows[rows.length - 1].compareDocumentPosition(allies[0]) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
    });

    test('solo there is nobody to compare against, so the section is not drawn', () => {
        state.stats.players = [state.stats.players[1]];
        profitPanel.show();

        expect(profitPanel.panel.textContent).not.toContain('Per player');
    });

    test('a dungeon says its chests are counted at expected value', () => {
        // Which is the thing that makes a dungeon read as a loss until it pays:
        // the key is charged when the chest drops, and the chest is worth what
        // opening it is worth rather than what it sells for
        state.openable['/items/chimerical_chest'] = true;
        state.stats.players[1].loot = { a: { itemHrid: '/items/chimerical_chest', count: 3 } };
        profitPanel.show();

        expect(profitPanel.panel.textContent).toContain('expected value');
    });

    test('Profit shows what patience is worth', () => {
        profitPanel.show();
        expect(profitPanel.panel.textContent).toContain('Patient over lazy');
    });
});

/** Let the snapshot load land — one microtask queue flush is all it needs */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the sim forecast beside the measured revenue', () => {
    test('marks a figure from a run that could not price everything', async () => {
        state.snapshot.zones[0].unpricedDrops = ['/items/odd_thing'];
        state.snapshot.zones[0].unpricedCosts = [];
        profitPanel.show();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).toContain('\u2265 24.0M/day');
    });

    test('quotes the snapshot row for this zone at this tier, dated and marked simulated', async () => {
        profitPanel.show();
        await flush();
        profitPanel.refresh();

        const text = profitPanel.panel.textContent;
        expect(text).toContain('sim said here');
        // 1M/hr × 24, and never presented as a measurement
        expect(text).toContain('24.0M/day');
        expect(text).toContain('simulated');

        // The tooltip lives on the line itself, now wrapped in its own card at
        // the foot of the panel — find the element that carries the title
        const row = [...profitPanel.panel.querySelectorAll('div')].find(
            (el) => el.textContent.startsWith('sim said here') && el.title
        );
        expect(row.title).toContain('knows nothing about this run');
        expect(row.title).toContain('Rats');
    });

    test('a tier mismatch draws nothing rather than a neighbouring figure', async () => {
        // Tier 1 of a zone is a different fight from the tier 0 being run
        state.snapshot.zones[0].difficultyTier = 1;
        profitPanel.show();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).not.toContain('sim said here');
    });

    test('a zone the sim never ran draws nothing', async () => {
        state.actions = [{ actionHrid: '/actions/combat/elsewhere' }];
        profitPanel.show();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).not.toContain('sim said here');
    });

    test('a character switch drops the snapshot rather than quoting it at the next character', async () => {
        profitPanel.show();
        await flush();
        profitPanel.refresh();
        expect(profitPanel.panel.textContent).toContain('24.0M/day');

        // The snapshot is stored per character, and this one has never run the
        // sim: the line has to go, not carry the last character's figure over
        state.characterId = 'char2';
        state.snapshot = { savedAt: 0, zones: [] };

        profitPanel.refresh();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).not.toContain('sim said here');
        expect(profitPanel.panel.textContent).not.toContain('24.0M/day');
    });
});

describe('a live-safe sync pull replacing the stored snapshot', () => {
    test('the solo-zone cache is dropped and re-read, not kept until the character changes', async () => {
        const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
        const { characterKey } = await import('../../utils/character-key.js');
        profitPanel.show();
        await flush();
        profitPanel.refresh();
        expect(profitPanel.panel.textContent).toContain('24.0M/day');

        // The pull replaced the stored run with one that has no zone to quote
        state.snapshot = { savedAt: 1, zones: [] };
        announceSyncPullApplied({ combatExport: [characterKey('allZonesSnapshot')] });
        await flush();
        profitPanel.refresh();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).not.toContain('24.0M/day');
    });
});

describe('the combat sim storing a new all-zones run', () => {
    test('the solo-zone cache is dropped and re-read by the save announcement', async () => {
        profitPanel.show();
        await flush();
        profitPanel.refresh();
        expect(profitPanel.panel.textContent).toContain('24.0M/day');

        // A finished sweep stored a run with no zone to quote, and said so
        state.snapshot = { savedAt: 1, zones: [] };
        for (const handler of state.listeners.all_zones_snapshot_saved || []) handler();
        await flush();
        profitPanel.refresh();
        await flush();
        profitPanel.refresh();

        expect(profitPanel.panel.textContent).not.toContain('24.0M/day');
    });
});

describe('the live party lint on the Damage panel', () => {
    /** A `new_battle` player with the whole equipped kit, as the payload has it */
    const battlePlayer = (id, name, abilityHrids) => ({
        character: { id, name },
        combatAbilities: abilityHrids.map((hrid) => ({ abilityHrid: hrid, level: 40 })),
    });

    beforeEach(() => {
        state.abilityDetailMap = {
            '/abilities/fierce_aura': {
                name: 'Fierce Aura',
                isSpecialAbility: true,
                abilityEffects: [
                    {
                        targetType: 'allAllies',
                        effectType: '/ability_effect_types/buff',
                        buffs: [{ uniqueHrid: '/buff_uniques/fierce_aura' }],
                    },
                ],
            },
            '/abilities/sweep': { name: 'Sweep', isSpecialAbility: false, abilityEffects: [] },
        };
        state.itemDetailMap = {
            '/items/foragers_top': {
                name: "Forager's Top",
                equipmentDetail: {
                    type: '/equipment_types/body',
                    combatStats: {},
                    noncombatStats: { foragingExperience: 0.1 },
                },
            },
        };
        state.battle = {
            players: [
                battlePlayer('char1', 'You', ['/abilities/fierce_aura']),
                battlePlayer('char2', 'Ally', ['/abilities/fierce_aura']),
            ],
        };
    });

    test('a duplicated aura across the live party is called out in amber', () => {
        dpsPanel.show();

        const text = dpsPanel.panel.textContent;
        expect(text).toContain('Fierce Aura is equipped by You and Ally — auras do not stack');
    });

    test('your own skilling gear is flagged, and the block says gear is checked for you only', () => {
        state.equipment = new Map([['/item_locations/body', { itemHrid: '/items/foragers_top', enhancementLevel: 2 }]]);
        dpsPanel.show();

        const text = dpsPanel.panel.textContent;
        expect(text).toContain("You has skilling gear equipped: Forager's Top");
        expect(text).toContain('checked for you only');
    });

    test('solo draws nothing, whatever is equipped', () => {
        state.battle = { players: [battlePlayer('char1', 'You', ['/abilities/fierce_aura'])] };
        state.equipment = new Map([['/item_locations/body', { itemHrid: '/items/foragers_top' }]]);
        dpsPanel.show();

        expect(dpsPanel.panel.textContent).not.toContain('⚠');
    });

    test('a clean party draws no block at all', () => {
        state.battle = {
            players: [
                battlePlayer('char1', 'You', ['/abilities/fierce_aura']),
                battlePlayer('char2', 'Ally', ['/abilities/sweep']),
            ],
        };
        dpsPanel.show();

        expect(dpsPanel.panel.textContent).not.toContain('⚠');
    });

    test('the setting turns it off', () => {
        state.settings.partyLint_live = false;
        dpsPanel.show();

        expect(dpsPanel.panel.textContent).not.toContain('auras do not stack');
    });
});

describe('the Record button in the DPs header', () => {
    /** The shared recorder, as the panel finds it */
    function install(recording = false) {
        const fake = {
            recording,
            downloads: 0,
            isRecording: () => fake.recording,
            recordingStatus: () => ({ ticks: 240, seconds: 600, full: false, fights: 37, target: null }),
            normalizeTarget: () => null,
            startRecording: vi.fn(() => {
                fake.recording = true;
            }),
            stopRecording: vi.fn(() => {
                fake.recording = false;
            }),
            // What the real one now writes: every segment of the session, not
            // whatever the last rotation happened to leave in the buffer
            downloadRecording: vi.fn(() => {
                fake.downloads += 1;
                return true;
            }),
            setRecordTarget: vi.fn(),
        };
        globalThis.window.Toolasha = { Combat: { combatRecorder: fake } };
        return fake;
    }

    /** The header button carrying this label */
    const labelled = (text) =>
        [...dpsPanel.panel.querySelectorAll('button')].find((button) => button.textContent.startsWith(text));

    afterEach(() => {
        delete globalThis.window.Toolasha;
    });

    test('stopping from here writes the recording out', () => {
        const recorder = install(true);
        dpsPanel.show();

        labelled('Recording').click();

        expect(recorder.stopRecording).toHaveBeenCalledTimes(1);
        // The whole session. Rotation used to leave this handing over the last
        // segment only, on a recording that had banked a dozen.
        expect(recorder.downloadRecording).toHaveBeenCalledTimes(1);
    });

    test('a simulation running elsewhere does not change what the button says', async () => {
        const recorder = install(true);
        dpsPanel.show();
        expect(labelled('Recording 37 fights…')).toBeTruthy();

        for (let i = 0; i < 5; i += 1) {
            dpsPanel.refresh();
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(labelled('Recording 37 fights…')).toBeTruthy();
        expect(labelled('Record (')).toBeFalsy();
        expect(recorder.stopRecording).not.toHaveBeenCalled();
        // And nothing wrote to the recorder on the way past: a target restored
        // from disk underneath a running recording is how one stops itself
        expect(recorder.setRecordTarget).not.toHaveBeenCalled();
    });
});

describe('kills on the DPs table', () => {
    test('a Kills column carries each player’s owned kills, and each enemy row its share of them', () => {
        state.breakdown.players[0].kills = 7;
        state.breakdown.players[0].enemies[0].kills = 5;
        dpsPanel.show();
        collapseDpsRows();

        expect(dpsPanel.panel.textContent).toContain('Kills');
        const row = dpsPlayerRow();
        expect(row.lastElementChild.textContent).toBe('7');

        row.click();
        const enemyRow = [...dpsPanel.panel.querySelectorAll('div')].find(
            (el) => el.style.display === 'grid' && el.firstElementChild?.textContent.includes('Rat')
        );
        expect(enemyRow.lastElementChild.textContent).toBe('5');
        expect(dpsPanel.panel.textContent).not.toContain(FAILED);
    });

    test('a breakdown from before kills existed draws a zero, not a crash', () => {
        dpsPanel.show();
        expect(dpsPlayerRow().lastElementChild.textContent).toBe('0');
    });
});

describe('a counter-attack two players share', () => {
    test('is shown in whole swings, and not as a hit for each of them', () => {
        const [player] = state.breakdown.players;
        const [ability] = player.abilities;
        Object.assign(player, { hits: 0.5, crits: 0, misses: 0 });
        player.abilities = [{ ...ability, hits: 0.5, crits: 0, misses: 0 }];
        Object.assign(player.enemies[0], { hits: 0.5, crits: 0, misses: 0, abilities: player.abilities });
        dpsPanel.show();
        collapseDpsRows();
        const cells = (row) => [...row.children].map((cell) => cell.textContent);
        const rowOf = (label) =>
            [...dpsPanel.panel.querySelectorAll('div')].find(
                (el) => el.style.display === 'grid' && el.firstElementChild?.textContent.includes(label)
            );
        expect(cells(dpsPlayerRow()).slice(3, 5)).toEqual(['0', '0 (100.0%)']);
        dpsPlayerRow().click();
        expect(cells(rowOf('•')).slice(3, 5)).toEqual(['0', '0 (100.0%)']);
        expect(cells(rowOf('Rat')).slice(3, 5)).toEqual(['0', '0 (100.0%)']);
    });
});

describe('the DPs header’s team total', () => {
    test('reads everything the monsters lost and names what the rows do not carry', () => {
        state.breakdown.team = { damage: 1_000_000, unattributed: 60_000, filtered: 40_000, dps: 3333.3 };
        dpsPanel.show();
        const text = dpsPanel.panel.textContent;

        expect(text).toContain('DPS 3333.3');
        expect(text).toContain('Unattributed:');
        expect(text).toContain('Filtered:');
        expect(text).not.toContain(FAILED);
    });

    test('says nothing extra when every point is on a row', () => {
        state.breakdown.team = { damage: 900_000, unattributed: 0, filtered: 0 };
        dpsPanel.show();
        expect(dpsPanel.panel.textContent).not.toContain('Unattributed:');
        expect(dpsPanel.panel.textContent).toContain('DPS 3000.0');
    });
});

describe('the folded header status line', () => {
    afterEach(() => {
        deathsPanel.hide?.({ remember: false });
    });

    test('IHurt sums the server death counts; the other panels hand over no line', () => {
        state.stats = {
            players: [
                { name: 'Ally', deathCount: 2 },
                { name: 'You', deathCount: 4 },
            ],
        };
        expect(deathsPanel.summary()).toBe('6 deaths \u00b7 2 players');
        state.stats = { players: [{ name: 'You', deathCount: 1 }] };
        expect(deathsPanel.summary()).toBe('1 death \u00b7 1 player');
        state.stats = null;
        expect(deathsPanel.summary()).toBe('No combat data yet');
        expect(dpsPanel.summary).toBeNull();
        expect(profitPanel.summary).toBeNull();
    });

    test('a folded IHurt panel shows the line in its header and nothing once unfolded', () => {
        state.stats = { players: [{ name: 'You', deathCount: 3 }] };
        deathsPanel.show({ remember: false });
        const line = deathsPanel.panel.querySelector('.toolasha-minimize-summary');
        expect(line.style.display).toBe('none');
        deathsPanel.minimizeCtl.setCollapsed(true);
        expect(line.textContent).toBe('3 deaths \u00b7 1 player');
        deathsPanel.minimizeCtl.setCollapsed(false);
        expect(line.style.display).toBe('none');
    });
});

describe('a profit that leaves something unpriced out says so', () => {
    const text = () => profitPanel.panel.textContent;
    const click = (label) =>
        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === label).click();
    const boxOf = (title) =>
        [...profitPanel.panel.querySelectorAll('div')].find((el) => el.firstChild?.textContent.startsWith(title));

    beforeEach(() => vi.spyOn(marketAPI, 'isLoaded').mockReturnValue(true));
    afterEach(() => vi.restoreAllMocks());

    test('a drop with no quote marks every figure, and the mark clears when the price appears', () => {
        const quote = vi.spyOn(marketAPI, 'getPrice').mockReturnValue(null);
        state.stats.players[1].loot.b = { itemHrid: '/items/odd_thing', count: 3 };
        profitPanel.show();

        expect(text()).toContain('1 drop type not fully priced');
        expect(boxOf('Lazy Profit').textContent).toContain('coin/day *');
        expect(combatProfitView(calculatePlayerStats(state.stats.players[1], 3600)).gap).toContain('1 drop type');

        quote.mockReturnValue({ ask: 100, bid: 90 });
        profitPanel.refresh();
        expect(text()).not.toContain('not fully priced');
        expect(text()).not.toContain(' *');
    });

    test('before the market is downloaded it says so instead of counting unpriced items', () => {
        marketAPI.isLoaded.mockReturnValue(false);
        vi.spyOn(marketAPI, 'getPrice').mockReturnValue(null);
        state.stats.players[1].loot.b = { itemHrid: '/items/odd_thing', count: 3 };
        profitPanel.show();

        expect(text()).toContain('Market prices are not loaded yet');
        expect(text()).not.toContain('not fully priced');
    });

    test('only the cases reading the empty side are marked', () => {
        vi.spyOn(marketAPI, 'getPrice').mockReturnValue({ ask: 100, bid: -1 });
        state.stats.players[1].loot.b = { itemHrid: '/items/odd_thing', count: 3 };
        profitPanel.show();

        expect(boxOf('Lazy Profit').textContent).toContain('coin/day *');
        expect(boxOf('Patient Profit').textContent).not.toContain('*');
    });

    test('unpriced food and keys are named, and Costs Off drops their mark', () => {
        vi.spyOn(marketAPI, 'getPrice').mockReturnValue(null);
        state.stats.players[1].consumables = [{ itemHrid: '/items/odd_food', consumed: 2, consumedPerDay: 48 }];
        state.stats.players[1].loot.c = { itemHrid: '/items/chimerical_chest', count: 1 };
        state.openable['/items/chimerical_chest'] = true;
        profitPanel.show();

        expect(text()).toContain('1 consumable with no market price');
        expect(text()).toContain('2 key types with no price');

        click('Costs On');
        expect(boxOf('Lazy Profit').textContent).not.toContain('consumable with no market price');
        // The Consumables/day line still shows the costs, so it keeps its mark
        const daily = [...profitPanel.panel.querySelectorAll('span')].find(
            (el) => el.textContent === 'Consumables/day'
        );
        expect(daily.nextSibling.textContent).toMatch(/ \*$/);
        click('Costs Off');
    });
});

describe('the bid cost cases', () => {
    const books = {
        '/items/donut': { ask: 1000, bid: 600 },
        // Nobody bids: the ask stands in
        '/items/gummy': { ask: 500, bid: null },
        '/items/chimerical_entry_key': { ask: 300_000, bid: 200_000 },
        '/items/chimerical_chest_key': { ask: 900_000, bid: null },
    };
    const player = {
        name: 'You',
        isCurrentPlayer: true,
        deathCount: 0,
        loot: {
            a: { itemHrid: '/items/coin', count: 9_000_000 },
            b: { itemHrid: '/items/chimerical_chest', count: 3 },
        },
        consumables: [
            { itemHrid: '/items/donut', consumed: 100, consumedPerDay: 100 },
            { itemHrid: '/items/gummy', consumed: 100, consumedPerDay: 100 },
        ],
    };
    // A day exactly, so a per-day figure is the run's own
    const stats = () => calculatePlayerStats(player, 86400);
    const press = (label) =>
        [...profitPanel.panel.querySelectorAll('button')].find((b) => b.textContent === label).click();

    test('Mid and Patient buy food, drink and keys at the bid; Lazy and Ask - Ask at the ask', () => {
        const spy = vi.spyOn(marketAPI, 'getPrice').mockImplementation((hrid) => books[hrid] || null);
        const loaded = vi.spyOn(marketAPI, 'isLoaded').mockReturnValue(true);
        state.openable = { '/items/chimerical_chest': true };
        const own = stats();
        state.stats = { durationSeconds: 86400, totalEncounters: 1, players: [player] };
        const atAsk = 100 * 1000 + 100 * 500 + 3 * 300_000 + 3 * 900_000;
        const atBid = 100 * 600 + 100 * 500 + 3 * 200_000 + 3 * 900_000;

        profitPanel.show();
        const view = () => combatProfitView(own);
        expect(view().title).toBe('Mid Profit');
        expect(view().cost).toBe(atBid);
        expect(view().costGap).toContain('No bid, costed at the ask: 1 consumable, 1 key type.');
        press('Mid');
        expect(view().cost).toBe(atBid);
        press('Patient');
        expect(view().cost).toBe(atAsk);
        expect(view().costGap).not.toContain('No bid');
        press('Ask');
        expect(view().cost).toBe(atAsk);
        press('Lazy');
        expect(view().title).toBe('Mid Profit');
        // The calculator's own figures, which the popup and chat line read, are still at the ask
        expect(own.dailyConsumableCosts).toBe(150_000);
        expect(own.dailyKeyCosts).toBe(3_600_000);
        spy.mockRestore();
        loaded.mockRestore();
    });

    test('an ask-cost case says when the key setting priced its keys at bid', () => {
        const spy = vi.spyOn(marketAPI, 'getPrice').mockImplementation((hrid) => books[hrid] || null);
        state.openable = { '/items/chimerical_chest': true };
        state.stats = { durationSeconds: 86400, totalEncounters: 1, players: [player] };
        profitPanel.show();
        expect(profitPanel.panel.textContent).toContain('Revenue (Ask) - Cost (Ask)');
        profitPanel.hide();

        state.settings.profitCalc_keyPricingMode = 'bid';
        profitPanel.show();
        const text = profitPanel.panel.textContent;
        expect(text).toContain('Revenue (Bid) - Cost (Ask, keys at bid)');
        expect(text).toContain('Revenue (Ask) - Cost (Ask, keys at bid)');
        expect(text).toContain('Revenue (Bid) - Cost (Bid)');
        profitPanel.hide();

        // Nobody bids for either key: both were charged the ask, so nothing is "at bid"
        spy.mockImplementation((hrid) => (books[hrid] ? { ...books[hrid], bid: null } : null));
        profitPanel.show();
        expect(profitPanel.panel.textContent).toContain('Revenue (Ask) - Cost (Ask)');
        expect(profitPanel.panel.textContent).not.toContain('keys at bid');
        spy.mockRestore();
    });
});

describe('whether a panel is open', () => {
    test.each([
        ['IHurt', deathsPanel],
        ['Combat Profit', profitPanel],
    ])('%s follows what is on the page: closed, shown, closed by its button, torn off', (_name, panel) => {
        expect(panel.isOpen()).toBe(false);
        panel.show();
        expect(panel.isOpen()).toBe(true);
        [...panel.panel.querySelectorAll('button')].find((b) => b.textContent === '✕').click();
        expect(panel.isOpen()).toBe(false);
        panel.show();
        panel.panel.remove();
        expect(panel.isOpen()).toBe(false);
    });

    test.each([
        ['IHurt', deathsPanel, 'deathsPanel'],
        ['Combat Profit', profitPanel, 'profitPanel'],
    ])('%s leaves the open flag alone with remember false, and writes it without', (_name, panel, key) => {
        openFlag.mockClear();
        panel.show({ remember: false });
        expect(panel.panel.getAttribute('data-toolasha-surface')).toBe('panel');
        panel.hide({ remember: false });
        expect(openFlag).not.toHaveBeenCalled();
        panel.show();
        panel.hide();
        expect(openFlag.mock.calls).toEqual([
            [key, true],
            [key, false],
        ]);
    });
});
