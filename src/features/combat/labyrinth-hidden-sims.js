/**
 * Labyrinth rooms simmed while their map is not on screen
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
     * Remember the fights a floor update counted without odds, and how they ended.
     * @param {Array<Object>} fights - `fights` of `foldFloorOutcomes`
     */
    noteLateEntries(fights) {
        if (!isOn()) return;
        this._lateEntries ??= new Map();
        for (const fight of fights) {
            if (fight.kind !== 'combat') continue;
            const id = `${fight.scope}|${fight.coord}`;
            if (fight.newEntries > 0) {
                const inputs = this._hiddenInputs(fight.subjectHrid, fight.roomLevel);
                const held = this._lateEntries.get(id);
                // Several at once were fought while nobody looked, and nothing says in what gear
                if (fight.judged || fight.newEntries > 1) {
                    this._lateEntries.delete(id);
                } else if (held?.inputs === inputs && held.rulesKey === fight.rulesKey) {
                    held.entries += 1;
                    held.begun = false;
                    held.entryCount = fight.entryCount;
                } else {
                    hold(this._lateEntries, id, { ...fight, inputs, entries: 1, won: 0 });
                }
            }
            const held = this._lateEntries.get(id);
            if (held && fight.newClear) held.won = 1;
        }
    },

    /**
     * Listen for fights beginning, only while the setting is on.
     * @param {boolean} [wanted] - False as the feature goes down
     */
    watchFightBegins(wanted = !!config.getSetting('labyrinthSimHiddenRooms')) {
        if (wanted === !!this._fightBeganHandler) return;
        if (!wanted) {
            webSocketHook.off('new_battle', this._fightBeganHandler);
            this._fightBeganHandler = null;
            return;
        }
        this._fightBeganHandler = (_data, context) => {
            if (!isFromActiveSocket(context) || !this.inLabyrinthFight()) return;
            this.noteFightBegan().catch((error) =>
                console.error('[LabyrinthClearRate] Noting what a fight began in failed:', error)
            );
        };
        webSocketHook.on('new_battle', this._fightBeganHandler);
    },

    /**
     * A fight begins: the game may have put on the room's own gear since the entry was counted, and what is worn now
     * is what it is fought in. The sim of that gear is often done by then.
     */
    async noteFightBegan() {
        const spot = this._pathSpot(0);
        const coord = spot && `${spot.x},${spot.y}`;
        const held = this._lateEntries?.get(`${this._outcomesSeen?.[coord]?.scope}|${coord}`);
        if (!held || held.begun || !isOn()) return;
        held.begun = true;
        const inputs = this._hiddenInputs(held.subjectHrid, held.roomLevel);
        // An earlier try of the same room was fought in the gear before
        if (held.inputs !== inputs) Object.assign(held, { inputs, entries: 1 });
        const done = this.peekCombatClear(held.subjectHrid, held.roomLevel);
        if (done) await this._judgeLate(inputs, done.clearChance);
        else this.runHiddenSims();
    },

    /**
     * Whether the record judged the entry a fight belongs to, asked as the fight begins.
     * @param {string} room - `${run}|${floor}|${x},${y}`
     * @param {number} entries - How many entries the room shows, this one included
     * @returns {boolean|null} Null while its odds may still come, or when the record has not read this entry
     */
    entryJudged(room, entries) {
        const cut = room.lastIndexOf('|');
        const seen = this._outcomesSeen?.[room.slice(cut + 1)];
        if (seen?.scope !== room.slice(0, cut) || seen.entryCount !== entries) return null;
        if (typeof seen.judged !== 'boolean') return null;
        return seen.judged || (this._lateEntries?.has(room) ? null : false);
    },

    /** Drop the waiting entries and any pending retry; a sim under way finishes into the cache and judges nothing */
    dropHiddenSims() {
        clearTimeout(this._hiddenTimer);
        this._hiddenTimer = null;
        this._lateEntries?.clear();
        this._hiddenTries?.clear();
    },

    /**
     * The next room to sim: the one being fought, then those with an entry waiting, then the one queued next.
     * @returns {{monsterHrid: string, roomLevel: number, inputs: string}|null}
     */
    _nextHiddenRoom() {
        const queued = this.queuedRoom();
        // The game puts a loadout's gear on as its room is entered. With no saved copy of it, what is worn now is
        // not what that room will be fought in
        const loadout = this.getLabyrinthLoadoutId(queued?.monsterHrid);
        const swaps = loadout > 0 && this._fallbackWornPart(loadout) !== '';
        const rooms = [this.currentRoom(), ...(this._lateEntries?.values() ?? []), swaps ? null : queued];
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
                        hold(this._hiddenTries, room.inputs, MAX_TRIES);
                        return;
                    }
                    // Another simulator starting ends every sim under way: no word on this one, and no try used
                    hold(this._hiddenTries, room.inputs, tries - 1);
                    this._hiddenLost = true;
                    return again();
                }
                if (!result || result.failed) {
                    if (tries < MAX_TRIES) return again();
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

    /**
     * Give the entries that waited for this sim their odds, in the record and in the recorded fights alike.
     * @param {string} inputs - What the sim was run on
     * @param {number} predicted - Its clear chance
     */
    async _judgeLate(inputs, predicted) {
        let totals = this._outcomes;
        for (const [id, held] of [...(this._lateEntries ?? [])]) {
            // Not begun: the game may still put other gear on for it
            if (held.inputs !== inputs || !held.begun) continue;
            this._lateEntries.delete(id);
            const judged = judgeLateEntries(totals, this._outcomesSeen, held, predicted, simBuild());
            if (!judged) continue;
            totals = judged.totals;
            this._outcomesSeen = judged.seen;
            labyrinthRoomLogs.settlePrediction(id, inputs, predicted);
        }
        if (totals === this._outcomes) return;
        this._outcomes = stampOutcomeUpdates(this._outcomes, totals);
        await this.saveOutcomes();
    },
};
