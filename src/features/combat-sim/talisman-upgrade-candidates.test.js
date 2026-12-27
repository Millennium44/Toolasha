/**
 * Talisman candidates for the Upgrade tab: the generator, the apply path, pricing and the saved round trip.
 *
 * Fixtures use the game's shapes: the sim DTO's belt is `{hrid, enhancementLevel}` under the belt equipment type,
 * its talismans `{slotIndex, modifiers:[{hrid, grade}]}` (unscaled), and the owned records the wire's
 * `characterTalismans` (type hrid, icon, marker, pending rolls, slot 0 = spare). The line table is the real one's
 * subset (`__fixtures__/talisman-bonuses.js`).
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => true }));

import { BELT_ITEMS, MODIFIER_DETAILS, TALISMAN_ENHANCEMENT_TABLE } from '../../__fixtures__/talisman-bonuses.js';
import { computeTalismanBonuses } from '../../utils/talisman-bonuses.js';
import {
    TALISMAN_REROLL,
    TALISMAN_SWAP,
    applyTalismanCandidate,
    beltRowTalismanKeys,
    buildTalismanInputs,
    generateTalismanCandidates,
    generateTalismanRerolls,
    generateTalismanSwaps,
    isFreeTalismanSwap,
    lineSignature,
    linesText,
    ownedCombatTalismans,
    pendingRerollEstimate,
    pooledTalismanCandidate,
    pooledWornKey,
    prepareTalismanRerolls,
    talismanAssignmentKey,
    talismanConflictKeys,
    talismanCostDetail,
    talismanCostSentence,
    talismanForDTO,
    talismanInputsSignature,
    talismanRowNote,
    talismanRunNote,
} from './talisman-upgrade-candidates.js';

const BELT = '/equipment_types/belt';
const ARMOR = '/talisman_modifiers/armor';
const MELEE = '/talisman_modifiers/melee_damage';
const SKILLING = '/talisman_modifiers/gourmet';
const FORTIFY = '/talisman_modifiers/fortify';
const ECHO = '/talisman_modifiers/echo';

const MODIFIERS = {
    ...MODIFIER_DETAILS,
    [FORTIFY]: {
        hrid: FORTIFY,
        name: 'Fortify',
        talismanTypeHrid: '/talisman_types/combat',
        groupHrid: '/talisman_modifier_groups/special',
        targetHrid: '/talisman_modifier_targets/combat_stat',
        keys: ['Fortify'],
        isPercent: true,
        gradeValues: [0.01, 0.015, 0.02, 0.025, 0.03, 0.04],
    },
    [ECHO]: {
        hrid: ECHO,
        name: 'Echo',
        talismanTypeHrid: '/talisman_types/combat',
        groupHrid: '/talisman_modifier_groups/special',
        targetHrid: '/talisman_modifier_targets/combat_stat',
        keys: ['Echo'],
        isPercent: true,
        gradeValues: [0.01, 0.015, 0.02, 0.025, 0.03, 0.04],
    },
};

const gameData = (extra = {}) => ({
    talismansEnabled: true,
    itemDetailMap: BELT_ITEMS,
    talismanModifierDetailMap: MODIFIERS,
    enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
    ...extra,
});

const line = (hrid, grade) => ({ hrid, grade });
const lines = (...pairs) => pairs.map(([hrid, grade]) => line(hrid, grade));

/** A sim DTO: a Large belt (3 slots) unless said otherwise, and the given worn talismans by slot */
const dto = (worn = {}, belt = '/items/large_talisman_belt') => ({
    hrid: '/players/me',
    equipment: { [BELT]: { hrid: belt, enhancementLevel: 0 } },
    talismans: Object.entries(worn).map(([slot, modifiers]) => ({ slotIndex: Number(slot), modifiers })),
});

/** An owned record as the wire sends it */
let nextId = 1;
const owned = (modifiers, over = {}) => ({
    id: nextId++,
    talismanTypeHrid: '/talisman_types/combat',
    iconHrid: '/items/talisman_icon_1',
    marker: 2,
    modifiers,
    pendingModifiers: null,
    lockedModifierHrid: '',
    slotIndex: 0,
    ...over,
});

const inputsFor = (records, extra = {}) =>
    buildTalismanInputs({ ownedRecords: records, modifierDetailMap: MODIFIERS, ...extra });

const A2 = lines([ARMOR, 2]);
const M3 = lines([MELEE, 3]);
const AM = lines([ARMOR, 1], [MELEE, 1]);

describe('swaps', () => {
    test('a spare is tried in each worn slot, free, as a row that cannot be bought', () => {
        const build = dto({ 1: A2, 2: lines([ARMOR, 4]) });
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
        // The Large belt has a third, empty slot: offered once as a fill
        expect(rows.map((r) => r.talismanSlot)).toEqual([1, 2, 3]);
        for (const row of rows) {
            expect(row).toMatchObject({ type: TALISMAN_SWAP, cost: 0, noPurchase: true, isSelf: true });
            expect(isFreeTalismanSwap(row)).toBe(true);
            expect(row.slot.startsWith('ability_')).toBe(false);
        }
        expect(rows[0].description).toBe('Slot 1: swap in Melee Damage G3');
        expect(rows[2].description).toBe('Slot 3: fill with Melee Damage G3');
        expect(rows[0].talismanAppearance).toEqual({
            talismanTypeHrid: '/talisman_types/combat',
            iconHrid: '/items/talisman_icon_1',
            marker: 2,
        });
    });

    test('a spare that carries the renamed groupNumber keeps it on the row appearance', () => {
        const build = dto({ 1: A2 });
        const spare = owned(M3, { marker: undefined, groupNumber: 5 });
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([spare]));
        expect(rows[0].talismanAppearance.groupNumber).toBe(5);
    });

    test('two spares with identical lines are one candidate per slot, not two', () => {
        const build = dto({ 1: A2 }, '/items/small_talisman_belt');
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3), owned(M3)]));
        expect(rows).toHaveLength(1);
    });

    test('slots wearing identical talismans are interchangeable: only the first is offered', () => {
        const build = dto({ 1: A2, 2: A2 }, '/items/medium_talisman_belt');
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(A2), owned(A2), owned(M3)]));
        expect(rows.map((r) => r.talismanSlot)).toEqual([1]);
    });

    test('three identical talismans: the build holding two leaves one spare, holding all of them leaves none', () => {
        const medium = dto({ 1: A2, 2: A2 }, '/items/medium_talisman_belt');
        // Three owned, two worn: one spare of the same lines, which would put the same talisman back: no row
        expect(generateTalismanSwaps(medium, gameData(), inputsFor([owned(A2), owned(A2), owned(A2)]))).toEqual([]);
        // Two worn, two owned: no spare at all
        expect(generateTalismanSwaps(medium, gameData(), inputsFor([owned(A2), owned(A2)]))).toEqual([]);
        // The build wears one of the three and the belt has room: the other two are one candidate
        const small = dto({ 1: A2 }, '/items/medium_talisman_belt');
        const rows = generateTalismanSwaps(small, gameData(), inputsFor([owned(A2), owned(A2), owned(A2)]));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ talismanSlot: 2, description: 'Slot 2: fill with Armor G2' });
    });

    test('an owned talisman the build does not wear is a spare even when the game has it slotted', () => {
        // Owned and slotted in the game (slot 1), but the simulated build edited it away
        const build = dto({ 1: M3 }, '/items/small_talisman_belt');
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(A2, { slotIndex: 1 })]));
        expect(rows).toHaveLength(1);
        expect(rows[0].talismanLines).toEqual(A2);
    });

    test('empty slots: the fill is offered once, in the lowest empty slot', () => {
        const build = dto({ 1: A2 });
        const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
        const fills = rows.filter((r) => r.description.includes('fill with'));
        expect(fills).toHaveLength(1);
        expect(fills[0].talismanSlot).toBe(2);
    });

    test('no spares, no belt, a belt with no slots and skilling talismans give no rows', () => {
        expect(generateTalismanSwaps(dto({ 1: A2 }), gameData(), inputsFor([owned(A2)]))).toEqual([]);
        expect(generateTalismanSwaps(dto({ 1: A2 }), gameData(), inputsFor([]))).toEqual([]);
        const noBelt = { hrid: '/players/me', equipment: {}, talismans: [] };
        expect(generateTalismanSwaps(noBelt, gameData(), inputsFor([owned(M3)]))).toEqual([]);
        const skilling = owned(lines([SKILLING, 2]), { talismanTypeHrid: '/talisman_types/skilling' });
        expect(inputsFor([skilling]).owned).toEqual([]);
        const empty = owned([]);
        expect(inputsFor([empty]).owned).toEqual([]);
    });

    test('a pending roll is ignored: only the lines the talisman holds now count', () => {
        const record = owned(M3, { pendingModifiers: lines([ARMOR, 6]) });
        const [only] = inputsFor([record]).owned;
        expect(only.modifiers).toEqual(M3);
        expect(JSON.stringify(only)).not.toContain('pending');
    });

    test('a swap into a slot that already holds those lines is never offered', () => {
        const build = dto({ 1: M3 }, '/items/small_talisman_belt');
        // Owned: the worn copy and a spare of the same lines: swapping them changes nothing
        expect(generateTalismanSwaps(build, gameData(), inputsFor([owned(M3), owned(M3)]))).toEqual([]);
    });

    test('a combat build with a skilling talisman in a slot: the swap replaces it, the record is the slot', () => {
        const build = dto({ 1: lines([SKILLING, 3]) }, '/items/small_talisman_belt');
        const [row] = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
        expect(row.description).toBe('Slot 1: swap in Melee Damage G3');
        expect(row.replacesSig).toBe(lineSignature(lines([SKILLING, 3])));
    });
});

describe('who gets rows', () => {
    const build = dto({ 1: A2 }, '/items/small_talisman_belt');
    const inputs = () => inputsFor([owned(M3)]);

    test('only the live character: party members and imported profiles get none', () => {
        expect(generateTalismanCandidates(build, gameData(), inputs(), { isSelf: true })).toHaveLength(1);
        expect(generateTalismanCandidates(build, gameData(), inputs(), { isSelf: false })).toEqual([]);
        expect(generateTalismanCandidates(build, gameData(), inputs(), {})).toEqual([]);
    });

    test('no inputs (All players, other seats) and no talisman game data give none', () => {
        expect(generateTalismanCandidates(build, gameData(), null, { isSelf: true })).toEqual([]);
        expect(
            generateTalismanCandidates(build, gameData({ talismansEnabled: false }), inputs(), { isSelf: true })
        ).toEqual([]);
    });
});

describe('rerolls', () => {
    const entry = (over = {}) => ({
        slot: 1,
        fromSig: lineSignature(A2),
        to: lines([MELEE, 3]),
        orbs: 12.5,
        upperBound: false,
        counts: { reforging_orb: 12 },
        coins: 5_000_000,
        referenceName: 'Reforging Orb',
        gain: 1.2,
        appearance: { talismanTypeHrid: '/talisman_types/combat', iconHrid: '/items/talisman_icon_1', marker: 1 },
        ...over,
    });
    const build = dto({ 1: A2 }, '/items/small_talisman_belt');

    test('a prepared target becomes a priced row naming the slot, the old lines and the new', () => {
        const [row] = generateTalismanRerolls(build, gameData(), { rerolls: [entry()] });
        expect(row).toMatchObject({
            type: TALISMAN_REROLL,
            cost: 5_000_000,
            noPurchase: true,
            talismanSlot: 1,
            description: 'Slot 1: Armor G2 → Melee Damage G3',
        });
        expect(row.talismanOrbs).toMatchObject({ orbs: 12.5, upperBound: false });
    });

    test('free and unpriced are never mixed: a missing coin figure is null, never 0 or NaN', () => {
        for (const coins of [null, undefined, NaN, -1, Infinity]) {
            const [row] = generateTalismanRerolls(build, gameData(), { rerolls: [entry({ coins })] });
            expect(row.cost === null || Number.isFinite(row.cost)).toBe(true);
            expect(row.cost).not.toBe(0);
            expect(row.cost).toBeNull();
        }
        // A zero is the swap's: a reroll that is genuinely free of orbs is still a priced row at 0 only when priced at 0
        const [zero] = generateTalismanRerolls(build, gameData(), { rerolls: [entry({ coins: 0 })] });
        expect(zero.cost).toBe(0);
        const [swap] = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
        expect(swap.cost).toBe(0);
    });

    test('a target for lines the slot no longer holds is dropped, not applied to another talisman', () => {
        const edited = dto({ 1: M3 }, '/items/small_talisman_belt');
        expect(generateTalismanRerolls(edited, gameData(), { rerolls: [entry()] })).toEqual([]);
        // Beyond the belt's slots, and a skilling talisman in the slot
        expect(generateTalismanRerolls(build, gameData(), { rerolls: [entry({ slot: 2 })] })).toEqual([]);
        const skilling = dto({ 1: lines([SKILLING, 1]) }, '/items/small_talisman_belt');
        expect(
            generateTalismanRerolls(skilling, gameData(), {
                rerolls: [entry({ fromSig: lineSignature(lines([SKILLING, 1])) })],
            })
        ).toEqual([]);
    });

    test('at most three per worn talisman, and a target equal to what is worn is dropped', () => {
        const many = [1, 2, 3, 4].map((grade) => entry({ to: lines([MELEE, grade]) }));
        expect(generateTalismanRerolls(build, gameData(), { rerolls: many })).toHaveLength(3);
        expect(generateTalismanRerolls(build, gameData(), { rerolls: [entry({ to: A2 })] })).toEqual([]);
    });

    test('rerolls not prepared give no rows and an upper-bound count for the notes', () => {
        expect(generateTalismanRerolls(build, gameData(), { rerolls: null })).toEqual([]);
        expect(pendingRerollEstimate({ rerolls: null, rerollEstimate: 6 })).toBe(6);
        expect(pendingRerollEstimate({ rerolls: [], rerollEstimate: 6 })).toBe(0);
        expect(pendingRerollEstimate(null)).toBe(0);
    });
});

describe('preparing reroll targets', () => {
    const build = dto({ 1: A2, 2: M3 }, '/items/medium_talisman_belt');
    const solver = (over = {}) => ({
        scale: { scale: 'market' },
        reference: { hrid: '/items/reforging_orb', name: 'Reforging Orb', weight: 1000 },
        limited: false,
        cancelled: false,
        ...over,
    });
    const planner = () =>
        vi.fn(async (_rows, { owned: records }) => ({
            status: 'done',
            options: [
                {
                    talisman: records[0],
                    targets: [{ hrid: FORTIFY, minGrade: 2 }],
                    gain: 1.5,
                    cost: { orbs: 40, upperBound: false, counts: { reforging_orb: 40 } },
                },
            ],
        }));

    test('one planner call per worn talisman, top three, the owned record by slot and lines, no pending roll', async () => {
        const plan = planner();
        const records = [owned(A2, { slotIndex: 1, pendingModifiers: lines([ARMOR, 6]) }), owned(M3, { slotIndex: 2 })];
        const out = await prepareTalismanRerolls({
            playerDTO: build,
            gameData: gameData(),
            owned: records,
            ranking: { rows: [], capGrade: 3 },
            solver: solver(),
            planImprovements: plan,
        });
        expect(plan).toHaveBeenCalledTimes(2);
        expect(plan.mock.calls[0][1]).toMatchObject({ top: 3, capGrade: 3, typeHrid: '/talisman_types/combat' });
        expect(plan.mock.calls[0][1].owned[0]).toMatchObject({ id: records[0].id, pendingModifiers: null });
        expect(out.rerollStatus).toBe('ready');
        expect(out.rerolls).toHaveLength(2);
        // Market scale: coins are orbs times the reference orb's weight
        expect(out.rerolls[0]).toMatchObject({ slot: 1, orbs: 40, coins: 40_000, to: [{ hrid: FORTIFY, grade: 2 }] });
    });

    test('a locked line is priced from the lock it has, and only for the record that holds it', async () => {
        const plan = planner();
        const records = [owned(A2, { slotIndex: 1, lockedModifierHrid: ARMOR })];
        await prepareTalismanRerolls({
            playerDTO: build,
            gameData: gameData(),
            owned: records,
            ranking: { rows: [], capGrade: 3 },
            solver: solver(),
            planImprovements: plan,
        });
        expect(plan.mock.calls.map((call) => call[1].owned[0].lockedModifierHrid)).toEqual([ARMOR, '']);
    });

    test('a scale with no market price leaves coins null and keeps the orb counts', async () => {
        for (const scale of ['itemValue', 'count']) {
            const out = await prepareTalismanRerolls({
                playerDTO: build,
                gameData: gameData(),
                owned: [],
                ranking: { rows: [], capGrade: 3 },
                solver: solver({ scale: { scale } }),
                planImprovements: planner(),
            });
            expect(out.rerolls.every((r) => r.coins === null && r.orbs === 40)).toBe(true);
        }
    });

    test('no ranking, a stale one and no orb tables run nothing and say why', async () => {
        const plan = planner();
        const base = { playerDTO: build, gameData: gameData(), owned: [], planImprovements: plan };
        for (const problem of ['no_ranking', 'stale', 'other_player']) {
            const out = await prepareTalismanRerolls({
                ...base,
                ranking: null,
                solver: solver(),
                rankingProblem: problem,
            });
            expect(out).toMatchObject({ rerolls: null, rerollStatus: problem });
        }
        const noOrbs = await prepareTalismanRerolls({ ...base, ranking: { rows: [], capGrade: 3 }, solver: null });
        expect(noOrbs.rerollStatus).toBe('no_orbs');
        expect(plan).not.toHaveBeenCalled();
    });

    test('Stop during the planner ends with no rows rather than half of them', async () => {
        const out = await prepareTalismanRerolls({
            playerDTO: build,
            gameData: gameData(),
            owned: [],
            ranking: { rows: [], capGrade: 3 },
            solver: solver(),
            planImprovements: async () => ({ status: 'cancelled', options: [] }),
        });
        expect(out).toMatchObject({ rerolls: null, rerollStatus: 'stopped' });
    });

    test('a planner with nothing to improve is "nothing", an empty list and not null', async () => {
        const out = await prepareTalismanRerolls({
            playerDTO: build,
            gameData: gameData(),
            owned: [],
            ranking: { rows: [], capGrade: 3 },
            solver: solver(),
            planImprovements: async () => ({ status: 'nothing', options: [] }),
        });
        expect(out).toMatchObject({ rerolls: [], rerollStatus: 'nothing' });
    });
});

describe('applying to the DTO', () => {
    const candidateFor = (build, record, slot) =>
        generateTalismanSwaps(build, gameData(), inputsFor([record])).find((r) => r.talismanSlot === slot);

    test('the slot gets the new lines, the other slots are untouched, sorted by slot', () => {
        const build = dto({ 1: A2, 3: M3 });
        const row = candidateFor(build, owned(AM), 1);
        const out = applyTalismanCandidate(structuredClone(build), row);
        expect(out.talismans).toEqual([
            { slotIndex: 1, modifiers: AM },
            { slotIndex: 3, modifiers: M3 },
        ]);
        // The row's own lines are not shared with the DTO
        out.talismans[0].modifiers[0].grade = 99;
        expect(row.talismanLines[0].grade).toBe(1);
    });

    test('a fill adds the record; a stale row throws instead of overwriting another talisman', () => {
        const build = dto({ 1: A2 });
        const row = candidateFor(build, owned(M3), 2);
        const filled = applyTalismanCandidate(structuredClone(build), row);
        expect(filled.talismans.map((t) => t.slotIndex)).toEqual([1, 2]);
        const edited = dto({ 1: A2, 2: lines([ARMOR, 5]) });
        expect(() => applyTalismanCandidate(structuredClone(edited), row)).toThrow(/Analyze again/);
        expect(() => applyTalismanCandidate(dto(), { type: TALISMAN_SWAP })).toThrow(/Analyze again/);
    });

    test('through the engine rules: the belt scales the new lines and one Special counts once', () => {
        const medium = '/items/medium_talisman_belt';
        const bonuses = (build) =>
            computeTalismanBonuses({
                talismans: build.talismans,
                belt: {
                    itemHrid: build.equipment[BELT].hrid,
                    enhancementLevel: build.equipment[BELT].enhancementLevel,
                },
                itemDetailMap: BELT_ITEMS,
                modifierDetailMap: MODIFIERS,
                enhancementTable: TALISMAN_ENHANCEMENT_TABLE,
            });
        const build = dto({ 1: lines([ARMOR, 3]), 2: lines([FORTIFY, 2]) }, medium);
        const before = bonuses(build);
        // Armor G3 = 4 at Talisman Power 0.15
        expect(before.combat.armor).toBeCloseTo(4 * 1.15, 9);

        const swapArmor = candidateFor(build, owned(lines([ARMOR, 6])), 1);
        const swapped = bonuses(applyTalismanCandidate(structuredClone(build), swapArmor));
        expect(swapped.combat.armor).toBeCloseTo(8 * 1.15, 9);

        // A second copy of a Special line on another talisman adds nothing: Fortify counts once, at the higher grade
        // (G2 worn in slot 2, a spare G3 into slot 1: 0.02 at power 0.15, not the two summed)
        const swapFortify = candidateFor(build, owned(lines([FORTIFY, 3])), 1);
        const doubled = bonuses(applyTalismanCandidate(structuredClone(build), swapFortify));
        expect(doubled.combat.fortify).toBeCloseTo(0.02 * 1.15, 9);
        expect(doubled.combat.armor ?? 0).toBe(0);
    });
});

describe('budget keys', () => {
    const build = dto({ 1: A2, 2: lines([ARMOR, 4]) }, '/items/medium_talisman_belt');
    const rows = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
    const reroll = generateTalismanRerolls(build, gameData(), {
        rerolls: [
            {
                slot: 1,
                fromSig: lineSignature(A2),
                to: lines([FORTIFY, 2]),
                orbs: 3,
                coins: 100,
            },
        ],
    })[0];

    test('a swap into a slot conflicts with a reroll of the talisman in it; the worn slot is the group key', () => {
        const [slot1, slot2] = rows;
        expect(talismanConflictKeys(slot1)[0]).toBe('talisman_slot:1');
        expect(talismanConflictKeys(reroll)[0]).toBe('talisman_slot:1');
        expect(talismanConflictKeys(slot1).some((k) => talismanConflictKeys(reroll).includes(k))).toBe(true);
        expect(talismanConflictKeys(slot1).some((k) => talismanConflictKeys(slot2).includes(k))).toBe(true);
    });

    test('one spare cannot sit in two slots: the spare is a shared key; slots of different spares do not clash', () => {
        const other = generateTalismanSwaps(build, gameData(), inputsFor([owned(lines([MELEE, 5]))]));
        const mine = talismanConflictKeys(rows[0]).filter((k) => k.startsWith('talisman_spare:'));
        const theirs = talismanConflictKeys(other[1]).filter((k) => k.startsWith('talisman_spare:'));
        expect(mine).toHaveLength(1);
        expect(mine[0]).not.toBe(theirs[0]);
        expect(talismanConflictKeys(rows[0]).filter((k) => mine.includes(k))).toEqual(mine);
        expect(talismanConflictKeys(rows[1])).toContain(mine[0]);
    });

    test('two rerolls of one talisman share its slot key', () => {
        const [a, b] = generateTalismanRerolls(build, gameData(), {
            rerolls: [1, 2].map((grade) => ({
                slot: 1,
                fromSig: lineSignature(A2),
                to: lines([FORTIFY, grade]),
                orbs: 3,
                coins: 100,
            })),
        });
        expect(talismanConflictKeys(a)[0]).toBe(talismanConflictKeys(b)[0]);
    });

    test('a belt row claims every talisman slot', () => {
        expect(beltRowTalismanKeys()).toEqual(['talisman_slot:1', 'talisman_slot:2', 'talisman_slot:3']);
    });
});

describe('keys, notes and details', () => {
    const build = dto({ 1: A2 }, '/items/small_talisman_belt');
    const [swap] = generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)]));
    const [reroll] = generateTalismanRerolls(build, gameData(), {
        rerolls: [{ slot: 1, fromSig: lineSignature(A2), to: lines([FORTIFY, 2]), orbs: 3, coins: null }],
    });

    test('the assignment key tells every row apart by slot, what it replaces and what it becomes', () => {
        const other = generateTalismanSwaps(build, gameData(), inputsFor([owned(lines([MELEE, 4]))]))[0];
        expect(new Set([swap, reroll, other].map(talismanAssignmentKey)).size).toBe(3);
        expect(talismanAssignmentKey(swap)).not.toContain('undefined');
    });

    test('a reroll says its gain is a floor; a swap says it is owned; an unpriced reroll says why in orbs', () => {
        expect(talismanRowNote(reroll).title).toMatch(/target lines only/);
        expect(talismanRowNote(reroll).text).toBe('floor');
        expect(talismanRowNote(swap).text).toBe('owned');
        expect(talismanCostSentence(reroll, null)).toMatch(/no market price/);
        expect(talismanCostSentence(swap, 0)).toMatch(/already own/);
        expect(talismanCostDetail(reroll).unpriced).toBeTruthy();
        expect(talismanCostDetail(swap).unpriced).toBeUndefined();
    });

    test('every way a run can end has a sentence', () => {
        const base = inputsFor([]);
        expect(talismanRunNote(null, 0, 0)).toBeNull();
        expect(talismanRunNote({ ...base, rerollStatus: 'no_ranking' }, 2, 0)).toMatch(/Talisman lines/);
        expect(talismanRunNote({ ...base, rerollStatus: 'stale' }, 2, 0)).toMatch(/out of date/);
        expect(talismanRunNote({ ...base, rerollStatus: 'other_player' }, 2, 0)).toMatch(/another player/);
        expect(talismanRunNote({ ...base, rerollStatus: 'stopped' }, 2, 0)).toMatch(/Stopped/);
        expect(talismanRunNote({ ...base, rerollStatus: 'nothing' }, 0, 0)).toMatch(/No spare combat talismans/);
        expect(talismanRunNote({ ...base, rerollStatus: 'ready' }, 1, 2)).toBeNull();
    });

    test('lines read by name, with a fallback for a line the table lacks', () => {
        expect(linesText(AM, MODIFIERS)).toBe('Armor G1, Melee Damage G1');
        expect(linesText(lines(['/talisman_modifiers/new_thing', 2]), {})).toBe('New thing G2');
        expect(linesText([], MODIFIERS)).toBe('no lines');
    });
});

describe('rows pooled over a labyrinth run', () => {
    const spare = [{ hrid: ARMOR, grade: 6 }];
    const pooled = (build, records) => {
        const inputs = buildTalismanInputs({ ownedRecords: records, modifierDetailMap: MODIFIERS, rerolls: null });
        return generateTalismanCandidates(build, gameData(), inputs, { isSelf: true }).map((c) =>
            pooledTalismanCandidate(c, inputs, MODIFIERS)
        );
    };

    test('the row finds its talisman in whichever slot each loadout keeps it', () => {
        const row = pooled(dto({ 1: A2 }), [owned(A2, { slotIndex: 1 }), owned(spare)]).find((c) => c.replacesSig);
        expect(row.talismanSlot).toBeUndefined();
        const other = dto({ 1: M3, 3: A2 });
        expect(talismanForDTO(row, other, gameData()).talismanSlot).toBe(3);
        applyTalismanCandidate(other, row);
        expect(other.talismans.find((t) => t.slotIndex === 3).modifiers).toEqual(spare);
        // A loadout without it, with no belt, or already wearing the only copy
        expect(talismanForDTO(row, dto({ 1: M3 }), gameData())).toBeNull();
        expect(talismanForDTO(row, { equipment: {}, talismans: [] }, gameData())).toBeNull();
        expect(talismanForDTO(row, dto({ 1: A2, 2: spare }), gameData())).toBeNull();
        expect(() => applyTalismanCandidate(dto({ 1: M3 }), row)).toThrow(/Analyze again/);
    });

    test('an empty socket is one the belt has: a full Medium belt has none', () => {
        const row = pooled(dto({ 1: A2 }), [owned(A2, { slotIndex: 1 }), owned(spare)]).find((c) => !c.replacesSig);
        expect(talismanForDTO(row, dto({ 1: A2 }), gameData()).talismanSlot).toBe(2);
        const full = dto({ 1: A2, 2: M3 }, '/items/medium_talisman_belt');
        expect(talismanForDTO(row, full, gameData())).toBeNull();
    });

    test('one key per change over every loadout, and clashes follow the talisman, not the slot', () => {
        const records = [owned(A2, { slotIndex: 1 }), owned(spare)];
        const one = pooled(dto({ 1: A2 }), records).find((c) => c.replacesSig);
        const two = pooled(dto({ 3: A2 }), records).find((c) => c.replacesSig);
        expect(talismanAssignmentKey(one)).toBe(talismanAssignmentKey(two));
        expect(one.description).toBe(two.description);
        const keys = talismanConflictKeys(one);
        expect(keys).toEqual([pooledWornKey(lineSignature(A2)), `talisman_spare:${lineSignature(spare)}`]);
        const reroll = { type: TALISMAN_REROLL, talismanPooled: true, replacesSig: lineSignature(spare) };
        // Rerolling a talisman uses up the lines a swap would move
        expect(talismanConflictKeys(reroll).some((key) => keys.includes(key))).toBe(true);
    });
});

describe('the checkpoint view of the inputs', () => {
    test('lines only: a reroll price moving between a run and its resume changes nothing', () => {
        const base = (coins) =>
            inputsFor([owned(M3)], {
                rerolls: {
                    rerollStatus: 'ready',
                    rerolls: [{ slot: 1, fromSig: lineSignature(A2), to: lines([FORTIFY, 2]), orbs: 3, coins }],
                },
            });
        expect(talismanInputsSignature(base(100))).toEqual(talismanInputsSignature(base(999)));
        const other = inputsFor([owned(M3), owned(A2)]);
        expect(talismanInputsSignature(other)).not.toEqual(talismanInputsSignature(base(100)));
        expect(talismanInputsSignature(null)).toBeNull();
    });
});

describe('saved results', () => {
    test('a row survives JSON as a saved result does, and still applies and keys', () => {
        const build = dto({ 1: A2 }, '/items/small_talisman_belt');
        const rows = [
            ...generateTalismanSwaps(build, gameData(), inputsFor([owned(M3)])),
            ...generateTalismanRerolls(build, gameData(), {
                rerolls: [{ slot: 1, fromSig: lineSignature(A2), to: lines([FORTIFY, 2]), orbs: 3, coins: null }],
            }),
        ];
        const revived = JSON.parse(JSON.stringify(rows));
        expect(revived).toEqual(rows);
        for (let i = 0; i < rows.length; i++) {
            expect(talismanAssignmentKey(revived[i])).toBe(talismanAssignmentKey(rows[i]));
            const applied = applyTalismanCandidate(structuredClone(build), revived[i]);
            expect(applied.talismans[0].modifiers).toEqual(rows[i].talismanLines);
            expect(talismanRowNote(revived[i])).toEqual(talismanRowNote(rows[i]));
        }
        // An unpriced reroll keeps its null through the round trip: it is not turned into a free row
        expect(revived[1].cost).toBeNull();
        expect(ownedCombatTalismans([owned(M3)], MODIFIERS)).toHaveLength(1);
    });
});
