import { describe, test, expect, vi } from 'vitest';
import {
    BELT_ITEMS,
    MODIFIER_DETAILS,
    TALISMAN_ENHANCEMENT_TABLE,
    talisman,
} from '../__fixtures__/talisman-bonuses.js';

vi.mock('./game-server.js', () => ({ isTestServer: () => true }));

const {
    computeTalismanBonuses,
    describeSimTalismans,
    deadSpecialLines,
    scaleTalismanModifier,
    isRemovedTalismanLine,
    talismanLineName,
    talismanLineText,
    REMOVED_LINE_LABEL,
} = await import('./talisman-bonuses.js');
const { linesText } = await import('../features/combat-sim/talisman-upgrade-candidates.js');
const { checkLoadoutTalismans } = await import('./loadout-talisman-check.js');

// The 2026-12-21 patch deleted every per-skill rare find, essence find and challenge success line; a talisman
// that held one keeps it (live: character 32030, talisman 9790, foraging_essence_find G3)
const GONE = '/talisman_modifiers/foraging_essence_find';
const base = {
    itemDetailMap: BELT_ITEMS,
    modifierDetailMap: MODIFIER_DETAILS,
    enhancementTable: TALISMAN_ENHANCEMENT_TABLE,
};
const large10 = { itemHrid: '/items/large_talisman_belt', enhancementLevel: 10 };
const withGone = () => {
    const t = talisman(1, 1, [['milking_speed', 2]]);
    t.modifiers.unshift({ hrid: GONE, grade: 3 });
    return t;
};

describe('a line the game deleted', () => {
    test('is told apart from a known one, and only when the table is loaded', () => {
        expect(isRemovedTalismanLine(GONE, MODIFIER_DETAILS)).toBe(true);
        expect(isRemovedTalismanLine('/talisman_modifiers/milking_speed', MODIFIER_DETAILS)).toBe(false);
        expect(isRemovedTalismanLine(GONE, {})).toBe(false);
        expect(isRemovedTalismanLine(GONE, null)).toBe(false);
    });

    test('gets the removed label, never the raw hrid; a known line keeps its name', () => {
        expect(talismanLineName(GONE, MODIFIER_DETAILS)).toBe(REMOVED_LINE_LABEL);
        expect(talismanLineText({ hrid: GONE, grade: 3 }, MODIFIER_DETAILS)).toBe(REMOVED_LINE_LABEL);
        const known = '/talisman_modifiers/milking_speed';
        expect(talismanLineName(known, MODIFIER_DETAILS)).toBe(MODIFIER_DETAILS[known].name);
        expect(talismanLineName(GONE, {})).toBe(GONE);
    });

    test('adds nothing to the bonuses and does not hide the normal line beside it', () => {
        const plain = computeTalismanBonuses({
            ...base,
            belt: large10,
            talismans: [talisman(1, 1, [['milking_speed', 2]])],
        });
        const out = computeTalismanBonuses({ ...base, belt: large10, talismans: [withGone()] });
        expect(out.noncombat).toEqual(plain.noncombat);
        expect(out.noncombat.milkingSpeed).toBeCloseTo(0.05661, 10);
        expect(Object.keys(out.noncombat)).not.toContain('foragingEssenceFind');
    });

    test('has no scaled value, is no dead Special copy, and is left out of the sim description', () => {
        expect(scaleTalismanModifier({ hrid: GONE, grade: 3 }, MODIFIER_DETAILS, 0.258)).toBeNull();
        expect(deadSpecialLines([withGone(), { ...withGone(), slotIndex: 2 }], MODIFIER_DETAILS)).toEqual([]);
        const [slot] = describeSimTalismans(
            [withGone()],
            large10,
            BELT_ITEMS,
            MODIFIER_DETAILS,
            TALISMAN_ENHANCEMENT_TABLE
        );
        expect(slot.lines).toHaveLength(1);
    });

    test('is labeled in the candidate text instead of a made-up name', () => {
        const text = linesText(
            [
                { hrid: GONE, grade: 3 },
                { hrid: '/talisman_modifiers/milking_speed', grade: 2 },
            ],
            MODIFIER_DETAILS
        );
        expect(text).toBe(`${REMOVED_LINE_LABEL}, ${MODIFIER_DETAILS['/talisman_modifiers/milking_speed'].name} G2`);
    });

    test('raises no loadout warning of its own', () => {
        const owned = [{ ...withGone(), id: 9790, talismanTypeHrid: '/talisman_types/skilling' }];
        const out = checkLoadoutTalismans({
            loadout: { talismanIds: { 1: 9790 }, name: 'x' },
            ownedTalismans: owned,
            itemDetailMap: BELT_ITEMS,
            modifierDetailMap: MODIFIER_DETAILS,
        });
        expect(out.some((w) => w.code === 'duplicate')).toBe(false);
    });
});
