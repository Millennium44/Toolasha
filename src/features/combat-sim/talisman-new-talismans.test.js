import { describe, test, expect } from 'vitest';
import { TALISMAN_INFO } from '../../__fixtures__/talisman-reroll.js';
import { FULL_MODIFIER_DETAILS } from '../../__fixtures__/talisman-full-modifiers.js';
import { CURRENT_BELT_ITEMS } from '../../__fixtures__/talisman-bonuses.js';
import { talismanLines, COMBAT_TALISMAN_TYPE } from '../../utils/talisman-line-sets.js';
import { MEASURED_ODDS, gradeOdds } from '../../utils/talisman-reroll-solver.js';
import { averageTalismans, freshTalismanCores, lineChances, planNewTalismans } from './talisman-new-talismans.js';
import { computeTalismanCombat } from './engine/talisman-combat.js';
import {
    applyTalismanCandidate,
    buildTalismanInputs,
    generateNewTalismanRows,
    generateTalismanCandidates,
    isFreeTalismanRow,
    pendingRerollEstimate,
    rerollTargetsToSave,
    savedRerollTargets,
    talismanCostDetail,
    talismanCostSentence,
    talismanInputsSignature,
    talismanResultNote,
    talismanRowNote,
    talismanRunNote,
    talismanConflictKeys,
} from './talisman-upgrade-candidates.js';
import { applyCandidateToDTO, testRulesUnpricedNames } from './upgrade-advisor.js';
import Player from './engine/player.js';

const BASIC = '/items/basic_talisman_core';
const ADVANCED = '/items/advanced_talisman_core';
const EXPERT = '/items/expert_talisman_core';
const PRICES = { [BASIC]: 1_000, [ADVANCED]: 20_000, [EXPERT]: 300_000 };
const priceInfo = (prices) => (hrid) =>
    prices[hrid] ? { price: prices[hrid], source: 'book' } : { price: null, source: null };
/** Cores for one four-line talisman: 1 + 5 basic, 1 advanced, 1 expert */
const ONE = 6 * 1_000 + 20_000 + 300_000;

const gameData = {
    talismansEnabled: true,
    talismanInfo: TALISMAN_INFO,
    talismanModifierDetailMap: FULL_MODIFIER_DETAILS,
    itemDetailMap: CURRENT_BELT_ITEMS,
};
const BELTS = { 1: '/items/talisman_belt', 2: '/items/dragon_belt', 3: '/items/orions_belt' };
const belt = (slots, price = 1_000_000, kind = 'priced') => ({
    hrid: BELTS[slots],
    level: 0,
    label: `Belt ${slots}`,
    slots,
    cost: { kind, price },
    costText: 'text',
    needs: '',
});
const solver = (scale = 'market') => ({
    scale: { scale },
    reference: { weight: 500, name: 'Reforging Orb' },
    freshCost: async () => ({ orbs: 10 }),
});
const SET = {
    talismans: [
        { slotIndex: 1, modifiers: [{ hrid: '/talisman_modifiers/critical_rate', grade: 4 }] },
        { slotIndex: 2, modifiers: [{ hrid: '/talisman_modifiers/attack_speed', grade: 4 }] },
    ],
};
const DTO = { hrid: 'player1', equipment: {} };
const plan = (slots, extra = {}) =>
    planNewTalismans({
        gameData,
        belt: belt(slots),
        slots,
        set: SET,
        solver: solver(),
        priceInfo: priceInfo(PRICES),
        ...extra,
    });
const inputsFor = (planned, slots, owned = [], tried = belt(slots)) => ({
    ...buildTalismanInputs({ ownedRecords: owned, modifierDetailMap: gameData.talismanModifierDetailMap }),
    rerollStatus: 'no_belt',
    triedBelt: tried,
    newTalismans: planned,
});
const HELD = {
    talismanTypeHrid: COMBAT_TALISMAN_TYPE,
    modifiers: [{ hrid: '/talisman_modifiers/critical_rate', grade: 2 }],
};

describe('the average of fresh rolls', () => {
    const pool = talismanLines(gameData.talismanModifierDetailMap, COMBAT_TALISMAN_TYPE);

    test('line chances are draws by weight without replacement, adding to the lines drawn', () => {
        // Small enough to work out by hand: weights 1, 1, 0.5 and two draws
        const small = [
            { hrid: 'a', weight: 1 },
            { hrid: 'b', weight: 1 },
            { hrid: 'c', weight: 0.5 },
        ];
        const chances = lineChances(small, 2);
        const c = 0.5 / 2.5 + 2 * (1 / 2.5) * (0.5 / 1.5);
        expect(chances.get('c')).toBeCloseTo(c, 10);
        expect(chances.get('a')).toBeCloseTo((2 - c) / 2, 10);
        const real = lineChances(pool, 4);
        expect([...real.values()].reduce((sum, p) => sum + p, 0)).toBeCloseTo(4, 8);
    });

    test('one build holds each line at its expected value, at every belt size', () => {
        const odds = gradeOdds(MEASURED_ODDS.freshLineGrades.cap);
        const chances = lineChances(pool, 4);
        const hrid = '/talisman_modifiers/critical_rate';
        const values = gameData.talismanModifierDetailMap[hrid].gradeValues;
        const expected = chances.get(hrid) * odds.reduce((sum, p, g) => sum + p * values[g], 0);
        for (const slots of [1, 2, 3]) {
            const talismans = averageTalismans({ pool, odds, lines: 4, slots });
            expect(talismans.map((t) => t.slotIndex)).toEqual([1, 2, 3].slice(0, slots));
            const worn = computeTalismanCombat({
                talismans,
                belt: { hrid: BELTS[slots], enhancementLevel: 0 },
                gameData,
                modeledStats: new Set(['criticalRate']),
            });
            const power = CURRENT_BELT_ITEMS[BELTS[slots]].equipmentDetail.combatStats.talismanPower;
            expect(worn.stats.criticalRate).toBeCloseTo(slots * expected * (1 + power), 10);
        }
    });

    test('a Special counts once across the set, at the value of the best copy', () => {
        const special = {
            hrid: 's',
            weight: 1,
            groupHrid: '/talisman_modifier_groups/special',
            gradeValues: [1, 2, 3],
        };
        const talismans = averageTalismans({ pool: [special], odds: [0.5, 0.5], lines: 1, slots: 2 });
        // Both slots roll it for sure; the best of two is G1 1/4 of the time, G2 3/4
        expect(talismans[1].modifiers).toEqual([]);
        expect(talismans[0].modifiers).toEqual([{ hrid: 's', grade: 2, share: expect.closeTo(1.75 / 2, 10) }]);
    });
});

describe('what the rows cost', () => {
    test('belt, cores for every slot and, for the set, the orbs', async () => {
        for (const slots of [1, 2, 3]) {
            const planned = await plan(slots);
            expect(planned.average.cost).toBe(1_000_000 + slots * ONE);
            const talismans = Math.min(slots, SET.talismans.length);
            expect(planned.aim.cost).toBe(1_000_000 + talismans * ONE + talismans * 10 * 500);
            expect(planned.aim.talismans).toHaveLength(talismans);
        }
    });

    test('an unpriced core or belt leaves no total and names the part', async () => {
        const noExpert = await plan(2, { priceInfo: priceInfo({ [BASIC]: 1_000, [ADVANCED]: 20_000 }) });
        for (const row of [noExpert.average, noExpert.aim]) {
            expect(row.cost).toBeNull();
            expect(row.unpriced.join()).toContain('expert_talisman_core (no market listing)');
        }
        const noBelt = await plan(2, { belt: belt(2, null, 'unpriced') });
        expect(noBelt.average.cost).toBeNull();
        expect(noBelt.average.unpriced).toEqual(['Belt 2 (none for sale at +0)']);
        expect(freshTalismanCores({ createInputItemHrid: BASIC }, {}, 1, 4, priceInfo(PRICES)).coins).toBeNull();
    });

    test('a held belt still costs its cores, and orbs with no market price leave the set unpriced', async () => {
        const held = await plan(3, { belt: belt(3, 0, 'bag'), solver: solver('tester') });
        expect(held.average.cost).toBe(3 * ONE);
        expect(held.aim.cost).toBeNull();
        expect(held.aim.orbs).toBe(20);
        const rows = generateNewTalismanRows(DTO, gameData, inputsFor(held, 3, [], belt(3, 0, 'bag')));
        expect(isFreeTalismanRow(rows[0])).toBe(false);
        expect(talismanCostSentence(rows[1], null)).toContain('About 20 Reforging Orb expected');
        expect(talismanCostSentence(rows[1], null)).toContain('No total: not priced for Reforging Orbs');
    });
});

describe('an Iron Cow', () => {
    test('gets the parts listed and no coin total, even with everything listed for sale', async () => {
        const planned = await plan(2, { ironCow: true, belt: belt(2, null, 'ironcow') });
        for (const row of [planned.average, planned.aim]) expect(row.cost).toBeNull();
        expect(planned.average.unpriced[0]).toBe('Belt 2');
        expect(planned.average.unpriced[1]).toContain('12 basic_talisman_core');
        expect(planned.aim.unpriced.at(-1)).toBe('about 20 Reforging Orb');
        const rows = generateNewTalismanRows(DTO, gameData, inputsFor(planned, 2));
        const sentence = talismanCostSentence(rows[1], null);
        expect(sentence).toContain('An Iron Cow cannot buy the parts');
        expect(sentence).not.toMatch(/market price|not priced/);
        expect(isFreeTalismanRow(rows[0])).toBe(false);
    });
});

describe('orbs that cannot be counted', () => {
    test('are not blamed on the market', async () => {
        const planned = await plan(2, { solver: { ...solver(), freshCost: async () => null } });
        expect(planned.aim.cost).toBeNull();
        expect(planned.aim.unpriced).toEqual(['Reforging Orbs (their count could not be worked out)']);
    });
});

describe('the rows', () => {
    test('two rows over wearing no belt, labeled, applied with their shares', async () => {
        const rows = generateNewTalismanRows(DTO, gameData, inputsFor(await plan(2), 2));
        expect(rows.map((r) => r.description.split(':')[0])).toEqual([
            'Belt 2 + new talismans, average rolls',
            'Belt 2 + best set to aim for',
        ]);
        expect(new Set(rows.map((r) => r.upgradeHrid)).size).toBe(2);
        expect(talismanRowNote(rows[0]).title).toContain('An average, not a talisman you will get');
        expect(talismanCostSentence(rows[0], rows[0].cost)).not.toContain('yours already');
        const dto = applyTalismanCandidate({ equipment: {} }, rows[0]);
        expect(dto.talismans).toHaveLength(2);
        expect(dto.talismans[0].modifiers[0].share).toBeGreaterThan(0);
    });

    test('the shares reach the sim player through the advisor, and the rows exclude each other', async () => {
        const inputs = inputsFor(await plan(2), 2, [HELD]);
        const rows = generateTalismanCandidates(DTO, gameData, inputs, { isSelf: true });
        expect(rows).toHaveLength(3);
        const dto = applyCandidateToDTO({ hrid: 'player1', equipment: {} }, rows[1]);
        const player = Player.createFromDTO(
            structuredClone({
                ...dto,
                staminaLevel: 1,
                intelligenceLevel: 1,
                attackLevel: 1,
                meleeLevel: 1,
                defenseLevel: 1,
                rangedLevel: 1,
                magicLevel: 1,
                equipment: {},
                food: [null, null, null],
                drinks: [null, null, null],
                abilities: [],
                houseRooms: {},
            })
        );
        expect(player.talismans).toEqual(dto.talismans);
        expect(player.talismans[0].modifiers.every((m) => m.share > 0 && m.share < 1)).toBe(true);
        for (const other of [rows[0], rows[2]]) {
            const keys = talismanConflictKeys(rows[1]);
            expect(talismanConflictKeys(other).some((key) => keys.includes(key))).toBe(true);
        }
    });

    test('one held talisman in a 3-slot belt keeps its row and gets both new ones; a full belt gets neither', async () => {
        const planned = await plan(3);
        const one = generateTalismanCandidates(DTO, gameData, inputsFor(planned, 3, [HELD]), { isSelf: true });
        expect(one.map((r) => r.newTalismans?.kind || 'held')).toEqual(['held', 'average', 'aim']);
        expect(one[0].description).toContain('Critical Rate G2');
        const full = generateTalismanCandidates(DTO, gameData, inputsFor(planned, 3, [HELD, HELD, HELD]), {
            isSelf: true,
        });
        expect(full.some((r) => r.newTalismans)).toBe(false);
    });

    test('unpriced rows list the real parts, under the test rules too', async () => {
        const planned = await plan(1, { priceInfo: priceInfo({}) });
        const [average] = generateNewTalismanRows(DTO, gameData, inputsFor(planned, 1));
        expect(talismanCostDetail(average).unpriced).toHaveLength(3);
        expect(talismanCostSentence(average, null)).not.toContain('belt price not known');
        const preview = { testRulesPreview: { costDivergent: new Set([EXPERT]) }, itemDetailMap: {} };
        expect(testRulesUnpricedNames(average, preview)).toEqual(['expert talisman core']);
    });

    test('a checkpoint keeps the rows, and a changed set changes its fingerprint', async () => {
        const inputs = inputsFor(await plan(2), 2);
        const saved = savedRerollTargets({ summary: { rerollTargets: rerollTargetsToSave(inputs) } });
        expect(saved.newTalismans).toEqual(inputs.newTalismans);
        const other = structuredClone(inputs);
        other.newTalismans.aim.talismans[0].modifiers[0].grade = 3;
        expect(talismanInputsSignature(other)).not.toEqual(talismanInputsSignature(inputs));
        other.newTalismans.aim.talismans[0].modifiers[0].grade = 4;
        other.newTalismans.average.cost = 1;
        expect(talismanInputsSignature(other)).toEqual(talismanInputsSignature(inputs));
    });

    test('the notes describe the rows, say why one is missing and count the ranking before a run', async () => {
        const inputs = inputsFor(await plan(2), 2);
        const rows = generateNewTalismanRows(DTO, gameData, inputs);
        const note = talismanResultNote({ inputs, isSelf: true, candidates: rows });
        expect(note).toContain('at average rolls and as the best set to aim for');
        expect(note).toContain('your own rolls can be much better or worse');
        expect(note).not.toContain('does nothing');
        const failed = { ...inputs, newTalismans: { ...inputs.newTalismans, aim: null, why: 'It stopped.' } };
        expect(talismanRunNote(failed, 0, 0)).toContain('No best-set row: It stopped.');
        const pending = { ...inputs, newTalismans: undefined, newTalismanSims: 52 };
        expect(pendingRerollEstimate(pending)).toBe(52);
        expect(talismanRunNote(pending, 0, 0)).toContain('new talismans in Belt 2');
    });
});
