/**
 * The talisman part of the best-build search: which talismans a build may hold, the moves that change them, and what
 * to say about a change.
 *
 * A sim build carries `talismans = [{slotIndex, modifiers: [{hrid, grade}]}]`, unscaled; the belt's slot count says
 * which records count, and the engine applies the belt's power and counts one Special line once. Nothing here judges
 * the lines: the sims do.
 *
 * The rules:
 * - a talisman is one physical piece. A build is allowed only when every record in it, the ones past the belt's slots
 *   included, can be given an owned talisman of its own ({@link createTalismanOwnership})
 * - nothing is rerolled or bought. Only combat talismans are moved in; a worn skilling one can be replaced
 * - emptying a slot is not a move
 * - talismans stay at their slot index when the belt changes, and those past its slots do nothing
 *
 * @module build-moves-talismans
 */

import {
    getBeltSlotCount,
    getTalismanPower,
    isSpecialModifierDetail,
    scaleTalismanModifier,
} from '../../utils/talisman-bonuses.js';
import { lineSignature, linesText, ownedCombatTalismans } from './talisman-upgrade-candidates.js';

const BELT = '/equipment_types/belt';

/** The records that hold a line */
const lined = (talismans) =>
    (Array.isArray(talismans) ? talismans : []).filter((t) => t && lineSignature(t.modifiers) !== '');

const sigAt = (talismans, slot) => lineSignature(lined(talismans).find((t) => t.slotIndex === slot)?.modifiers);

/** Talisman slots of the belt a build wears; 0 with none */
export function beltSlotsOf(build, gameData) {
    const hrid = build?.equipment?.[BELT]?.hrid;
    return hrid ? getBeltSlotCount({ itemHrid: hrid }, gameData?.itemDetailMap) : 0;
}

/** Whether every line of `record` is on `lines` at its grade or higher */
const coveredBy = (record, lines) =>
    record.modifiers.every((m) => lines.some((line) => line.hrid === m.hrid && line.grade >= m.grade));

/**
 * Which lists of talismans a character can wear.
 *
 * A record that is in the build searched from may be covered by an owned talisman with the same lines at higher
 * grades (grades lowered on Configure are still the player's talisman): only as many such records as the build holds
 * beyond the owned talismans with exactly those lines. Any other record needs an owned talisman with exactly its
 * lines. A line with a `share` (the Upgrade tab's average rolls) is nobody's.
 *
 * @param {Array<Object>|null|undefined} startTalismans - The build searched from
 * @param {Array<Object>|null|undefined} owned - `dataManager.getCharacterTalismans()`, both types
 * @returns {{covers: (talismans: Array<Object>) => boolean, missing: (talismans: Array<Object>) => Array<Object>}}
 */
export function createTalismanOwnership(startTalismans, owned) {
    const pieces = lined(owned).map((t) => ({ sig: lineSignature(t.modifiers), modifiers: t.modifiers }));
    // The starting records that no owned talisman matches exactly: only these may be covered by a better one
    const exactLeft = new Map();
    for (const { sig } of pieces) exactLeft.set(sig, (exactLeft.get(sig) || 0) + 1);
    const starts = lined(startTalismans).filter((t) => {
        const sig = lineSignature(t.modifiers);
        const left = exactLeft.get(sig) || 0;
        exactLeft.set(sig, left - 1);
        return left <= 0;
    });
    const covers = (talismans) => {
        const wanted = lined(talismans);
        if (wanted.some((t) => t.modifiers.some((m) => m?.share !== undefined))) return false;
        if (wanted.length > pieces.length) return false;
        const used = new Set();
        const claimed = new Set();
        const place = (at) => {
            if (at === wanted.length) return true;
            const record = wanted[at];
            const sig = lineSignature(record.modifiers);
            const fromStart = starts.findIndex((t, i) => !claimed.has(i) && lineSignature(t.modifiers) === sig);
            return pieces.some((piece, i) => {
                if (used.has(i)) return false;
                const exact = piece.sig === sig;
                if (!exact && (fromStart < 0 || !coveredBy(record, piece.modifiers))) return false;
                used.add(i);
                if (!exact) claimed.add(fromStart);
                const placed = place(at + 1);
                used.delete(i);
                if (!exact) claimed.delete(fromStart);
                return placed;
            });
        };
        return place(0);
    };
    /** The records of a list that cannot all be worn with the ones before them */
    const missing = (talismans) => {
        const kept = [];
        return lined(talismans).filter((record) => {
            if (!covers([...kept, record])) return true;
            kept.push(record);
            return false;
        });
    };
    return { covers, missing };
}

/** The combat talismans owned, one per distinct set of lines */
export function movablePieces(owned, gameData) {
    const pieces = new Map();
    for (const { modifiers } of ownedCombatTalismans(owned, gameData?.talismanModifierDetailMap)) {
        const sig = lineSignature(modifiers);
        if (!pieces.has(sig))
            pieces.set(
                sig,
                modifiers.map(({ hrid, grade }) => ({ hrid, grade }))
            );
    }
    return pieces;
}

/** Write a build's list, in slot order; a build that had no list and holds nothing gets none */
function write(build, talismans, start) {
    if (!talismans.length && !start.talismans) delete build.talismans;
    else build.talismans = [...talismans].sort((a, b) => a.slotIndex - b.slotIndex);
}

/**
 * Drop what a search put into a slot the build's belt no longer has. The starting build's own records stay where they
 * are.
 * @param {Object} build - Mutated
 * @param {Object} start
 * @param {Object} gameData
 */
export function tidyTalismans(build, start, gameData) {
    if (!build.talismans) return;
    const slots = beltSlotsOf(build, gameData);
    const kept = build.talismans.filter(
        (t) => t.slotIndex <= slots || sigAt([t], t.slotIndex) === sigAt(start.talismans, t.slotIndex)
    );
    if (kept.length !== build.talismans.length) write(build, kept, start);
}

/**
 * A found build with what was put into slots empty before moved down to the lowest of those slots. A pair move fills
 * the first slot its belt adds, which would read as if that slot mattered; the engine asks only how many slots the
 * belt opens and what is in them (`engine/talisman-combat.js`). A record the starting build had where it is stays, and
 * so do those past the belt's slots.
 * @param {Object} build - Left as it is
 * @param {Object} start - The build searched from
 * @param {Object} gameData
 * @returns {Object} A copy, or `build` when nothing moves
 */
export function settleTalismans(build, start, gameData) {
    const slots = beltSlotsOf(build, gameData);
    const held = new Set(lined(start.talismans).map((t) => t.slotIndex));
    const free = Array.from({ length: slots }, (_, i) => i + 1).filter((slot) => !held.has(slot));
    const put = lined(build.talismans)
        .filter((t) => free.includes(t.slotIndex))
        .sort((a, b) => a.slotIndex - b.slotIndex);
    if (put.every((t, i) => t.slotIndex === free[i])) return build;
    const settled = put.map((t, i) => ({ ...t, slotIndex: free[i] }));
    const taken = new Set(settled.map((t) => t.slotIndex));
    const rest = build.talismans.filter((t) => !put.includes(t) && !taken.has(t?.slotIndex));
    return { ...build, talismans: [...rest, ...settled].sort((a, b) => a.slotIndex - b.slotIndex) };
}

/**
 * The list with a record put into a slot: a spare as it is, else the piece taken out of a slot past `slots`.
 * @returns {Array<Object>|null} Null when no owned talisman is free for it
 */
function put(build, record, slots, ownership) {
    const rest = (build.talismans || []).filter((t) => t.slotIndex !== record.slotIndex);
    const sig = lineSignature(record.modifiers);
    const spare = [...rest, record];
    if (ownership.covers(spare)) return spare;
    const idle = rest.find((t) => t.slotIndex > slots && lineSignature(t.modifiers) === sig);
    if (!idle) return null;
    const moved = [...rest.filter((t) => t !== idle), record];
    return ownership.covers(moved) ? moved : null;
}

/** Whether the character has a combat talisman the build does not already hold */
export function hasUnused(startTalismans, pieces, ownership, slots = Infinity) {
    // One in a slot the belt does not open does nothing there, and can be moved
    const held = lined(startTalismans).filter((t) => !slots || t.slotIndex <= slots);
    return [...pieces.values()].some((modifiers) =>
        ownership.covers([...held, { slotIndex: held.length + 100, modifiers }])
    );
}

/** Lines of one of these stats count for little: they do not speed a fight up */
const DEFENSIVE = /(Armor|Evasion|Resistance|Threat|Tenacity|Hitpoints|Manapoints|Regen|Leech|Steal|DamageTaken)$/;
const STYLES = { ranged: ['ranged'], magic: ['magic'], stab: ['stab', 'melee'], slash: ['slash', 'melee'] };
STYLES.smash = ['smash', 'melee'];

/**
 * A guess at what the talismans a build wears are worth, to choose which changes to simulate first when not all of
 * them fit. It decides no answer: only sims do. Each active line counts its share of the line's best grade, times the
 * belt's power; a line for another combat style counts nothing, a defensive one a quarter, an experience one only
 * when experience is what is searched for. A Special line counts once.
 *
 * @param {Object} gameData
 * @param {string} style - `getPlayerCombatStyle`
 * @returns {(build: Object, objective: 'xp'|'profit') => number}
 */
export function createTalismanGuess(gameData, style) {
    const map = gameData?.talismanModifierDetailMap || {};
    const own = STYLES[style] || [];
    const weigh = (key, objective) => {
        const named = /^(stab|slash|smash|melee|ranged|magic)(?=[A-Z])/.exec(
            key.charAt(0).toLowerCase() + key.slice(1)
        );
        if (named && own.length && !own.includes(named[1])) return 0;
        if (/Experience$/.test(key)) return objective === 'xp' ? 1 : 0;
        return DEFENSIVE.test(key) ? 0.25 : 1;
    };
    return (build, objective) => {
        const slots = beltSlotsOf(build, gameData);
        if (!slots) return 0;
        const belt = build.equipment[BELT];
        const power = getTalismanPower(
            { itemHrid: belt.hrid, enhancementLevel: belt.enhancementLevel || 0 },
            gameData.itemDetailMap,
            gameData.enhancementLevelTotalBonusMultiplierTable
        );
        const specials = new Map();
        let total = 0;
        for (const { slotIndex, modifiers } of lined(build.talismans)) {
            if (slotIndex > slots) continue;
            for (const modifier of modifiers) {
                const scaled = scaleTalismanModifier(modifier, map, power);
                const best = map[modifier.hrid]?.gradeValues?.at(-1);
                if (!scaled || !best) continue;
                const key = scaled.detail.keys?.[0] || '';
                const worth = (weigh(key, objective) * Math.abs(scaled.value)) / Math.abs(best);
                if (isSpecialModifierDetail(scaled.detail)) {
                    specials.set(modifier.hrid, Math.max(worth, specials.get(modifier.hrid) || 0));
                } else total += worth;
            }
        }
        return [...specials.values()].reduce((sum, worth) => sum + worth, total);
    };
}

/**
 * Add the talisman moves to a move list.
 *
 * Single moves put a talisman into a slot of the belt the build wears, or put the starting one back. A pair move is a
 * belt with another number of slots together with one talisman, for the two changes that only pay together: a bigger
 * belt with a talisman for a slot the belt before did not have, or a smaller one with a talisman the build holds in a
 * slot it would cut.
 *
 * @param {Object} params
 * @param {Object} params.start - The build searched from
 * @param {Object} params.gameData
 * @param {Map<string, Array<Object>>} params.pieces - {@link movablePieces}
 * @param {Object} params.ownership - {@link createTalismanOwnership}
 * @param {Array<{name: string, hrid: string, wear: (build: Object) => boolean}>} params.belts - The belt moves offered
 * @param {(name: string, key: string, apply: Function) => void} params.add
 */
export function addTalismanMoves({ start, gameData, pieces, ownership, belts, add }) {
    const counts = [start, ...belts.map((belt) => ({ equipment: { [BELT]: { hrid: belt.hrid } } }))].map((build) =>
        beltSlotsOf(build, gameData)
    );
    const most = Math.max(...counts);
    const short = (sig) => sig.replaceAll('/talisman_modifiers/', '');

    for (let slot = 1; slot <= most; slot++) {
        for (const [sig, modifiers] of pieces) {
            add(`talisman_${slot}=${short(sig)}`, `talisman_${slot}`, (build) => {
                const slots = beltSlotsOf(build, gameData);
                const now = sigAt(build.talismans, slot);
                if (slot > slots || now === sig) return false;
                // Two slots holding the same are one: the lower one is offered
                for (let other = 1; other < slot; other++) {
                    if (sigAt(build.talismans, other) === now) return false;
                }
                const next = put(build, { slotIndex: slot, modifiers: structuredClone(modifiers) }, slots, ownership);
                if (!next) return false;
                write(build, next, start);
                return true;
            });
        }
    }

    for (const worn of lined(start.talismans)) {
        const slot = worn.slotIndex;
        add(`talisman_${slot}=worn`, `talisman_${slot}`, (build) => {
            const slots = beltSlotsOf(build, gameData);
            if (slot > slots || sigAt(build.talismans, slot) === lineSignature(worn.modifiers)) return false;
            const next = put(build, structuredClone(worn), slots, ownership);
            if (!next) return false;
            write(build, next, start);
            return true;
        });
    }

    for (const belt of belts) {
        const count = beltSlotsOf({ equipment: { [BELT]: { hrid: belt.hrid } } }, gameData);
        for (let slot = 1; slot <= count; slot++) {
            for (const [sig, modifiers] of pieces) {
                add(`${belt.name}&talisman_${slot}=${short(sig)}`, 'belt', (build) => {
                    const before = beltSlotsOf(build, gameData);
                    if (count === before || sigAt(build.talismans, slot) === sig) return false;
                    const cut = (t) => t.slotIndex > count && t.slotIndex <= before;
                    if (count < before) {
                        if (!lined(build.talismans).some((t) => cut(t) && lineSignature(t.modifiers) === sig)) {
                            return false;
                        }
                    } else {
                        if (slot <= before) return false;
                        // The first empty new slot stands for all of them
                        for (let other = before + 1; other <= count; other++) {
                            if (sigAt(build.talismans, other)) continue;
                            if (slot !== other) return false;
                            break;
                        }
                    }
                    const record = { slotIndex: slot, modifiers: structuredClone(modifiers) };
                    const next = put(build, record, count, ownership);
                    if (!next || !belt.wear(build)) return false;
                    write(build, next, start);
                    tidyTalismans(build, start, gameData);
                    return true;
                });
            }
        }
    }
}

const SKILLING = '/talisman_types/skilling';

/** A talisman's lines, named as a skilling one when that is what they are: it does nothing in a fight */
function talismanText({ modifiers }, map) {
    const skilling = modifiers.every((m) => map?.[m.hrid]?.talismanTypeHrid === SKILLING);
    return `${linesText(modifiers, map)}${skilling ? ' (skilling)' : ''}`;
}

const slotsWords = (count) => (count ? `it has ${count} slot${count === 1 ? '' : 's'}` : 'there is none');

/**
 * What to change in the talisman slots to get from one build to another, a line a slot.
 * @param {Object} from - The build searched from
 * @param {Object} to - The build shown
 * @param {Object} gameData
 * @param {Array<{sig: string, names: string[]}>} [sharedWith] - From {@link talismanSharedWith}
 * @returns {string[]}
 */
export function talismanChanges(from, to, gameData, sharedWith = []) {
    const map = gameData?.talismanModifierDetailMap;
    const [before, after] = [beltSlotsOf(from, gameData), beltSlotsOf(to, gameData)];
    const slots = [...new Set([...lined(from.talismans), ...lined(to.talismans)].map((t) => t.slotIndex))];
    const borrowed = [...sharedWith];
    const lines = [];
    for (const slot of slots.sort((a, b) => a - b)) {
        const [was, now] = [from, to].map((build) => lined(build.talismans).find((t) => t.slotIndex === slot));
        const [wasSig, nowSig] = [was, now].map((t) => lineSignature(t?.modifiers));
        const idle = slot > after ? `does nothing with this belt (${slotsWords(after)})` : '';
        if (wasSig !== nowSig) {
            const [wasText, nowText] = [was, now].map((t) => (t ? talismanText(t, map) : 'empty'));
            const at = borrowed.findIndex((piece) => piece.sig === nowSig);
            const [shared] = at >= 0 ? borrowed.splice(at, 1) : [];
            const source = now ? ` (you have it${shared ? `, also worn by ${shared.names.join(', ')}` : ''})` : '';
            const nothing = now && idle ? `, ${idle}` : '';
            lines.push(`Talisman slot ${slot}: ${wasText} → ${nowText}${source}${nothing}`);
        } else if (idle && slot <= before) {
            lines.push(`Talisman slot ${slot}: ${talismanText(now, map)} ${idle}`);
        } else if (!idle && slot > before) {
            lines.push(`Talisman slot ${slot}: ${talismanText(now, map)} counts with this belt`);
        }
    }
    return lines;
}

/**
 * The talismans a build moves in that another combat loadout also wears. A piece no loadout wears is taken first.
 * @param {Object} from - The build searched from
 * @param {Object} to - The build shown
 * @param {Array<Object>} owned - `dataManager.getCharacterTalismans()`
 * @param {Array<{name: string, isCombat: boolean, talismanIds: Set<string>}>} loadouts - The other loadouts
 * @returns {Array<{sig: string, names: string[]}>} One per borrowed piece
 */
export function talismanSharedWith(from, to, owned, loadouts) {
    const count = (list, sig) => lined(list).filter((t) => lineSignature(t.modifiers) === sig).length;
    const namesOf = (piece) => [
        ...new Set(loadouts.filter((l) => l.isCombat && l.talismanIds.has(String(piece.id))).map((l) => l.name)),
    ];
    const out = [];
    for (const sig of new Set(lined(to.talismans).map((t) => lineSignature(t.modifiers)))) {
        const had = count(from.talismans, sig);
        const need = count(to.talismans, sig) - had;
        if (need <= 0) continue;
        // The slotted ones are what the build already holds
        const free = lined(owned)
            .filter((t) => lineSignature(t.modifiers) === sig)
            .sort((a, b) => Number(b.slotIndex >= 1) - Number(a.slotIndex >= 1))
            .slice(had)
            .map(namesOf)
            .sort((a, b) => Number(a.length > 0) - Number(b.length > 0));
        for (const names of free.slice(0, need)) if (names.length) out.push({ sig, names });
    }
    return out;
}
