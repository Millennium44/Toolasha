/** @vitest-environment happy-dom */
/**
 * Try a belt in the Combat Sim's Talisman lines section: a build with no belt is ranked on one it does not wear, against
 * wearing none. The fake sim reads the talismans through the engine's own math, with the real belts' slots and power.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { CURRENT_BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } from '../../__fixtures__/talisman-bonuses.js';
import { FULL_MODIFIER_DETAILS } from '../../__fixtures__/talisman-full-modifiers.js';
import { TALISMAN_INFO, ORB_ITEMS } from '../../__fixtures__/talisman-reroll.js';

const mocks = vi.hoisted(() => ({
    test: true,
    characterId: 'c1',
    roster: null,
    prices: {},
    inventory: [],
    equipment: null,
    level: 1700,
    mode: 'standard',
    owned: [],
    kept: [],
    sims: [],
    /** Called at the start of every sim */
    onSim: null,
    cancelled: 0,
    throwCancel: false,
}));

const crit = (grade) => ({ hrid: '/talisman_modifiers/critical_damage', grade });
const DRAGON = '/items/dragon_belt';
const ORION = '/items/orions_belt';
const STAR = '/items/orions_belt_refined';

function gameData() {
    return {
        talismansEnabled: mocks.test,
        talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
        itemDetailMap: { ...CURRENT_BELT_ITEMS, ...ORB_ITEMS },
        enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
        talismanInfo: TALISMAN_INFO,
        actionDetailMap: {
            '/actions/combat/golem_cave': {
                hrid: '/actions/combat/golem_cave',
                type: '/action_types/combat',
                name: 'Golem Cave',
                combatZoneInfo: { isDungeon: false },
            },
        },
    };
}

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => mocks.test,
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => fallback,
        setSettingValue: () => {},
        getSetting: () => undefined,
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid, options) => {
        const price = mocks.prices[`${hrid}@${options.enhancementLevel}@${options.side}`];
        return price ? { price, source: 'book', estimated: false } : { price: null, source: null, estimated: false };
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData(),
        getCurrentCharacterId: () => mocks.characterId,
        getSkills: () => [{ skillHrid: '/skills/total_level', level: mocks.level }],
        getInventory: () => mocks.inventory,
        getEquipment: () => mocks.equipment,
        getCurrentCharacterGameMode: () => mocks.mode,
        getCharacterTalismans: () => mocks.owned,
        getSlottedTalismans: () => [],
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    buildAllPlayerDTOs: async () => ({ players: structuredClone(mocks.roster), selfHrid: '/players/1' }),
    buildGameDataPayload: () => gameData(),
    getCommunityBuffs: () => ({}),
    seedSimPriceCache: (cache) => cache,
}));
vi.mock('./combat-sim-runner.js', () => ({
    runSimulation: async (params) => {
        const dto = params.playerDTOs[0];
        await mocks.onSim?.(dto);
        if (mocks.throwCancel) throw new Error('Cancelled');
        const { computeTalismanCombat } = await import('./engine/talisman-combat.js');
        const { TALISMAN_MODELED_STATS } = await import('./engine/player.js');
        const out = computeTalismanCombat({
            talismans: dto.talismans,
            belt: dto.equipment['/equipment_types/belt'],
            gameData: gameData(),
            modeledStats: TALISMAN_MODELED_STATS,
        });
        mocks.sims.push(structuredClone(params.playerDTOs));
        return {
            dps: 1000 * (1 + Object.values(out.stats).reduce((a, b) => a + b, 0)),
            deaths: { '/players/1': 1 },
            encounters: 500,
        };
    },
    cancelActiveSimulations: () => {
        mocks.cancelled++;
    },
}));
vi.mock('./upgrade-advisor.js', () => ({
    analysisConcurrency: () => 1,
    computeMetrics: (r) => ({
        dps: r.dps,
        xpPerHour: 0,
        profitPerHour: 0,
        encountersPerHour: 5,
        deathsPerHour: r.deaths['/players/1'],
    }),
    computeDeltas: (b, u) => ({ dps: ((u.dps - b.dps) / b.dps) * 100, xp: 0, profit: 0, encounters: 0, deaths: 0 }),
    rateDeltaNoisePct: () => ({ dps: 0.001, xp: 0.001, profit: 0.001, encounters: 0.001, deaths: 0.001 }),
    resimCloseCallRows: async () => ({ ran: false, rounds: 0, rows: 0 }),
    significantDeltas: (d, n) => Object.fromEntries(Object.keys(d).map((k) => [k, Math.abs(d[k]) > 1.96 * n[k]])),
    saleTaxRateOf: () => null,
}));
vi.mock('../../utils/talisman-ranking-record.js', async (importOriginal) => ({
    ...(await importOriginal()),
    saveRankingRecord: async (record) => {
        mocks.kept.push(record);
        return true;
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
}));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: 1 }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    gatheringProfit: () => null,
    productionProfit: () => null,
    marketUndercutAlerts: () => null,
    guildMemberSkills: () => null,
}));

const { TalismanLineRankingSection } = await import('./talisman-line-ranking-ui.js');

const { generateTalismanCandidates } = await import('./talisman-upgrade-candidates.js');
const { describeRecord } = await import('../../utils/talisman-ranking-record.js');

const BELT = '/equipment_types/belt';
let host;
let section;
let container;
let dto;
let seats;

const q = (role) => container.querySelector(`[data-role="${role}"]`);
const results = () => q('results').textContent;
const press = async (role) => {
    q(role).click();
    await vi.waitFor(() => expect(section._running).toBe(false));
};
const choose = (role, value) => {
    q(role).value = String(value);
    q(role).dispatchEvent(new Event('change', { bubbles: true }));
};
const book = (hrid, level, price) => {
    mocks.prices[`${hrid}@${level}@buy`] = price;
};
const bag = (itemHrid, enhancementLevel) => ({
    itemLocationHrid: '/item_locations/inventory',
    itemHrid,
    enhancementLevel,
    count: 1,
});
const player = (hrid, extra = {}) => ({ hrid, equipment: {}, talismans: [], ...extra });

function mount() {
    section?.detach();
    container.innerHTML = '';
    section = new TalismanLineRankingSection(host);
    section.mount(container);
    q('header').click();
}

beforeEach(() => {
    Object.assign(mocks, {
        test: true,
        characterId: 'c1',
        prices: {},
        inventory: [],
        equipment: new Map(),
        level: 1700,
        mode: 'standard',
        owned: [],
        kept: [],
        sims: [],
        onSim: null,
        cancelled: 0,
        throwCancel: false,
    });
    book('/items/talisman_belt', 0, 3e8);
    book(DRAGON, 0, 2e8);
    book(ORION, 0, 9e8);
    dto = player('/players/1');
    seats = { '/players/1': dto };
    mocks.roster = [dto];
    const panel = document.createElement('div');
    document.body.appendChild(panel);
    host = {
        panel,
        busy: false,
        index: 0,
        loadout: '',
        _readUpgradeInputs: () => ({ zoneHrid: '/actions/combat/golem_cave', difficultyTier: 1, hours: 10 }),
        _upgradePlayerIndex() {
            return this.index;
        },
        _editor: {
            getEditedDTOs: () => seats,
            getSelfHrid: () => '/players/1',
            getPlayerInfo: () => [
                { hrid: '/players/1', name: 'Tester' },
                { hrid: '/players/2', name: 'Mate' },
            ],
            getLoadoutNameFor: () => host.loadout,
            applyTalismans: vi.fn(),
        },
        _afterRun: vi.fn(),
        _isBusy() {
            return this.busy || section?.isBusy();
        },
        _setStatus: () => {},
    };
    container = document.createElement('div');
    panel.appendChild(container);
    section = null;
    mount();
});

afterEach(() => {
    section?.detach();
    document.body.innerHTML = '';
});

describe('the picker', () => {
    test('no belt worn: it starts on the cheapest belt, and the estimate reads its slots and power', () => {
        expect(q('try-belt').style.display).toBe('flex');
        expect(q('try-belt-pick').value).toBe(DRAGON);
        expect(q('try-belt-level').value).toBe('0');
        expect(q('try-belt-note').textContent).toBe('200.0M coins to buy now.');
        expect([...q('try-belt-pick').options].map((o) => o.textContent)).toEqual([
            'Talisman Belt (1 slot)',
            'Dragon Belt (2 slots)',
            "Orion's Belt (3 slots)",
            "Orion's Belt ★ (3 slots)",
        ]);
        expect(q('estimate').textContent).toMatch(/^Up to \d+ sims, 2 slots, Talisman Power 15\.0%$/);
        for (const role of ['try-belt-pick', 'try-belt-level', 'try-belt-note']) expect(q(role).title).not.toBe('');
    });

    test('with a belt worn nothing is drawn, read or priced', async () => {
        const dm = (await import('../../core/data-manager.js')).default;
        dto.equipment = { [BELT]: { hrid: ORION, enhancementLevel: 2 } };
        const reads = [vi.spyOn(dm, 'getInventory'), vi.spyOn(dm, 'getCurrentCharacterGameMode')];
        mount();
        expect(q('try-belt').style.display).toBe('none');
        expect(q('try-belt').innerHTML).toBe('');
        await press('run');
        expect(section._result.triedBelt).toBeUndefined();
        expect(section._result.inputs).not.toHaveProperty('triedBelt');
        expect(results()).not.toMatch(/Tried with|together/);
        for (const read of reads) expect(read).not.toHaveBeenCalled();
    });

    test('another belt and level: the note, the price and the estimate follow', () => {
        choose('try-belt-pick', STAR);
        expect(q('try-belt-note').textContent).toBe('Belt price not known: none for sale at +0.');
        choose('try-belt-level', 10);
        expect(q('try-belt-note').textContent).toBe('Belt price not known: none for sale at +10.');
        // .216 + .00432 x 14.5 steps
        expect(q('estimate').textContent).toContain('3 slots, Talisman Power 27.9%');
        choose('try-belt-pick', ORION);
        expect(q('try-belt-level').value).toBe('10');
    });

    test('one in the bag is picked first, at its level; leaving it goes back to +0', () => {
        mocks.inventory = [bag('/items/large_talisman_belt', 6)];
        mount();
        expect(q('try-belt-pick').value).toBe(ORION);
        expect(q('try-belt-level').value).toBe('6');
        expect(q('try-belt-note').textContent).toBe('You have one in your bag, so it costs nothing.');
        expect(q('try-belt-pick').textContent).toContain("Orion's Belt (3 slots, in your bag)");
        choose('try-belt-pick', DRAGON);
        expect(q('try-belt-level').value).toBe('0');
        choose('try-belt-pick', ORION);
        expect(q('try-belt-level').value).toBe('6');
    });

    test('no belt the level allows: explained, nothing picked, Rank refuses in words; one can still be picked', async () => {
        mocks.level = 812;
        mount();
        expect(q('try-belt-pick').value).toBe('');
        expect(q('try-belt-level').disabled).toBe(true);
        const why = 'No belt fits your level yet: Talisman Belt needs total level 1000, you have 812.';
        expect(q('try-belt-note').textContent).toContain(why);
        expect(q('estimate').textContent).toContain(why);
        await press('run');
        expect(results()).toContain('wears no Talisman Belt');
        expect(results()).toContain(why);
        expect(mocks.sims).toHaveLength(0);

        choose('try-belt-pick', DRAGON);
        expect(q('try-belt-pick').textContent).toContain('Dragon Belt (2 slots, level too low)');
        expect(q('try-belt-note').textContent).toContain('needs total level 1250, you have 812');
        await press('run');
        expect(results()).toContain('Tried with Dragon Belt +0');
        expect(results()).toContain('it needs total level 1250, you have 812');
    });

    test('touch: the selects are 40 px tall and the row wraps', () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        mount();
        vi.unstubAllGlobals();
        expect(q('try-belt-pick').style.minHeight).toBe('40px');
        expect(q('try-belt-level').style.minHeight).toBe('40px');
        expect(q('try-belt').style.flexWrap).toBe('wrap');
    });
});

describe('a ranking on a tried belt', () => {
    test('done: the header, the total, and only the measured player wears the belt', async () => {
        seats['/players/2'] = player('/players/2');
        await press('run');
        expect(section._result.status).toBe('done');
        // Every sim: the belt on the measured player, none on the teammate, and the build itself untouched
        expect(mocks.sims.length).toBeGreaterThan(10);
        for (const roster of mocks.sims) {
            expect(roster[0].equipment[BELT]).toEqual({ hrid: DRAGON, enhancementLevel: 0 });
            expect(roster[1].equipment[BELT]).toBeUndefined();
        }
        expect(dto).toEqual(player('/players/1'));
        expect(q('tried-belt').textContent).toBe(
            'Tried with Dragon Belt +0, a belt you do not own: 200.0M coins to buy now. Every gain is over wearing no belt. ' +
                'Nothing on the character changed. The belt was priced when the ranking ran.'
        );
        const total = q('tried-total').textContent;
        expect(total).toMatch(
            /^Belt and recommended set together: \+[\d.]+K? \(\+[\d.]+%\) DPS over no belt, for 200\.0M coins for the belt, plus/
        );
        expect(total).toContain('orbs, not priced in coins; cores not counted');
        expect(total).toContain('A belt with no talisman in it does nothing by itself.');
        // The gain is the set's own sim against the sim with no talismans, not a sum of lines
        const { combined, set } = section._result;
        expect(total).toContain(`(+${combined.valuePct.toFixed(2)}%)`);
        expect(set.talismans.every((t) => t.slotIndex <= 2)).toBe(true);
        expect(results()).not.toMatch(/undefined|NaN/);
        expect(results()).not.toContain('Your talismans now');
        expect(results()).not.toContain('Your slotted talismans');
    });

    test('a belt with no talisman is the same fight as no belt, for every belt', async () => {
        const { computeTalismanCombat } = await import('./engine/talisman-combat.js');
        const { TALISMAN_MODELED_STATS } = await import('./engine/player.js');
        const run = (belt) =>
            computeTalismanCombat({ talismans: [], belt, gameData: gameData(), modeledStats: TALISMAN_MODELED_STATS });
        for (const hrid of Object.keys(CURRENT_BELT_ITEMS)) {
            expect(run({ hrid, enhancementLevel: 20 }).stats).toEqual(run(undefined).stats);
        }
    });

    test('unpriced: gains show, and the cost is said to be not known, never 0', async () => {
        mocks.prices = {};
        mount();
        expect(q('try-belt-pick').value).toBe('/items/talisman_belt');
        await press('run');
        expect(q('tried-belt').textContent).toContain('belt price not known: none for sale at +0');
        expect(q('tried-total').textContent).toContain('total cost not known, as the belt price is not known');
        expect(q('tried-total').textContent).not.toMatch(/for ~|belt 0/);
    });

    test('an enhanced belt with no listing at its level does not take the +0 price', async () => {
        choose('try-belt-level', 5);
        await press('run');
        expect(q('tried-belt').textContent).toContain('Dragon Belt +5');
        expect(q('tried-belt').textContent).toContain('none for sale at +5');
        expect(results()).not.toContain('200.0M');
    });

    test('Iron Cow: gains and no market cost, in words', async () => {
        mocks.mode = 'ironcow';
        mount();
        expect(q('try-belt-note').textContent).toBe('No market cost: an Iron Cow cannot buy it.');
        await press('run');
        expect(q('tried-total').textContent).toContain('with no market cost, as an Iron Cow cannot buy the belt');
        expect(results()).not.toContain('coins to buy now');
    });

    test('in the bag: said, and nothing to pay for the belt', async () => {
        mocks.inventory = [bag(STAR, 3)];
        mount();
        await press('run');
        expect(q('tried-belt').textContent).toContain(
            "Tried with Orion's Belt ★ +3, a belt this build does not wear: you have one in your bag, so it costs nothing"
        );
        expect(q('tried-total').textContent).toContain('with a belt already yours');
    });

    test('two slotted talismans with the same lines, one past the belt: those that fit are valued on it', async () => {
        dto.talismans = [
            { slotIndex: 1, modifiers: [crit(6)] },
            { slotIndex: 2, modifiers: [crit(6)] },
            { slotIndex: 3, modifiers: [crit(6)] },
        ];
        await press('run');
        expect(results()).toContain('Your slotted talismans on this belt: +');
        expect(section._result.current.talismans).toHaveLength(2);
        expect(section._result.triedBelt.slotted).toBe(2);
    });

    test('three slots and one talisman slotted: the one counts', async () => {
        dto.talismans = [{ slotIndex: 3, modifiers: [crit(6)] }];
        choose('try-belt-pick', ORION);
        await press('run');
        expect(section._result.current.talismans).toHaveLength(1);
        expect(results()).toContain('Your slotted talismans on this belt');
    });

    test('Stop: what was measured is kept, still marked as tried, with no total', async () => {
        let n = 0;
        mocks.onSim = () => {
            if (++n === 4) q('stop').click();
        };
        await press('run');
        expect(section._result.status).toBe('stopped');
        expect(results()).toContain('Stopped early');
        expect(q('tried-belt').textContent).toContain('Tried with Dragon Belt +0');
        expect(q('tried-total')).toBeNull();
    });

    test('refused for another reason: that reason, not the belt', async () => {
        host._readUpgradeInputs = () => ({ zoneHrid: '', difficultyTier: 0, hours: 10 });
        await press('run');
        expect(results()).toContain('Select a zone');
        expect(q('tried-belt')).toBeNull();
        host.busy = true;
        section._result = null;
        await press('run');
        expect(results()).toContain('Something else is running');
    });

    test('the set is not offered to Configure, where the build has no belt to hold it', async () => {
        await press('run');
        expect(q('use-configure')).toBeNull();
        expect(results()).toContain('To use this set in Configure, put Dragon Belt +0 on there first');
        expect(host._editor.applyTalismans).not.toHaveBeenCalled();
    });

    test('the ranking kept for the reroll advisor names the belt', async () => {
        await press('run');
        expect(mocks.kept[0].forWhat.triedBelt).toBe('Dragon Belt +0');
        expect(describeRecord(mocks.kept[0])).toBe('Golem Cave T1, DPS, G3, tried with Dragon Belt +0 (not worn)');
        dto.equipment = { [BELT]: { hrid: ORION, enhancementLevel: 0 } };
        await press('run');
        expect(mocks.kept[1].forWhat).not.toHaveProperty('triedBelt');
        expect(describeRecord(mocks.kept[1])).toBe('Golem Cave T1, DPS, G3');
    });

    test('a rebuild keeps the tried belt on the sim and on the result', async () => {
        await press('run');
        mocks.sims = [];
        choose('cap', 6);
        q('stale').querySelector('[data-role="rebuild"]').click();
        await vi.waitFor(() => expect(section._running).toBe(false));
        expect(section._result.rebuilt).toBeTruthy();
        expect(mocks.sims).toHaveLength(1);
        expect(mocks.sims[0][0].equipment[BELT].hrid).toBe(DRAGON);
        expect(q('tried-belt').textContent).toContain('Dragon Belt +0');
    });

    test('for a teammate with no belt: theirs is tried, with nothing of this character applied', async () => {
        mocks.inventory = [bag(STAR, 3)];
        mocks.level = 5;
        dto.equipment = { [BELT]: { hrid: ORION, enhancementLevel: 4 } };
        seats['/players/2'] = player('/players/2');
        host.index = 1;
        section.onShow();
        expect(q('try-belt-pick').value).toBe(DRAGON);
        expect(q('try-belt-note').textContent).toContain('their level is not known here');
        await press('run');
        expect(q('tried-belt').textContent).toContain('a belt this player does not wear');
        for (const roster of mocks.sims) {
            expect(roster[0].equipment[BELT]).toEqual({ hrid: ORION, enhancementLevel: 4 });
            expect(roster[1].equipment[BELT]).toEqual({ hrid: DRAGON, enhancementLevel: 0 });
        }
        expect(mocks.kept).toEqual([]);
    });
});

describe('what puts a tried result out of date', () => {
    const stale = () => {
        section.onShow();
        return q('stale').textContent;
    };

    test('nothing changed, and a price that moves the default: not out of date', async () => {
        await press('run');
        expect(stale()).toBe('');
        book('/items/talisman_belt', 0, 1);
        expect(stale()).toBe('');
        expect(q('try-belt-pick').value).toBe(DRAGON);
    });

    test('another belt or level picked', async () => {
        await press('run');
        choose('try-belt-level', 1);
        expect(q('stale').textContent).toContain('the tried belt changed');
        expect(section.rerollProblem({ hrid: '/players/1' })).toBe('stale');
        choose('try-belt-level', 0);
        expect(q('stale').textContent).toBe('');
    });

    test('a real belt put on: the pick is dropped, the result stays and says so', async () => {
        choose('try-belt-pick', ORION);
        await press('run');
        dto.equipment = { [BELT]: { hrid: DRAGON, enhancementLevel: 0 } };
        expect(stale()).toContain('the build and tried belt changed');
        expect(q('tried-belt').textContent).toContain("Tried with Orion's Belt +0");
        expect(q('try-belt').innerHTML).toBe('');
        dto.equipment = {};
        section.onShow();
        expect(q('try-belt-pick').value).toBe(DRAGON);
    });

    test('a character switch or another loadout drops the pick', () => {
        choose('try-belt-pick', ORION);
        host.loadout = 'Boss';
        section.onShow();
        expect(q('try-belt-pick').value).toBe(DRAGON);
        choose('try-belt-pick', ORION);
        mocks.characterId = 'c2';
        section.onShow();
        expect(q('try-belt-pick').value).toBe(DRAGON);
    });

    test('a pick changed while it runs does not relabel the run', async () => {
        let n = 0;
        mocks.onSim = () => {
            if (++n === 3) choose('try-belt-pick', ORION);
        };
        await press('run');
        expect(q('tried-belt').textContent).toContain('Dragon Belt +0');
        expect(mocks.sims.every((r) => r[0].equipment[BELT].hrid === DRAGON)).toBe(true);
        expect(q('stale').textContent).toContain('the tried belt changed');
    });

    test('removing the section forgets the pick', () => {
        choose('try-belt-pick', ORION);
        section.detach();
        expect(section._tried).toBeNull();
        section.mount(container);
        expect(q('try-belt-pick').value).toBe(DRAGON);
    });
});

describe('the ranking Analyze asks for', () => {
    const beltless = () => ({ ...dto, hrid: '/players/1' });

    test('is run when there is none, even while the host is busy, then reused', async () => {
        host.busy = true;
        const first = await section.rankForAnalysis(beltless());
        expect(first.set.talismans.length).toBeGreaterThan(0);
        const sims = mocks.sims.length;
        expect(sims).toBeGreaterThan(10);
        await section.rankForAnalysis(beltless());
        expect(mocks.sims).toHaveLength(sims);
        expect(section.isAnalysisRun()).toBe(false);
    });

    test('is run again when the belt tried changed since', async () => {
        await section.rankForAnalysis(beltless());
        const sims = mocks.sims.length;
        choose('try-belt-level', 1);
        await section.rankForAnalysis(beltless());
        expect(mocks.sims.length).toBeGreaterThan(sims);
    });

    test('a Budget it cannot read is the reason given, and no ranking starts', async () => {
        choose('set-mode', 'budget');
        const field = section.root.querySelector('[data-role="budget"]');
        field.value = 'lots';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        const out = await section.rankForAnalysis(beltless());
        expect(mocks.sims).toHaveLength(0);
        expect(out.why).toBe(section._budgetState().error);
        expect(section.rankingBlocker(beltless())).toBe(out.why);
    });

    test('inputs changed while it ran are named as the reason', async () => {
        mocks.onSim = () => {
            mocks.onSim = null;
            choose('grade', 3);
        };
        const out = await section.rankForAnalysis(beltless());
        expect(out.set).toBeNull();
        expect(out.why).toContain('inputs changed');
    });

    test('counts its sims before running', () => {
        expect(section.rankingSimEstimate(beltless())).toBeGreaterThan(10);
    });

    test('Stop on the section stops the analysis, and the reason comes back with no set', async () => {
        mocks.onSim = () => section.stop();
        const out = await section.rankForAnalysis(beltless());
        expect(host._upgradeAborted).toBe(true);
        expect(out.set).toBeNull();
        expect(out.why).toContain('stopped');
    });
});

describe('the other tools with no belt worn', () => {
    test('the belt advisor compares against a worn belt, so it points at the picker', async () => {
        dto.talismans = [{ slotIndex: 1, modifiers: [crit(6)] }];
        section.onShow();
        expect(q('belt-estimate').textContent).toContain('none is worn. Use Try a belt above');
        // Said once: nothing below repeats it, and no line tells the player to put a belt on beside the picker
        expect(q('belt-run').disabled).toBe(true);
        await press('belt-run');
        expect(q('belt-results').textContent).toBe('');
        expect(container.textContent).not.toContain('Put one on');
        expect(container.textContent.match(/none is worn/g)).toHaveLength(1);
        expect(mocks.sims).toHaveLength(0);
    });

    test('with no editor, a press says it once, naming the picker and never "put one on"', async () => {
        dto.talismans = [{ slotIndex: 1, modifiers: [crit(6)] }];
        host._editor = null;
        mount();
        await press('belt-run');
        expect(q('belt-results').textContent).toContain('none is worn. Use Try a belt above');
        expect(q('belt-results').textContent).not.toContain('Put one on');
    });

    test('no out-of-date note stays up while a new ranking runs', async () => {
        await press('run');
        choose('try-belt-level', 1);
        expect(q('stale').textContent).toContain('Rank again');
        const during = [];
        mocks.onSim = () => {
            during.push(q('stale').textContent);
        };
        await press('run');
        expect(during.length).toBeGreaterThan(0);
        expect(during.every((text) => text === '')).toBe(true);
    });

    test('the core advisor values slotted talismans on the tried belt, and goes stale with it', async () => {
        dto.talismans = [{ slotIndex: 1, modifiers: [crit(3)] }];
        await press('run');
        await press('core-run');
        expect(q('core-results').textContent).toContain('Talisman Power 15.0%');
        expect(q('core-stale').textContent).toBe('');
        choose('try-belt-level', 2);
        expect(q('core-stale').textContent).toContain('tried belt');
        await press('core-run');
        expect(q('core-results').textContent).toContain('out of date');
    });

    test('Improve mine: talismans in the bag count, on the tried belt', async () => {
        mocks.owned = [
            {
                id: 7,
                talismanTypeHrid: '/talisman_types/combat',
                slotIndex: 0,
                modifiers: [{ hrid: '/talisman_modifiers/armor', grade: 1 }],
            },
        ];
        await press('run');
        await press('improve-run');
        expect(q('improve').textContent).toContain('Talisman #7');
        expect(q('improve').textContent).toContain('Gains are with the tried Dragon Belt +0');
    });
});

test('no editor yet: the live character is ranked on the tried belt', async () => {
    host._editor = null;
    mount();
    expect(q('try-belt-pick').value).toBe(DRAGON);
    await press('run');
    expect(q('tried-belt').textContent).toContain('Dragon Belt +0');
    expect(q('stale').textContent).toBe('');
});

describe('the belt the Upgrade tab reads', () => {
    test('is the pick shown here; a change redraws the notes there; a worn belt gives none', () => {
        host._refreshAllPlayersNote = vi.fn();
        host._refreshZonesNote = vi.fn();
        choose('try-belt-pick', '/items/orions_belt_refined');
        choose('try-belt-level', 5);
        expect(section.triedBeltFor(dto, dto.hrid)).toMatchObject({
            hrid: '/items/orions_belt_refined',
            level: 5,
            slots: 3,
        });
        expect(host._refreshAllPlayersNote).toHaveBeenCalledTimes(2);
        expect(host._refreshZonesNote).toHaveBeenCalledTimes(2);
        const worn = {
            ...dto,
            equipment: { ...dto.equipment, [BELT]: { hrid: '/items/dragon_belt', enhancementLevel: 0 } },
        };
        expect(section.triedBeltFor(worn, dto.hrid)).toBeNull();
    });

    test('a build saved with an old belt hrid wears a belt: none is tried, and its swaps are still offered', () => {
        const items = section._tryBeltItems();
        expect(items['/items/medium_talisman_belt']).toBeUndefined();
        const old = {
            ...dto,
            equipment: { ...dto.equipment, [BELT]: { hrid: '/items/medium_talisman_belt', enhancementLevel: 0 } },
            talismans: [],
        };
        expect(section.triedBeltFor(old, dto.hrid)).toBeNull();
        const lines = [{ hrid: '/talisman_modifiers/armor', grade: 2 }];
        const map = { '/talisman_modifiers/armor': { talismanTypeHrid: '/talisman_types/combat' } };
        const inputs = {
            owned: [{ id: 1, slotIndex: 0, modifiers: lines }],
            triedBelt: { hrid: '/items/orions_belt', level: 0, label: 'x', cost: { price: 1 } },
        };
        const gameData = { talismansEnabled: true, itemDetailMap: items, talismanModifierDetailMap: map };
        const rows = generateTalismanCandidates(old, gameData, inputs, { isSelf: true });
        expect(rows.map((r) => r.type)).toEqual(['talisman_swap']);
    });
});
