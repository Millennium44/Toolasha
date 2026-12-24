/** @vitest-environment happy-dom */
/**
 * Try a belt in the Skilling Optimizer's Talismans section: gear with no belt is ranked on one it does not wear,
 * against wearing none, with the real belts' slots and power.
 */
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { CURRENT_BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } from '../../__fixtures__/talisman-bonuses.js';
import { FULL_MODIFIER_DETAILS } from '../../__fixtures__/talisman-full-modifiers.js';
import { formatKMB } from '../../utils/formatters.js';
import { TALISMAN_INFO, ORB_ITEMS, talismanRow } from '../../__fixtures__/talisman-reroll.js';

const mocks = vi.hoisted(() => ({
    test: true,
    characterId: 'c1',
    skill: 'Milking',
    selected: null,
    owned: [],
    gatheringCalculator: null,
    /** The belt on the gear the action runs with, or null */
    wornBelt: null,
    inventory: [],
    equipment: null,
    level: 1700,
    mode: 'standard',
    prices: {},
    source: 'Milking ★',
    handlers: {},
    /** The worn talisman records the gear resolves to */
    worn: [],
    /** Rankings handed to the store for the reroll advisor */
    kept: [],
}));

function gameData() {
    return {
        talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
        itemDetailMap: { ...CURRENT_BELT_ITEMS, ...ORB_ITEMS },
        enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
        talismanInfo: TALISMAN_INFO,
        actionDetailMap: {
            '/actions/milking/cow': {
                hrid: '/actions/milking/cow',
                type: '/action_types/milking',
                name: 'Cow',
                sortIndex: 1,
                levelRequirement: { skillHrid: '/skills/milking', level: 1 },
                experienceGain: { skillHrid: '/skills/milking', value: 10 },
            },
            '/actions/alchemy/coinify': {
                hrid: '/actions/alchemy/coinify',
                type: '/action_types/alchemy',
                name: 'Coinify',
                sortIndex: 1,
            },
        },
    };
}

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => mocks.test,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => (mocks.test ? gameData() : { ...gameData(), talismanModifierDetailMap: undefined }),
        getCurrentCharacterId: () => mocks.characterId,
        getCharacterTalismans: () => mocks.owned,
        getSkills: () => [{ skillHrid: '/skills/total_level', level: mocks.level }],
        getInventory: () => mocks.inventory,
        getEquipment: () => mocks.equipment,
        getCurrentCharacterGameMode: () => mocks.mode,
        on: (event, handler) => {
            (mocks.handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            mocks.handlers[event] = (mocks.handlers[event] || []).filter((h) => h !== handler);
        },
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid, { enhancementLevel = 0 } = {}) => {
        const price = mocks.prices[`${hrid}@${enhancementLevel}`];
        return price ? { price, source: 'book' } : { price: null, source: null, estimated: false };
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionTalismans: () => mocks.worn,
    describeActionContextSource: (type) => ({
        key: `skill:${type}:${mocks.source}`,
        label: `${mocks.source} (the loadout this skill equips)`,
    }),
    resolveActionContext: () => ({
        equipment: new Map(mocks.wornBelt ? [['/item_locations/belt', mocks.wornBelt]] : []),
        drinks: [],
    }),
}));
vi.mock('../../utils/talisman-ranking-record.js', async (importOriginal) => ({
    ...(await importOriginal()),
    saveRankingRecord: async (record) => {
        mocks.kept.push(record);
        return true;
    },
}));
vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: 1 }),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    gatheringProfit: () => mocks.gatheringCalculator,
    productionProfit: () => null,
    marketUndercutAlerts: () => null,
    guildMemberSkills: () => null,
}));

const { talismanBonusesOf } = await import('../../utils/talisman-bonuses.js');
const { SkillingTalismanSection } = await import('./skilling-talisman-section.js');

const DRAGON = '/items/dragon_belt';
const ORION = '/items/orions_belt';
const line = (name, grade) => ({ hrid: `/talisman_modifiers/${name}`, grade });
const skilling = (id, slotIndex, modifiers) => ({
    ...talismanRow(id, modifiers, { talismanTypeHrid: '/talisman_types/skilling' }),
    slotIndex,
});
let section;
let container;
let gear;
const q = (role) => container.querySelector(`[data-role="${role}"]`);
const press = async (role) => {
    q(role).click();
    await vi.waitFor(() => expect(section._running).toBe(false));
};
const choose = (role, value) => {
    q(role).value = String(value);
    q(role).dispatchEvent(new Event('change', { bubbles: true }));
};
const fire = (event) => (mocks.handlers[event] || []).forEach((handler) => handler({}));

function mount() {
    section?.detach();
    container.innerHTML = '';
    section = new SkillingTalismanSection({
        getSkill: () => mocks.skill,
        getSelectedActions: () => mocks.selected,
        getGearContext: () => gear,
    });
    section.mount(container);
    q('header').click();
}

beforeEach(() => {
    Object.assign(mocks, {
        test: true,
        characterId: 'c1',
        skill: 'Milking',
        selected: null,
        owned: [],
        worn: [],
        kept: [],
        handlers: {},
        wornBelt: null,
        inventory: [],
        equipment: new Map(),
        level: 1700,
        mode: 'standard',
        source: 'Milking ★',
        prices: { '/items/talisman_belt@0': 3e8, [`${DRAGON}@0`]: 2e8, [`${ORION}@0`]: 9e8 },
    });
    mocks.gatheringCalculator = {
        calculateGatheringProfit: async (_hrid, { actionContext }) => {
            const s = talismanBonusesOf(actionContext.equipment).noncombat;
            const rate = 100 * (1 + (s.milkingSpeed || 0) + (s.skillingSpeed || 0));
            return {
                profitPerHour: rate * 10,
                revenuePerHour: rate * 10,
                actionsPerHour: rate,
                efficiencyMultiplier: 1,
                hasMissingPrices: false,
            };
        },
    };
    gear = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    section = null;
    mount();
});

afterEach(() => {
    section?.detach();
    document.body.innerHTML = '';
});

test('no belt on the gear: ranked on the cheapest, with the gain over no belt worked out by hand', async () => {
    expect(q('try-belt-pick').value).toBe(DRAGON);
    expect(q('try-belt-note').textContent).toBe('200.0M coins to buy now.');
    // The profit pricing mode does not price the belt, so the hover must not say it does
    expect(q('try-belt-note').title).toMatch(/lowest one for sale/);
    await press('run');
    const result = section._result;
    expect(result).toMatchObject({ status: 'done', slots: 2, belt: { itemHrid: DRAGON, enhancementLevel: 0 } });
    // Milking Speed G3 (6%) and Skilling Speed G3 (2%), each on both talismans, at Talisman Power 15%:
    // 2 x (.06 + .02) x 1.15 = 18.4% more than the 1000 an hour with no belt
    expect(result.bare.profitPerHour).toBeCloseTo(1000, 9);
    expect(result.combined.value).toBeCloseTo(184, 6);
    expect(q('tried-total').textContent).toContain(
        '+184 (+18.40%) Profit/hr over no belt, for 200.0M coins for the belt'
    );
    expect(q('tried-belt').textContent).toContain('Tried with Dragon Belt +0, a belt you do not own');
    expect(container.textContent).not.toContain('Your talismans now');
    expect(container.textContent).not.toContain('Your slotted talismans');
    expect(mocks.kept[0].forWhat.triedBelt).toBe('Dragon Belt +0');
});

test('every orb on the market: the belt and the orbs add up to one total', async () => {
    for (const hrid of Object.keys(ORB_ITEMS)) mocks.prices[`${hrid}@0`] = 1e6;
    await press('run');
    const orbs = section._result.set.talismans.reduce((sum, t) => sum + t.cost.orbs, 0);
    const text = q('tried-total').textContent;
    expect(section._orbs.scale.scale).toBe('market');
    const orbCoins = orbs * section._orbs.reference.weight;
    expect(text).toContain(
        `for ~${formatKMB(2e8 + orbCoins)} coins (belt 200.0M, orbs ~${formatKMB(orbCoins)}; cores not counted)`
    );
    // Without the belt's price there is no total, and the orbs are not passed off as one
    delete mocks.prices[`${DRAGON}@0`];
    choose('try-belt-pick', DRAGON);
    await press('run');
    expect(q('tried-total').textContent).toContain('total cost not known, as the belt price is not known (orbs ~');
});

test('slotted talismans count on the tried belt, up to its slots; unslotted ones do not', async () => {
    mocks.worn = [skilling(1, 1, [line('milking_speed', 1)]), skilling(2, 3, [line('milking_speed', 1)])];
    await press('run');
    // G1 is 3%, at 15% power, on 1000 an hour; slot 3 is past a Dragon Belt
    expect(section._result.current.value).toBeCloseTo(34.5, 6);
    expect(container.textContent).toContain('Your slotted talismans on this belt: +35');
    mocks.worn = [skilling(1, 0, [line('milking_speed', 1)])];
    await press('run');
    expect(section._result.current.value).toBeCloseTo(0, 9);
    expect(container.textContent).not.toContain('Your slotted talismans');
});

test("the live gear and the host's gear are never written to", async () => {
    const equipment = new Map([['/item_locations/head', { itemHrid: '/items/x', enhancementLevel: 1 }]]);
    gear = { key: 'k', label: 'Smithing loadout', equipment, drinks: [], talismans: [] };
    section.gearChanged();
    await press('run');
    expect(q('tried-belt')).not.toBeNull();
    expect([...equipment.keys()]).toEqual(['/item_locations/head']);
    expect(talismanBonusesOf(equipment).noncombat).toEqual({});
});

test('a belt on the gear: no picker, the ranking as before', async () => {
    mocks.wornBelt = { itemHrid: ORION, enhancementLevel: 4 };
    mount();
    expect(q('try-belt').innerHTML).toBe('');
    await press('run');
    expect(section._result.triedBelt).toBeUndefined();
    expect(container.textContent).not.toMatch(/Tried with|together/);
    expect(mocks.kept[0].forWhat).not.toHaveProperty('triedBelt');
});

test('a loadout with no belt while one is worn: the worn one costs nothing', () => {
    mocks.equipment.set('/item_locations/belt', { itemHrid: ORION, enhancementLevel: 3 });
    mount();
    expect(q('try-belt-pick').value).toBe(ORION);
    expect(q('try-belt-level').value).toBe('3');
    expect(q('try-belt-note').textContent).toBe('You wear one now, so it costs nothing.');
});

test('a belt put on mid-way: the picker goes, the result stays and names the belt it was for', async () => {
    await press('run');
    fire('items_updated');
    expect(q('stale').textContent).toBe('');
    mocks.wornBelt = { itemHrid: ORION, enhancementLevel: 0 };
    fire('items_updated');
    expect(q('try-belt').innerHTML).toBe('');
    expect(q('stale').textContent).toContain('with a tried Dragon Belt +0, not the belt it has now. Rank again.');
    expect(q('tried-belt').textContent).toContain('Dragon Belt +0');
    // Taken off again before any run: the picker is back on the default
    mocks.wornBelt = null;
    fire('items_updated');
    expect(q('try-belt-pick').value).toBe(DRAGON);
});

test('a belt bought into the bag shows at once, without a result on screen', () => {
    mocks.inventory = [
        { itemLocationHrid: '/item_locations/inventory', itemHrid: ORION, enhancementLevel: 0, count: 1 },
    ];
    fire('items_updated');
    expect(q('try-belt-pick').value).toBe(ORION);
    expect(q('try-belt-note').textContent).toBe('You have one in your bag, so it costs nothing.');
});

test('another belt picked puts the result out of date; another loadout drops the pick', async () => {
    await press('run');
    choose('try-belt-pick', ORION);
    expect(q('stale').textContent).toContain('with a tried Dragon Belt +0');
    mocks.source = 'Bait';
    // The Optimizer calls only this on a loadout change
    section.gearChanged();
    expect(q('try-belt-pick').value).toBe(DRAGON);
});

test('no belt the level allows: explained, and Rank refuses in words', async () => {
    mocks.level = 10;
    mount();
    expect(q('try-belt-pick').value).toBe('');
    expect(q('estimate').textContent).toBe('The lines are measured on a belt: pick one to try.');
    await press('run');
    expect(q('results').textContent).toContain('has no Talisman Belt');
    expect(q('results').textContent).toContain('No belt fits your level yet');
});

test('Iron Cow: gains with no market cost', async () => {
    mocks.mode = 'ironcow';
    mount();
    await press('run');
    expect(q('tried-total').textContent).toContain('an Iron Cow cannot buy the belt');
});

test('an action that cannot be ranked has no picker', () => {
    mocks.skill = 'Alchemy';
    section.refreshActions();
    expect(q('try-belt').innerHTML).toBe('');
});

test('the belt advisor does not use the tried belt; the core advisor does', async () => {
    mocks.worn = [skilling(1, 1, [line('milking_speed', 1)])];
    await press('belt-run');
    expect(q('belt-results').textContent).toContain('has no Talisman Belt');
    expect(q('belt-results').textContent).toContain('Use Try a belt above');
    await press('run');
    await press('core-run');
    expect(q('core-results').textContent).toContain('Talisman Power 15.0%');
    expect(q('core-results').textContent).toContain('its price is not in these core costs');
});
