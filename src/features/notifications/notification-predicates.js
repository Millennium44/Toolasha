/**
 * Notification Predicates
 *
 * The "has something actually happened" half of each notification, kept apart
 * from the feature that observes it.
 *
 * Every producer watches a value that is recomputed constantly — the finished
 * listing count refreshes on each market message, the drink panel redraws on
 * each inventory change — so "the value is bad" is never the question. The
 * question is always "is it *newly* bad", and that is a two-argument function
 * over the previous observation and the current one. Written as such it can be
 * tested without a DOM, a websocket or a clock, which is the only reason these
 * are separate files at all.
 */

import { projectedQueueEnd } from '../queue-monitor/queue-projection.js';

/**
 * Whether more listings have finished than last time we looked.
 *
 * Only an increase. Collecting the spoils takes the count *down*, and being
 * told about that is being told about something you just did yourself. The
 * first observation of a session is not a change either: the count was already
 * whatever it was before the page loaded, and announcing it on load would fire
 * on every refresh.
 *
 * @param {number|null} previous - Count at the last observation; null on the first
 * @param {number} current - Count now
 * @returns {boolean} True when this is a rise from a known previous count
 */
export function listingsNewlyFinished(previous, current) {
    if (previous === null || previous === undefined) return false;
    return Number(current) > Number(previous);
}

/**
 * Whether a countdown has just fallen below its warning threshold.
 *
 * A state machine with one bit, because the interesting event is the *crossing*
 * and the value crosses once but is observed thousands of times. `armed` means
 * "the last thing seen was healthy, so a dip below counts as news"; going back
 * above the threshold — a restock — re-arms it, which is what makes the second
 * time you run low as loud as the first.
 *
 * The initial state is armed on purpose: opening the game to a supply that is
 * already below the threshold is worth one message. The service's cooldown is
 * what stops that becoming a message per redraw.
 *
 * @param {Object} input - Current observation
 * @param {boolean} input.armed - Whether a dip would count as news
 * @param {number} input.secondsLeft - Time remaining on the soonest consumable
 * @param {number} input.thresholdSeconds - Where the warning starts
 * @returns {{fire: boolean, armed: boolean}} Whether to say something, and the next state
 */
export function thresholdCrossing({ armed, secondsLeft, thresholdSeconds }) {
    // An unmeasurable countdown is not a crossing in either direction — leave
    // the state exactly as it was rather than re-arming on a missing reading
    if (!Number.isFinite(secondsLeft) || !(thresholdSeconds > 0)) {
        return { fire: false, armed };
    }

    if (secondsLeft > thresholdSeconds) {
        return { fire: false, armed: true };
    }
    return { fire: armed === true, armed: false };
}

/**
 * Whether a snapshotted queue has run out by now.
 *
 * A snapshot is taken when you switch *away* from a character, and never
 * updated while you are elsewhere — so this cannot observe that character
 * stopping. It projects: the queue held so many seconds of work at the moment
 * of the switch, and that many seconds have since gone by. Anything the
 * character did that we did not capture, or anything added to its queue from
 * another device, is invisible to it.
 *
 * A queue with an unbounded action in it never runs out and is excluded rather
 * than guessed at. A snapshot with no actions at all was already empty when you
 * left, which counts immediately. A queue that outlasts the offline hour cap the
 * snapshot carries stops at the cap (`projectedQueueEnd`).
 *
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {number} now - Epoch ms
 * @param {number} [seenAt] - This device's last look at the queue (epoch ms, 0 when never)
 * @param {boolean} [capTrusted] - Whether the offline cap may be applied (`offlineCapTrusted`)
 * @returns {boolean} True when the queue is projected to be exhausted
 */
export function isQueueExhausted(snapshot, now, seenAt = 0, capTrusted = false) {
    // Untimed counted work (a counted fight) leaves the total a lower bound, so the queue may well
    // still be running when it has elapsed; an endless action never ends. Both answer null
    const projected = projectedQueueEnd(snapshot, seenAt, capTrusted);
    if (!projected) return false;
    const actions = Array.isArray(snapshot.actions) ? snapshot.actions : [];
    if (!actions.length) return true;
    return now >= projected.end;
}

/**
 * What a `labyrinth_updated` payload says about whether a run is going.
 *
 * Three answers rather than two, and the third is the important one. A run
 * *finishing* is a transition, so it can only be read off a pair of
 * observations — and a payload that simply does not describe the run's state
 * must not be allowed to look like the end of one. Announcing "your run
 * finished" in the middle of a run is the failure this exists to prevent, so
 * anything short of the server saying so reads as `unknown` and changes
 * nothing.
 *
 * `isActive` is the server's own flag and is believed outright when present.
 * Without it the grid and the queued path stand in: both exist only while a run
 * does, which is the same test the supplies planner uses. A payload with
 * neither the flag nor either of them is not evidence of anything.
 *
 * @param {Object|null} labyrinth - A `labyrinth_updated` payload's `labyrinth`,
 *   or `characterData.labyrinth`
 * @returns {'active'|'ended'|'unknown'} What can be said about the run
 */
export function labyrinthRunState(labyrinth) {
    if (!labyrinth || typeof labyrinth !== 'object') return 'unknown';
    if (typeof labyrinth.isActive === 'boolean') return labyrinth.isActive ? 'active' : 'ended';

    const filled = (value) =>
        (Array.isArray(value) && value.length > 0) || (typeof value === 'string' && value.length > 2);
    if (filled(labyrinth.roomData) || filled(labyrinth.pathData)) return 'active';
    return 'unknown';
}

/**
 * Whether a market listing of yours has just stopped being competitive.
 *
 * The same one-bit state machine as `thresholdCrossing`, because the shape is
 * the same: the price is re-read constantly and your listing is beaten on every
 * one of those reads until you act, but the *event* is the first read that says
 * so. `armed` means the last usable reading showed your price competitive, so a
 * beaten reading counts as news; a reading that shows you competitive again —
 * the undercutter sold out, or you repriced — re-arms it. The initial state is
 * armed on purpose: a listing that is already beaten when first observed is
 * worth one message, and the service's cooldown keeps it at one.
 *
 * Two readings say nothing in either direction and leave the state exactly as
 * it was: a missing best price (an item nobody has cached is unknown, and
 * unknown is not undercut) and a best price older than the cache that produced
 * it is allowed to be — a figure from this morning proves nothing about now,
 * in either direction.
 *
 * Matching the best price exactly is not being beaten. A sell listing tied
 * with the best ask still sells; only a strictly better price on the wrong
 * side of yours counts — below your ask, above your bid.
 *
 * @param {Object} input - Current observation
 * @param {boolean} input.armed - Whether a beaten reading would count as news
 * @param {boolean} input.isSell - Sell listing (against best ask) rather than buy order (against best bid)
 * @param {number} input.listingPrice - What your listing asks or bids
 * @param {number|null} input.bestPrice - Best ask (sell) or best bid (buy) from the market cache
 * @param {number|null} input.priceAgeMs - How old that figure is
 * @param {number} input.maxPriceAgeMs - How old it may be and still count as evidence
 * @returns {{fire: boolean, armed: boolean}} Whether to say something, and the next state
 */
export function listingBeaten({ armed, isSell, listingPrice, bestPrice, priceAgeMs, maxPriceAgeMs }) {
    if (!Number.isFinite(listingPrice) || !Number.isFinite(bestPrice)) {
        return { fire: false, armed };
    }
    if (!Number.isFinite(priceAgeMs) || !(maxPriceAgeMs > 0) || priceAgeMs > maxPriceAgeMs) {
        return { fire: false, armed };
    }

    const beaten = isSell ? bestPrice < listingPrice : bestPrice > listingPrice;
    if (!beaten) {
        return { fire: false, armed: true };
    }
    return { fire: armed === true, armed: false };
}

/**
 * Whether the price in front of a beaten listing is one of your own orders rather than a rival's.
 *
 * The market figures both readers compare against include your own resting orders, and the game's ones are
 * clamped into the tradable band while a listing keeps its raw price. So two readings are your own: another
 * listing of yours on the same item, level and side at or better than the figure, and any listing of yours,
 * this one included, whose band-clamped price is exactly the figure (a lone ask parked above the band's top
 * reads back as the band's top, which is no rival at all).
 *
 * @param {Object} listing - The listing being judged (`itemHrid`, `enhancementLevel`, `isSell`, `price`)
 * @param {Object[]} active - Every active listing of yours
 * @param {number} bestPrice - The figure that beats it
 * @param {(price: number, itemHrid: string, enhancementLevel: number) => number|null} [clamp] - The same
 *   band clamp the figure went through; identity when omitted
 * @returns {boolean}
 */
export function beatenByOwnListing(listing, active, bestPrice, clamp = (price) => price) {
    if (!listing || !Number.isFinite(bestPrice)) return false;
    const level = listing.enhancementLevel || 0;
    const isSell = listing.isSell === true;
    return (active || []).some((other) => {
        if (!other || other.itemHrid !== listing.itemHrid) return false;
        if ((other.enhancementLevel || 0) !== level || (other.isSell === true) !== isSell) return false;
        if (!Number.isFinite(other.price)) return false;
        if (clamp(other.price, other.itemHrid, level) === bestPrice) return true;
        if (other === listing || (other.id !== undefined && other.id === listing.id)) return false;
        return isSell ? other.price <= bestPrice : other.price >= bestPrice;
    });
}

/**
 * Whether a savings goal has just become affordable.
 *
 * The same one-bit state machine as `thresholdCrossing` and `listingBeaten`,
 * pointed the other way: the savings panel recomputes `affordable` on every
 * coin change, every price refresh and every redraw, so "you can afford it" is
 * true for as long as you leave the coins alone. The *event* is the first
 * observation that says so. `armed` means the last usable reading showed the
 * goal still out of reach, so an affordable reading counts as news; spending
 * back below the cost re-arms it, which is what makes the second time you save
 * up for something as loud as the first.
 *
 * The initial state is armed on purpose, as it is for the other two: a goal you
 * could already afford when the panel first costed it is worth one message, and
 * the service's cooldown is what keeps it at one.
 *
 * A goal whose cost is unknown says nothing in either direction and leaves the
 * state exactly as it was. This is the same rule `upgradeCost` and
 * `savingsProgress` already keep — a target nobody is selling has no cost, not a
 * cost of nothing — and it is the whole reason `costKnown` is a separate
 * argument rather than inferred from `affordable`: `savingsProgress(null, …)`
 * reports `affordable: false`, which must not be read as "still saving" and
 * re-arm a goal that was never costed.
 *
 * @param {Object} input - Current observation
 * @param {boolean} input.armed - Whether an affordable reading would count as news
 * @param {boolean} input.affordable - `savingsProgress`'s verdict for this goal
 * @param {boolean} input.costKnown - Whether the goal could be costed at all
 * @returns {{fire: boolean, armed: boolean}} Whether to say something, and the next state
 */
export function goalAffordable({ armed, affordable, costKnown }) {
    if (!costKnown) {
        return { fire: false, armed };
    }
    if (!affordable) {
        return { fire: false, armed: true };
    }
    return { fire: armed === true, armed: false };
}

/**
 * Whether a watchlist price target has just been reached.
 *
 * The same one-bit state machine as `listingBeaten`, and it borrows that
 * predicate's evidence rule wholesale: a price is only allowed to prove
 * anything while it is fresher than `maxPriceAgeMs`. Both directions are gated
 * on that, not just the firing one — a sighting from this morning saying the
 * ask is back above your target is no more evidence than one saying it is
 * below, and re-arming on it would spend the next fresh sighting's news.
 *
 * `met` is three-valued because a side nobody is quoting is unknown rather than
 * unreached; `targetMet` returns null for it, and null leaves the armed bit
 * exactly as it was.
 *
 * The initial state is armed on purpose, as everywhere else here: a target
 * already reached when it is first looked at is worth one message, and the
 * service's cooldown is what keeps it at one.
 *
 * @param {Object} input - Current observation
 * @param {boolean} input.armed - Whether a reached reading would count as news
 * @param {boolean|null} input.met - `targetMet`'s verdict for this pin
 * @param {number|null} input.priceAgeMs - How old the sighting behind `met` is
 * @param {number} input.maxPriceAgeMs - How old it may be and still count as evidence
 * @returns {{fire: boolean, armed: boolean}} Whether to say something, and the next state
 */
export function priceTargetReached({ armed, met, priceAgeMs, maxPriceAgeMs }) {
    if (met === null || met === undefined) {
        return { fire: false, armed };
    }
    if (!Number.isFinite(priceAgeMs) || !(maxPriceAgeMs > 0) || priceAgeMs > maxPriceAgeMs) {
        return { fire: false, armed };
    }
    if (!met) {
        return { fire: false, armed: true };
    }
    return { fire: armed === true, armed: false };
}

/**
 * How many deaths have happened since the last look.
 *
 * The server's `deathCount` is a running total for the combat session, so the
 * event is the *rise* and never the value. Two things make a rise the only
 * usable reading: the count is republished on every battle whether or not
 * anything died, and starting a new session takes it back down — a fall is a
 * fresh session rather than a resurrection, and is worth no message at all.
 *
 * The first observation is not a rise either. Whatever the count was when the
 * page loaded, it was already that before anybody was watching.
 *
 * @param {number|null} previous - Count at the last observation; null on the first
 * @param {number} current - Count now
 * @returns {number} Deaths newly seen; 0 when there is no rise to report
 */
export function newDeaths(previous, current) {
    const now = Number(current);
    if (!Number.isFinite(now)) return 0;
    if (previous === null || previous === undefined) return 0;

    const before = Number(previous);
    if (!Number.isFinite(before)) return 0;
    return now > before ? now - before : 0;
}

/**
 * Which characters have gone idle since the last look.
 *
 * Edge-triggered against what was already announced, keyed by when the queue
 * ran out (`idleSince`): the snapshot's timestamp plus its queued time (or the
 * offline hour cap's end when that comes first, `offlineCap` true), or the
 * timestamp itself for an empty reading. Not the bare timestamp: a tab that
 * opens the idle character writes an empty reading re-dated to the old
 * projected end (`emptiedAtProjectedEnd` in queue-snapshot.js), which is the
 * same idle spell and must not be announced a second time.
 *
 * @param {Array<Object>} snapshots - Other characters' snapshots
 * @param {number} now - Epoch ms
 * @param {Map<string, number>} announced - characterId → the `idleSince` already announced
 * @param {(characterId: string) => number} [seenAtOf] - This device's last look at a character's queue
 * @param {boolean} [capTrusted] - Whether the offline cap may be applied (`offlineCapTrusted`)
 * @returns {Array<{characterId: string, characterName: string, timestamp: number, idleSince: number,
 *   offlineCap: boolean}>} Newly idle
 */
export function newlyIdleCharacters(snapshots, now, announced, seenAtOf = null, capTrusted = false) {
    const results = [];

    for (const snapshot of snapshots || []) {
        if (!snapshot?.characterId) continue;
        const seenAt = (seenAtOf && Number(seenAtOf(snapshot.characterId))) || 0;
        if (!isQueueExhausted(snapshot, now, seenAt, capTrusted)) continue;
        const projected = projectedQueueEnd(snapshot, seenAt, capTrusted);
        const queued = Array.isArray(snapshot.actions) && snapshot.actions.length > 0;
        // An emptied reading re-dated to an enhancing queue's average end keeps the end its alert was keyed on
        const idleSince = queued ? projected.end : (snapshot.idleClaimEnd ?? snapshot.timestamp);
        if (announced?.get(snapshot.characterId) === idleSince) continue;

        results.push({
            characterId: snapshot.characterId,
            characterName: snapshot.characterName || 'A character',
            timestamp: snapshot.timestamp,
            idleSince,
            offlineCap: queued && projected.offlineCap,
        });
    }
    return results;
}
