/**
 * Talisman rows for the Lab Simulator's Upgrade tab.
 *
 * The rows are the Combat Sim's (`talisman-upgrade-candidates.js`): a spare swapped in, the next rerolls of a worn
 * talisman, a belt tried where a loadout has none. What is worked out here is what the Lab has to add:
 *
 * - **Reroll targets need a ranking of the talisman lines, and the Lab has no Talisman lines section to run one.** The
 *   Combat Sim's ranking is for one zone and one build, so it says nothing about a labyrinth fight. Each loadout is
 *   ranked here by the same `runCombatLineRanking`, handed the loadout's own fights to simulate and the Lab's own
 *   measure (expected attempts to clear them) to rank by.
 * - **One row per change, not per loadout**: the rows are pooled by the talisman they are about
 *   (`pooledTalismanCandidate`), and the analysis asks every loadout whether the row changes it.
 */

import dataManager from '../../core/data-manager.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getBeltSlotCount, resolveLoadoutTalismans, toSimTalismans } from '../../utils/talisman-bonuses.js';
import {
    COMBAT_TALISMAN_TYPE,
    DEFAULT_CAP_GRADE,
    DEFAULT_SET_MODE,
    planImprovements,
    talismanLimits,
    talismanLines,
} from '../../utils/talisman-line-sets.js';
import { SIM_BELT_SLOT, startingTriedBelt, triedBeltForRows, withTriedBelt } from '../talismans/try-belt.js';
import { makeOrbSolver } from '../talismans/talisman-ranking-view.js';
import { runLabyrinthSimulation } from './combat-sim-runner.js';
import { deriveSeed } from './engine/rng.js';
import { estimateCombatRankingSims, runCombatLineRanking } from './talisman-line-ranking.js';
import { planNewTalismans } from './talisman-new-talismans.js';
import {
    REROLLS_PER_TALISMAN,
    buildTalismanInputs,
    generateTalismanCandidates,
    lineSignature,
    pooledTalismanCandidate,
    prepareTalismanRerolls,
    talismanResultNote,
    wearsNoBelt,
} from './talisman-upgrade-candidates.js';
import { createLimiter } from './trigger-optimizer.js';
import {
    PAIRED_TIME_HEADROOM,
    SIGNIFICANCE_Z,
    allFightsHours,
    analysisConcurrency,
    attemptsNoise,
    expectedFightAttempts,
    pairedTrialRule,
} from './upgrade-advisor.js';

/**
 * The belt and talismans a saved loadout is fought in, laid over what is worn, as the game does it (measured live): a
 * blank belt slot keeps the worn belt; a talisman map with every slot blank takes them all out, one naming some slots
 * keeps what is in the others, and a loadout with no map leaves the slotted ones in. A talisman the map moves leaves the
 * slot it was in. Talismans past the slots of the belt the loadout ends up in are left out: what the game does with
 * them is not measured, and the sim engine never reads them.
 * @param {Object} dto - The loadout's sim build (not changed)
 * @param {Object|null} worn - The sim build of what is worn now
 * @param {Object<string, number>|undefined} named - The loadout's `talismanIdMap`
 * @param {Object|null} [itemDetailMap] - For the belt's slot count
 * @returns {Object} The build, or `dto` itself when nothing changes
 */
export function withWornBelt(dto, worn, named, itemDetailMap = null) {
    if (!dto || !worn) return dto;
    const belt = worn.equipment?.[SIM_BELT_SLOT];
    const out =
        wearsNoBelt(dto) && belt?.hrid ? { ...dto, equipment: { ...dto.equipment, [SIM_BELT_SLOT]: belt } } : dto;
    const slots = Object.entries(named || {});
    const chosen = slots.filter(([, id]) => id);
    const wornBelt = out.equipment?.[SIM_BELT_SLOT];
    const room = wornBelt?.hrid ? getBeltSlotCount({ itemHrid: wornBelt.hrid }, itemDetailMap || {}) : 0;
    const { talismans: _unmeasured, ...bare } = out;
    if (slots.length && !chosen.length) return bare;
    const slotted = (dataManager.getSlottedTalismans?.() || []).map((row) => [String(row.slotIndex), row.id]);
    const moved = new Set(chosen.map(([, id]) => String(id)));
    const after = Object.fromEntries([...slotted.filter(([, id]) => !moved.has(String(id))), ...chosen]);
    const talismans = toSimTalismans(
        resolveLoadoutTalismans(after, dataManager.getCharacterTalismans?.() || [])
    ).filter((t) => !room || t.slotIndex <= room);
    return talismans.length ? { ...bare, talismans } : bare;
}

/** The owned records as the build slots them, so a talisman another loadout holds is found with its locked line */
function ownedAsWorn(dto, records) {
    const left = [...records];
    const out = [];
    for (const worn of dto.talismans || []) {
        const at = left.findIndex((r) => lineSignature(r.modifiers) === lineSignature(worn.modifiers));
        if (at >= 0) out.push({ ...left.splice(at, 1)[0], slotIndex: worn.slotIndex });
    }
    return out;
}

/** The line ranking's measuring rules on the Lab's own measure: attempts to clear the fights, fewer is better */
function attemptsMeasure() {
    const pctOf = (base, value) => (base ? (value / Math.abs(base)) * 100 : 0);
    return {
        computeMetrics: (result) => ({ encountersPerHour: -result.attempts }),
        computeDeltas: (base, now) => ({
            encounters: pctOf(base.encountersPerHour, now.encountersPerHour - base.encountersPerHour),
        }),
        rateDeltaNoisePct: (base, now) => ({
            encounters: pctOf(base.attempts, attemptsNoise(now.fights, base.fights)),
        }),
        significantDeltas: (deltas, noise) => ({
            encounters: Math.abs(deltas.encounters) > SIGNIFICANCE_Z * noise.encounters,
        }),
        seedSimPriceCache: () => {},
        saleTaxRateOf: () => null,
    };
}

/**
 * Rank the combat talisman lines for one loadout over its own labyrinth fights.
 * @param {Function} ranOne - Called as each simulation finishes
 * @returns {Promise<Object>} `runCombatLineRanking`'s result
 */
async function rankLines(dto, fights, run, onProgress, ranOne) {
    const { gameData, crates, precision, communityBuffs, labyrinthCombatBuffs, abortSignal, limit } = run;
    // The first sim (no talismans) sets how many fights every later one plays, as in the analysis itself
    const rules = new Map();
    const runSimulation = async ({ playerDTOs, hours, seed }) => {
        const played = await Promise.all(
            fights.map((fight, i) =>
                limit(async () => {
                    if (abortSignal()) throw new Error('Cancelled');
                    const rule = rules.get(i);
                    const result = await runLabyrinthSimulation({
                        gameData,
                        playerDTOs,
                        zoneHrid: run.zoneHrid,
                        monsterHrid: fight.monsterHrid,
                        roomLevel: fight.roomLevel,
                        crates,
                        hours: rule ? hours * PAIRED_TIME_HEADROOM : hours,
                        precision: rule || precision,
                        communityBuffs,
                        labyrinthCombatBuffs,
                        seed: deriveSeed(seed, i),
                    });
                    if (!rule) rules.set(i, pairedTrialRule(result));
                    ranOne();
                    const trials = result.labyAttemptCount || 1;
                    return {
                        monsterHrid: fight.monsterHrid,
                        roomLevel: fight.roomLevel,
                        winRate: (result.encounters || 0) / trials,
                        trials,
                    };
                })
            )
        );
        return { fights: played, attempts: played.reduce((sum, f) => sum + expectedFightAttempts(f.winRate), 0) };
    };
    return runCombatLineRanking(
        {
            playerDTOs: [dto],
            playerIndex: 0,
            selfHrid: dto.hrid ?? null,
            zoneHrid: run.zoneHrid,
            hours: run.hours,
            communityBuffs,
            metricKey: 'encounters',
            setMode: DEFAULT_SET_MODE,
            capGrade: DEFAULT_CAP_GRADE,
        },
        onProgress,
        {
            ...attemptsMeasure(),
            buildGameDataPayload: () => gameData,
            runSimulation,
            concurrency: analysisConcurrency,
            orbs: null,
        },
        { abortSignal }
    );
}

/** The best targets of each worn talisman across the loadouts that hold it, by the attempts they save in all */
function sharedTargets(groups) {
    const byTalisman = new Map();
    for (const { rerolls } of groups) {
        const seen = new Set();
        for (const entry of rerolls?.rerolls || []) {
            const key = `${entry.fromSig}>${lineSignature(entry.to)}`;
            // Two talismans with the same lines in one loadout are planned twice, for the same rows
            if (seen.has(key)) continue;
            seen.add(key);
            const targets = byTalisman.get(entry.fromSig) || new Map();
            byTalisman.set(entry.fromSig, targets);
            const standing = targets.get(key);
            targets.set(key, { ...(standing || entry), gain: (standing?.gain || 0) + (entry.gain || 0) });
        }
    }
    return new Map(
        [...byTalisman].map(([sig, targets]) => [
            sig,
            [...targets.values()].sort((a, b) => b.gain - a.gain).slice(0, REROLLS_PER_TALISMAN),
        ])
    );
}

/** The kept targets on the slots one build holds those talismans in */
function targetsFor(dto, shared) {
    const placed = new Set();
    return (dto.talismans || []).flatMap((worn) => {
        const sig = lineSignature(worn.modifiers);
        if (placed.has(sig)) return [];
        placed.add(sig);
        return (shared.get(sig) || []).map((entry) => ({ ...entry, slot: worn.slotIndex }));
    });
}

/** One sentence per thing worth saying, naming the loadouts it is about when they differ */
function runNote(groups, notes) {
    const byText = new Map();
    notes.forEach((note, i) => {
        if (!note) return;
        const text = note.replace(/^Talismans: /, '');
        byText.set(text, [...(byText.get(text) || []), groups[i].name]);
    });
    if (!byText.size) return null;
    const same = byText.size === 1 && [...byText.values()][0].length === groups.length;
    return `Talismans: ${[...byText].map(([text, names]) => (same ? text : `${names.join(', ')}: ${text}`)).join(' ')}`;
}

/**
 * The talisman rows of a Lab upgrade run, one candidate per change, and what to say about them.
 *
 * @param {Object} args
 * @param {Array<{monsterHrid: string, roomLevel: number, dto: Object, loadoutName: string}>} args.fights
 * @param {Object} args.gameData - The run's payload
 * @param {Array} args.crates
 * @param {number} args.hours
 * @param {Object|null} args.precision
 * @param {Object} args.communityBuffs
 * @param {Array} args.labyrinthCombatBuffs
 * @param {boolean} [args.isSelf] - False for another player's build: no rows, and the note says why
 * @param {boolean} [args.pool] - False for a single fight, whose rows can name the slot
 * @param {Function} args.abortSignal - `() => boolean`
 * @param {number} [args.sims] - Simulations the run plans without these rows
 * @param {Function} [args.onProgress] - `{current, total, description}` of the whole run, while the lines are ranked
 * @returns {Promise<{candidates: Array<Object>, note: string|null, sims: number}>} `sims` is what the rankings ran. Throws 'Cancelled' when stopped
 */
export async function prepareLabTalismanRows({
    fights,
    gameData,
    crates,
    hours,
    precision,
    communityBuffs,
    labyrinthCombatBuffs,
    isSelf = true,
    pool = true,
    sims = 0,
    abortSignal,
    onProgress,
}) {
    if (!isSelf) {
        return { candidates: [], note: talismanResultNote({ inputs: null, isSelf, candidates: [] }), sims: 0 };
    }
    if (!gameData?.talismansEnabled) {
        return { candidates: [], note: 'Talismans: the talisman data has not loaded.', sims: 0 };
    }
    // Fights in the same build share one ranking and one set of rows
    const byBuild = new Map();
    for (const fight of fights) {
        const key = JSON.stringify(fight.dto);
        const group = byBuild.get(key) || { dto: fight.dto, name: fight.loadoutName, fights: [] };
        group.fights.push(fight);
        byBuild.set(key, group);
    }
    const groups = [...byBuild.values()];
    const records = dataManager.getCharacterTalismans?.() || [];
    const map = gameData.talismanModifierDetailMap;
    const stopIfAsked = () => {
        if (abortSignal()) throw new Error('Cancelled');
    };

    for (const group of groups) {
        const beltless = wearsNoBelt(group.dto);
        const tried = beltless ? triedBeltForRows(startingTriedBelt(gameData.itemDetailMap)) : null;
        group.beltInputs = beltless ? { ...(tried ? { triedBelt: tried } : {}), beltPicker: false } : null;
        group.inputs = buildTalismanInputs({
            ownedRecords: records,
            modifierDetailMap: map,
            rerolls: { rerolls: beltless ? null : [], rerollStatus: beltless ? 'no_belt' : 'nothing' },
            beltless: group.beltInputs,
        });
        group.newSlots = tried && group.inputs.owned.length < tried.slots ? tried.slots : 0;
        const combatWorn = (group.dto.talismans || []).some(
            (t) =>
                t.modifiers?.length &&
                t.modifiers.every((m) => map?.[m.hrid]?.talismanTypeHrid === COMBAT_TALISMAN_TYPE)
        );
        group.ranks = beltless ? group.newSlots > 0 : combatWorn;
        group.sims = group.ranks
            ? group.fights.length *
              estimateCombatRankingSims({
                  lineCount: talismanLines(map, COMBAT_TALISMAN_TYPE).length,
                  slots: 3,
                  hasCurrent: !beltless,
              })
            : 0;
        // The most rows this build can add: its swaps or belts, and a full set of rerolls per worn talisman
        const known = generateTalismanCandidates(group.dto, gameData, group.inputs, { isSelf }).length;
        const rerolls = !beltless && combatWorn ? group.dto.talismans.length * REROLLS_PER_TALISMAN : 0;
        group.rowSims = group.fights.length * (known + rerolls + (group.newSlots ? 2 : 0));
    }

    // One count for the whole run: what the rankings ran, what they still may, their rows and everything else.
    // Each part is its most until it is known, so the bar only ever moves on
    const rowSims = groups.reduce((sum, group) => sum + group.rowSims, 0);
    const progress = { ran: 0, left: groups.reduce((sum, group) => sum + group.sims, 0), description: '' };
    const report = () =>
        onProgress?.({
            current: progress.ran,
            total: progress.ran + progress.left + rowSims + sims,
            description: progress.description,
        });
    const run = {
        gameData,
        crates,
        hours: allFightsHours(progress.left + rowSims + sims, hours),
        precision,
        communityBuffs,
        labyrinthCombatBuffs,
        abortSignal,
        limit: createLimiter(analysisConcurrency()),
        zoneHrid:
            Object.keys(gameData.actionDetailMap || {}).find((k) => k.includes('/actions/combat/')) ||
            '/actions/combat/fly',
    };
    let solver = null;
    try {
        solver = groups.some((group) => group.ranks) ? makeOrbSolver(abortSignal) : null;
        for (const group of groups) {
            stopIfAsked();
            const { dto, beltInputs: beltless } = group;
            if (!group.ranks) continue;
            // Without the orb tables a reroll has no plan, so its ranking would be simulated for nothing
            if (!beltless && !solver) {
                group.rerolls = { rerolls: null, rerollStatus: 'no_orbs', limited: false };
                continue;
            }
            progress.description = `${group.name}: Talisman lines`;
            const later = progress.left - group.sims;
            const ranking = await rankLines(
                beltless ? withTriedBelt(dto, beltless.triedBelt) : dto,
                group.fights,
                run,
                ({ description }) => {
                    progress.description = `${group.name}: ${description}`;
                    report();
                },
                () => {
                    progress.ran++;
                    progress.left = Math.max(later, progress.left - 1);
                    report();
                }
            );
            progress.left = later;
            // A cancel from another panel ends this run as its own Stop does
            if (ranking.status === 'stopped') throw new Error('Cancelled');
            stopIfAsked();
            const ranked = ranking.status === 'done';
            if (beltless) {
                group.inputs.newTalismans = await planNewTalismans({
                    gameData,
                    belt: beltless.triedBelt,
                    slots: group.newSlots,
                    set: ranked ? ranking.set : null,
                    setWhy: ranked ? undefined : ranking.message,
                    solver,
                    ironCow: isIronCowCharacter(),
                });
            } else {
                group.rerolls = await prepareTalismanRerolls({
                    playerDTO: dto,
                    gameData,
                    owned: ownedAsWorn(dto, records),
                    ranking: ranked ? { rows: ranking.rows, capGrade: ranking.setGrade } : null,
                    solver,
                    planImprovements,
                    linesPerTalisman: talismanLimits(gameData.talismanInfo).linesPerTalisman,
                    rankingProblem: 'not_ranked',
                });
            }
            stopIfAsked();
        }
    } finally {
        solver?.dispose?.();
    }

    const shared = sharedTargets(groups);
    const candidates = [];
    const notes = groups.map((group) => {
        if (group.rerolls) {
            const rerolls = group.rerolls.rerolls ? targetsFor(group.dto, shared) : null;
            Object.assign(group.inputs, {
                rerolls,
                rerollStatus: group.rerolls.rerollStatus,
                rerollLimited: Boolean(group.rerolls.limited),
            });
        }
        const rows = generateTalismanCandidates(group.dto, gameData, group.inputs, { isSelf });
        candidates.push(...(pool ? rows.map((row) => pooledTalismanCandidate(row, group.inputs, map)) : rows));
        return talismanResultNote({ inputs: group.inputs, isSelf, candidates: rows });
    });
    return { candidates, note: runNote(groups, notes), sims: progress.ran };
}
