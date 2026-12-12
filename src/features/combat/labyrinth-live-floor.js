/**
 * The floor a labyrinth run is on, as the run ledger has counted it so far.
 *
 * A holder with no imports, so a reader (the Next button) can ask "how many shrouds has this floor used?" without
 * pulling in the ledger's storage. The ledger writes it on every sighting and clears it when it stops.
 */

let live = null;
let recording = false;

/** The ledger started or stopped following the labyrinth messages (a setting switched on mid-session does not start it) */
export function setLedgerRecording(value) {
    recording = !!value;
}

/** Whether the ledger is following the labyrinth messages in this page */
export function isLedgerRecording() {
    return recording;
}

/**
 * @param {{characterId: *, runKey: string, floor: number, shrouds: number, beacons: number, partial: boolean}} value
 */
export function setLiveFloor(value) {
    live = value;
}

/** Forget the floor (the ledger stopped, or the run ended) */
export function clearLiveFloor() {
    live = null;
}

/**
 * The live floor, or null when the ledger is not following a run.
 * @returns {{characterId: *, runKey: string, floor: number, shrouds: number, beacons: number, partial: boolean}|null}
 */
export function getLiveFloor() {
    return live;
}
