/**
 * How much of the time between combat messages was spent fighting.
 *
 * The damage meters divide by this, so it has to cover the fight the damage came
 * from and nothing else: from a `new_battle` to the last kill of that battle.
 *
 * - The windup counts. A battle starts when its `new_battle` arrives and the first
 *   tick follows 0.2 to 4.6 s later; leaving that out read 2 to 6% short on eight
 *   solo recordings.
 * - The respawn between battles does not, although ticks keep arriving through it
 *   (regeneration, a buff recast), each less than two seconds from the last.
 * - A quiet stretch with a monster alive counts, however long. When the page falls
 *   behind (a frozen tab, a busy main thread) the messages arrive late but all of
 *   them arrive, and the damage is a health difference across the gap: time and
 *   damage belong together. A dropped socket ends in a fresh `new_battle`, which
 *   restates the health as well as the time, so that gap counts for neither.
 * - A long wait with the whole party down does not: a solo respawn takes 15 s, 9 of
 *   them without a tick. Members who left the fight are not waited for.
 * - A frozen page handles its queued messages in one burst, so their arrival times
 *   say nothing: a battle that starts and ends inside the burst would take no time,
 *   and past `MAX_FIGHT_GAP_MS` the whole freeze would be dropped. Once a burst is
 *   recognized, each tick in it with somebody to fight counts as the session's
 *   average tick instead, never more than the freeze lasted less its respawns. Only what was
 *   delivered is counted, so a lost stretch of a socket or a sleep adds nothing. A
 *   reconnect arrives on a new socket and is never a backlog.
 */

/** The longest gap counted; past it nothing says the same fight was still being watched */
export const MAX_FIGHT_GAP_MS = 60_000;

/** How long after everybody in the party died still counts, however many ticks that wait is cut into */
export const MAX_DOWN_GAP_MS = 5000;

/** A silence this long may be a frozen page rather than a quiet fight */
export const STALL_MIN_MS = 4000;

/**
 * A backlog comes this many times faster than the session's ticks did, or more, over the whole burst.
 * The page does its own work between queued messages (140 ms and more on a live freeze), so no single
 * gap between two of them says anything
 */
const BURST_SPEEDUP = 1.5;

/**
 * The stretch looked back over to see whether the backlog is drained: a share of the silence, within
 * these bounds. A long freeze leaves a long backlog, which a few of the page's own pauses in a row
 * must not cut off
 */
const DRAIN_WINDOW_MS = 4000;
const DRAIN_MAX_MS = 30000;
const DRAIN_SHARE = 8;

/** Ticks with somebody to fight coming no faster than this many times the session's, over that stretch: play again */
const DRAIN_SPEEDUP = 1.3;

/** How many messages must follow the silence before they can be called a backlog */
const BURST_MIN_MESSAGES = 4;

/**
 * A `new_battle` closer than this to the last tick with somebody to fight was queued behind it: the game
 * puts a respawn of some 3 s between the two
 */
const QUEUED_BATTLE_GAP_MS = 2000;

/** The least respawn behind a queued `new_battle` (measured 2.9 s and up), never counted as fought */
const MIN_RESPAWN_MS = 2800;

/** Ticks a session must have timed before their average stands in for a queued one */
const MIN_AVERAGE_TICKS = 20;

/** The longest gap counted after every monster seen is dead, in a battle whose roster was never stated */
const MAX_UNSURE_GAP_MS = 2000;

/**
 * A clock that has seen nothing yet.
 * @returns {{lastAt: number, battleId: *, announced: boolean, rosterKnown: boolean, health: Object,
 *   party: Object, downAt: number|null, timedMs: number, timedTicks: number, foughtAt: number, socket: Object|null, run: Object|null}}
 */
export function newFightClock() {
    return {
        /** When the last tick or `new_battle` arrived */
        lastAt: 0,
        battleId: null,
        /** Whether a `new_battle` has arrived since the last tick */
        announced: false,
        /** Whether `health` names every monster of this battle, not just those a tick mentioned */
        rosterKnown: false,
        /** Monster slot → its latest health, null while nothing has stated it */
        health: {},
        /** Player slot → its latest health */
        party: {},
        /** When the whole party was first seen dead, null while somebody lives */
        downAt: null,
        /** Fighting time of the ticks that had somebody to fight, and how many they were */
        timedMs: 0,
        timedTicks: 0,
        /** When the last tick with somebody to fight arrived */
        foughtAt: 0,
        /** The socket the last message came over, where the caller names it */
        socket: null,
        /** What has followed a silence while it may still be a backlog, null otherwise */
        run: null,
    };
}

/**
 * Whether the last few seconds of a burst came no faster than ordinary play.
 * @param {Object} run - The burst, its `recent` mutated
 * @param {number} now - When the latest message arrived, ms
 * @returns {boolean}
 */
function drained(run, now) {
    const windowMs = Math.min(DRAIN_MAX_MS, Math.max(DRAIN_WINDOW_MS, run.gap / DRAIN_SHARE));
    const { recent } = run;
    recent.push([now, run.ticks]);
    // Keep one arrival from at or before the window's start
    let drop = 0;
    while (recent.length - drop > 2 && now - recent[drop + 1][0] >= windowMs) drop += 1;
    if (drop) recent.splice(0, drop);
    const [since, ticks] = recent[0];
    const span = now - since;
    return span >= windowMs && (run.ticks - ticks) * run.timedMs < DRAIN_SPEEDUP * span * run.timedTicks;
}

/**
 * Note when a message arrived, and whether it belongs to a burst behind a silence.
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {number} now - When it arrived, ms
 * @param {Object} [socket] - The socket it came over
 */
function noteArrival(clock, now, socket) {
    // Another socket is a reconnect: what was sent meanwhile is lost, not queued
    const reconnected = Boolean(socket && clock.socket && socket !== clock.socket);
    if (socket) clock.socket = socket;
    if (reconnected) clock.run = null;
    if (reconnected || clock.lastAt <= 0) return;
    const gap = now - clock.lastAt;
    if (gap >= STALL_MIN_MS) {
        clock.run = {
            gap,
            at: now,
            followers: 0,
            ticks: 0,
            counted: 0,
            battle: false,
            /** Queued battle starts, each with a respawn before it */
            respawns: 0,
            /** `ticks` and `counted` again, for the battle the burst is on */
            battleTicks: 0,
            battleCounted: 0,
            estimating: false,
            /** Whether the silence fell in the middle of a fight, where play never pauses for long */
            midFight: false,
            /** Whether a tick that fought was called untimed, before the burst proved a backlog */
            untimed: false,
            /** Arrival times over the drain window */
            recent: [[now, 0]],
            // The average as it stood before the silence: the burst's own arrival gaps are not evidence
            timedMs: clock.timedMs,
            timedTicks: clock.timedTicks,
        };
    } else if (clock.run && gap >= 0 && !drained(clock.run, now)) {
        clock.run.followers += 1;
    } else {
        clock.run = null;
    }
}

/** A battle began inside a burst: what follows is its own time @param {Object|null} run - The burst */
function newBurstBattle(run) {
    if (!run) return;
    run.battleTicks = 0;
    run.battleCounted = 0;
}

/** @param {Object} health - Slot → health @returns {boolean} Whether somebody is known and nobody is alive */
function allDown(health) {
    const known = Object.values(health);
    return known.length > 0 && known.every((value) => value !== null && value <= 0);
}

/**
 * Keep the health a message states. Somebody who left the fight is nobody it can wait for.
 * @param {Object} health - Slot → health, mutated
 * @param {Object} units - A tick's `mMap` or `pMap`
 */
function noteHealth(health, units) {
    for (const [slot, unit] of Object.entries(units || {})) {
        const value = Number(unit?.cHP ?? unit?.currentHitpoints);
        if (unit?.leftCombat === true) delete health[slot];
        else if (Number.isFinite(value)) health[slot] = value;
    }
}

/**
 * Whether every monster of the battle the clock is on is dead.
 * @param {Object} clock - From {@link newFightClock}
 * @returns {boolean}
 */
export function monstersDown(clock) {
    return allDown(clock.health);
}

/**
 * Note that a battle began.
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `new_battle` payload
 * @param {number} now - When it arrived, ms
 * @param {Object} [socket] - The socket it came over, so a reconnect is not read as a frozen page
 */
export function noteFightStart(clock, data, now, socket) {
    noteArrival(clock, now, socket);
    // A battle starting right on the heels of fighting says fights were queued. The one a silence ends
    // on never does, being that silence away from the last tick
    if (clock.run && clock.foughtAt > 0 && now - clock.foughtAt < QUEUED_BATTLE_GAP_MS) {
        clock.run.battle = true;
        clock.run.respawns += 1;
    }
    newBurstBattle(clock.run);
    clock.announced = true;
    clock.rosterKnown = true;
    clock.health = {};
    for (const [slot, monster] of Object.entries(data?.monsters || {})) {
        clock.health[slot] = monster?.currentHitpoints ?? null;
    }
    clock.party = {};
    noteHealth(clock.party, data?.players);
    clock.downAt = allDown(clock.party) ? now : null;
    clock.lastAt = now;
}

/**
 * A tick's time, once the burst it may belong to is taken into account.
 *
 * A burst is called a backlog when a battle began inside it, or when its silence was past what the
 * clock counts and it has delivered half the messages such a stretch holds. The second rule keeps a
 * device clock stepping forward, followed by a party's ordinary flurry of ticks, from being billed.
 * A shorter freeze within one battle is already timed by its arrival gaps.
 *
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {number} now - When the tick arrived, ms
 * @param {number} ms - What the arrival gap counts
 * @param {boolean} alive - Whether there was somebody to fight and somebody fighting
 * @returns {{ms: number, battleMs: number, tickMs: number}|null} The time to count instead: `ms` for the
 *   session, `battleMs` for the battle on screen, `tickMs` what this tick alone is worth. The first two
 *   may be negative where the silence was already counted whole. Null to count `ms` as it arrived
 */
function backlogTime(clock, now, ms, alive) {
    const run = clock.run;
    if (!run) {
        if (alive) {
            clock.timedMs += ms;
            clock.timedTicks += 1;
        }
        return null;
    }

    const before = run.counted;
    if (alive) {
        run.ticks += 1;
        run.battleTicks += 1;
    }
    if (!run.estimating) {
        run.counted += ms;
        const backlog =
            run.followers >= BURST_MIN_MESSAGES &&
            run.timedTicks >= MIN_AVERAGE_TICKS &&
            run.followers * run.timedMs >= BURST_SPEEDUP * (now - run.at) * run.timedTicks &&
            (run.battle ||
                (run.gap >= MAX_FIGHT_GAP_MS && run.followers * run.timedMs >= (run.gap / 2) * run.timedTicks));
        if (!backlog) {
            run.battleCounted += ms;
            if (alive) {
                clock.timedMs += ms;
                clock.timedTicks += 1;
            }
            return null;
        }
        run.estimating = true;
        clock.timedMs = run.timedMs;
        clock.timedTicks = run.timedTicks;
    }

    const average = run.timedMs / run.timedTicks;
    // No more than the freeze lasted, less the respawn before each battle queued in it
    const span = run.gap + Math.max(0, now - run.at) - run.respawns * MIN_RESPAWN_MS;
    const each = run.ticks ? Math.min(average, Math.max(0, span) / run.ticks) : 0;
    const credit = each * run.ticks;
    run.counted = credit;
    // The battle on screen gets its own ticks' worth: settling the burst also pays for the battles before it
    const battleCredit = each * run.battleTicks;
    const battleMs = battleCredit - run.battleCounted;
    run.battleCounted = battleCredit;
    return { ms: credit - before, battleMs, tickMs: alive ? each : 0 };
}

/**
 * Advance the clock by one tick.
 *
 * @param {Object} clock - From {@link newFightClock}, mutated
 * @param {Object} data - `battle_updated` payload
 * @param {number} now - When it arrived, ms
 * @param {Object} [socket] - The socket it came over
 * @returns {{ms: number, untimed: boolean, provisional: (boolean|undefined), retimed: (boolean|undefined),
 *   battleMs: (number|undefined), tickMs: (number|undefined), stallGap: (number|undefined)}} Fighting time since the last tick or the
 *   battle's start, and whether this tick follows an uncounted gap inside one battle, so a rate should
 *   leave its damage out too. On the tick that recognizes a backlog, `ms` settles the whole burst (and
 *   may be negative) and `stallGap` is the silence before it. In a backlog `battleMs` is the share of `ms`
 *   that belongs to the battle on screen and `tickMs` the time of this tick alone. An untimed tick whose
 *   silence may yet prove a backlog is `provisional`; the recognizing tick is `retimed` when it did, and
 *   what was left out for that tick then belongs in a rate again
 */
export function advanceFightClock(clock, data, now, socket) {
    // Read before anything moves on: whether the last message left a fight going, and this one is still in it
    const midFight =
        clock.foughtAt > 0 &&
        clock.foughtAt === clock.lastAt &&
        !clock.announced &&
        data?.battleId === clock.battleId &&
        clock.rosterKnown &&
        !allDown(clock.health) &&
        clock.downAt === null;
    const earlier = clock.run;
    noteArrival(clock, now, socket);
    if (clock.run && clock.run !== earlier) clock.run.midFight = midFight;
    const sameBattle = clock.announced || (clock.lastAt > 0 && data?.battleId === clock.battleId);
    if (!sameBattle) {
        newBurstBattle(clock.run);
        clock.health = {};
        clock.party = {};
        clock.downAt = null;
        clock.rosterKnown = false;
    }
    clock.announced = false;
    clock.battleId = data?.battleId;

    // Read before this tick's health goes in: the blow that ends a gap may be the last kill
    const over = allDown(clock.health);
    const fighting = !over && clock.downAt === null;
    const waited = clock.downAt === null ? 0 : now - clock.downAt;
    noteHealth(clock.health, data?.mMap);
    noteHealth(clock.party, data?.pMap);
    clock.downAt = allDown(clock.party) ? (clock.downAt ?? now) : null;

    const gap = now - clock.lastAt;
    clock.lastAt = now;
    let limit = waited >= MAX_DOWN_GAP_MS ? 0 : MAX_FIGHT_GAP_MS;
    if (over) limit = clock.rosterKnown ? 0 : MAX_UNSURE_GAP_MS;
    const ms = sameBattle && gap > 0 && gap < limit ? gap : 0;
    const untimed = sameBattle && gap >= limit;

    const wasEstimating = clock.run?.estimating === true;
    if (fighting) clock.foughtAt = now;
    const queued = backlogTime(clock, now, ms, fighting);
    if (queued === null) {
        if (!untimed || !fighting || !clock.run) return { ms, untimed };
        clock.run.untimed = true;
        return { ms, untimed, provisional: true };
    }
    const settled = { ...queued, untimed: untimed && !fighting };
    if (!wasEstimating) {
        settled.stallGap = clock.run.gap;
        settled.retimed = clock.run.untimed;
    }
    return settled;
}

/** Longer than any silence in the recordings of a page that kept up (8.2 s, as a labyrinth room opened) */
const FREEZE_MIN_MS = 10_000;

/**
 * Whether the message just taken in belongs to a frozen page's backlog.
 *
 * Wider than what {@link advanceFightClock} settles, for a reader that leaves such a stretch out: a freeze
 * inside one battle counts too, once it has delivered half the messages it held, faster than play does.
 * Only a silence in mid-fight: a wait before a fight followed by a busy one looks the same otherwise.
 *
 * @param {Object} clock - From {@link newFightClock}, after the message
 * @returns {boolean}
 */
export function isBacklog(clock) {
    const run = clock.run;
    if (!run) return false;
    if (run.estimating) return true;
    const played = run.followers * run.timedMs;
    return (
        run.midFight &&
        run.gap >= FREEZE_MIN_MS &&
        run.followers >= BURST_MIN_MESSAGES &&
        run.timedTicks >= MIN_AVERAGE_TICKS &&
        played >= BURST_SPEEDUP * (clock.lastAt - run.at) * run.timedTicks &&
        played >= (run.gap / 2) * run.timedTicks
    );
}

/** Arrival and the game's own spawn times agree to milliseconds; past this the page was behind */
const LATE_BATTLE_MS = 2000;

/**
 * When a battle opened: when its `new_battle` arrived, and when the game says its monsters spawned.
 *
 * The spawn is null where it does not say when this message was sent: no usable stamp, or a battle
 * already under way (a reload or reconnect restates it with its old stamp), told by a monster that is hurt.
 *
 * @param {Object} data - `new_battle` payload
 * @param {number} arrivedAt - When it arrived, ms
 * @returns {{arrivedAt: number, at: number, spawnAt: number|null}} `at` is the opening on the arrival
 *   clock; {@link battleSpan} moves it back when the message came late
 */
export function battleOpening(data, arrivedAt) {
    const monsters = Object.values(data?.monsters || {});
    const spawnAt = Date.parse(monsters[0]?.spawnTime ?? '');
    const underWay = monsters.some((monster) => {
        const health = Number(monster?.currentHitpoints);
        const max = Number(monster?.maxHitpoints);
        return health < max || Number(monster?.damageSplatCounter) > 0;
    });
    // An unset stamp is the year 1, a finite time
    return { arrivedAt, at: arrivedAt, spawnAt: spawnAt > 0 && !underWay ? spawnAt : null };
}

/**
 * How long a battle ran, from its opening to the next one's.
 *
 * By arrival, which is right to milliseconds while the page keeps up, unless the two spawn times disagree
 * with it: then the page was behind and the game's own times are the answer. `closed.at` is set to where
 * the battle really ended, so that the ones after a late message are not measured from its arrival.
 *
 * @param {Object} opened - The battle's own opening, from {@link battleOpening}
 * @param {Object} closed - The next battle's, `at` and `spawnAt` mutated
 * @returns {number} Milliseconds, never negative
 */
export function battleSpan(opened, closed) {
    if (opened.spawnAt === null || closed.spawnAt === null || closed.spawnAt <= opened.spawnAt) {
        // The same battle stated twice: what follows began before this message
        if (closed.spawnAt !== null && closed.spawnAt === opened.spawnAt) closed.spawnAt = null;
        return Math.max(0, closed.arrivedAt - opened.arrivedAt);
    }
    const spawned = closed.spawnAt - opened.spawnAt;
    const arrived = closed.arrivedAt - opened.at;
    if (Math.abs(spawned - arrived) <= LATE_BATTLE_MS) return Math.max(0, arrived);
    closed.at = opened.at + spawned;
    return spawned;
}
