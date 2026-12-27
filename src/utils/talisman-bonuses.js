/**
 * Talisman bonuses
 *
 * A character wears a Talisman Belt, the belt has 1 to 3 slots,
 * and each slotted talisman carries up to four modifier lines, each with a grade from 1 to 6. A line's value is
 * `gradeValues[grade - 1] * (1 + talismanPower)`, where talismanPower comes from the worn belt
 * (`combatStats.talismanPower + combatEnhancementBonuses.talismanPower * steps(level)`).
 *
 * The server's own totals (`characterData.noncombatStats`, `character_stats_updated`) already include talismans.
 * This module exists for the readers that rebuild skilling bonuses from equipment instead; they get the talisman
 * share through the equipment Map they already pass around (see {@link attachTalismanBonuses}), so a reader that
 * reads server totals never calls it and cannot double count.
 *
 * Everything here returns an empty result on a live server and whenever there is no belt or no talisman.
 */

import { hasTalismanData } from './patch-markers.js';
import { enhancementSteps } from './enhancement-steps.js';
import { getItemDetailResolved } from './talisman-belt-aliases.js';

/** The item location a Talisman Belt is worn in */
export const BELT_LOCATION = '/item_locations/belt';

/** The talisman type whose lines the combat sims model */
export const COMBAT_TALISMAN_TYPE = '/talisman_types/combat';

/** The `talismanModifierDetailMap` target hrids */
const TARGET_NONCOMBAT = '/talisman_modifier_targets/noncombat_stat';
const TARGET_COMBAT = '/talisman_modifier_targets/combat_stat';
const TARGET_BUFF = '/talisman_modifier_targets/buff';

/**
 * The group of the talisman-only Special lines, from the game data. Combat: Echo, Fortify, Overkill, Shatter, Smite,
 * Consistency. Skilling: Abundance, Conservation, Epiphany, Invigoration, Prosperity.
 */
export const SPECIAL_GROUP = '/talisman_modifier_groups/special';

/** The stat names of the combat Special lines (what their `keys` feed, first letter lowercased) */
export const SPECIAL_MECHANIC_STATS = Object.freeze(['echo', 'smite', 'shatter', 'fortify', 'overkill', 'consistency']);

/**
 * The skilling Special lines (test patch 2026-11-20), as the stat names their `keys` feed. Each rides on the equipment
 * Map under `noncombat` like any gear stat, and only ever as a chance (a fraction), so a reader takes it with
 * {@link talismanStat}.
 * - abundance: chance to triple the resources a gathering action gathers
 * - conservation: chance to keep a catalyst or protection item that would be consumed
 * - epiphany: chance of double XP on a skilling action
 * - invigoration: chance to double the effects of the active drinks on a cooking or brewing action
 * - prosperity: chance to also get coins equal to the vendor value of the items produced
 *   (Cheesesmithing, Crafting and Tailoring)
 */
export const SKILLING_SPECIAL_STATS = Object.freeze({
    abundance: 'abundance',
    conservation: 'conservation',
    epiphany: 'epiphany',
    invigoration: 'invigoration',
    prosperity: 'prosperity',
});

/** The action types Prosperity pays coins on */
export const PROSPERITY_ACTION_TYPES = Object.freeze([
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
]);

/** The action types Invigoration doubles drinks on */
export const INVIGORATION_ACTION_TYPES = Object.freeze(['/action_types/cooking', '/action_types/brewing']);

/**
 * The Drink Concentration to read a drink's effects with on this action. Invigoration (a chance to double the active
 * drinks' effects on a cooking or brewing action) is two outcomes, not an average: with chance p the effects are twice
 * what they are (2 x (1 + Drink Concentration) - 1 as a concentration, on top of Drink Concentration), otherwise as
 * they are. Efficiency clamps level efficiency at 0 and the profit multiplies efficiency by Gourmet, so a reader that
 * is not linear evaluates each outcome and weights the results (see {@link drinkOutcomes}, {@link mixOutcomes}).
 * Only the effects take it: what a drink costs (drinks per hour, which Drink Concentration shortens) keeps the plain
 * Drink Concentration.
 * @param {Map|null|undefined} equipment - The equipment Map the talisman share rides on
 * @param {string} actionTypeHrid
 * @param {number} drinkConcentration - Plain Drink Concentration, as a decimal
 * @param {'normal'|'doubled'} [outcome] - One outcome; left out, the expected concentration (1 + p) x (1 + DC) - 1,
 *   right only for a reader that is linear in every drink effect (a Gourmet or Artisan figure on its own)
 * @returns {number} The concentration for effects, as a decimal
 */
export function drinkEffectConcentration(equipment, actionTypeHrid, drinkConcentration, outcome) {
    if (!INVIGORATION_ACTION_TYPES.includes(actionTypeHrid)) return drinkConcentration;
    if (outcome === 'normal') return drinkConcentration;
    if (outcome === 'doubled') return 2 * (1 + drinkConcentration) - 1;
    return (1 + drinkConcentration) * (1 + talismanStat(equipment, SKILLING_SPECIAL_STATS.invigoration)) - 1;
}

/**
 * The outcomes of Invigoration for an action, with their chances: one outcome ('normal', weight 1) when it does not
 * apply, else 'normal' (1 - p) and 'doubled' (p).
 * @param {Map|null|undefined} equipment
 * @param {string} actionTypeHrid
 * @returns {Array<{outcome: 'normal'|'doubled', weight: number}>}
 */
export function drinkOutcomes(equipment, actionTypeHrid) {
    const chance = INVIGORATION_ACTION_TYPES.includes(actionTypeHrid)
        ? Math.min(1, Math.max(0, talismanStat(equipment, SKILLING_SPECIAL_STATS.invigoration)))
        : 0;
    if (!(chance > 0)) return [{ outcome: 'normal', weight: 1 }];
    return [
        { outcome: 'normal', weight: 1 - chance },
        { outcome: 'doubled', weight: chance },
    ];
}

const isPlainObject = (value) =>
    Boolean(value) && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/** How an array entry is matched across outcomes: by item or name when it has one, else by position */
const entryKey = (entry, index) =>
    isPlainObject(entry) ? (entry.itemHrid ?? entry.hrid ?? entry.itemName ?? entry.name ?? index) : index;

/**
 * Weight the results of several outcomes: numbers are averaged by weight, plain objects field by field, arrays of
 * plain objects entry by entry (matched by itemHrid, hrid, itemName or name, else by position; an entry an outcome
 * lacks counts 0 there), and anything else (arrays of strings, Maps, strings, flags) is taken from the first outcome.
 * The results must have the same shape.
 * @param {Array<{weight: number, value: *}>} parts
 * @returns {*}
 */
export function mixOutcomes(parts) {
    if (parts.length === 1) return parts[0].value;
    const first = parts.find((part) => part.value !== undefined)?.value;
    if (typeof first === 'number') {
        return parts.reduce((sum, part) => sum + part.weight * (Number.isFinite(part.value) ? part.value : 0), 0);
    }
    if (isPlainObject(first)) {
        const out = {};
        for (const key of Object.keys(first)) {
            out[key] = mixOutcomes(parts.map((part) => ({ weight: part.weight, value: part.value?.[key] })));
        }
        return out;
    }
    if (Array.isArray(first) && first.some(isPlainObject)) {
        const keys = [];
        const byPart = parts.map((part) => {
            const map = new Map();
            (Array.isArray(part.value) ? part.value : []).forEach((entry, index) => {
                const key = entryKey(entry, index);
                if (!map.has(key)) map.set(key, entry);
                if (!keys.includes(key)) keys.push(key);
            });
            return map;
        });
        return keys.map((key) =>
            mixOutcomes(parts.map((part, i) => ({ weight: part.weight, value: byPart[i].get(key) })))
        );
    }
    return first;
}

/**
 * Whether a modifier detail is a Special line: in the Special group, or feeding one of the five mechanic stats
 * (so a table without group labels still reads right). The one test every reader uses. Measured on the test server (2026-11-13): a second copy of a
 * Special line on another worn talisman adds nothing (Fortify G2 at power 0.15 reads 0.01725 with one copy or two),
 * while regular lines on several talismans add up.
 * @param {Object|null|undefined} detail - A `talismanModifierDetailMap` entry
 * @returns {boolean}
 */
export function isSpecialModifierDetail(detail) {
    if (!detail) return false;
    return (
        detail.groupHrid === SPECIAL_GROUP ||
        (detail.keys || []).some((key) => {
            const stat = talismanStatName(key);
            return SPECIAL_MECHANIC_STATS.includes(stat) || Object.hasOwn(SKILLING_SPECIAL_STATS, stat);
        })
    );
}

/**
 * The Special lines that count for nothing: a second copy of a Special line on a worn talisman adds nothing, so the
 * highest grade counts and, at equal grades, the lowest slot (which copy the game counts at equal grades is
 * unmeasured; the value is the same either way).
 * @param {Array<Object>} talismans - Records ({slotIndex, modifiers:[{hrid, grade}]})
 * @param {Object} modifierDetailMap - `talismanModifierDetailMap`
 * @param {number} [maxSlot] - Slots beyond this are not worn and are ignored
 * @returns {Array<{slotIndex: number, lineIndex: number, hrid: string, winnerSlot: number}>}
 */
export function deadSpecialLines(talismans, modifierDetailMap, maxSlot = Infinity) {
    if (!Array.isArray(talismans) || !modifierDetailMap) return [];
    const byHrid = new Map();
    const ordered = talismans
        .filter((t) => t && Number.isInteger(t.slotIndex) && t.slotIndex >= 1 && t.slotIndex <= maxSlot)
        .sort((a, b) => a.slotIndex - b.slotIndex);
    const seenSlots = new Set();
    for (const talisman of ordered) {
        // A second record in one slot is ignored, as the engine ignores it
        if (seenSlots.has(talisman.slotIndex)) continue;
        seenSlots.add(talisman.slotIndex);
        (Array.isArray(talisman.modifiers) ? talisman.modifiers : []).forEach((modifier, lineIndex) => {
            if (!isSpecialModifierDetail(modifierDetailMap[modifier?.hrid])) return;
            const grade = Math.floor(Number(modifier.grade));
            if (!(grade >= 1)) return;
            const list = byHrid.get(modifier.hrid) || [];
            list.push({ slotIndex: talisman.slotIndex, lineIndex, hrid: modifier.hrid, grade });
            byHrid.set(modifier.hrid, list);
        });
    }
    const dead = [];
    for (const list of byHrid.values()) {
        if (list.length < 2) continue;
        let winner = list[0];
        for (const copy of list) if (copy.grade > winner.grade) winner = copy;
        for (const copy of list) {
            if (copy !== winner) {
                dead.push({
                    slotIndex: copy.slotIndex,
                    lineIndex: copy.lineIndex,
                    hrid: copy.hrid,
                    winnerSlot: winner.slotIndex,
                });
            }
        }
    }
    return dead;
}

/**
 * Add scaled lines into per-name totals by the measured stacking rule: regular lines sum, copies of one Special
 * line count once, at the highest value among them. Keep one instance per result and call `finish` last.
 * @returns {{add: Function, finish: Function}}
 */
export function createLineAccumulator() {
    // Special line key -> the best copy so far
    const best = new Map();
    return {
        /**
         * @param {Object} into - The bucket (name -> total) the line adds to
         * @param {string[]} names - Stat names the line feeds
         * @param {number} value - The scaled value
         * @param {boolean} special - Whether the line is a Special line
         * @param {string} key - The line's identity (its hrid)
         */
        add(into, names, value, special, key) {
            if (!special) {
                for (const name of names) into[name] = (into[name] || 0) + value;
                return;
            }
            const have = best.get(key);
            if (!have || value > have.value) best.set(key, { into, names, value });
        },
        /** Add the best copy of each Special line into its bucket */
        finish() {
            for (const { into, names, value } of best.values()) {
                for (const name of names) into[name] = (into[name] || 0) + value;
            }
        },
    };
}

/**
 * @returns {{noncombat: Object, buffs: Object, combat: Object}} A fresh empty result
 */
export function emptyTalismanBonuses() {
    return { noncombat: {}, buffs: {}, combat: {} };
}

/**
 * Whether a result carries nothing.
 * @param {{noncombat?: Object, buffs?: Object, combat?: Object}|null|undefined} bonuses
 * @returns {boolean}
 */
export function isEmptyTalismanBonuses(bonuses) {
    return (
        !bonuses ||
        (Object.keys(bonuses.noncombat || {}).length === 0 &&
            Object.keys(bonuses.buffs || {}).length === 0 &&
            Object.keys(bonuses.combat || {}).length === 0)
    );
}

/**
 * The belt's Talisman Power: `talismanPower + steps(level) * enhancement bonus`, the same way the game adds
 * a worn item's enhancement bonus (the table counts steps, 2% of the base each, not fractions).
 * @param {{itemHrid: string, enhancementLevel?: number}|null} belt - The worn belt
 * @param {Object} itemDetailMap - Item details from init_client_data
 * @param {number[]|undefined} enhancementTable - `enhancementLevelTotalBonusMultiplierTable`
 * @returns {number} Fraction (0.258 for a Large belt +10); 0 for no belt
 */
export function getTalismanPower(belt, itemDetailMap, enhancementTable) {
    const detail = belt?.itemHrid ? getItemDetailResolved(itemDetailMap, belt.itemHrid)?.equipmentDetail : null;
    if (!detail) return 0;
    const base = detail.combatStats?.talismanPower || 0;
    const perStep = detail.combatEnhancementBonuses?.talismanPower || 0;
    return base + enhancementSteps(belt.enhancementLevel || 0, enhancementTable) * perStep;
}

/**
 * How many talisman slots the worn belt gives (0 for no belt).
 * @param {{itemHrid: string}|null} belt
 * @param {Object} itemDetailMap
 * @returns {number}
 */
export function getBeltSlotCount(belt, itemDetailMap) {
    const detail = belt?.itemHrid ? getItemDetailResolved(itemDetailMap, belt.itemHrid)?.equipmentDetail : null;
    const slots = detail?.combatStats?.talismanSlots;
    return Number.isFinite(slots) && slots > 0 ? Math.floor(slots) : 0;
}

/**
 * The talismans that sit in a slot the belt has: what the game does with one past them is not measured, and no
 * figure counts it. All of them when the belt's slots are not known (no belt, or one the data does not list).
 * @param {Array<{slotIndex: number}>} talismans
 * @param {string|null|undefined} beltHrid
 * @param {Object} itemDetailMap
 * @returns {Array<Object>}
 */
export function withinBeltSlots(talismans, beltHrid, itemDetailMap) {
    const slots = beltHrid ? getBeltSlotCount({ itemHrid: beltHrid }, itemDetailMap) : 0;
    return slots ? talismans.filter((t) => t.slotIndex <= slots) : talismans;
}

/** What a talisman line the game has deleted is called (the game shows it blank, with no effect, until rerolled) */
export const REMOVED_LINE_LABEL = 'Removed line (no effect)';

/**
 * Whether a held line is one a patch deleted: the game's table is loaded and no longer lists it. An empty or missing
 * table (an older server) says nothing, so no line reads as removed there.
 * @param {string} hrid
 * @param {Object|null|undefined} modifierDetailMap - `talismanModifierDetailMap`
 * @returns {boolean}
 */
export function isRemovedTalismanLine(hrid, modifierDetailMap) {
    if (!hrid || !modifierDetailMap || typeof modifierDetailMap !== 'object') return false;
    return Object.keys(modifierDetailMap).length > 0 && !modifierDetailMap[hrid];
}

/**
 * The name a held line shows: the game's own name, the removed-line label for a deleted one, else the hrid.
 * @param {string} hrid
 * @param {Object|null|undefined} modifierDetailMap - `talismanModifierDetailMap`
 * @returns {string}
 */
export function talismanLineName(hrid, modifierDetailMap) {
    const name = modifierDetailMap?.[hrid]?.name;
    if (name) return name;
    return isRemovedTalismanLine(hrid, modifierDetailMap) ? REMOVED_LINE_LABEL : String(hrid ?? '');
}

/**
 * "Name G3" for a held line; a deleted line has no grade worth showing.
 * @param {{hrid: string, grade: number}} modifier
 * @param {Object|null|undefined} modifierDetailMap
 * @returns {string}
 */
export function talismanLineText(modifier, modifierDetailMap) {
    if (isRemovedTalismanLine(modifier?.hrid, modifierDetailMap)) return REMOVED_LINE_LABEL;
    return `${talismanLineName(modifier?.hrid, modifierDetailMap)} G${modifier?.grade}`;
}

/**
 * One modifier line's scaled value, or null for a line the game tables do not describe.
 * @param {{hrid: string, grade: number}} modifier - A line of a talisman record
 * @param {Object} modifierDetailMap - `talismanModifierDetailMap`
 * @param {number} power - Talisman Power
 * @returns {{detail: Object, value: number}|null}
 */
export function scaleTalismanModifier(modifier, modifierDetailMap, power) {
    const detail = modifier?.hrid ? modifierDetailMap?.[modifier.hrid] : null;
    if (!detail || !Array.isArray(detail.gradeValues)) return null;
    const grade = Math.floor(Number(modifier.grade));
    if (!(grade >= 1 && grade <= detail.gradeValues.length)) return null;
    const base = detail.gradeValues[grade - 1];
    if (!Number.isFinite(base)) return null;
    return { detail, value: base * (1 + power) };
}

/**
 * The stat name a modifier key feeds: the key with its first letter lowercased
 * (`MilkingSpeed` becomes `milkingSpeed`, the name gear uses in `noncombatStats`).
 * @param {string} key
 * @returns {string}
 */
export function talismanStatName(key) {
    return key ? key.charAt(0).toLowerCase() + key.slice(1) : key;
}

/**
 * Add a talisman list's bonuses up. Regular lines sum across talismans; copies of one Special line count once, at
 * the highest grade (measured).
 *
 * @param {Object} params
 * @param {Array<Object>} params.talismans - Talisman records ({slotIndex, modifiers:[{hrid, grade}]}). Slots the
 *   belt does not have, and unslotted records, are ignored
 * @param {{itemHrid: string, enhancementLevel?: number}|null} params.belt - The worn belt; none means nothing
 * @param {Object} params.itemDetailMap - Item details from init_client_data
 * @param {Object} params.modifierDetailMap - `talismanModifierDetailMap` from init_client_data
 * @param {number[]} [params.enhancementTable] - `enhancementLevelTotalBonusMultiplierTable`
 * @returns {{noncombat: Object, buffs: Object, combat: Object}} Empty without talisman data
 */
export function computeTalismanBonuses({ talismans, belt, itemDetailMap, modifierDetailMap, enhancementTable }) {
    const result = emptyTalismanBonuses();
    if (!hasTalismanData(modifierDetailMap)) return result;
    if (!belt?.itemHrid || !Array.isArray(talismans) || talismans.length === 0) return result;
    if (!itemDetailMap) return result;

    const slots = getBeltSlotCount(belt, itemDetailMap);
    if (slots === 0) return result;
    const power = getTalismanPower(belt, itemDetailMap, enhancementTable);
    const accumulator = createLineAccumulator();
    // A second record in one slot counts for nothing, as in the combat engine and {@link deadSpecialLines} (a pasted or
    // imported build can hold two); the live list never does
    const seenSlots = new Set();

    for (const talisman of talismans) {
        const slot = talisman?.slotIndex;
        if (!Number.isInteger(slot) || slot < 1 || slot > slots || seenSlots.has(slot)) continue;
        seenSlots.add(slot);
        for (const modifier of talisman.modifiers || []) {
            const scaled = scaleTalismanModifier(modifier, modifierDetailMap, power);
            if (!scaled) continue;
            const { detail, value } = scaled;
            const into =
                detail.targetHrid === TARGET_NONCOMBAT
                    ? result.noncombat
                    : detail.targetHrid === TARGET_COMBAT
                      ? result.combat
                      : detail.targetHrid === TARGET_BUFF
                        ? result.buffs
                        : null;
            if (!into) continue;
            const names = (detail.keys || []).map((key) =>
                detail.targetHrid === TARGET_BUFF ? key : talismanStatName(key)
            );
            accumulator.add(into, names, value, isSpecialModifierDetail(detail), modifier.hrid);
        }
    }
    accumulator.finish();
    return result;
}

/**
 * The slotted talismans a loadout's `talismanIdMap` names, resolved against what the character owns.
 * `{"1": 2624, "2": 0, "3": 0}`: string slot keys, 0 for an empty slot. An id no longer owned is skipped; a
 * loadout with no map names none. The record's own slotIndex is replaced by the loadout's slot.
 * @param {Object|null|undefined} talismanIdMap - A loadout's map
 * @param {Array<Object>} ownedTalismans - `dataManager.getCharacterTalismans()`
 * @returns {Array<Object>} Records with `slotIndex` set to the loadout's slot
 */
export function resolveLoadoutTalismans(talismanIdMap, ownedTalismans) {
    if (!talismanIdMap || typeof talismanIdMap !== 'object' || !Array.isArray(ownedTalismans)) return [];
    const byId = new Map(ownedTalismans.map((row) => [String(row.id), row]));
    const out = [];
    for (const [slotKey, id] of Object.entries(talismanIdMap)) {
        const slot = Number(slotKey);
        if (!Number.isInteger(slot) || slot < 1 || !id) continue;
        const owned = byId.get(String(id));
        if (owned) out.push({ ...owned, slotIndex: slot });
    }
    return out;
}

/**
 * The talismans slotted after a loadout is put on over the slotted ones (measured live): a map with every slot blank
 * unslots them all, a map naming some slots keeps what is in the others, and a loadout with no map (saved before
 * talismans, or a server without them) says nothing, so the slotted ones stay. A talisman the map puts in one slot
 * leaves the slot it was in.
 *
 * @param {Object<string, number>|null|undefined} talismanIdMap - A loadout's map; 0 is a blank slot
 * @param {Array<Object>|null|undefined} slotted - `dataManager.getSlottedTalismans()` of the loadout's own character
 * @returns {Object<string, number>} Slot to talisman id, the shape of a loadout's map
 */
export function talismanIdsAfterLoadout(talismanIdMap, slotted) {
    const worn = (slotted || []).map((row) => [String(row.slotIndex), row.id]);
    const slots = Object.entries(talismanIdMap || {});
    if (!slots.length) return Object.fromEntries(worn);
    const chosen = slots.filter(([, id]) => id);
    if (!chosen.length) return {};
    const moved = new Set(chosen.map(([, id]) => String(id)));
    return Object.fromEntries([...worn.filter(([, id]) => !moved.has(String(id))), ...chosen]);
}

/**
 * The unscaled form of a talisman list that a sim player carries: slot and modifier lines only. The scaled
 * values depend on the belt, which the editor can change, so they are worked out where they are used.
 * @param {Array<Object>} talismans - Talisman records
 * @returns {Array<{slotIndex: number, modifiers: Array<{hrid: string, grade: number}>}>}
 */
export function toSimTalismans(talismans) {
    // Pasted or imported builds can hold anything: skip records that are not objects, and lines that are not
    // objects with a string hrid, rather than throwing out of the DTO build
    return (Array.isArray(talismans) ? talismans : [])
        .filter((t) => t && typeof t === 'object')
        .map((t) => ({
            slotIndex: t.slotIndex,
            modifiers: (Array.isArray(t.modifiers) ? t.modifiers : [])
                .filter((m) => m && typeof m === 'object' && typeof m.hrid === 'string')
                .map((m) => ({ hrid: m.hrid, grade: m.grade })),
        }));
}

/**
 * One scaled line's value as text: `+3.77%` (percent lines in percent).
 * @param {{detail: Object, value: number}} scaled - From {@link scaleTalismanModifier}
 * @returns {string}
 */
export function describeScaledValue(scaled) {
    const trim = (n) => String(Number(n.toFixed(2)));
    const shown = scaled.detail.isPercent ? `${trim(scaled.value * 100)}%` : trim(scaled.value);
    return `${scaled.value > 0 ? '+' : ''}${shown}`;
}

/**
 * One scaled line as text: `Name +value`.
 * @param {{detail: Object, value: number}} scaled - From {@link scaleTalismanModifier}
 * @returns {string}
 */
export function describeScaledLine(scaled) {
    return `${scaled.detail.name} ${describeScaledValue(scaled)}`;
}

/**
 * A sim player's talismans as text lines for display, scaled by the belt it wears: one entry per slotted
 * talisman the belt has room for, each with `Name +value` lines. Empty without talisman data or a belt.
 * @param {Array<Object>|null|undefined} talismans - `dto.talismans`
 * @param {{itemHrid: string, enhancementLevel?: number}|null} belt
 * @param {Object} itemDetailMap
 * @param {Object} modifierDetailMap
 * @param {number[]} [enhancementTable]
 * @returns {Array<{slotIndex: number, lines: string[]}>}
 */
export function describeSimTalismans(talismans, belt, itemDetailMap, modifierDetailMap, enhancementTable) {
    if (!hasTalismanData(modifierDetailMap) || !belt?.itemHrid || !Array.isArray(talismans)) return [];
    const slots = getBeltSlotCount(belt, itemDetailMap);
    const power = getTalismanPower(belt, itemDetailMap, enhancementTable);
    const out = [];
    const seenSlots = new Set();
    for (const talisman of [...talismans].sort((x, y) => (x?.slotIndex || 0) - (y?.slotIndex || 0))) {
        const slot = talisman?.slotIndex;
        if (!Number.isInteger(slot) || slot < 1 || slot > slots || seenSlots.has(slot)) continue;
        seenSlots.add(slot);
        const lines = [];
        for (const modifier of talisman.modifiers || []) {
            const scaled = scaleTalismanModifier(modifier, modifierDetailMap, power);
            if (!scaled) continue;
            lines.push(describeScaledLine(scaled));
        }
        out.push({ slotIndex: slot, lines });
    }
    return out;
}

/**
 * The slotted talismans another player's shared data lists (`profile.slottedTalismans`, and the same field
 * on a shared loadout): `[{talismanTypeHrid, modifiers:[{hrid, grade}], slotIndex 1..3}]`, no id, only slotted
 * ones. Read defensively: a record that is not a slotted one with a usable line list is dropped.
 * @param {*} list - The field as the wire sent it
 * @returns {Array<{slotIndex: number, modifiers: Array<{hrid: string, grade: number}>}>|null} Null when the
 *   field is absent or not a list (the sender said nothing), an array (possibly empty) when it is one
 */
export function sharedSlottedTalismans(list) {
    if (!Array.isArray(list)) return null;
    return toSimTalismans(
        list.filter((t) => t && Number.isInteger(t.slotIndex) && t.slotIndex >= 1 && Array.isArray(t.modifiers))
    ).map((t) => ({
        ...t,
        modifiers: t.modifiers.filter((m) => typeof m.hrid === 'string' && Number.isFinite(m.grade)),
    }));
}

/**
 * The slotted combat talismans of a character, in the shape the Shykai combat sim imports
 * (`slottedTalismans`): `[{talismanTypeHrid, modifiers:[{hrid, grade}], slotIndex}]`, sorted by slot. Works on
 * the owned list (`characterTalismans`) and on a shared profile's `slottedTalismans` alike. Unslotted
 * talismans and every non-combat type (skilling) are left out; the sim only models combat lines.
 * @param {*} list - The field as the wire sent it
 * @returns {Array<{talismanTypeHrid: string, modifiers: Array<{hrid: string, grade: number}>, slotIndex: number}>|null}
 *   Null when the field is absent or not a list (nothing was sent), an array (possibly empty) when it is one
 */
export function slottedCombatTalismansForSim(list) {
    if (!Array.isArray(list)) return null;
    return list
        .filter(
            (t) =>
                t &&
                typeof t === 'object' &&
                t.talismanTypeHrid === COMBAT_TALISMAN_TYPE &&
                Number.isInteger(t.slotIndex) &&
                t.slotIndex >= 1 &&
                Array.isArray(t.modifiers)
        )
        .sort((x, y) => x.slotIndex - y.slotIndex)
        .map((t) => ({
            talismanTypeHrid: t.talismanTypeHrid,
            modifiers: t.modifiers
                .filter((m) => m && typeof m.hrid === 'string' && Number.isFinite(m.grade))
                .map((m) => ({ hrid: m.hrid, grade: m.grade })),
            slotIndex: t.slotIndex,
        }));
}

/**
 * A loadout's talisman bonuses: its own belt (from its saved equipment) and its own talismans.
 * @param {Object} params
 * @param {Object|null} params.talismanIdMap - The loadout's map
 * @param {Array<{itemHrid: string, itemLocationHrid: string, enhancementLevel?: number}>} params.equipment -
 *   The loadout's resolved equipment
 * @param {Array<Object>} params.ownedTalismans - `dataManager.getCharacterTalismans()`
 * @param {Object} params.itemDetailMap
 * @param {Object} params.modifierDetailMap
 * @param {number[]} [params.enhancementTable]
 * @returns {{noncombat: Object, buffs: Object, combat: Object}}
 */
export function computeLoadoutTalismanBonuses({
    talismanIdMap,
    equipment,
    ownedTalismans,
    itemDetailMap,
    modifierDetailMap,
    enhancementTable,
}) {
    const belt = (equipment || []).find((e) => e?.itemLocationHrid === BELT_LOCATION && e.itemHrid) || null;
    return computeTalismanBonuses({
        talismans: resolveLoadoutTalismans(talismanIdMap, ownedTalismans),
        belt,
        itemDetailMap,
        modifierDetailMap,
        enhancementTable,
    });
}

// A bonus set rides on the equipment Map it was computed for, as a non-enumerable own property under a
// registered Symbol. Not module state: the userscript is built as several bundles and a util that is not shared
// is bundled once per consumer, so a module-level WeakMap here could be a different, empty one in the bundle
// that reads than in the one that wrote. `Symbol.for` is the same symbol in every bundle. The property is invisible
// to every reader that iterates the Map, and a copy (`new Map(map)`) or a hypothetical Map a reader builds carries
// nothing: the safe default.
const BONUS_KEY = Symbol.for('toolasha.talismanBonuses');

/**
 * Tie a bonus set to an equipment Map. An empty set is not stored (and clears an earlier one).
 * @param {Map} equipment - The Map a reader will hand to the equipment parsers
 * @param {{noncombat: Object, buffs: Object, combat: Object}|null} bonuses
 * @returns {Map} The same Map
 */
export function attachTalismanBonuses(equipment, bonuses) {
    if (equipment && typeof equipment === 'object') {
        if (isEmptyTalismanBonuses(bonuses)) {
            delete equipment[BONUS_KEY];
        } else {
            Object.defineProperty(equipment, BONUS_KEY, {
                value: bonuses,
                configurable: true,
                writable: true,
                enumerable: false,
            });
        }
    }
    return equipment;
}

/**
 * The bonus set tied to an equipment Map, or an empty one.
 * @param {Map|null|undefined} equipment
 * @returns {{noncombat: Object, buffs: Object, combat: Object}}
 */
export function talismanBonusesOf(equipment) {
    return (equipment && typeof equipment === 'object' && equipment[BONUS_KEY]) || emptyTalismanBonuses();
}

/**
 * One noncombat stat's talisman share for an equipment Map.
 * @param {Map|null|undefined} equipment
 * @param {...(string|null)} statNames - Stats to add up (null entries are skipped)
 * @returns {number} Fraction in the game's units (0.05 is 5%)
 */
export function talismanStat(equipment, ...statNames) {
    const noncombat = talismanBonusesOf(equipment).noncombat;
    let total = 0;
    for (const name of statNames) {
        if (name && noncombat[name]) total += noncombat[name];
    }
    return total;
}

/**
 * One buff type's talisman share for an equipment Map.
 * @param {Map|null|undefined} equipment
 * @param {string} buffTypeHrid - e.g. '/buff_types/gourmet'
 * @returns {number} Fraction (0.015 is 1.5%)
 */
export function talismanBuff(equipment, buffTypeHrid) {
    return talismanBonusesOf(equipment).buffs[buffTypeHrid] || 0;
}
