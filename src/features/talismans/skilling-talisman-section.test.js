/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { BELT_ITEMS, RENAMED_BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } from '../../__fixtures__/talisman-bonuses.js';
import { FULL_MODIFIER_DETAILS } from '../../__fixtures__/talisman-full-modifiers.js';
import { TALISMAN_INFO, ORB_ITEMS, talismanRow } from '../../__fixtures__/talisman-reroll.js';

const mocks = vi.hoisted(() => ({
    test: true,
    characterId: 'c1',
    skill: 'Milking',
    selected: null,
    owned: [],
    gatheringCalculator: null,
    wornBelt: undefined,
    renamedBelts: false,
    handlers: {},
    /** The worn talisman records the gear resolves to */
    worn: [],
    /** Rankings handed to the store for the reroll advisor */
    kept: [],
}));

function gameData() {
    return {
        talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
        itemDetailMap: { ...(mocks.renamedBelts ? RENAMED_BELT_ITEMS : BELT_ITEMS), ...ORB_ITEMS },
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
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionTalismans: () => mocks.worn,
    describeActionContextSource: (type) => ({
        key: `skill:${type}:Milking ★`,
        label: 'Milking ★ (the loadout this skill equips)',
    }),
    resolveActionContext: () => ({
        equipment: new Map([
            [
                '/item_locations/belt',
                { itemHrid: '/items/large_talisman_belt', enhancementLevel: mocks.wornBelt ?? 10 },
            ],
        ]),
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
const { SkillingTalismanSection, skillingTalismansAvailable } = await import('./skilling-talisman-section.js');

let section;
let container;
const q = (role) => container.querySelector(`[data-role="${role}"]`);
const text = () => container.textContent;
const run = () => section._onRun();

beforeEach(() => {
    mocks.wornBelt = undefined;
    mocks.handlers = {};
    mocks.worn = [];
    mocks.kept = [];
    mocks.test = true;
    mocks.skill = 'Milking';
    mocks.selected = null;
    mocks.owned = [];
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
    container = document.createElement('div');
    document.body.appendChild(container);
    section = new SkillingTalismanSection({ getSkill: () => mocks.skill, getSelectedActions: () => mocks.selected });
    section.mount(container);
});

afterEach(() => {
    section?.detach();
    document.body.innerHTML = '';
});

describe('the Optimizer Talismans section', () => {
    test('live server: not drawn', () => {
        expect(skillingTalismansAvailable()).toBe(true);
        mocks.test = false;
        expect(skillingTalismansAvailable()).toBe(false);
    });

    test('ranks the lines for the chosen action with exact figures, a Practical set and value per orb', async () => {
        expect(q('action').value).toBe('/actions/milking/cow');
        await run();
        const shown = text();
        expect(shown).toContain('Milking Speed');
        expect(shown).toContain('exact');
        expect(shown).toContain('live market prices');
        expect(shown).toContain('Practical: grades capped at G3');
        expect(shown).toContain('per orb (G3)');
        expect(shown).toContain('Exact for the whole set');
        expect(shown).not.toMatch(/undefined|NaN/);
    });

    test('a finished ranking is kept for the reroll advisor, under this character and what it was for', async () => {
        await run();
        expect(mocks.kept).toHaveLength(1);
        const [record] = mocks.kept;
        expect(record).toMatchObject({
            characterId: 'c1',
            typeHrid: '/talisman_types/skilling',
            metricKey: 'profit',
            forWhat: { kind: 'action', actionHrid: '/actions/milking/cow', actionName: 'Cow' },
        });
        expect(record.rows.length).toBeGreaterThan(0);
        expect(record.rows.every((r) => r.hrid && Number.isFinite(r.value))).toBe(true);
    });

    test('a refused ranking keeps nothing', async () => {
        mocks.skill = 'Alchemy';
        section.refreshActions();
        await run();
        expect(mocks.kept).toEqual([]);
    });

    test('no action selected in the Optimizer: says so', async () => {
        mocks.selected = [];
        section.refreshActions();
        expect(q('estimate').textContent).toContain('No action selected');
        await run();
        expect(text()).toContain('No action selected');
    });

    test('Alchemy: refused with a message', async () => {
        mocks.skill = 'Alchemy';
        section.refreshActions();
        expect(q('estimate').textContent).toContain('not Alchemy or Enhancing');
        await run();
        expect(text()).toContain('Only gathering and production actions are ranked');
    });

    test('an action no line applies to says so', async () => {
        const data = gameData();
        const only = {
            '/talisman_modifiers/alchemy_essence_find':
                FULL_MODIFIER_DETAILS['/talisman_modifiers/alchemy_essence_find'],
        };
        const dm = (await import('../../core/data-manager.js')).default;
        const spy = vi.spyOn(dm, 'getInitClientData').mockReturnValue({ ...data, talismanModifierDetailMap: only });
        await run();
        expect(text()).toContain('No talisman line affects this action.');
        spy.mockRestore();
    });

    test('the profit calculators not loaded: nothing to rank by', async () => {
        mocks.gatheringCalculator = null;
        await run();
        expect(text()).toContain('no figures');
    });

    test('Budget: a set within the orb budget', async () => {
        q('set-mode').value = 'budget';
        q('set-mode').dispatchEvent(new Event('change'));
        q('budget').value = '15m';
        await run();
        expect(text()).toContain('Budget: 15m coins (≈50 orbs) per talisman');
        expect(text()).toMatch(/~[\d.]+ orbs/);
    });

    test('Improve mine from a skilling talisman, with Aim for this', async () => {
        mocks.owned = [
            talismanRow(9, [{ hrid: '/talisman_modifiers/milking_speed', grade: 1 }], {
                talismanTypeHrid: '/talisman_types/skilling',
            }),
        ];
        await run();
        await section._onImprove();
        expect(q('improve').textContent).toContain('Talisman #9');
        expect(q('improve').querySelector('[data-role="aim"]')).not.toBeNull();
    });

    test('Improve mine with only combat talismans: says there are no skilling ones', async () => {
        mocks.owned = [talismanRow(3, [{ hrid: '/talisman_modifiers/armor', grade: 1 }])];
        await run();
        await section._onImprove();
        expect(q('improve').textContent).toContain('You own no skilling talismans');
    });
});

describe('missing prices are worded as elsewhere', () => {
    test('"are left out", not "count as zero"', async () => {
        const real = mocks.gatheringCalculator.calculateGatheringProfit;
        mocks.gatheringCalculator = {
            calculateGatheringProfit: async (...args) => ({ ...(await real(...args)), hasMissingPrices: true }),
        };
        await run();
        expect(text()).toContain('Some prices are missing and are left out: profit figures are floors.');
        expect(text()).not.toContain('count as zero');
    });
});

describe('the Optimizer selection as the Optimizer keeps it', () => {
    test('a Set picks those actions, and an empty Set is none selected', async () => {
        mocks.selected = new Set(['/actions/milking/cow']);
        section.refreshActions();
        expect([...q('action').options].map((o) => o.value)).toEqual(['/actions/milking/cow']);
        mocks.selected = new Set();
        section.refreshActions();
        expect(q('action').options).toHaveLength(0);
        expect(q('estimate').textContent).toContain('No action selected');
        await run();
        expect(text()).toContain('No action selected');
    });
});

describe('the section ranks on the gear the Optimizer shows', () => {
    const beltOf = (level) =>
        new Map([['/item_locations/belt', { itemHrid: '/items/large_talisman_belt', enhancementLevel: level }]]);
    let gear;
    const hostWith = () => {
        section.detach();
        container.innerHTML = '';
        section = new SkillingTalismanSection({
            getSkill: () => mocks.skill,
            getSelectedActions: () => mocks.selected,
            getGearContext: () => gear,
        });
        section.mount(container);
    };

    test('a picked loadout with a belt: ranks on its belt and the header names it', async () => {
        gear = {
            key: 'k1',
            label: 'Woodcutting ★ loadout',
            detail: 'its belt and talismans',
            equipment: beltOf(4),
            drinks: [],
        };
        hostWith();
        await run();
        expect(text()).toContain('Woodcutting ★ loadout: Large Talisman Belt +4');
        expect(text()).not.toContain('Large Talisman Belt +10');
        expect(section._result.gearKey).toBe('k1');
    });

    test('a loadout saved under the old belt hrid is named by the belt the game lists now', async () => {
        mocks.renamedBelts = true;
        try {
            gear = { key: 'k3', label: 'Foraging loadout', equipment: beltOf(4), drinks: [] };
            hostWith();
            await run();
            expect(text()).toContain("Foraging loadout: Orion's Belt +4");
            expect(text()).not.toContain('Talisman Belt +4');
        } finally {
            mocks.renamedBelts = false;
        }
    });

    test('a picked loadout without a belt is ranked on one to try, by name, never on the live belt', async () => {
        gear = { key: 'k2', label: 'Smithing loadout', equipment: new Map(), drinks: [] };
        hostWith();
        await run();
        expect(text()).toContain('Smithing loadout: Small Talisman Belt +0');
        expect(text()).toContain('Tried with Small Talisman Belt +0');
        expect(q('belt-estimate').textContent).toContain('Smithing loadout has no Talisman Belt');
        expect(text()).not.toContain('Large Talisman Belt +10');
    });

    test('no loadout picked: the skill loadout, named in the header', async () => {
        gear = null;
        hostWith();
        await run();
        expect(text()).toContain('Milking ★ (the loadout this skill equips): Large Talisman Belt +10');
    });

    test('the result goes stale when the shown gear changes, and again fresh after a re-rank', async () => {
        gear = { key: 'a', label: 'Woodcutting ★ loadout', equipment: beltOf(4), drinks: [] };
        hostWith();
        await run();
        expect(q('stale').style.display).toBe('none');
        gear = { key: 'b', label: 'Woodcutting ★ loadout', equipment: beltOf(4), drinks: [] };
        section.gearChanged();
        expect(q('stale').style.display).toBe('block');
        expect(q('stale').textContent).toContain('Woodcutting ★ loadout');
        await run();
        expect(q('stale').style.display).toBe('none');
    });

    test('worn gear changed mid-run, under the same key: the ranking goes stale from the item update', async () => {
        gear = null;
        hostWith();
        await run();
        expect(q('stale').style.display).toBe('none');

        // The key still names the skill's loadout; only the belt on the character changed
        mocks.wornBelt = 12;
        for (const handler of mocks.handlers.items_updated || []) handler({});
        expect(q('stale').style.display).toBe('block');

        await run();
        expect(q('stale').style.display).toBe('none');
    });

    test('a worn talisman rerolled or slotted, arriving as a talisman update alone: the ranking goes stale', async () => {
        gear = null;
        hostWith();
        mocks.worn = [{ slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade: 2 }] }];
        await run();
        expect(q('stale').style.display).toBe('none');

        mocks.worn = [{ slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade: 5 }] }];
        for (const handler of mocks.handlers.talismans_updated || []) handler({});
        expect(q('stale').style.display).toBe('block');
    });

    test('detaching lets go of the item and talisman listeners', () => {
        gear = null;
        hostWith();
        expect(mocks.handlers.items_updated?.length).toBe(1);
        expect(mocks.handlers.talismans_updated?.length).toBe(1);
        section.detach();
        expect(mocks.handlers.items_updated?.length).toBe(0);
        expect(mocks.handlers.talismans_updated?.length).toBe(0);
    });

    test('the loadout is dropped: stale against the skill loadout', async () => {
        gear = { key: 'a', label: 'Woodcutting ★ loadout', equipment: beltOf(4), drinks: [] };
        hostWith();
        await run();
        gear = null;
        section.gearChanged();
        expect(q('stale').style.display).toBe('block');
    });

    test('a loadout note (talismans no longer owned) is shown', async () => {
        gear = {
            key: 'n',
            label: 'L loadout',
            note: '1 of 2 loadout talismans are gone.',
            equipment: beltOf(4),
            drinks: [],
        };
        hostWith();
        await run();
        expect(text()).toContain('1 of 2 loadout talismans are gone.');
    });
});
