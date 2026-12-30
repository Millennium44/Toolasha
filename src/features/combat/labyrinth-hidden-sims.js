/**
 * What a labyrinth fight is judged by, and rooms simmed while their map is not on screen
 *
 * The server counts an entry, puts the room's own gear on, and starts the fight about three seconds later. An entry is
 * therefore counted without odds and held here until its fight begins; the record then judges it by the odds of what
 * is worn at that moment. Which of the two messages comes first does not matter.
 *
 * The auto-calc pass draws its results on the map's tiles and gives up when there is no map, so a player who fights
 * with another page open has no odds on record for those fights, and the Accuracy tab cannot judge them. With
 * `labyrinthSimHiddenRooms` on, that pass hands over to this: the room being fought, then the one queued after it, one
 * at a time through the sim and cache every tile uses.
 *
 * A fight often starts before its sim is done. Its odds still count, whichever way it ended, when everything the sim
 * reads was the same as when it began (`inputs`): taking only the fights still going would judge the slow ones alone, and
 * those are mostly losses. Rooms with an entry waiting are therefore simmed even once they are won and left.
 */

import config from '../../core/config.js';
import webSocketHook from '../../core/websocket.js';
import { simBuild } from '../../utils/script-version.js';
import { isSimulationInFlight } from '../combat-sim/combat-sim-runner.js';
import { isFromActiveSocket } from './labyrinth-activity.js';
import { judgeLateEntries } from './labyrinth-outcome-log.js';
import { stampOutcomeUpdates } from './labyrinth-outcomes.js';
import labyrinthRoomLogs from './labyrinth-room-logs.js';

/** Tries for a room whose sim could not run yet; the badge paths' own number and wait */
const MAX_TRIES = 3;
const RETRY_MS = 2500;
/** Rooms and builds remembered as done, and entries waiting, before the oldest is dropped */
const MAX_HELD = 200;
/** A fight beginning longer after an entry than this (three seconds is usual) is another entry's, not yet counted */
const BEGINS_MS = 8000;
/** How long a fight that began before its entry was counted waits for that count */
const COUNTED_MS = 2000;

const isOn = () =>
    !!config.getSetting('labyrinthClearRate') &&
    !!config.getSetting('labyrinthAutoCalcTiles') &&
    !!config.getSetting('labyrinthSimHiddenRooms');

/** Set, and forget the oldest past the limit */
function hold(map, key, value) {
    map.set(key, value);
    if (map.size > MAX_HELD) map.delete(map.keys().next().value);
}

/** Prototype methods mixed into LabyrinthClearRate */
export const hiddenSimMethods = {
    /**
     * Everything one room's sim reads, as one string: the cache key and the saved loadouts' contents.
     * @param {string} monsterHrid
     * @param {number} roomLevel
     * @returns {string}
     */
    _hiddenInputs(monsterHrid, roomLevel) {
        return `${this.buildCombatCacheKey(monsterHrid, roomLevel)}|${this._snapshotContentFingerprint()}`;
    },

    /**
     * Take in the entries a floor update counted and held, and settle those whose fight will not come.
     * @param {Array<Object>} fights - `fights` of `foldFloorOutcomes`
     * @returns {boolean} Whether the record changed
     */
    holdEntries(fights) {
        this._lateEntries ??= new Map();
        const head = this._pathHead();
        let changed = false;
        for (const fight of fights) {
            if (fight.kind !== 'combat') continue;
            const room = `${fight.scope}|${fight.coord}`;
            const key = `${room}|${fight.entryCount}`;
            if (fight.newEntries > 0 && fight.coord === head) this._entered = { key, at: Date.now(), begun: false };
            if (fight.held) {
                const inputs = this._hiddenInputs(fight.subjectHrid, fight.roomLevel);
                this._lateEntries.set(key, { ...fight, room, inputs, begun: false, won: 0 });
            }
            const held = this._lateEntries.get(key);
            if (held && fight.newClear) held.won = 1;
            const early = this._earlyFight;
            const its =
                early?.subjectHrid === fight.subjectHrid &&
                early.roomLevel === fight.roomLevel &&
                Date.now() - early.at <= COUNTED_MS;
            if (!fight.held || !its) continue;
            this._earlyFight = null;
            changed = this._beginEntry(held, early) || changed;
        }
        changed = this._settleUnfought(head) || changed;
        while (this._lateEntries.size > MAX_HELD) {
            const [oldest] = this._lateEntries.values();
            this._dropLate((held) => held.room === oldest.room && held.inputs === oldest.inputs);
        }
        return changed;
    },

    /**
     * Settle the entries whose fight was never seen to begin and will not be any more: the room was left, entered
     * again or cleared. They are judged by the odds they were entered at. Only one that was fought after all, being
     * cleared or with a fight heard that could not be told to be its own, is not when other gear is on by now.
     * @param {string|null} head - The square the player is on
     * @returns {boolean} Whether the record changed
     */
    _settleUnfought(head) {
        let changed = false;
        for (const [key, held] of [...this._lateEntries]) {
            if (held.begun) continue;
            const square = this._outcomesSeen?.[held.coord];
            const here = head === held.coord && square?.scope === held.scope && square.entryCount === held.entryCount;
            if (here && !square.isCleared) continue;
            const fought = held.won || held.heard;
            const unsure = fought && this._hiddenInputs(held.subjectHrid, held.roomLevel) !== held.inputs;
            if (held.odds === null || unsure) {
                this._lateEntries.delete(key);
                continue;
            }
            held.begun = true;
            changed = this._judgeHeld(held.inputs, held.odds) || changed;
        }
        return changed;
    },

    /** The square the player is on, as the record names it, or null */
    _pathHead() {
        const spot = this._pathSpot(0);
        return spot && `${spot.x},${spot.y}`;
    },

    /**
     * Give up on entries that wait for a sim: the record leaves them unjudged, and their fights are noted as such.
     * The room log knows a fight by its room and what it was fought in, so entries that share both go together.
     * @param {function(Object): boolean} [which] - Which of them; all by default
     */
    _dropLate(which = () => true) {
        for (const [key, held] of [...(this._lateEntries ?? [])]) {
            if (!which(held)) continue;
            this._lateEntries.delete(key);
            if (held.begun) labyrinthRoomLogs.settlePrediction(held.room, held.inputs, null);
        }
    },

    /**
     * Listen for fights beginning, for as long as the record is kept.
     * @param {boolean} [wanted] - False as the feature goes down
     */
    watchFightBegins(wanted = true) {
        if (wanted === !!this._fightBeganHandler) return;
        if (!wanted) {
            webSocketHook.off('new_battle', this._fightBeganHandler);
            this._fightBeganHandler = null;
            return;
        }
        this._fightBeganHandler = (data, context) => {
            if (!isFromActiveSocket(context) || !this.inLabyrinthFight()) return;
            try {
                this.fightBegan(data);
            } catch (error) {
                console.error('[LabyrinthClearRate] Noting what a fight began in failed:', error);
            }
        };
        webSocketHook.on('new_battle', this._fightBeganHandler);
    },

    /**
     * A fight begins: what is worn now is what it is fought in, and its entry is judged by the odds of that. The room
     * log asks about the same message, before this hears of it or after.
     * @param {Object|null} [message] - The `new_battle`; null for a fight first seen while it goes on
     * @returns {boolean|null} Whether the record judged the fight's entry. Null while its odds may still come, or its
     *   entry has not been counted yet
     */
    fightBegan(message = null) {
        if (message && this._begun?.message === message) return this._entryJudged(this._begun.key);
        const coord = this._pathHead();
        const seen = this._outcomesSeen?.[coord];
        const key = `${seen?.scope}|${coord}|${seen?.entryCount}`;

        const [monster] = Object.values(message?.monsters ?? {});
        const subjectHrid = monster?.hrid || seen?.subjectHrid;
        const entered = this._entered;
        const counted =
            entered?.key === key &&
            !entered.begun &&
            subjectHrid === seen.subjectHrid &&
            (!message || Date.now() - entered.at <= BEGINS_MS);
        if (message) this._begun = { message, key: counted ? key : null };
        if (counted) {
            entered.begun = true;
            const held = this._lateEntries?.get(key);
            if (held && !held.begun && this._beginEntry(held, this._wornNow(held))) this.saveOutcomes();
        } else if (message) {
            // The entry before this one had its fight already, or should have: this one's own has yet to be counted
            const unpaired = this._lateEntries?.get(key);
            if (unpaired && !unpaired.begun) unpaired.heard = true;
            const roomLevel = Math.round(Number(monster?.combatDetails?.combatLevel) || 0) || seen?.roomLevel;
            const fight = { subjectHrid, roomLevel };
            this._earlyFight =
                subjectHrid && roomLevel > 0 ? { ...fight, ...this._wornNow(fight), at: Date.now() } : null;
            return null;
        }
        return this._entryJudged(key);
    },

    /** What a room would be fought in now, and the odds of that if they are known */
    _wornNow({ subjectHrid, roomLevel }) {
        return {
            inputs: this._hiddenInputs(subjectHrid, roomLevel),
            odds: this.predictedClearChance(subjectHrid, roomLevel, 'combat'),
        };
    },

    /**
     * Judge a held entry by what its fight began in, or leave it waiting for a sim of that.
     * @param {Object} held - The entry
     * @param {{inputs: string, odds: number|null}} worn - From `_wornNow`, as the fight began
     * @returns {boolean} Whether the record changed
     */
    _beginEntry(held, { inputs, odds }) {
        const known = odds ?? (inputs === held.inputs ? held.odds : null);
        Object.assign(held, { inputs, begun: true });
        if (this._entered?.key === `${held.room}|${held.entryCount}`) this._entered.begun = true;
        if (known !== null) return this._judgeHeld(inputs, known);
        if (!isOn() || (this._hiddenTries?.get(inputs) || 0) >= MAX_TRIES) this._giveUp(inputs);
        else this.runHiddenSims();
        return false;
    },

    /** Whether the record judged an entry: null while it is held, or when the entry was not counted */
    _entryJudged(key) {
        if (!key || this._lateEntries?.has(key)) return null;
        const [run, floor, coord, entries] = key.split('|');
        const seen = this._outcomesSeen?.[coord];
        const same = seen?.scope === `${run}|${floor}` && seen.entryCount === Number(entries);
        return same && typeof seen.judged === 'boolean' ? seen.judged : null;
    },

    /** No sim of this will run any more */
    _giveUp(inputs) {
        if (isOn()) hold((this._hiddenTries ??= new Map()), inputs, MAX_TRIES);
        this._dropLate((held) => held.begun && held.inputs === inputs);
    },

    /**
     * Drop the waiting entries and any pending retry; a sim under way finishes into the cache and judges nothing.
     * @param {{held?: boolean, left?: boolean}} [options] - `held` drops those whose fight has not begun as well;
     *   `left` when the character has gone: the recorded fights are no longer theirs
     */
    dropHiddenSims({ held: all = true, left = false } = {}) {
        clearTimeout(this._hiddenTimer);
        this._hiddenTimer = null;
        if (left) {
            this._lateEntries?.clear();
            this._entered = this._earlyFight = this._begun = null;
        } else this._dropLate((held) => all || held.begun);
        this._hiddenTries?.clear();
    },

    /**
     * The next room to sim: the one being fought, then those with an entry waiting, then the one queued next.
     * @returns {{monsterHrid: string, roomLevel: number, inputs: string}|null}
     */
    _nextHiddenRoom() {
        const waits = [...(this._lateEntries?.values() ?? [])].filter((held) => held.begun);
        const rooms = [this.currentRoom(), ...waits, this._roomAhead()];
        for (const room of rooms) {
            const waiting = room?.inputs !== undefined;
            const monsterHrid = waiting ? room.subjectHrid : room?.monsterHrid;
            const roomLevel = Math.floor(Number(waiting ? room.roomLevel : room?.recommendedLevel) || 0);
            if (!monsterHrid || roomLevel <= 0 || (!waiting && room.isCleared)) continue;
            const inputs = this._hiddenInputs(monsterHrid, roomLevel);
            // Fought in something else than what is on now: no sim run now says anything of it
            if (waiting && room.inputs !== inputs) continue;
            if ((this._hiddenTries?.get(inputs) || 0) >= MAX_TRIES) continue;
            if (!waiting && this.peekCombatClear(monsterHrid, roomLevel)) continue;
            return { monsterHrid, roomLevel, inputs };
        }
        return null;
    },

    /** The monster room queued next, when what it will be fought in is known already; never in the way of the others */
    _roomAhead() {
        try {
            const queued = this.queuedRoom();
            if (!queued?.monsterHrid) return null;
            // The game puts a loadout's gear on as its room is entered. With no saved copy of it, what is worn now is
            // not what that room will be fought in
            const loadout = this.getLabyrinthLoadoutId(queued.monsterHrid);
            return loadout > 0 && this._fallbackWornPart(loadout) !== '' ? null : queued;
        } catch (error) {
            console.error('[LabyrinthClearRate] Reading the queued room failed:', error);
            return null;
        }
    },

    /** Whether something the player asked for, or a tile pass, is simming now */
    _hiddenSimsWait() {
        return !!(this.tileCalcRunning || this.pathCalcRunning || this.recommendRunning || this.simRunning);
    },

    /** Sim what the map's own pass could not draw; nothing unless the setting is on */
    async runHiddenSims() {
        if (this._hiddenRunning || !isOn()) return;
        clearTimeout(this._hiddenTimer);
        this._hiddenTimer = null;
        const again = () => {
            this._hiddenTimer = setTimeout(() => this.runHiddenSims(), RETRY_MS);
        };
        const epoch = this.simEpoch();
        const stops = this._simStops;
        this._hiddenRunning = true;
        this._hiddenTries ??= new Map();
        try {
            for (let room = this._nextHiddenRoom(); room; room = this._nextHiddenRoom()) {
                // Lost to another simulator's start: not begun again beside it, for the next press there to end too
                if (this._hiddenSimsWait() || (this._hiddenLost && isSimulationInFlight())) return again();
                this._hiddenLost = false;
                const tries = (this._hiddenTries.get(room.inputs) || 0) + 1;
                hold(this._hiddenTries, room.inputs, tries);
                const result = await this.computeCombatClear(room.monsterHrid, room.roomLevel);
                if (epoch !== this.simEpoch() || !isOn()) return;
                if (result?.cancelled) {
                    if (this._simStops !== stops) {
                        // The player pressed Stop: not started again for this room
                        this._giveUp(room.inputs);
                        return;
                    }
                    // Another simulator starting ends every sim under way: no word on this one, and no try used
                    hold(this._hiddenTries, room.inputs, tries - 1);
                    this._hiddenLost = true;
                    return again();
                }
                if (!result || result.failed) {
                    if (tries < MAX_TRIES) return again();
                    this._giveUp(room.inputs);
                    continue;
                }
                hold(this._hiddenTries, room.inputs, MAX_TRIES);
                await this._judgeLate(room.inputs, result.clearChance);
                if (epoch !== this.simEpoch() || !isOn()) return;
            }
        } catch (error) {
            console.error('[LabyrinthClearRate] Simming a room off screen failed:', error);
        } finally {
            if (epoch === this.simEpoch()) this._hiddenRunning = false;
        }
    },

    /** Give the entries that waited for this sim its odds, and save */
    async _judgeLate(inputs, predicted) {
        if (this._judgeHeld(inputs, predicted)) await this.saveOutcomes();
    },

    /**
     * Give the entries begun on some gear its odds, in the record and in the recorded fights alike.
     * @param {string} inputs - What the odds are of
     * @param {number} predicted - The clear chance
     * @returns {boolean} Whether the record changed
     */
    _judgeHeld(inputs, predicted) {
        let totals = this._outcomes;
        const rooms = new Map();
        for (const [key, held] of [...(this._lateEntries ?? [])]) {
            // Not begun: the game may still put other gear on for it
            if (held.inputs !== inputs || !held.begun) continue;
            this._lateEntries.delete(key);
            rooms.set(held.room, [...(rooms.get(held.room) ?? []), held]);
        }
        for (const [room, tries] of rooms) {
            const won = tries.some((held) => held.won) ? 1 : 0;
            const late = { ...tries[tries.length - 1], entries: tries.length, won };
            const judged = judgeLateEntries(totals, this._outcomesSeen, late, predicted, simBuild());
            if (judged) {
                totals = judged.totals;
                this._outcomesSeen = judged.seen;
            }
            labyrinthRoomLogs.settlePrediction(room, inputs, judged ? predicted : null);
        }
        if (totals === this._outcomes) return false;
        this._outcomes = stampOutcomeUpdates(this._outcomes, totals);
        return true;
    },
};
