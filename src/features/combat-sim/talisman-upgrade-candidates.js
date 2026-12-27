/**
 * Talisman candidates for the Combat Sim's Upgrade tab.
 *
 * Three kinds of row, all for the player's own character only:
 *
 * - **Swap** (`talisman_swap`): a spare combat talisman the player owns, tried in a belt slot of the simulated
 *   build. Free (cost 0): the talisman is already owned.
 * - **Reroll** (`talisman_reroll`): the best next improvement to a WORN talisman, taken from the Talisman lines
 *   ranking's `planImprovements` targets. The row simulates the talisman as the target lines ONLY (every other
 *   line counts as nothing), so its gain is a floor. Its cost is the expected orbs in coins when the orb scale is
 *   market prices, otherwise null (unpriced, shown with orb counts).
 * - **Tried belt** (`talisman_belt`): for a build that wears NO belt, a belt it does not wear together with talismans
 *   the player owns, compared with no belt. The belt comes from the Talisman lines section's "Try a belt" picker and
 *   travels in `inputs.triedBelt`. It costs the belt: 0 when one is held, null (never 0) when it has no price.
 *
 * Pure: no game data manager, no import of the advisor (it would be a cycle). Everything a row needs travels in
 * `params.talismanInputs`, a serializable bundle, so the Compare zones reuse key and the checkpoint fingerprint
 * (which digest `params`) see every input that changes a row.
 *
 * The sim DTO carries `dto.talismans = [{slotIndex 1..3, modifiers:[{hrid, grade}]}]`, UNSCALED: the engine scales
 * the lines by the belt's Talisman Power and applies the one-Special rule, so a row only rewrites lines.
 *
 * The one-Special rule and duplicate lines are the engine's (`computeTalismanBonuses`); this module never
 * pre-judges them, it hands the engine the build and lets it count.
 */

import { REMOVED_LINE_LABEL, getBeltSlotCount, isRemovedTalismanLine } from '../../utils/talisman-bonuses.js';

/** Candidate types */
export const TALISMAN_SWAP = 'talisman_swap';
export const TALISMAN_REROLL = 'talisman_reroll';
export const TALISMAN_BELT = 'talisman_belt';

const COMBAT_TYPE = '/talisman_types/combat';
const BELT_TYPE = '/equipment_types/belt';

/** Most reroll targets one worn talisman gets */
export const REROLLS_PER_TALISMAN = 3;

/**
 * Whether a candidate is one of the talisman kinds.
 * @param {Object|null|undefined} candidate
 * @returns {boolean}
 */
export function isTalismanCandidate(candidate) {
    return [TALISMAN_SWAP, TALISMAN_REROLL, TALISMAN_BELT].includes(candidate?.type);
}

/**
 * Whether a talisman row costs nothing: a spare already owned, or a tried belt already held. Such a row would top
 * every gold-per column, so it is ranked only on a gain that cleared its error bar.
 * @param {Object|null|undefined} candidate
 * @param {number|null} [cost] - The row's cost
 * @returns {boolean}
 */
export function isFreeTalismanRow(candidate, cost = candidate?.cost) {
    return candidate?.type === TALISMAN_SWAP || (candidate?.type === TALISMAN_BELT && cost === 0);
}

/**
 * A free swap: the rows that cost nothing and so would top every gold-per column unless they clear noise.
 * @param {Object|null|undefined} candidate
 * @returns {boolean}
 */
export function isFreeTalismanSwap(candidate) {
    return candidate?.type === TALISMAN_SWAP && candidate.cost === 0;
}

/**
 * A stable signature of a line list: order does not matter, grade does.
 * @param {Array<{hrid: string, grade: number}>|null|undefined} modifiers
 * @returns {string}
 */
export function lineSignature(modifiers) {
    return (Array.isArray(modifiers) ? modifiers : [])
        .filter((m) => m && typeof m.hrid === 'string')
        .map((m) => `${m.hrid}@${Number(m.grade) || 0}`)
        .sort()
        .join('|');
}

/** @returns {Array<{hrid: string, grade: number}>} A plain copy of the lines */
function copyLines(modifiers) {
    return (Array.isArray(modifiers) ? modifiers : [])
        .filter((m) => m && typeof m.hrid === 'string')
        .map((m) => ({
            hrid: m.hrid,
            grade: Number(m.grade) || 0,
            // A fraction of a copy (the average-rolls row); a real line has none
            ...(Number.isFinite(m.share) ? { share: m.share } : {}),
        }));
}

/** @returns {boolean} Whether a line is a combat one in the game data */
function isCombatLine(modifier, modifierDetailMap) {
    return modifierDetailMap?.[modifier?.hrid]?.talismanTypeHrid === COMBAT_TYPE;
}

/** @returns {boolean} Whether the record holds at least one line and every line is a combat one */
function isCombatTalisman(modifiers, modifierDetailMap) {
    const lines = copyLines(modifiers);
    return lines.length > 0 && lines.every((m) => isCombatLine(m, modifierDetailMap));
}

/**
 * Lines as text: "Armor G2, Ability Damage G3".
 * @param {Array<{hrid: string, grade: number}>} lines
 * @param {Object|null} modifierDetailMap
 * @returns {string}
 */
export function linesText(lines, modifierDetailMap) {
    const parts = copyLines(lines).map((m) => {
        if (isRemovedTalismanLine(m.hrid, modifierDetailMap)) return REMOVED_LINE_LABEL;
        const name =
            modifierDetailMap?.[m.hrid]?.name ||
            String(m.hrid.split('/').pop() || m.hrid)
                .replace(/_/g, ' ')
                .replace(/^./, (c) => c.toUpperCase());
        return `${name} G${m.grade}`;
    });
    return parts.length ? parts.join(', ') : 'no lines';
}

/** The appearance fields a badge needs, as plain data (a saved row must not hold a live record) */
function appearanceOf(record) {
    return {
        talismanTypeHrid: record?.talismanTypeHrid || COMBAT_TYPE,
        iconHrid: record?.iconHrid ?? null,
        marker: record?.marker ?? null,
        ...(record?.groupNumber != null ? { groupNumber: record.groupNumber } : {}),
    };
}

/**
 * The combat talismans a character owns, reduced to plain data for `params.talismanInputs.owned`. Pending rolls
 * are ignored: only the lines a talisman holds now count. A talisman with no lines is dropped.
 * @param {Array<Object>} records - `dataManager.getCharacterTalismans()`
 * @param {Object|null} modifierDetailMap
 * @returns {Array<{id: *, slotIndex: number, modifiers: Array<Object>, talismanTypeHrid: string, iconHrid: *, marker: *}>}
 */
export function ownedCombatTalismans(records, modifierDetailMap) {
    return (Array.isArray(records) ? records : [])
        .filter((r) => r?.talismanTypeHrid === COMBAT_TYPE && isCombatTalisman(r.modifiers, modifierDetailMap))
        .map((r) => ({
            id: r.id ?? null,
            slotIndex: Number.isInteger(r.slotIndex) ? r.slotIndex : 0,
            modifiers: copyLines(r.modifiers),
            ...appearanceOf(r),
        }));
}

/**
 * What the simulated build wears: the belt's slot count and what each slot holds now.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @returns {{slots: Array<{n: number, record: Object|null, fullSig: string, combat: boolean}>}|null} Null with no belt
 */
function buildSlots(playerDTO, gameData) {
    const belt = playerDTO?.equipment?.[BELT_TYPE];
    const beltHrid = belt?.hrid || belt?.itemHrid;
    if (!beltHrid) return null;
    const count = getBeltSlotCount({ itemHrid: beltHrid }, gameData?.itemDetailMap);
    if (!(count >= 1)) return null;
    const map = gameData?.talismanModifierDetailMap;
    const slots = [];
    for (let n = 1; n <= count; n++) {
        const record = (playerDTO.talismans || []).find((t) => t?.slotIndex === n) || null;
        slots.push({
            n,
            record,
            fullSig: lineSignature(record?.modifiers),
            combat: isCombatTalisman(record?.modifiers, map),
        });
    }
    return { slots };
}

/**
 * Whether a build's belt slot is empty, so its talismans do nothing and only a tried belt gives rows.
 * @param {Object} playerDTO
 * @returns {boolean}
 */
export function wearsNoBelt(playerDTO) {
    const belt = playerDTO?.equipment?.[BELT_TYPE];
    return !belt?.hrid && !belt?.itemHrid;
}

/**
 * Candidate rows for a build with no belt: the tried belt with each distinct combat talisman owned in slot 1, and
 * with several at once. The talismans that go in together are every one owned when they all fit, else the ones the
 * build has slotted (two or more). More owned than fit and fewer than two slotted: each is tried alone. Lines edited
 * in Configure stay on a build whose belt is taken off, so a slotted talisman counts only when an owned one has its
 * exact lines, each owned copy once: the row's cost is the belt alone.
 *
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Object|null} inputs - `params.talismanInputs`
 * @returns {Array<Object>} Empty when the build wears a belt, none is tried or no combat talisman is owned
 */
export function generateTriedBeltRows(playerDTO, gameData, inputs) {
    const belt = inputs?.triedBelt;
    if (!belt?.hrid || !Array.isArray(inputs.owned) || !wearsNoBelt(playerDTO)) return [];
    const slots = getBeltSlotCount({ itemHrid: belt.hrid }, gameData?.itemDetailMap);
    if (!(slots >= 1)) return [];
    const map = gameData?.talismanModifierDetailMap;
    const owned = inputs.owned.filter((r) => isCombatTalisman(r.modifiers, map));
    const row = (records) => {
        const set = records.map((r, i) => ({ slotIndex: i + 1, modifiers: copyLines(r.modifiers) }));
        const lines = set.map((t) => linesText(t.modifiers, map));
        return {
            type: TALISMAN_BELT,
            slot: 'talisman_belt',
            upgradeHrid: `talisman_belt:${belt.hrid}@${belt.level}:${set.map((t) => lineSignature(t.modifiers)).join('/')}`,
            upgradeLevel: 0,
            description:
                set.length === 1
                    ? `${belt.label} with ${lines[0]}`
                    : `${belt.label} with ${set.length} talismans: ${lines.join(' / ')}`,
            cost: Number.isFinite(belt.cost?.price) && belt.cost.price >= 0 ? belt.cost.price : null,
            noPurchase: true,
            isSelf: true,
            talismanBelt: {
                hrid: belt.hrid,
                level: belt.level,
                label: belt.label,
                kind: belt.cost?.kind || 'unpriced',
                costText: belt.costText || '',
                needs: belt.needs || '',
            },
            talismanSet: set,
            talismanAppearance: appearanceOf(records[0]),
        };
    };
    const distinct = [...new Map(owned.map((r) => [lineSignature(r.modifiers), r])).values()];
    const rows = distinct.map((r) => row([r]));
    const copies = new Map();
    for (const r of owned) {
        const sig = lineSignature(r.modifiers);
        copies.set(sig, (copies.get(sig) || 0) + 1);
    }
    const slotted = (playerDTO.talismans || [])
        .filter((t) => t?.slotIndex >= 1 && t.slotIndex <= slots && isCombatTalisman(t.modifiers, map))
        .sort((a, b) => a.slotIndex - b.slotIndex)
        .filter((t) => {
            const sig = lineSignature(t.modifiers);
            const left = copies.get(sig) || 0;
            copies.set(sig, left - 1);
            return left > 0;
        });
    const together = owned.length <= slots ? owned : slotted;
    if (together.length >= 2) rows.push(row(together));
    return rows;
}

/**
 * The two rows of new talismans for a build with no belt whose owned combat talismans do not fill the tried one
 * (`talisman-new-talismans.js` works out what they wear and cost).
 *
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Object|null} inputs - `params.talismanInputs`
 * @returns {Array<Object>}
 */
export function generateNewTalismanRows(playerDTO, gameData, inputs) {
    const belt = inputs?.triedBelt;
    const planned = inputs?.newTalismans;
    if (!belt?.hrid || !planned || !wearsNoBelt(playerDTO)) return [];
    const slots = getBeltSlotCount({ itemHrid: belt.hrid }, gameData?.itemDetailMap);
    if (!(slots >= 1) || (inputs.owned?.length || 0) >= slots) return [];
    const map = gameData?.talismanModifierDetailMap;
    const row = (kind, data, key, description) => ({
        type: TALISMAN_BELT,
        slot: 'talisman_belt',
        upgradeHrid: `talisman_belt:${belt.hrid}@${belt.level}:${key}`,
        upgradeLevel: 0,
        description,
        cost: Number.isFinite(data.cost) ? data.cost : null,
        noPurchase: true,
        isSelf: true,
        talismanBelt: {
            hrid: belt.hrid,
            level: belt.level,
            label: belt.label,
            kind: belt.cost?.kind || 'unpriced',
            costText: belt.costText || '',
            needs: belt.needs || '',
        },
        talismanSet: data.talismans,
        newTalismans: {
            kind,
            unpriced: data.unpriced || [],
            coreText: data.coreText || '',
            coreHrids: Object.keys(data.cores || {}),
            orbs: data.orbs ?? null,
            upperBound: Boolean(data.upperBound),
            referenceName: data.referenceName || null,
            ironCow: Boolean(data.ironCow),
        },
        talismanAppearance: { talismanTypeHrid: COMBAT_TYPE, iconHrid: null, marker: null },
    });
    const out = [];
    if (planned.average?.talismans?.length) {
        out.push(row('average', planned.average, 'new-average', `${belt.label} + new talismans, average rolls`));
    }
    if (planned.aim?.talismans?.length) {
        const sets = planned.aim.talismans.map((t) => linesText(t.modifiers, map));
        const sigs = planned.aim.talismans.map((t) => lineSignature(t.modifiers)).join('/');
        out.push(
            row('aim', planned.aim, `new-aim:${sigs}`, `${belt.label} + best set to aim for: ${sets.join(' / ')}`)
        );
    }
    return out;
}

/**
 * Candidate swaps: each spare combat talisman in each belt slot of the build.
 *
 * A spare is an owned combat talisman the build does not use: per distinct line set, the copies owned minus the
 * copies the build wears, so a build that already holds two identical talismans has no spare of that kind unless a
 * third is owned. Spares with identical lines are one candidate (slots are interchangeable). Slots holding the same
 * lines are one candidate (the first), and an empty slot is offered once (the lowest). A swap that would put the
 * lines a slot already holds back is skipped.
 *
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Object|null} inputs - `params.talismanInputs`
 * @returns {Array<Object>}
 */
export function generateTalismanSwaps(playerDTO, gameData, inputs) {
    const built = buildSlots(playerDTO, gameData);
    if (!built || !Array.isArray(inputs?.owned)) return [];
    const map = gameData?.talismanModifierDetailMap;
    const used = new Map();
    for (const slot of built.slots) {
        if (slot.combat) used.set(slot.fullSig, (used.get(slot.fullSig) || 0) + 1);
    }
    const owned = new Map();
    for (const record of inputs.owned) {
        const sig = lineSignature(record.modifiers);
        if (!sig || !isCombatTalisman(record.modifiers, map)) continue;
        const entry = owned.get(sig) || { record, copies: 0 };
        entry.copies += 1;
        owned.set(sig, entry);
    }
    // One representative slot per distinct content: slots with identical lines are interchangeable
    const seenSlots = new Set();
    const targets = [];
    for (const slot of built.slots) {
        const key = slot.record && slot.fullSig ? slot.fullSig : 'empty';
        if (seenSlots.has(key)) continue;
        seenSlots.add(key);
        targets.push(slot);
    }
    const out = [];
    for (const [sig, { record, copies }] of owned) {
        if (copies - (used.get(sig) || 0) <= 0) continue;
        for (const slot of targets) {
            if (slot.fullSig === sig) continue;
            const empty = !slot.record || !slot.fullSig;
            const lines = copyLines(record.modifiers);
            out.push({
                type: TALISMAN_SWAP,
                slot: `talisman_slot_${slot.n}`,
                upgradeHrid: `talisman:${sig}`,
                upgradeLevel: 0,
                description: `Slot ${slot.n}: ${empty ? 'fill with' : 'swap in'} ${linesText(lines, map)}`,
                cost: 0,
                noPurchase: true,
                isSelf: true,
                talismanSlot: slot.n,
                talismanLines: lines,
                talismanSpareSig: sig,
                replacesSig: slot.fullSig,
                replacesText: empty ? 'empty' : linesText(slot.record.modifiers, map),
                talismanAppearance: appearanceOf(record),
            });
        }
    }
    return out;
}

/**
 * Candidate rerolls, from the prepared targets in `inputs.rerolls`, each checked against what the build's slot
 * holds now. A target prepared for lines the slot no longer holds (the build was edited between preparing and
 * running) is dropped rather than applied to the wrong talisman.
 *
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Object|null} inputs - `params.talismanInputs`
 * @returns {Array<Object>}
 */
export function generateTalismanRerolls(playerDTO, gameData, inputs) {
    const built = buildSlots(playerDTO, gameData);
    if (!built || !Array.isArray(inputs?.rerolls)) return [];
    const map = gameData?.talismanModifierDetailMap;
    const out = [];
    const perSlot = new Map();
    for (const entry of inputs.rerolls) {
        const slot = built.slots.find((s) => s.n === entry?.slot);
        if (!slot || !slot.combat || slot.fullSig !== entry.fromSig) continue;
        if ((perSlot.get(slot.n) || 0) >= REROLLS_PER_TALISMAN) continue;
        const to = copyLines(entry.to);
        if (!to.length) continue;
        const toSig = lineSignature(to);
        if (toSig === slot.fullSig) continue;
        perSlot.set(slot.n, (perSlot.get(slot.n) || 0) + 1);
        const coins = Number.isFinite(entry.coins) && entry.coins >= 0 ? entry.coins : null;
        out.push({
            type: TALISMAN_REROLL,
            slot: `talisman_slot_${slot.n}`,
            upgradeHrid: `talisman_lines:${toSig}`,
            upgradeLevel: 0,
            description: `Slot ${slot.n}: ${linesText(slot.record.modifiers, map)} → ${linesText(to, map)}`,
            cost: coins,
            noPurchase: true,
            isSelf: true,
            talismanSlot: slot.n,
            talismanLines: to,
            replacesSig: slot.fullSig,
            replacesText: linesText(slot.record.modifiers, map),
            talismanOrbs: {
                orbs: Number.isFinite(entry.orbs) ? entry.orbs : null,
                upperBound: Boolean(entry.upperBound),
                counts: entry.counts && typeof entry.counts === 'object' ? { ...entry.counts } : null,
                referenceName: entry.referenceName || null,
            },
            talismanAppearance: appearanceOf(entry.appearance || slot.record),
        });
    }
    return out;
}

/**
 * Every talisman candidate for one player: swaps then rerolls, or the tried belt's rows when no belt is worn. Empty for anyone but the live character.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Object|null} inputs - `params.talismanInputs`
 * @param {{isSelf: boolean}} options
 * @returns {Array<Object>}
 */
export function generateTalismanCandidates(playerDTO, gameData, inputs, { isSelf } = {}) {
    if (!isSelf || !inputs || !gameData?.talismansEnabled) return [];
    return [
        ...generateTalismanSwaps(playerDTO, gameData, inputs),
        ...generateTalismanRerolls(playerDTO, gameData, inputs),
        ...generateTriedBeltRows(playerDTO, gameData, inputs),
        ...generateNewTalismanRows(playerDTO, gameData, inputs),
    ];
}

/**
 * A talisman row made for one loadout as a row a whole Labyrinth run can rank once for every loadout it reaches. It is
 * about the talisman, not its slot: loadouts hold one talisman in different slots, so the row names the lines it
 * replaces and each loadout's slot is looked up when it is applied (`talismanForDTO`). A loadout is matched by lines
 * (the sim build carries no talisman id), so two talismans with the same lines are one.
 * @param {Object} candidate - From {@link generateTalismanCandidates}
 * @param {Object|null} inputs - The inputs it was generated from, for how many copies of a spare are owned
 * @param {Object|null} modifierDetailMap
 * @returns {Object} A new candidate
 */
export function pooledTalismanCandidate(candidate, inputs, modifierDetailMap) {
    if (candidate.type === TALISMAN_BELT) return { ...candidate, talismanPooled: true };
    const { talismanSlot: _slot, ...rest } = candidate;
    const to = linesText(candidate.talismanLines, modifierDetailMap);
    const out = { ...rest, slot: 'talisman', talismanPooled: true };
    if (candidate.type === TALISMAN_REROLL) return { ...out, description: `Reroll ${candidate.replacesText} → ${to}` };
    return {
        ...out,
        description: candidate.replacesSig ? `Swap ${candidate.replacesText} → ${to}` : `Fill an empty slot: ${to}`,
        talismanCopies: (inputs?.owned || []).filter((r) => lineSignature(r.modifiers) === candidate.talismanSpareSig)
            .length,
    };
}

/**
 * A talisman row as it goes into one build, or null when it changes nothing there: a belt row needs a build with no
 * belt, a reroll or swap needs the lines it replaces (or an empty slot) on the belt, and a swap needs a copy of the
 * spare the build does not wear yet.
 * @param {Object} candidate
 * @param {Object} dto - A sim player DTO
 * @param {Object|null} [gameData] - For the belt's slot count; without it the lowest matching slot is taken
 * @returns {Object|null} The candidate with its `talismanSlot` for this build
 */
export function talismanForDTO(candidate, dto, gameData = null) {
    if (candidate.type === TALISMAN_BELT) return wearsNoBelt(dto) ? candidate : null;
    if (wearsNoBelt(dto)) return null;
    const belt = dto.equipment[BELT_TYPE];
    const count = gameData ? getBeltSlotCount({ itemHrid: belt.hrid || belt.itemHrid }, gameData.itemDetailMap) : 3;
    const sigs = Array.from({ length: count }, (_, i) =>
        lineSignature((dto.talismans || []).find((t) => t?.slotIndex === i + 1)?.modifiers)
    );
    const wanted = candidate.replacesSig || '';
    if (!candidate.talismanPooled) return sigs[candidate.talismanSlot - 1] === wanted ? candidate : null;
    if (candidate.type === TALISMAN_SWAP) {
        const worn = sigs.filter((sig) => sig === candidate.talismanSpareSig).length;
        if (worn >= candidate.talismanCopies) return null;
    }
    const at = sigs.indexOf(wanted);
    return at < 0 ? null : { ...candidate, talismanSlot: at + 1 };
}

/**
 * What a belt row must not share a plan with in a whole run: every talisman a pooled row replaces. Belt power scales
 * them all.
 * @param {Array<Object>} candidates - The run's candidates
 * @returns {string[]} Signatures, '' for an empty slot
 */
export function pooledReplacedSigs(candidates) {
    return [
        ...new Set(
            candidates
                .filter((c) => c.talismanPooled && c.type !== TALISMAN_BELT && isTalismanCandidate(c))
                .map((c) => c.replacesSig || '')
        ),
    ];
}

/** @returns {string} The plan group of the talisman (or empty slot) a pooled row replaces */
export function pooledWornKey(sig) {
    return `talisman_worn:${sig || 'empty'}`;
}

/**
 * Extra sims a count should add for rerolls that are not prepared yet (the pre-run notes cannot run the orb
 * solver): up to three per worn combat talisman. Zero once the targets are prepared (then they are candidates).
 * @param {Object|null} inputs - `params.talismanInputs`
 * @returns {number}
 */
export function pendingRerollEstimate(inputs) {
    // New-talisman rows not worked out yet (a pre-run count): the two rows, and the ranking's sims when it must run
    const fresh = inputs && !inputs.newTalismans ? Number(inputs.newTalismanSims) || 0 : 0;
    return fresh + rerollsPending(inputs);
}

/** @returns {number} The rerolls a count should expect before they are prepared */
function rerollsPending(inputs) {
    if (!inputs || Array.isArray(inputs.rerolls)) return 0;
    return Math.max(0, Math.floor(Number(inputs.rerollEstimate) || 0));
}

/**
 * Write a candidate's lines into the DTO's slot. Replaces the slot's record (any other slot is untouched) with
 * `{slotIndex, modifiers}` in the shape the adapter builds. Throws when the slot no longer holds the lines the row
 * was measured against, so a stale apply fails loudly instead of overwriting a different talisman. A tried belt's row
 * puts the belt and its talismans on, and throws on a build that wears a belt by now.
 *
 * @param {Object} dto - A sim player DTO, changed in place
 * @param {Object} candidate - A talisman candidate
 * @param {Object|null} [gameData] - For a pooled row: the belt's real slot count, as `talismanForDTO` counted it
 * @returns {Object} The same DTO
 */
export function applyTalismanCandidate(dto, candidate, gameData = null) {
    if (candidate?.type === TALISMAN_BELT) {
        const { talismanBelt: belt, talismanSet: set } = candidate;
        if (!belt?.hrid || !set?.length) throw new Error('That belt row has no belt or talismans. Analyze again.');
        if (!wearsNoBelt(dto)) {
            throw new Error('This build wears a belt now, and the row was measured without one. Analyze again.');
        }
        dto.equipment = { ...dto.equipment, [BELT_TYPE]: { hrid: belt.hrid, enhancementLevel: belt.level } };
        dto.talismans = set.map((t) => ({ slotIndex: t.slotIndex, modifiers: copyLines(t.modifiers) }));
        return dto;
    }
    if (candidate?.talismanPooled) {
        const placed = talismanForDTO(candidate, dto, gameData);
        if (!placed) throw new Error('This build no longer holds what that talisman row replaces. Analyze again.');
        return applyTalismanCandidate(dto, { ...placed, talismanPooled: false });
    }
    const slot = candidate?.talismanSlot;
    if (!Number.isInteger(slot) || !Array.isArray(candidate.talismanLines) || !candidate.talismanLines.length) {
        throw new Error('That talisman row has no slot or lines. Analyze again.');
    }
    const current = (dto.talismans || []).find((t) => t?.slotIndex === slot) || null;
    if (lineSignature(current?.modifiers) !== (candidate.replacesSig || '')) {
        throw new Error(`Talisman slot ${slot} changed since this row was measured. Analyze again.`);
    }
    const others = (dto.talismans || []).filter((t) => t?.slotIndex !== slot);
    dto.talismans = [...others, { slotIndex: slot, modifiers: copyLines(candidate.talismanLines) }].sort(
        (a, b) => a.slotIndex - b.slotIndex
    );
    return dto;
}

/**
 * Budget conflict keys. The first is the worn slot (the group): two rows for one slot never go in one plan, which
 * covers a swap against a reroll of the talisman in it and two rerolls of one talisman. A swap also claims its
 * spare's line set: one spare cannot sit in two slots (two identical spares are one candidate, so the plan stays on
 * the safe side of that). A tried belt claims the belt slot and every talisman slot, as a belt equipment row does.
 * @param {Object} candidate
 * @returns {string[]}
 */
export function talismanConflictKeys(candidate) {
    if (candidate.talismanPooled) return pooledConflictKeys(candidate);
    if (candidate.type === TALISMAN_BELT) return [`slot:${BELT_TYPE}`, ...beltRowTalismanKeys()];
    const keys = [`talisman_slot:${candidate.talismanSlot}`];
    if (candidate.type === TALISMAN_SWAP) keys.push(`talisman_spare:${candidate.talismanSpareSig}`);
    return keys;
}

/**
 * The conflict keys of a whole-run row. The group is the talisman replaced, whichever slot each loadout keeps it in. A
 * reroll uses its talisman's lines up, so it also conflicts with moving a spare of those lines and with a tried belt
 * holding them; a tried belt reaches only loadouts with no belt, so it leaves the others' talismans alone.
 */
function pooledConflictKeys(candidate) {
    if (candidate.type === TALISMAN_BELT) {
        const held = candidate.newTalismans ? [] : candidate.talismanSet.map((t) => lineSignature(t.modifiers));
        return [`slot:${BELT_TYPE}`, ...new Set(held.map((sig) => `talisman_set:${sig}`))];
    }
    const keys = [pooledWornKey(candidate.replacesSig)];
    if (candidate.type === TALISMAN_SWAP) keys.push(`talisman_spare:${candidate.talismanSpareSig}`);
    else keys.push(`talisman_spare:${candidate.replacesSig}`, `talisman_set:${candidate.replacesSig}`);
    return keys;
}

/**
 * The conflict keys a belt equipment row adds: a belt row changes the slot count and the power every talisman line
 * is scaled by, so it conflicts with every talisman row.
 * @returns {string[]}
 */
export function beltRowTalismanKeys() {
    return [1, 2, 3].map((n) => `talisman_slot:${n}`);
}

/**
 * The checkpoint/assignment key part for a talisman row: slot, what it replaces and what it becomes.
 * @param {Object} candidate
 * @returns {string}
 */
export function talismanAssignmentKey(candidate) {
    if (candidate.type === TALISMAN_BELT) return `${candidate.type}:${candidate.upgradeHrid}`;
    return `${candidate.type}:${candidate.talismanPooled ? 'any' : candidate.talismanSlot}:${candidate.replacesSig || ''}>${lineSignature(candidate.talismanLines)}`;
}

/**
 * The cost detail a talisman row carries: what the unpriced table and the cost basis read.
 * @param {Object} candidate
 * @returns {Object}
 */
export function talismanCostDetail(candidate) {
    if (candidate.type === TALISMAN_SWAP) {
        return { talisman: { kind: 'swap' }, note: 'A talisman you already own: nothing to buy.' };
    }
    if (candidate.type === TALISMAN_BELT && candidate.newTalismans) {
        const unpriced = candidate.newTalismans.unpriced;
        return {
            talisman: { kind: 'belt' },
            note: talismanCostSentence(candidate, candidate.cost ?? null),
            // Priced when the row was made and refused since (test-server rules): the total is not known
            ...(candidate.cost == null
                ? { unpriced: unpriced.length ? [...unpriced] : [`${candidate.talismanBelt.label} and its cores`] }
                : {}),
        };
    }
    if (candidate.type === TALISMAN_BELT) {
        const { label, level, kind } = candidate.talismanBelt;
        const why = kind === 'ironcow' ? 'an Iron Cow cannot buy it' : `none for sale at +${level}`;
        return {
            talisman: { kind: 'belt' },
            note: talismanCostSentence(candidate, candidate.cost ?? null),
            ...(candidate.cost == null ? { unpriced: [`${label} (${why})`] } : {}),
        };
    }
    const orbs = candidate.talismanOrbs || {};
    const detail = {
        talisman: {
            kind: 'reroll',
            orbs: orbs.orbs,
            upperBound: Boolean(orbs.upperBound),
            counts: orbs.counts || null,
            referenceName: orbs.referenceName || null,
        },
    };
    if (candidate.cost == null) detail.unpriced = ['Reforging Orbs (no market price)'];
    return detail;
}

/**
 * The cost sentence for a talisman row, from its own data: what it costs and on what basis.
 * @param {Object} candidate
 * @param {number|null} cost - The row's cost
 * @returns {string}
 */
export function talismanCostSentence(candidate, cost) {
    if (candidate?.type === TALISMAN_SWAP) return 'A talisman you already own: nothing to buy.';
    if (candidate?.type === TALISMAN_BELT && candidate.newTalismans) return newTalismanSentence(candidate, cost);
    if (candidate?.type === TALISMAN_BELT) {
        const { label, kind, costText } = candidate.talismanBelt;
        // Priced when the row was made, refused since: the run's test-server rules have no live price for it
        const text = cost == null && kind === 'priced' ? 'belt price not known' : costText;
        return `${label}: ${text}. The talismans are yours already.`;
    }
    return talismanDetailSentence(candidate?.talismanOrbs, cost);
}

/** The cost sentence of a new-talismans row: the belt, the cores, the orbs and what has no price */
function newTalismanSentence(candidate, cost) {
    const { label, costText } = candidate.talismanBelt;
    const made = candidate.newTalismans;
    const parts = [`${label}: ${costText}.`, `Making the talismans takes ${made.coreText || 'talisman cores'}.`];
    if (made.kind === 'aim') {
        const name = made.referenceName || 'Reforging Orbs';
        parts.push(
            Number.isFinite(made.orbs)
                ? `${made.upperBound ? 'At most about' : 'About'} ${Math.round(made.orbs).toLocaleString('en-US')} ${name} expected to roll the set.`
                : 'The orbs to roll the set could not be counted.'
        );
    }
    if (made.ironCow) {
        parts.push('An Iron Cow cannot buy the parts, so there is no coin total.');
    } else if (cost == null) {
        const missing = made.unpriced.length ? made.unpriced.join(', ') : 'a current price';
        parts.push(`No total: not priced for ${missing}.`);
    } else {
        parts.push('The total is every part at market prices.');
    }
    return parts.join(' ');
}

/**
 * The reroll half of {@link talismanCostSentence}, from a row's orb figures alone (the cost detail carries them too).
 * @param {{orbs?: number|null, upperBound?: boolean, referenceName?: string|null}|null|undefined} info
 * @param {number|null} cost - The row's cost in coins, null when unpriced
 * @returns {string}
 */
export function talismanDetailSentence(info, cost) {
    const name = info?.referenceName || 'Reforging Orbs';
    const orbs = Number.isFinite(info?.orbs)
        ? `${info.upperBound ? 'At most about' : 'About'} ${Math.round(info.orbs).toLocaleString('en-US')} ${name} expected`
        : 'Orb count not available';
    return cost == null
        ? `${orbs}. The orb scale has no market price, so there is no coin figure.`
        : `${orbs}, each priced from the market. No resale: orbs are used up.`;
}

/**
 * The short note a talisman row shows, and its hover. A reroll's gain is a floor: the row simulates the target
 * lines only.
 * @param {Object} candidate
 * @returns {{text: string, title: string}|null}
 */
export function talismanRowNote(candidate) {
    if (candidate?.type === TALISMAN_SWAP) {
        const { talismanPooled: pooled, talismanSlot: slot, replacesSig, replacesText } = candidate;
        const filled = `${pooled ? 'each loadout this row reaches' : `slot ${slot}`}, in place of ${replacesText || 'what is there'}`;
        const empty = pooled ? 'an empty slot of each loadout this row reaches' : `slot ${slot}, which is empty`;
        return { text: 'owned', title: `Yours already. It goes in ${replacesSig ? filled : empty}.` };
    }
    if (candidate?.type === TALISMAN_BELT && candidate.newTalismans) {
        const { label, costText, needs } = candidate.talismanBelt;
        const average = candidate.newTalismans.kind === 'average';
        return {
            text: average ? 'average of rolls' : 'target set',
            title:
                (average
                    ? 'An average, not a talisman you will get: every line weighted by how often a freshly made talisman ' +
                      'rolls it, at G1-G3. Your own rolls can be much better or worse. '
                    : 'The set the Talisman lines ranking planned. You have to make and reroll the talismans to get it. ') +
                `Tried with ${label} (${costText})${needs ? `; it ${needs}` : ''}; the gain is over wearing no belt.`,
        };
    }
    if (candidate?.type === TALISMAN_BELT) {
        const { label, kind, costText, needs } = candidate.talismanBelt;
        const held = kind === 'bag' || kind === 'worn';
        return {
            text: held ? 'belt not worn' : 'belt not owned',
            title:
                `Tried with ${label}, a belt ${held ? 'this build does not wear' : 'you do not own'} (${costText})${needs ? `; it ${needs}` : ''}. ` +
                'The gain is over wearing no belt. Nothing on your character changes.',
        };
    }
    if (candidate?.type === TALISMAN_REROLL) {
        const orbs = candidate.talismanOrbs?.orbs;
        const orbText = Number.isFinite(orbs)
            ? `about ${Math.round(orbs).toLocaleString('en-US')} orbs expected`
            : 'orbs not counted';
        return {
            text: 'floor',
            title:
                `Reroll ${candidate.talismanPooled ? 'this talisman' : `the talisman in slot ${candidate.talismanSlot}`} to hold the target lines (${orbText}${candidate.talismanOrbs?.upperBound ? ', an upper bound' : ''}). ` +
                'The row simulates the target lines only; any other line the rerolled talisman keeps counts as nothing here, so the real gain is at least this much.',
        };
    }
    return null;
}

/**
 * The sentence for a run that produced no talisman rows, or null when it did (or the chip was not on).
 * @param {Object|null} inputs - `params.talismanInputs` as the run used it
 * @param {number} swapCount
 * @param {number} rerollCount
 * @returns {string|null}
 */
export function talismanRunNote(inputs, swapCount, rerollCount) {
    if (!inputs) return null;
    if (inputs.rerollStatus === 'no_belt') return triedBeltRunNote(inputs);
    const parts = [];
    if (!swapCount) parts.push('No spare combat talismans to try in the belt.');
    if (!rerollCount) {
        const why = {
            no_ranking: 'Run "Talisman lines" below first to get reroll rows.',
            stale: 'The Talisman lines ranking is out of date: run it again to get reroll rows.',
            other_player: 'The Talisman lines ranking is for another player: run it for this one to get reroll rows.',
            no_orbs: 'Reroll rows need the orb tables, which are not loaded.',
            stopped: 'Stopped before the reroll targets were worked out.',
            nothing: 'No reroll would improve a worn talisman.',
            not_ranked: 'The talisman lines could not be ranked for these fights, so there are no reroll rows.',
        }[inputs.rerollStatus];
        if (why) parts.push(why);
    }
    return parts.length ? parts.join(' ') : null;
}

/**
 * What a run says for a build with no belt: which belt its rows try, what that costs and where to change it, or why
 * there are no rows.
 * @param {Object} inputs - `params.talismanInputs`
 * @returns {string}
 */
function triedBeltRunNote(inputs) {
    const belt = inputs.triedBelt;
    const picker = inputs.beltPicker !== false;
    if (!belt) {
        return picker
            ? 'You wear no Talisman Belt and none is picked. Pick one at "Try a belt" below to get rows with it.'
            : 'You wear no Talisman Belt, and your level allows none to try.';
    }
    const held = inputs.owned?.length || 0;
    const planned = inputs.newTalismans;
    // Rows of new talismans come when the ones held do not fill the belt
    const adding = Boolean(planned?.average || inputs.newTalismanSims) && held < (belt.slots || 0);
    if (adding) {
        const tried = `new talismans in ${belt.label} (${belt.costText}${belt.needs ? `; it ${belt.needs}` : ''})`;
        const averageOnly = planned ? !planned.aim : inputs.newTalismanRows === 1;
        const which = averageOnly ? 'at average rolls' : 'at average rolls and as the best set to aim for';
        return (
            `You wear no Talisman Belt, so ${tried} are tried ${which}. ` +
            'Gains are over wearing no belt.' +
            (planned?.why ? ` No best-set row: ${planned.why}` : '') +
            (held ? ' Your own talismans are tried with the belt too.' : '') +
            (picker ? ' Pick another belt at "Try a belt" below.' : '') +
            ' Reroll rows need a belt you wear.'
        );
    }
    if (planned?.why) return `You wear no Talisman Belt. No rows for new talismans: ${planned.why}`;
    if (!held) {
        return (
            `You wear no Talisman Belt and hold no combat talisman to put in one, and a belt with no talisman does nothing.` +
            (picker ? ' "Talisman lines" below ranks the lines to aim for.' : '')
        );
    }
    return (
        `You wear no Talisman Belt, so your talismans are tried with ${belt.label} (${belt.costText})${belt.needs ? `; it ${belt.needs}` : ''}. ` +
        'Gains are over wearing no belt.' +
        (inputs.owned.length > belt.slots
            ? ` You hold ${inputs.owned.length} and it has ${belt.slots} slot${belt.slots === 1 ? '' : 's'}, so each is tried alone${belt.slots > 1 ? ', plus the ones slotted together if there are two or more' : ''}.`
            : '') +
        (picker ? ' Pick another belt at "Try a belt" below.' : '') +
        ' Reroll rows need a belt you wear.'
    );
}

/**
 * The sentence a finished (or stopped) run shows above its table about its talisman rows: why a kind is missing, and
 * what to read the rows that are there by. Null when the Talismans set was not part of the run, or nothing needs saying.
 * @param {Object} args
 * @param {Object|null} args.inputs - The run's `params.talismanInputs`
 * @param {boolean} args.isSelf - Whether the analysed player is the live character
 * @param {Array<Object>} args.candidates - The run's candidates (every one that was set out to be measured)
 * @returns {string|null}
 */
export function talismanResultNote({ inputs, isSelf, candidates }) {
    if (!isSelf) return 'Talismans: your own character only, so this player has no talisman rows.';
    if (!inputs) return 'Talismans: All players adds no talisman rows. Pick yourself in the Player box.';
    const swaps = candidates.filter((c) => c.type === TALISMAN_SWAP).length;
    const rerolls = candidates.filter((c) => c.type === TALISMAN_REROLL);
    const parts = [];
    const missing = talismanRunNote(inputs, swaps, rerolls.length);
    if (missing) parts.push(missing);
    const fresh = candidates.filter((c) => c.newTalismans);
    if (fresh.some((c) => c.newTalismans.kind === 'average')) {
        parts.push(
            'The "average rolls" row is the average of freshly made talismans: your own rolls can be much better or worse.'
        );
    }
    if (rerolls.some((c) => c.cost == null)) {
        parts.push(
            'Reroll rows show orb counts, not coins: the orb scale has no market price, so they have no cost to rank by.'
        );
    }
    if (rerolls.some((c) => c.talismanOrbs?.upperBound) || inputs.rerollLimited) {
        parts.push('Some reroll costs are upper bounds (the orb solver reached its limit).');
    }
    if (rerolls.length) {
        parts.push('A reroll row simulates the target lines only, so its gain is a floor.');
    }
    return parts.length ? `Talismans: ${parts.join(' ')}` : null;
}

/**
 * Work out the reroll targets for the worn combat talismans of a build, from the Talisman lines ranking.
 *
 * One `planImprovements` call per worn talisman (top three), so every worn talisman gets its own best targets
 * rather than sharing one global top list. The ranking must be fresh and for this player: the caller passes
 * `ranking` only then.
 *
 * @param {Object} args
 * @param {Object} args.playerDTO
 * @param {Object} args.gameData
 * @param {Array<Object>} args.owned - `dataManager.getCharacterTalismans()` (for appearance and ids)
 * @param {{rows: Array<Object>, capGrade: number}|null} args.ranking - null when there is none to use
 * @param {Object|null} args.solver - An orb solver (`makeOrbSolver`)
 * @param {Function} args.planImprovements - `planImprovements` of talisman-line-sets
 * @param {number} [args.linesPerTalisman]
 * @param {string} [args.rankingProblem] - Why `ranking` is null: 'no_ranking', 'stale' or 'other_player'. A build with
 *   no belt answers 'no_belt' whatever the ranking: there is no worn talisman to reroll
 * @returns {Promise<{rerolls: Array<Object>|null, rerollStatus: string, limited: boolean}>}
 */
export async function prepareTalismanRerolls({
    playerDTO,
    gameData,
    owned,
    ranking,
    solver,
    planImprovements,
    linesPerTalisman,
    rankingProblem = 'no_ranking',
}) {
    if (wearsNoBelt(playerDTO)) return { rerolls: null, rerollStatus: 'no_belt', limited: false };
    if (!ranking) return { rerolls: null, rerollStatus: rankingProblem, limited: false };
    if (!solver) return { rerolls: null, rerollStatus: 'no_orbs', limited: false };
    const built = buildSlots(playerDTO, gameData);
    if (!built) return { rerolls: [], rerollStatus: 'nothing', limited: false };
    const weight = solver.reference?.weight;
    const priced = solver.scale?.scale === 'market' && Number.isFinite(weight) && weight > 0;
    const rerolls = [];
    for (const slot of built.slots) {
        if (!slot.combat) continue;
        // The owned record in this slot with these exact lines, for its id; else a plain stand-in
        const own = (owned || []).find((r) => r?.slotIndex === slot.n && lineSignature(r.modifiers) === slot.fullSig);
        const record = {
            ...(own || {}),
            id: own?.id ?? `slot${slot.n}`,
            talismanTypeHrid: COMBAT_TYPE,
            modifiers: copyLines(slot.record.modifiers),
            pendingModifiers: null,
            // A locked line is kept by a reroll until unlocked (free), so it counts in the orbs, as in Improve mine
            lockedModifierHrid: own?.lockedModifierHrid || '',
        };
        const plan = await planImprovements(ranking.rows, {
            owned: [record],
            typeHrid: COMBAT_TYPE,
            capGrade: ranking.capGrade,
            orbs: solver,
            linesPerTalisman,
            top: REROLLS_PER_TALISMAN,
        });
        if (plan?.status === 'cancelled' || solver.cancelled) {
            return { rerolls: null, rerollStatus: 'stopped', limited: Boolean(solver.limited) };
        }
        for (const option of plan?.options || []) {
            const orbs = option.cost?.orbs;
            const coins = priced && Number.isFinite(orbs) ? orbs * weight : null;
            rerolls.push({
                slot: slot.n,
                fromSig: slot.fullSig,
                to: (option.targets || []).map((t) => ({ hrid: t.hrid, grade: Number(t.minGrade) || 0 })),
                orbs: Number.isFinite(orbs) ? orbs : null,
                upperBound: Boolean(option.cost?.upperBound),
                counts:
                    option.cost?.counts && typeof option.cost.counts === 'object' ? { ...option.cost.counts } : null,
                coins,
                referenceName: solver.reference?.name || null,
                gain: Number.isFinite(option.gain) ? option.gain : null,
                appearance: appearanceOf(own || slot.record),
            });
        }
    }
    return {
        rerolls,
        rerollStatus: rerolls.length ? 'ready' : 'nothing',
        limited: Boolean(solver.limited),
    };
}

/**
 * Build `params.talismanInputs`: the owned combat talismans, the prepared reroll targets (or null with the reason)
 * and the pre-run estimate of how many rerolls to expect.
 * @param {Object} args
 * @param {Array<Object>} args.ownedRecords - `dataManager.getCharacterTalismans()`
 * @param {Object|null} args.modifierDetailMap
 * @param {{rerolls: Array<Object>|null, rerollStatus: string}|null} [args.rerolls] - From {@link prepareTalismanRerolls}
 * @param {number} [args.rerollEstimate] - Up to this many rerolls, when the targets are not prepared
 * @param {{triedBelt?: Object, beltPicker?: boolean}} [args.beltless] - For a build with no belt only: the belt its rows
 *   try (`describeTriedBelt` with `costText`), and false when there is no picker to change it. Absent keys stay absent,
 *   so a build that wears a belt has the inputs it always had
 * @returns {Object}
 */
export function buildTalismanInputs({
    ownedRecords,
    modifierDetailMap,
    rerolls = null,
    rerollEstimate = 0,
    beltless = null,
}) {
    return {
        owned: ownedCombatTalismans(ownedRecords, modifierDetailMap),
        rerolls: rerolls?.rerolls ?? null,
        rerollStatus: rerolls?.rerollStatus || 'no_ranking',
        rerollEstimate: rerolls?.rerolls ? 0 : rerollEstimate,
        rerollLimited: Boolean(rerolls?.limited),
        ...(beltless || {}),
    };
}

/**
 * The checkpoint fingerprint's view of the inputs: the lines only, never a price. A reroll's coin cost can move
 * between a run and its resume without changing which rows exist; the saved rows keep the price they were
 * measured at. The tried belt by item and level, only when one is tried.
 * @param {Object|null|undefined} inputs
 * @returns {Object|null}
 */
export function talismanInputsSignature(inputs) {
    if (!inputs) return null;
    return {
        owned: (inputs.owned || []).map((r) => lineSignature(r.modifiers)).sort(),
        rerolls: Array.isArray(inputs.rerolls)
            ? inputs.rerolls.map((r) => `${r.slot}:${r.fromSig}>${lineSignature(r.to)}`).sort()
            : null,
        ...(inputs.triedBelt ? { triedBelt: `${inputs.triedBelt.hrid}@${inputs.triedBelt.level}` } : {}),
        ...(inputs.newTalismans ? { newTalismans: newTalismansSignature(inputs.newTalismans) } : {}),
    };
}

/** The lines of the new-talisman rows, never their prices */
function newTalismansSignature(planned) {
    const lines = (row) =>
        (row?.talismans || []).map((t) =>
            t.modifiers
                .map((m) => `${m.hrid}@${m.grade}x${Number.isFinite(m.share) ? m.share.toFixed(6) : 1}`)
                .join('|')
        );
    return { average: lines(planned.average), aim: lines(planned.aim) };
}

/**
 * The prepared reroll targets (and the belt tried, for a build with none) as a checkpoint keeps them. The ranking they came from lives only in the panel, so a
 * resume after a reload reads them back with {@link savedRerollTargets}.
 * @param {Object} inputs - From {@link buildTalismanInputs}
 * @returns {{rerolls: Array<Object>|null, rerollStatus: string, limited: boolean}}
 */
export function rerollTargetsToSave(inputs) {
    return {
        rerolls: inputs.rerolls ?? null,
        rerollStatus: inputs.rerollStatus,
        limited: Boolean(inputs.rerollLimited),
        ...(inputs.triedBelt ? { triedBelt: inputs.triedBelt } : {}),
        ...(inputs.beltPicker === false ? { beltPicker: false } : {}),
        ...(inputs.newTalismans ? { newTalismans: inputs.newTalismans } : {}),
    };
}

/**
 * @param {Object|null|undefined} record - A loaded checkpoint
 * @returns {Object|null} Its reroll targets, as {@link buildTalismanInputs} takes them; null when it holds none
 */
export function savedRerollTargets(record) {
    const saved = record?.summary?.rerollTargets;
    if (!saved || typeof saved !== 'object') return null;
    return saved.rerolls === null || Array.isArray(saved.rerolls) ? saved : null;
}
