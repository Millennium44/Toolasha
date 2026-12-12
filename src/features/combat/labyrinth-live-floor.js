/**
 * The floor a labyrinth run is on, as the run ledger has counted it so far.
 *
 * A holder with no imports, so a reader (the Next button) can ask "how many shrouds has this floor used?" without
 * pulling in the ledger's storage. The ledger writes it on every sighting and clears it when it stops.
 */

let live = null;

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
