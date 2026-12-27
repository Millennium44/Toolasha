/**
 * One simulation per distinct fight in an Upgrade search.
 *
 * Several options can come out as exactly the same fight: thirteen house rooms that each add the same Wisdom, two
 * jewels whose levels add up the same, a task badge while task damage is off, several level steps leveled in the same
 * charm. With a shared seed those runs are identical draw for draw, so the first one's result is handed to the rest.
 *
 * The unacceptable outcome is an option shown with another fight's numbers; simulating a fight twice only costs time.
 * So the key is everything the simulation is given, written out exactly, and only what this module can resolve with
 * the engine's own code is replaced by what the engine reads from it:
 *   - worn gear and talismans, by the stat totals and weapon readings the engine builds from them;
 *   - house rooms, by the permanent buffs they add up to, in order.
 * Every other field, one added later included, is compared as it is. Whatever cannot be read or written out exactly
 * gives no key, and a fight without a key is always simulated.
 *
 * A build that differs from the baseline's in experience bonuses alone fights the baseline's fight too, and earns
 * another amount from it: {@link otherExperience} works that amount out from the baseline's own result.
 *
 * @module same-fight
 */

import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { getGameData, setGameData } from './engine/game-data.js';
import { buildExtraBuffs } from './combat-sim-runner.js';
import { buildPlayerExtraBuffs } from './engine/extra-buffs.js';
import Player from './engine/player.js';
import { combatExperienceShares } from './engine/sim-result.js';
import { TASK_DAMAGE_OFF, normalizeTaskDamageMode } from './engine/task-damage-mode.js';

const TWO_HAND = '/equipment_types/two_hand';

/**
 * A value as text that is the same only for the same value: exact numbers (NaN, infinities and -0 included), and
 * object keys in their own order, since the order buffs and gear are added in decides rounding.
 * @param {*} value
 * @returns {string}
 * @throws {TypeError} For anything that is not plain data
 */
export function exactText(value) {
    if (value === null) return 'null';
    switch (typeof value) {
        case 'undefined':
            return 'undefined';
        case 'boolean':
            return String(value);
        case 'number':
            return Object.is(value, -0) ? '-0' : String(value);
        case 'string':
            return JSON.stringify(value);
        case 'object':
            break;
        default:
            throw new TypeError(`Not plain data: ${typeof value}`);
    }
    if (Array.isArray(value)) return `[${Array.from(value, exactText).join(',')}]`;
    // Plain objects of any realm (game data is parsed in the page's): their prototype is the end of the chain
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new TypeError('Not plain data: class instance');
    return `{${Object.keys(value)
        .map((key) => `${JSON.stringify(key)}:${exactText(value[key])}`)
        .join(',')}}`;
}

/**
 * What the engine reads from one player's gear, talismans and house rooms. Built by the engine's own Player, so call
 * it with the run's game data set.
 * @param {Object} dto - Player DTO
 * @param {string} taskDamageMode - The run's mode
 * @returns {{gear: Object, rooms: Object}}
 */
function resolvedBuild(dto, taskDamageMode) {
    const player = Player.createFromDTO({ ...dto, food: [], drinks: [], abilities: [] });
    const totals = { ...player._equipmentStats() };
    const stats = {};
    player._applyEquipment(stats, totals);
    // Read only behind `CombatUtilities.appliesTaskDamage`, which is false for every hit in this mode
    if (taskDamageMode === TASK_DAMAGE_OFF) delete stats.taskDamage;
    player.zoneBuffs = [];
    player.extraBuffs = [];
    player.generatePermanentBuffs();
    return {
        gear: {
            // Every gear total, the weapon's style, damage type and training, the charm's focus, the pouch's slots
            stats,
            weaponInterval: player._weaponInterval,
            // The bulwark rule asks for the piece by name
            twoHand: player.equipment[TWO_HAND]?.hrid ?? null,
            talismanDamageTaken: player.talismanDamageTaken,
            talismanMechanics: player.talismanMechanics,
        },
        rooms: player.permanentBuffs,
    };
}

/**
 * The fight a `runSimulation` call would run, as text: two calls with the same text and hours give the same result.
 * @param {Object} params - `runSimulation` params; `hours` is left to the caller
 * @returns {string|null} Null when the fight may not be shared: no seed (each run is then its own sample, and sharing
 *   one would hide the noise), or something that cannot be resolved or written out exactly
 */
export function fightKey(params) {
    const { gameData, playerDTOs, hours: _hours, taskDamageMode, isTaskFight, ...rest } = params;
    if (!Number.isFinite(rest.seed) || !gameData || !Array.isArray(playerDTOs)) return null;
    const mode = normalizeTaskDamageMode(taskDamageMode ?? isTaskFight);
    // The engine's game data is one shared slot: read synchronously, and put back as it was
    const held = getGameData();
    try {
        setGameData(gameData);
        const players = playerDTOs.map((dto) => {
            const { equipment: _equipment, houseRooms: _houseRooms, talismans: _talismans, ...own } = dto;
            return exactText([own, resolvedBuild(dto, mode)]);
        });
        return `${exactText(rest)}|${mode}|${players.join('|')}`;
    } catch {
        return null;
    } finally {
        setGameData(held);
    }
}

const WISDOM = '/buff_types/wisdom';
const SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
/** Gear stats the engine reads only when it hands out experience (`SimResult.addExperienceGain`) */
const EXPERIENCE_STATS = ['combatExperience', 'focusTraining', ...SKILLS.map((skill) => `${skill}Experience`)];
/** What a DTO grants as buffs besides its rooms; compared as the buffs it comes to */
const BUFF_FIELDS = ['guildCombatBuffs', 'achievementCombatBuffs', 'achievementBuffsOff', 'scrollBuffs', 'mooPass'];

/** Per game data, whether any ability grants wisdom, and per params object, its {@link withoutExperience} */
const wisdomAbilities = new WeakMap();
const takenApart = new WeakMap();
function abilitiesGrantWisdom(gameData) {
    if (!wisdomAbilities.has(gameData)) {
        wisdomAbilities.set(gameData, exactText(gameData.abilityDetailMap ?? null).includes(WISDOM));
    }
    return wisdomAbilities.get(gameData);
}

/**
 * A fight with its experience bonuses taken out, and those bonuses apart.
 *
 * Wisdom that comes and goes during the fight (a coffee) makes the bonus differ from kill to kill, which a finished
 * run no longer tells, so a fight with any gives null.
 * @param {Object} params - `runSimulation` params
 * @returns {{text: string, shares: Map<string, Map<string, number>>}|null} The rest of the fight as text, and per
 *   player what a skill gets of each point of experience
 */
function withoutExperience(params) {
    const { gameData, playerDTOs, hours: _hours, taskDamageMode, isTaskFight, communityBuffs, ...rest } = params;
    if (!Number.isFinite(rest.seed) || !gameData || !Array.isArray(playerDTOs)) return null;
    const mode = normalizeTaskDamageMode(taskDamageMode ?? isTaskFight);
    const notWisdom = (buffs) => buffs.filter((buff) => buff.typeHrid !== WISDOM);
    const held = getGameData();
    try {
        setGameData(gameData);
        if (abilitiesGrantWisdom(gameData)) return null;
        const shared = buildExtraBuffs(communityBuffs);
        const zoneBuffs = gameData.actionDetailMap[rest.zoneHrid].buffs || [];
        const shares = new Map();
        const players = playerDTOs.map((dto) => {
            const { equipment: _equipment, houseRooms: _houseRooms, talismans: _talismans, ...own } = dto;
            const eaten = [...(dto.food || []), ...(dto.drinks || [])].filter(Boolean);
            if (eaten.some((item) => exactText(gameData.itemDetailMap[item.hrid]).includes(WISDOM))) {
                throw new TypeError('Wisdom that comes and goes');
            }
            for (const field of BUFF_FIELDS) delete own[field];
            const { gear, rooms } = resolvedBuild(dto, mode);
            const extra = buildPlayerExtraBuffs(shared, dto);
            const wisdom = [...Object.values(rooms), ...zoneBuffs, ...extra]
                .filter((buff) => buff.typeHrid === WISDOM)
                .reduce((sum, buff) => sum + buff.flatBoost, 0);
            const bonus = 1 + gear.stats.combatExperience + wisdom;
            const perPoint = new Map();
            for (const { type, bonusKey, rate } of combatExperienceShares(gear.stats)) {
                const share = bonus * rate * (1 + gear.stats[bonusKey]);
                if (!Number.isFinite(share)) throw new TypeError('An experience bonus that cannot be read');
                perPoint.set(type, share);
            }
            shares.set(dto.hrid, perPoint);
            for (const stat of EXPERIENCE_STATS) delete gear.stats[stat];
            const { [WISDOM]: _wisdom, ...otherRooms } = rooms;
            return exactText([own, gear, otherRooms, notWisdom(extra)]);
        });
        return { text: `${exactText(rest)}|${mode}|${players.join('|')}`, shares };
    } catch {
        return null;
    } finally {
        setGameData(held);
    }
}

/**
 * The run a fight would give, worked out from another run of it that earned a different amount of experience: a charm,
 * a wisdom buff, a community EXP level. Every hit, drop and death is the known run's; only experience is rescaled.
 *
 * With the shared seed this is the result the simulation itself would give, to float rounding.
 * @param {Object} known - Params of the run there is; read once, so never change the object after
 * @param {Object} wanted - Params of the run asked for, at the same hours
 * @returns {((result: Object) => Object)|null} From the known run's SimResult to the wanted one's; null when the two
 *   are not the same fight, or it cannot be told
 */
export function otherExperience(known, wanted) {
    // One baseline is asked about once per option
    if (!takenApart.has(known)) takenApart.set(known, withoutExperience(known));
    const a = takenApart.get(known);
    const b = a && withoutExperience(wanted);
    if (!b || a.text !== b.text) return null;
    return (result) => {
        const own = structuredClone(result);
        const ratios = new Map();
        for (const [hrid, gained] of Object.entries(own.experienceGained || {})) {
            const was = a.shares.get(hrid);
            const now = b.shares.get(hrid);
            if (!was || !now) continue;
            // Nothing of this player's changed: the same figure to the last digit, not one worked out again
            if (was.size === now.size && [...was].every(([type, share]) => now.get(type) === share)) continue;
            const total = Object.values(gained).reduce((sum, value) => sum + value, 0);
            // Every point of experience goes to the skills by fixed shares, so one skill's total tells the points
            const points = total / [...was.values()].reduce((sum, value) => sum + value, 0);
            for (const type of Object.keys(gained)) gained[type] = points * (now.get(type) ?? 0);
            const after = Object.values(gained).reduce((sum, value) => sum + value, 0);
            ratios.set(hrid, total > 0 ? after / total : 1);
        }
        for (const chunk of own.timeChunks || []) {
            for (const [hrid, ratio] of ratios) if (chunk.xp?.[hrid]) chunk.xp[hrid] *= ratio;
        }
        return own;
    };
}

/**
 * Runs each distinct fight of one search once.
 *
 * Holds what it is told to keep for the life of the object, so make one per search. Everybody gets a copy of their
 * own: a row that changed its result would otherwise change another's. A run that failed is not kept, and whoever was
 * waiting on it runs the fight again, unless the search is over: stopped, or failed by that very run.
 *
 * @param {Object} deps
 * @param {Function} deps.simulate - `runSimulation`
 * @param {Function} deps.over - Whether this search has been stopped or has failed
 * @param {Function} [deps.keyOf] - The key of a call's params
 * @returns {{holds: Function, run: Function}}
 */
export function createFightShare({ simulate, over, keyOf = fightKey }) {
    const runs = new Map();
    // Runs are only comparable split over the same number of workers: here always one
    const idOf = (key, hours) => (key === null ? null : `${hours}|${key}`);

    return {
        /**
         * Whether this fight has been run, or is running, at these hours.
         * @param {string|null} key - From {@link fightKey}
         * @param {number} hours
         * @returns {boolean}
         */
        holds: (key, hours) => key !== null && runs.has(idOf(key, hours)),

        /**
         * `runSimulation` on one worker, or the result an identical run already gave.
         * @param {Object} params - `runSimulation` params
         * @param {Object} [options]
         * @param {boolean} [options.preempt=false] - As `runSimulation` takes it
         * @param {Function} [options.keep] - Given the fight's key, whether anyone may ask for it again (default:
         *   yes); if not, the result (a hundred kilobytes and up) is dropped once it is handed over
         * @returns {Promise<Object>} SimResult
         */
        async run(params, { preempt = false, keep = () => true } = {}) {
            const start = () => simulate(params, null, { preempt, workers: 1 });
            const key = keyOf(params);
            const id = idOf(key, params.hours);
            if (id === null) return start();
            while (runs.has(id)) {
                try {
                    return structuredClone(await runs.get(id));
                } catch (error) {
                    // Told in the same breath as the one whose run it was: whether that failure ends the search is
                    // only known once it has climbed out of that option's row
                    await yieldToBrowser();
                    if (over()) throw error;
                }
            }
            const running = (async () => {
                try {
                    return await start();
                } catch (error) {
                    // Gone before anyone waiting on it is told
                    runs.delete(id);
                    throw error;
                }
            })();
            runs.set(id, running);
            const result = await running;
            if (!keep(key)) runs.delete(id);
            return structuredClone(result);
        },
    };
}
