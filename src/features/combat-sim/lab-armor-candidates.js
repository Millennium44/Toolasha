/**
 * Forced Lab Sim armor candidates.
 *
 * The labyrinth is where body/legs choices matter most, so the Lab Sim upgrade
 * analysis always evaluates the Anchorbound plate pieces and the top-tier armor
 * that suits the loadout's weapon — every combination of the two sets, whether or
 * not the tier progression would have proposed them. Without this, a player
 * already in decent gear never sees the comparison, because the normal candidate
 * generator only ever steps one tier from what's equipped.
 *
 * Enhancement levels come from what you actually own: the level you have equipped,
 * else the best copy sitting in your inventory, else a +7 assumption so the
 * comparison still runs for gear you haven't bought yet. A ★ copy of a forced piece is
 * offered beside it only when one is held, at the level it is held at.
 */

import { MARKETPLACE_LOCATION } from './self-enhance-ladder.js';
import { meetsLevelRequirements } from './upgrade-advisor.js';

/** Anchorbound plate pieces, always offered */
export const ANCHORBOUND_HRIDS = ['/items/anchorbound_plate_body', '/items/anchorbound_plate_legs'];

/** Assumed enhancement level when a piece is neither equipped nor owned */
export const DEFAULT_ARMOR_ENHANCEMENT = 7;

const BODY_SLOT = '/equipment_types/body';
const LEGS_SLOT = '/equipment_types/legs';
const BACK_SLOT = '/equipment_types/back';
const ARMOR_SLOTS = [BODY_SLOT, LEGS_SLOT];

const WEAPON_SLOTS = ['/equipment_types/two_hand', '/equipment_types/main_hand'];

/** The hrid suffix of a ★ (refined) item */
const REFINED_SUFFIX = '_refined';

/** Slot order used for keys and descriptions: weapon first, then armor */
const SLOT_ORDER = [...WEAPON_SLOTS, ...ARMOR_SLOTS, BACK_SLOT];

/**
 * Elemental damage types and the armor stat that amplifies each. Magic gear is
 * split by element, so "magic robes" is not one answer — a nature weapon and a
 * fire spell want different robes.
 */
const ELEMENT_AMPLIFY = {
    '/damage_types/fire': 'fireAmplify',
    '/damage_types/nature': 'natureAmplify',
    '/damage_types/water': 'waterAmplify',
};

/**
 * Cap on how many elements get their own armor set. Every set multiplies the
 * pair combinations, and a build past two elements is vanishingly rare.
 */
const MAX_ELEMENTAL_SETS = 2;

/**
 * Collapse an item role into the style family it serves.
 * @param {Object} combatStats - equipmentDetail.combatStats
 * @returns {string} 'melee', 'ranged', 'magic', or 'defensive'
 */
export function styleFamilyOfStats(combatStats) {
    if (!combatStats) return 'defensive';

    const amplify = (combatStats.fireAmplify || 0) + (combatStats.natureAmplify || 0) + (combatStats.waterAmplify || 0);
    if (amplify > 0) return 'magic';

    const melee =
        (combatStats.stabDamage || 0) +
        (combatStats.slashDamage || 0) +
        (combatStats.smashDamage || 0) +
        (combatStats.stabAccuracy || 0) +
        (combatStats.slashAccuracy || 0) +
        (combatStats.smashAccuracy || 0);
    const ranged = (combatStats.rangedDamage || 0) + (combatStats.rangedAccuracy || 0);
    const magic = (combatStats.magicDamage || 0) + (combatStats.magicAccuracy || 0);

    if (melee <= 0 && ranged <= 0 && magic <= 0) return 'defensive';
    if (ranged >= melee && ranged >= magic) return 'ranged';
    if (magic >= melee && magic >= ranged) return 'magic';
    return 'melee';
}

/**
 * Which style the loadout's weapon plays. Checks the two-hander as well as the
 * main hand, since a two-handed loadout leaves main_hand empty.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {string} 'melee', 'ranged', 'magic', or 'defensive' when unarmed
 */
export function getWeaponStyleFamily(playerDTO, gameData) {
    for (const slot of WEAPON_SLOTS) {
        const equipped = playerDTO?.equipment?.[slot];
        if (!equipped?.hrid) continue;
        const stats = gameData?.itemDetailMap?.[equipped.hrid]?.equipmentDetail?.combatStats;
        const family = styleFamilyOfStats(stats);
        if (family !== 'defensive') return family;
    }
    return 'defensive';
}

/**
 * Elements this loadout actually deals damage with, most important first.
 *
 * The weapon and the spells can disagree — a Nature trident paired with Fireball
 * — and each wants its own robes, so both are reported. The weapon's element
 * leads, then ability elements by how many equipped abilities use them.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {string[]} Damage type HRIDs, capped at MAX_ELEMENTAL_SETS
 */
export function getLoadoutElements(playerDTO, gameData) {
    const weaponElement = (() => {
        for (const slot of WEAPON_SLOTS) {
            const equipped = playerDTO?.equipment?.[slot];
            if (!equipped?.hrid) continue;
            const damageType = gameData?.itemDetailMap?.[equipped.hrid]?.equipmentDetail?.combatStats?.damageType;
            if (damageType && ELEMENT_AMPLIFY[damageType]) return damageType;
        }
        return null;
    })();

    const abilityCounts = new Map();
    for (const ability of playerDTO?.abilities || []) {
        if (!ability?.hrid) continue;
        const effects = gameData?.abilityDetailMap?.[ability.hrid]?.abilityEffects || [];
        const elements = new Set();
        for (const effect of effects) {
            if (effect?.damageType && ELEMENT_AMPLIFY[effect.damageType]) elements.add(effect.damageType);
        }
        for (const element of elements) {
            abilityCounts.set(element, (abilityCounts.get(element) || 0) + 1);
        }
    }

    const ordered = [...abilityCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([element]) => element);

    const result = [];
    for (const element of [weaponElement, ...ordered]) {
        if (!element || result.includes(element)) continue;
        result.push(element);
        if (result.length >= MAX_ELEMENTAL_SETS) break;
    }
    return result;
}

/**
 * Top-tier armor amplifying a specific element.
 * @param {string} slot - Equipment slot HRID
 * @param {string} element - Damage type HRID
 * @param {Object} gameData - Game data payload
 * @param {(hrid: string, item: Object) => boolean} [usable] - Limits the search to gear the character can equip
 * @returns {Object|null} { hrid, name, itemLevel } or null when nothing amplifies it
 */
export function findElementalArmor(slot, element, gameData, usable = () => true) {
    const stat = ELEMENT_AMPLIFY[element];
    if (!stat) return null;

    const entries = [];
    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const equipmentDetail = item?.equipmentDetail;
        if (equipmentDetail?.type !== slot) continue;
        const amplify = Number(equipmentDetail.combatStats?.[stat]) || 0;
        if (amplify <= 0) continue;
        if (hrid.endsWith('_refined') || !usable(hrid, item)) continue;
        entries.push({
            hrid,
            name: item.name || hrid.split('/').pop().replace(/_/g, ' '),
            itemLevel: item.itemLevel || 0,
            amplify,
        });
    }
    if (entries.length === 0) return null;

    const topLevel = Math.max(...entries.map((entry) => entry.itemLevel));
    const ranked = entries
        .filter((entry) => entry.itemLevel === topLevel)
        .sort((a, b) => b.amplify - a.amplify || a.hrid.localeCompare(b.hrid));

    const { hrid, name, itemLevel } = ranked[0];
    return { hrid, name, itemLevel };
}

/**
 * Enhancement level to sim a piece at: equipped level, else the best copy owned,
 * else the default assumption.
 * @param {string} itemHrid - Item HRID
 * @param {Object} playerDTO - Player DTO (its equipment is the loadout being analyzed)
 * @param {Array<Object>} [inventory] - characterItems from dataManager
 * @returns {number} Enhancement level
 */
export function resolveItemEnhancement(itemHrid, playerDTO, inventory) {
    const owned = findOwnedEnhancement(itemHrid, playerDTO, inventory);
    return owned === null ? DEFAULT_ARMOR_ENHANCEMENT : owned;
}

/**
 * The level this item is actually held at — the best of the analyzed loadout's piece and every copy the
 * character holds (inventory or worn) — or null when it isn't owned at all. Separate from
 * resolveItemEnhancement so callers can tell "owned at +0" from "not owned",
 * which the cape comparison needs to decide whether to assume a level.
 * @param {string} itemHrid - Item HRID
 * @param {Object} playerDTO - Player DTO
 * @param {Array<Object>} [inventory] - characterItems from dataManager
 * @returns {number|null} Enhancement level, or null when not owned
 */
export function findOwnedEnhancement(itemHrid, playerDTO, inventory) {
    let best = null;
    const consider = (level) => {
        const floored = Math.max(0, Math.floor(Number(level) || 0));
        if (best === null || floored > best) best = floored;
    };

    for (const equipped of Object.values(playerDTO?.equipment || {})) {
        if (equipped?.hrid === itemHrid) consider(equipped.enhancementLevel);
    }

    for (const item of inventory || []) {
        if (item?.itemHrid !== itemHrid) continue;
        // Copies the character holds live in the same list: the bag, and whatever it is wearing right now
        // (any other equipment slot), which an analyzed saved loadout need not list. Copies escrowed by a
        // market listing are held by no one.
        if (item.itemLocationHrid === MARKETPLACE_LOCATION) continue;
        // Equipped rows do not reliably carry a count: absent is one worn copy, only an explicit zero is skipped
        if (item.count != null && Number(item.count) <= 0) continue;
        consider(item.enhancementLevel);
    }
    return best;
}

/**
 * The held ★ copy of a forced piece, as a piece of its own at the level it is held at.
 *
 * The set finders skip refined items, because an unowned ★ costs far more to reach a usable level than the
 * plain tier and is not the fair comparison. One the character already holds is a different matter: loadouts
 * reference items rather than consume them, so a ★ worn in another loadout or sitting in the bag can go into
 * this one too, and it is usually better than the plain piece at an assumed +7. Never offered unowned, and never
 * at an assumed level: only at the best level it is held at (the analyzed loadout's piece or a copy held).
 *
 * @param {Object} piece - The plain piece, from `toPiece`
 * @param {Object} playerDTO - The loadout being analyzed
 * @param {Array<Object>} [inventory] - characterItems from dataManager
 * @param {Function} toPiece - (hrid, levelOverride) => piece
 * @returns {Object|null} The ★ piece, or null when none is held
 */
function heldRefinedPiece(piece, playerDTO, inventory, toPiece) {
    if (!piece?.hrid || piece.hrid.endsWith(REFINED_SUFFIX)) return null;
    const refinedHrid = `${piece.hrid}${REFINED_SUFFIX}`;
    const level = findOwnedEnhancement(refinedHrid, playerDTO, inventory);
    if (level === null) return null;
    const refined = toPiece(refinedHrid, level);
    // A ★ variant always fills the slot its base does; anything else is not the same piece
    return refined && refined.slot === piece.slot ? refined : null;
}

/**
 * The options for one forced piece: the held ★ copy when it is at least the plain piece's level, alone, since
 * buying the plain piece at a lower level than a ★ already held is never worth simming (the plain piece is
 * already at its own best held level, or the assumed +7). Otherwise the plain piece, beside a held ★ if any.
 * @param {Object} plain - The plain piece
 * @param {Object|null} refined - From {@link heldRefinedPiece}
 * @returns {Array<Object>} The pieces to offer
 */
function withoutWorsePlain(plain, refined) {
    if (!refined) return [plain];
    return refined.enhancementLevel >= plain.enhancementLevel ? [refined] : [plain, refined];
}

/**
 * Whether a worn piece is strictly better than an offered one of the same item: its ★ at the offered level or
 * higher, or the same item at a higher level.
 * @param {{hrid: string, enhancementLevel?: number}|null|undefined} worn - The piece worn in the slot
 * @param {{hrid: string, enhancementLevel?: number}} offered - The piece a row would put there
 * @returns {boolean}
 */
export function wornBeatsOffered(worn, offered) {
    if (!worn?.hrid || !offered?.hrid) return false;
    const wornLevel = worn.enhancementLevel || 0;
    const offeredLevel = offered.enhancementLevel || 0;
    if (worn.hrid === offered.hrid) return wornLevel > offeredLevel;
    return worn.hrid === `${offered.hrid}${REFINED_SUFFIX}` && wornLevel >= offeredLevel;
}

/**
 * Top-tier armor for a slot, preferring the piece that serves the weapon's style.
 * "Top tier" is the highest item level present rather than a hardcoded 95, so a
 * future tier doesn't quietly leave this pinned to old gear.
 * @param {string} slot - Equipment slot HRID
 * @param {string} styleFamily - From getWeaponStyleFamily
 * @param {Object} gameData - Game data payload
 * @param {(hrid: string, item: Object) => boolean} [usable] - Whether the character can equip an item. When it
 *   cannot equip the top pick, the best piece of the weapon's own style it can is returned instead
 * @returns {Object|null} { hrid, name, itemLevel } or null when the slot has no such armor
 */
export function findTopTierArmor(slot, styleFamily, gameData, usable = () => true) {
    const entries = [];
    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const equipmentDetail = item?.equipmentDetail;
        if (equipmentDetail?.type !== slot) continue;
        if (!equipmentDetail.combatStats) continue;
        // Refined variants share their base item level but cost far more to reach
        // a usable enhancement; the plain tier is the fair comparison
        if (hrid.endsWith('_refined')) continue;
        entries.push({
            hrid,
            name: item.name || hrid.split('/').pop().replace(/_/g, ' '),
            itemLevel: item.itemLevel || 0,
            family: styleFamilyOfStats(equipmentDetail.combatStats),
        });
    }
    if (entries.length === 0) return null;

    const topLevel = Math.max(...entries.map((entry) => entry.itemLevel));
    const atTop = entries.filter((entry) => entry.itemLevel === topLevel);

    // Style match first, then style-neutral armor, then anything — sorted by hrid
    // so a tie resolves the same way every run
    const ranked = [...atTop].sort((a, b) => {
        const rank = (entry) => (entry.family === styleFamily ? 0 : entry.family === 'defensive' ? 1 : 2);
        return rank(a) - rank(b) || a.hrid.localeCompare(b.hrid);
    });

    // Out of the character's reach: the best it can equip that still serves the weapon, never another style's armor
    const pick = usable(ranked[0].hrid, gameData.itemDetailMap[ranked[0].hrid])
        ? ranked[0]
        : entries
              .filter((entry) => entry.family === styleFamily && usable(entry.hrid, gameData.itemDetailMap[entry.hrid]))
              .sort((a, b) => b.itemLevel - a.itemLevel || a.hrid.localeCompare(b.hrid))[0];
    if (!pick) return null;

    const { hrid, name, itemLevel } = pick;
    return { hrid, name, itemLevel };
}

/**
 * The weapon this loadout attacks with.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {Object|null} { slot, hrid, name, itemLevel, damageType } or null when unarmed
 */
export function getEquippedWeapon(playerDTO, gameData) {
    for (const slot of WEAPON_SLOTS) {
        const equipped = playerDTO?.equipment?.[slot];
        if (!equipped?.hrid) continue;
        const item = gameData?.itemDetailMap?.[equipped.hrid];
        if (!item?.equipmentDetail) continue;
        return {
            slot,
            hrid: equipped.hrid,
            name: item.name || equipped.hrid.split('/').pop().replace(/_/g, ' '),
            itemLevel: item.itemLevel || 0,
            damageType: item.equipmentDetail.combatStats?.damageType || '',
        };
    }
    return null;
}

/**
 * The same class of weapon in a different element — a Blooming Trident's Blazing
 * counterpart. Elemental variants share the weapon's last name word ("Trident"),
 * which keeps the comparison within one weapon class instead of proposing a
 * completely different playstyle; without a same-class match, the best top-tier
 * weapon of that element in the same slot is used.
 * @param {Object} weapon - From getEquippedWeapon
 * @param {string} element - Damage type HRID
 * @param {Object} gameData - Game data payload
 * @returns {Object|null} { hrid, name, itemLevel } or null when the element has no weapon
 */
export function findElementalWeapon(weapon, element, gameData) {
    if (!weapon || !ELEMENT_AMPLIFY[element]) return null;

    const lastWord = (name) => (name || '').trim().split(/\s+/).pop().toLowerCase();
    const weaponClass = lastWord(weapon.name);

    const entries = [];
    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const equipmentDetail = item?.equipmentDetail;
        if (equipmentDetail?.type !== weapon.slot) continue;
        if (equipmentDetail.combatStats?.damageType !== element) continue;
        if (hrid.endsWith('_refined')) continue;
        if (hrid === weapon.hrid) continue;
        const name = item.name || hrid.split('/').pop().replace(/_/g, ' ');
        entries.push({ hrid, name, itemLevel: item.itemLevel || 0, sameClass: lastWord(name) === weaponClass });
    }
    if (entries.length === 0) return null;

    // Same weapon class first, then the highest tier available
    const ranked = entries.sort(
        (a, b) => Number(b.sameClass) - Number(a.sameClass) || b.itemLevel - a.itemLevel || a.hrid.localeCompare(b.hrid)
    );

    const { hrid, name, itemLevel } = ranked[0];
    return { hrid, name, itemLevel };
}

/**
 * Back-slot options worth trying: the cape matching the loadout's style, plus the
 * melee cape whatever the style is.
 *
 * The melee cape trades offence for defence, which in the labyrinth can be worth
 * more to a ranged or magic run than its own style's cape — and the reverse
 * needs testing too, since a run already wearing the melee cape should still see
 * what its style cape does. Both are levelled to the cape currently worn so the
 * result reflects the cape rather than its enhancement.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @param {string} styleFamily - From getWeaponStyleFamily
 * @param {Function} toPiece - (hrid, levelOverride) => piece
 * @returns {Array<Object>} Back-slot pieces
 */
export function getCapeOptions(playerDTO, gameData, styleFamily, toPiece, inventory) {
    const equippedBack = playerDTO?.equipment?.[BACK_SLOT];
    const equippedLevel = equippedBack?.hrid
        ? Math.max(0, Math.floor(Number(equippedBack.enhancementLevel) || 0))
        : null;

    /**
     * Level to sim a cape at: match the equipped cape so the comparison is about
     * the cape, but never sim below one you already own at a higher level —
     * that copy is what you would actually wear.
     * @param {string} hrid - Cape HRID
     * @returns {number|null} Level, or null to use the default rule
     */
    const levelFor = (hrid) => {
        if (equippedLevel === null) return null;
        const owned = findOwnedEnhancement(hrid, playerDTO, inventory);
        return owned === null ? equippedLevel : Math.max(equippedLevel, owned);
    };

    const options = [];
    const seen = new Set();
    for (const family of [styleFamily, 'melee']) {
        const found = findTopTierArmor(BACK_SLOT, family, gameData);
        if (!found) continue;

        // Refined capes are exempt from the +10 floor other refined gear has, so
        // a refined cape at the compared level is a fair candidate too
        for (const hrid of [found.hrid, `${found.hrid}_refined`]) {
            if (seen.has(hrid) || !gameData?.itemDetailMap?.[hrid]) continue;
            seen.add(hrid);
            const piece = toPiece(hrid, levelFor(hrid));
            if (piece) options.push(piece);
        }
    }
    return options;
}

/**
 * Canonical key for a slot assignment, so the same combination generated by two
 * different set pairings is only simmed once.
 * @param {Object} assignment - slot → { hrid, enhancementLevel }
 * @returns {string}
 */
function assignmentKey(assignment) {
    return SLOT_ORDER.filter((slot) => assignment[slot])
        .map((slot) => `${slot}=${assignment[slot].hrid}@${assignment[slot].enhancementLevel}`)
        .join('|');
}

/**
 * Is this assignment exactly what the loadout already wears?
 * @param {Object} assignment - slot → { hrid, enhancementLevel }
 * @param {Object} playerDTO - Player DTO
 * @returns {boolean}
 */
function isAlreadyEquipped(assignment, playerDTO) {
    return Object.entries(assignment).every(([slot, item]) => {
        const equipped = playerDTO?.equipment?.[slot];
        return equipped?.hrid === item.hrid && (equipped.enhancementLevel || 0) === item.enhancementLevel;
    });
}

/**
 * One item as it should read in a swap label: its name, and its own enhancement
 * level when it has one. A +0 piece is written plain, the way the game writes it.
 * @param {string} name - Item name
 * @param {number} [level] - Enhancement level
 * @returns {string}
 */
export function labelItemWithLevel(name, level = 0) {
    const enhancement = Math.max(0, Math.floor(Number(level) || 0));
    return enhancement > 0 ? `${name} +${enhancement}` : name;
}

/**
 * The "what you wear now → what this buys" line for one swap.
 *
 * Every item on both sides carries its own enhancement level. The old shape put
 * a single `(+7)` at the end, which said nothing at all about the gear coming
 * *off* — and on a two-piece swap it read as one level for the whole change,
 * with a `(+7/+10)` fallback whose slash notation nobody could map back onto the
 * pieces it belonged to. "Royal Nature Robe Top +7 + Royal Nature Robe Bottoms
 * +7 → Royal Fire Robe Top +7 + Royal Fire Robe Bottoms +7" needs no key.
 *
 * @param {string[]} slots - Slots the swap touches, in display order
 * @param {Object} assignment - slot → { name, enhancementLevel }
 * @param {Object} playerDTO - The loadout being changed
 * @param {Object} gameData - Game data payload, for the worn pieces' names
 * @returns {string} Description
 */
export function describeSwap(slots, assignment, playerDTO, gameData) {
    const fromNames = slots.map((slot) => {
        const worn = playerDTO?.equipment?.[slot];
        const name = gameData?.itemDetailMap?.[worn?.hrid]?.name;
        return name ? labelItemWithLevel(name, worn.enhancementLevel) : 'empty';
    });
    const toNames = slots.map((slot) => labelItemWithLevel(assignment[slot].name, assignment[slot].enhancementLevel));
    return `${fromNames.join(' + ')} → ${toNames.join(' + ')}`;
}

/**
 * Build the forced candidates: each set's body and legs alone, each set as a pair,
 * the cross-set pairs, and — when the spells use an element the weapon does not —
 * that element's weapon, alone and with its matching robes.
 * @param {Object} playerDTO - Player DTO for the loadout being analyzed
 * @param {Object} gameData - Game data payload
 * @param {Array<Object>} [inventory] - characterItems from dataManager
 * @returns {Array<Object>} Candidates of type 'cross_slot' tagged labArmor
 */
export function generateLabArmorCandidates(playerDTO, gameData, inventory) {
    if (!playerDTO || !gameData?.itemDetailMap) return [];

    const styleFamily = getWeaponStyleFamily(playerDTO, gameData);

    /**
     * Resolve one piece into a slot assignment entry. A piece this character's levels cannot equip is no piece:
     * the plates need Defense and a ★ needs far more than its plain version. One the loadout already wears stays.
     * @param {string} hrid - Item HRID
     * @returns {Object|null} { slot, hrid, name, enhancementLevel }
     */
    const toPiece = (hrid, levelOverride = null) => {
        const item = gameData.itemDetailMap[hrid];
        const slot = item?.equipmentDetail?.type;
        if (!slot || !SLOT_ORDER.includes(slot)) return null;
        if (playerDTO.equipment?.[slot]?.hrid !== hrid && !meetsLevelRequirements(item, playerDTO)) return null;
        return {
            slot,
            hrid,
            name: item.name || hrid.split('/').pop().replace(/_/g, ' '),
            enhancementLevel:
                levelOverride === null ? resolveItemEnhancement(hrid, playerDTO, inventory) : levelOverride,
        };
    };

    /**
     * Whether a set may be built on a piece: its levels are met, or the loadout wears it or its ★, in which case
     * there is no lower tier to fall back to.
     * @param {string} hrid - Item HRID
     * @param {Object} item - Its game data
     * @returns {boolean}
     */
    const usable = (hrid, item) => {
        const worn = playerDTO.equipment?.[item?.equipmentDetail?.type]?.hrid;
        return worn === hrid || worn === `${hrid}${REFINED_SUFFIX}` || meetsLevelRequirements(item, playerDTO);
    };

    const anchorPieces = {};
    for (const hrid of ANCHORBOUND_HRIDS) {
        const piece = toPiece(hrid);
        if (piece) anchorPieces[piece.slot] = piece;
    }

    // Magic splits by element: a nature weapon with fire spells wants both robe
    // sets compared, not one "magic" pick decided by a tiebreak
    const elements = getLoadoutElements(playerDTO, gameData);
    const setPieces = [];
    const elementSets = new Map();
    for (const element of elements) {
        const pieces = {};
        for (const slot of ARMOR_SLOTS) {
            const found = findElementalArmor(slot, element, gameData, usable);
            const piece = found && toPiece(found.hrid);
            if (piece) pieces[slot] = piece;
        }
        if (Object.keys(pieces).length > 0) {
            setPieces.push(pieces);
            elementSets.set(element, pieces);
        }
    }

    // Without elemental gear in play (melee, ranged, or a weapon that deals
    // physical damage) fall back to the best armor for the weapon's style
    if (setPieces.length === 0) {
        const pieces = {};
        for (const slot of ARMOR_SLOTS) {
            const top = findTopTierArmor(slot, styleFamily, gameData, usable);
            const piece = top && toPiece(top.hrid);
            if (piece) pieces[slot] = piece;
        }
        if (Object.keys(pieces).length > 0) setPieces.push(pieces);
    }

    // A set's piece, or the ★ copy held in its place, at the level it is held at
    const heldOptions = (piece) => withoutWorsePlain(piece, heldRefinedPiece(piece, playerDTO, inventory, toPiece));

    // Each slot may be filled from any set; build every combination across them
    const optionsFor = (slot) => {
        const options = [];
        const seenHrids = new Set();
        for (const pieces of [anchorPieces, ...setPieces]) {
            const piece = pieces[slot];
            if (!piece) continue;
            for (const option of heldOptions(piece)) {
                if (!option || seenHrids.has(option.hrid)) continue;
                seenHrids.add(option.hrid);
                options.push(option);
            }
        }
        return options;
    };
    const bodyOptions = optionsFor(BODY_SLOT);
    const legsOptions = optionsFor(LEGS_SLOT);

    const assignments = [];
    for (const body of bodyOptions) assignments.push({ [BODY_SLOT]: body });
    for (const legs of legsOptions) assignments.push({ [LEGS_SLOT]: legs });

    // Casting fire spells off a nature weapon leaves the weapon's own element
    // unused — so try the same weapon class in the spells' element, both on its
    // own and wearing that element's robes, which is the build it belongs to
    const weapon = getEquippedWeapon(playerDTO, gameData);
    for (const element of elements) {
        if (!weapon || element === weapon.damageType) continue;
        const swap = findElementalWeapon(weapon, element, gameData);
        const plainWeapon = swap && toPiece(swap.hrid);
        if (!plainWeapon) continue;

        // A held ★ copy of that weapon is tried the same ways
        for (const weaponPiece of heldOptions(plainWeapon)) {
            assignments.push({ [weaponPiece.slot]: weaponPiece });

            const robes = elementSets.get(element);
            if (robes?.[BODY_SLOT] && robes?.[LEGS_SLOT]) {
                for (const body of heldOptions(robes[BODY_SLOT])) {
                    for (const legs of heldOptions(robes[LEGS_SLOT])) {
                        const pair = { [BODY_SLOT]: body, [LEGS_SLOT]: legs };
                        // Robes already worn make this the weapon alone again
                        if (isAlreadyEquipped(pair, playerDTO)) continue;
                        assignments.push({ [weaponPiece.slot]: weaponPiece, ...pair });
                    }
                }
            }
        }
    }

    // The melee cape's defensive stats can beat a style cape on a ranged or magic
    // labyrinth run, so both are always offered — and both at the level of the cape
    // currently worn, since a cape comparison decided by enhancement is no
    // comparison at all
    for (const cape of getCapeOptions(playerDTO, gameData, styleFamily, toPiece, inventory)) {
        assignments.push({ [BACK_SLOT]: cape });
    }
    for (const body of bodyOptions) {
        for (const legs of legsOptions) {
            assignments.push({ [BODY_SLOT]: body, [LEGS_SLOT]: legs });
        }
    }

    const candidates = [];
    const seen = new Set();
    for (const assignment of assignments) {
        const key = assignmentKey(assignment);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (isAlreadyEquipped(assignment, playerDTO)) continue;

        const slots = SLOT_ORDER.filter((slot) => assignment[slot]);
        const addedSlots = {};
        const removedItems = [];
        for (const slot of slots) {
            const piece = assignment[slot];
            addedSlots[slot] = { hrid: piece.hrid, enhancementLevel: piece.enhancementLevel };
            const equipped = playerDTO.equipment?.[slot];
            if (equipped?.hrid) {
                removedItems.push({ hrid: equipped.hrid, enhancementLevel: equipped.enhancementLevel || 0 });
            }
        }

        const primarySlot = slots[0];
        const primary = assignment[primarySlot];
        const currentPrimary = playerDTO.equipment?.[primarySlot];

        const description = describeSwap(slots, assignment, playerDTO, gameData);

        candidates.push({
            type: 'cross_slot',
            labArmor: true,
            slot: primarySlot,
            currentHrid: currentPrimary?.hrid ?? null,
            currentLevel: currentPrimary?.enhancementLevel || 0,
            upgradeHrid: primary.hrid,
            upgradeLevel: primary.enhancementLevel,
            addedSlots,
            clearedSlots: [],
            removedItems,
            description,
        });
    }

    return candidates;
}
