/**
 * Rotation tracker
 *
 * The subscription behind the DPS panel's Rotation tab: it watches this
 * character's own slot and hands every tick to `utils/rotation-audit.js`, which
 * holds all of the arithmetic and none of the plumbing.
 *
 * ## Two scopes, because they answer different questions
 *
 * A **fight** scope is cleared at every `new_battle`: the fight on screen is the
 * one still worth changing something about, and an average over a session hides
 * the wave where the bar ran dry. A **session** scope is never cleared until it
 * is asked to be: uptime over one thirty-second fight is luck, and starvation
 * over an hour is a build problem. Both are folded on the same tick, so they can
 * never disagree about what happened — only about how much of it they remember.
 *
 * ## And a history, which is neither
 *
 * Folding the fight scope into a ring of the last twenty finished fights at the
 * moment it is cleared costs nothing extra to measure and answers the question
 * neither scope can: *which* fight it went wrong in. A session average of eight
 * waves hides the one wave the bar ran dry on, and the fight scope has already
 * forgotten it by the time you look. Short fights are left out — under
 * `MIN_SECONDS` a row is one lucky swing rather than a figure.
 *
 * ## Whose slot
 *
 * `new_battle` names every player, so the index whose name matches this
 * character's is the one to watch. Nothing is measured until that match is made
 * — a party where the name has not arrived yet is not "slot 0", and guessing
 * would put somebody else's mana bar on your panel. It is re-resolved at every
 * battle, because a slot is a seat in this fight and the party re-deals.
 *
 * Only `new_battle` carries `combatAbilities`, which is the whole
 * reason an ability that never fires can appear as a row at all: it is read from
 * the stated bar rather than inferred from casts, and a starved ability produces
 * no casts to infer from.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import {
    newAttributionState,
    noteActions,
    attributeTick,
    clearBattle,
    seedBattle,
} from '../../utils/damage-attribution.js';
import { newReflectState, noteReflectBuffs, noteReflectCasts, reflectingFor } from '../../utils/reflect-state.js';
import { advanceFightClock, isBacklog, newFightClock, noteFightStart } from '../../utils/fight-clock.js';
import {
    newRotationState,
    noteRotationKit,
    noteRotationFight,
    foldRotationEvents,
    foldRotationTick,
    leaveOutSince,
    skipRotationTick,
    summariseRotation,
    pushFightRecord,
} from '../../utils/rotation-audit.js';

/** The counters this tick is measured against — this module's own, never shared */
let state = newAttributionState();

/** Who has a reflect up, so thorns land on the reflect's row rather than a swing's */
let reflect = newReflectState();

/** Cleared at every battle: what is happening in the fight on screen */
let fight = newRotationState();

/** Kept across battles: what the run says about the build */
let session = newRotationState();

/**
 * The last {@link HISTORY_LIMIT} finished fights, newest first.
 *
 * In memory only, and cleared with the session scope: it is the same claim the
 * session makes — "this run, this build, this character" — sliced per fight
 * instead of averaged, so it must not survive anything the session does not.
 */
let history = [];

/** Which slot is this character's, from `new_battle`; null until a name matched */
let ownIndex = null;

/** The battle the counters belong to; a change is a different set of units */
let battleId = null;

/**
 * Whether the current battle's monster baselines were just seeded from
 * `new_battle`, so the battleId-change wipe below does not undo it — see
 * `damage-tracker.js`'s `battleSeeded` for the reasoning.
 */
let battleSeeded = false;

/**
 * What a frozen tab does to the audit, and what is done about it.
 *
 * The queued messages arrive in one burst: their mana, casts and damage would count over almost no time.
 * A burst is only recognized a few messages in, so what was counted is copied at every long silence, and
 * put back when the silence proves to have been a freeze. Nothing counts from there until the page has
 * caught up and every ability cast in the backlog is off cooldown or cast again, since when it was cast
 * is not known. Without a freeze the copy is dropped unread.
 */
let clock = newFightClock();

/** The scopes as they stood before the silence `run` followed: `{run, fight, session, history, newBattle}` */
let before = null;

/** Whether ticks are being left out */
let leavingOut = false;

/** Abilities whose last cast was in the backlog */
let unsureCasts = new Set();

/** Whether part of the fight on screen was left out, so that it makes no history row */
let fightCut = false;

/** Copy the scopes when the message just taken in ended a long silence; call before it is counted */
function noteSilence() {
    if (clock.run === null) before = null;
    else if (!leavingOut && before?.run !== clock.run) {
        before = { run: clock.run, ...structuredClone({ fight, session, history }), newBattle: false };
    }
}

/** The silence was a freeze: take back what its backlog has counted so far */
function startLeavingOut() {
    leavingOut = true;
    fightCut = true;
    unsureCasts = new Set();
    for (const row of Object.values(session.abilities)) {
        if (row.lastCastAt !== null && row.lastCastAt >= before.run.at) unsureCasts.add(row.hrid);
    }
    session = leaveOutSince(before.session, session);
    history = before.history;
    if (before.newBattle) {
        const live = fight;
        fight = newRotationState();
        noteRotationFight(fight);
        noteRotationKit(
            fight,
            Object.values(live.abilities).filter((row) => row.equipped),
            detailMap()
        );
        leaveOutSince(fight, live);
    } else {
        fight = leaveOutSince(before.fight, fight);
    }
    before = null;
}

/**
 * Whether counting may start again with the next tick.
 * @param {number} now - When the message arrived, ms
 * @returns {boolean}
 */
function caughtUp(now) {
    if (clock.run !== null) return false;
    for (const hrid of unsureCasts) {
        const row = session.abilities[hrid];
        if (row?.cooldownMs > 0 && now < row.lastCastAt + row.cooldownMs) return false;
    }
    return true;
}

/** @returns {Object} `abilityDetailMap`, or an empty map before client data lands */
function detailMap() {
    return dataManager.getInitClientData?.()?.abilityDetailMap || {};
}

/**
 * The equipped kit as the character data holds it — the fallback for a fight
 * joined mid-way (no `new_battle` seen yet) and for a battle message that
 * happens not to carry the bar, so the ability list is on the tab from the
 * moment it opens instead of after the next fight starts.
 * @returns {Array|null}
 */
function equippedKit() {
    const kit = dataManager.characterData?.combatUnit?.combatAbilities;
    return Array.isArray(kit) && kit.length ? kit : null;
}

/** Note the character's own kit on both scopes, when one is known */
function seedKit(kit = equippedKit()) {
    if (!kit) return;
    noteRotationKit(fight, kit, detailMap());
    noteRotationKit(session, kit, detailMap());
}

/** Forget everything and measure again from here */
export function resetRotationAudit() {
    state = newAttributionState();
    reflect = newReflectState();
    fight = newRotationState();
    session = newRotationState();
    history = [];
    ownIndex = null;
    battleId = null;
    battleSeeded = false;
    clock = newFightClock();
    before = null;
    leavingOut = false;
    unsureCasts = new Set();
    fightCut = false;
}

/**
 * The audit as it stands.
 *
 * @returns {{fight: Object, session: Object, history: Array<Object>, tracking: boolean}} Two
 *   summaries from `summariseRotation`, the finished-fight history newest first, and
 *   whether this character's slot has been identified — which is the difference between
 *   "nothing has happened" and "nothing is being watched", and the panel says which
 *
 *   The history is handed out by reference rather than copied: it is a read-only
 *   view for the panel, redrawn every time the board is, and copying twenty
 *   records on every redraw would buy nothing.
 */
export function rotationAudit() {
    return {
        fight: summariseRotation(fight),
        session: summariseRotation(session),
        history,
        tracking: ownIndex !== null,
    };
}

let onNewBattle = null;
let onBattleUpdated = null;
let onCharacterSwitching = null;
let onCharacterInitialized = null;

/**
 * Start watching. Idempotent — a second call while running does nothing.
 *
 * Driven by the DPS panel's own setting rather than one of its own: the tab is
 * the only thing that reads this, so a tracker running with the panel off would
 * be a subscription nobody could see.
 */
export function startRotationTracker() {
    if (onBattleUpdated) return;

    onNewBattle = (data, context) => {
        try {
            noteFightStart(clock, data, Date.now(), context?.socket);
            noteSilence();
            if (before) before.newBattle = true;
            const players = data?.players || {};
            const own = dataManager.getCurrentCharacterName?.() || null;

            // Re-resolved every battle: the seat is per fight, and a stale index
            // reads somebody else's mana as yours
            ownIndex = null;
            for (const [index, player] of Object.entries(players)) {
                const name = player?.name || player?.character?.name || null;
                if (own && name === own) ownIndex = index;
            }

            // Rebuilt rather than accumulated: `findActors`' solo-party rung
            // reads `state.party`'s size to tell a genuinely solo fight from
            // one merely quiet this tick, and a party that shrank after
            // leaving five people behind would still read as five —
            // permanently disabling that rung for a run that is now solo.
            // `new_battle` names the whole roster every time, so nothing
            // already known is lost by starting fresh.
            state.party = {};
            seedBattle(state, data);
            noteReflectCasts(reflect, players, Date.now());
            noteReflectBuffs(reflect, players, detailMap());

            battleSeeded = true;

            // The fight on screen is a new one, so what was measured belongs to
            // the last one. The session keeps both.
            //
            // The ending fight is folded into the history *before* the scope is
            // replaced — this is the only moment its totals still exist, and a
            // fight with nothing measurable in it is dropped rather than
            // recorded as a row of zeroes
            if (!fightCut) pushFightRecord(history, fight);
            fightCut = leavingOut;
            fight = newRotationState();
            noteRotationFight(fight);
            if (!leavingOut) noteRotationFight(session);

            // The bar this battle states for our seat; the character's equipped
            // kit when the message does not carry one
            const stated = ownIndex !== null ? players[ownIndex]?.combatAbilities : null;
            seedKit(Array.isArray(stated) && stated.length ? stated : equippedKit());
        } catch (error) {
            console.error('[RotationTracker] Reading a new battle failed:', error);
        }
    };

    onBattleUpdated = (data, context) => {
        try {
            if (data?.battleId !== battleId) {
                battleId = data?.battleId;
                // Cleared only when `new_battle` did not just seed it for
                // exactly this battle — wiping a seed the instant it arrives
                // would put the own-slot audit right back to losing the first
                // hit. A battle nothing announced starts from nothing.
                if (!battleSeeded) clearBattle(state);
                battleSeeded = false;
            }

            const now = Date.now();
            advanceFightClock(clock, data, now, context?.socket);
            noteSilence();
            if (before && isBacklog(clock)) startLeavingOut();
            const map = detailMap();
            noteReflectBuffs(reflect, data?.pMap, map);

            if (ownIndex === null) return;
            const player = data?.pMap?.[ownIndex];

            // What was being prepared *going into* this tick, before `noteActions`
            // overwrites it with what is being prepared for the next one — the
            // same ordering the damage tracker keeps, and for the same reason
            const action = state.actions?.[ownIndex] || 'idle';
            const events = attributeTick(data, state, {
                abilityDetailMap: map,
                reflecting: reflectingFor(reflect, now, map),
                now,
            }).filter((event) => event.playerIndex === ownIndex);
            noteActions(state, data?.pMap);
            noteReflectCasts(reflect, data?.pMap, now);

            // Attributed on every tick, this slot named or not: `pMap` and `mMap` are deltas, and a tick of an
            // ally's swing leaves this slot out. Returning before the attribution left the monster's baseline
            // behind that hit, so it was paid out to the next tick of ours as our own swing
            if (!player) {
                // A bleed of ours can still land on such a tick, but only a solo fight says it is ours: in a party
                // the attribution falls back to whoever swung last, and the bleed may be an ally's
                if (!leavingOut && Object.keys(state.party || {}).length === 1) {
                    foldRotationEvents(fight, events, map);
                    foldRotationEvents(session, events, map);
                }
                return;
            }

            const tick = { at: now, player, action, events, detailMap: map };
            if (leavingOut) {
                skipRotationTick(fight, tick);
                const cast = skipRotationTick(session, tick);
                if (cast && clock.run === null) unsureCasts.delete(cast);
                else if (cast) unsureCasts.add(cast);
                leavingOut = !caughtUp(now);
                return;
            }
            foldRotationTick(fight, tick);
            foldRotationTick(session, tick);
        } catch (error) {
            console.error('[RotationTracker] Reading a combat tick failed:', error);
        }
    };

    // A session scope is "what this run says about *this* build". Carrying it
    // across a character switch mixes two bars, two mana pools and two sets of
    // fights into one set of rows, and the rows are unlabelled — so the switch
    // starts the measurement again rather than quietly averaging two characters
    //
    // Nothing is seeded here: `character_switching` fires while
    // `dataManager.characterData` still holds the *departing* character, so a
    // seed on this event would fill the fresh scopes with the bar of the
    // character being left. The arriving character's bar is picked up below.
    onCharacterSwitching = () => {
        try {
            resetRotationAudit();
        } catch (error) {
            console.error('[RotationTracker] Resetting on a character switch failed:', error);
        }
    };

    // The re-seed, and the reason the reset above is safe on its own.
    //
    // `character_switched` is the wrong event for it: the data manager emits it
    // after clearing the old character and *before* assigning the new one, so
    // `characterData` is null and there is no bar to read. `character_initialized`
    // is emitted once the new character's data is in place, which is the first
    // moment the arriving bar exists. This used to be correct only because the
    // panel's own lifecycle happened to re-seed after a switch; now the tracker
    // does not depend on anything reopening it.
    onCharacterInitialized = () => {
        try {
            seedKit();
        } catch (error) {
            console.error('[RotationTracker] Seeding the new character’s bar failed:', error);
        }
    };

    webSocketHook.on('new_battle', onNewBattle);
    webSocketHook.on('battle_updated', onBattleUpdated);
    dataManager.on?.('character_switching', onCharacterSwitching);
    dataManager.on?.('character_initialized', onCharacterInitialized);
    // A panel opened in the middle of a run should list the kit at once
    seedKit();
}

/** Stop watching and forget the run */
export function stopRotationTracker() {
    if (onNewBattle) webSocketHook.off('new_battle', onNewBattle);
    if (onBattleUpdated) webSocketHook.off('battle_updated', onBattleUpdated);
    if (onCharacterSwitching) dataManager.off?.('character_switching', onCharacterSwitching);
    if (onCharacterInitialized) dataManager.off?.('character_initialized', onCharacterInitialized);
    onNewBattle = null;
    onBattleUpdated = null;
    onCharacterInitialized = null;
    onCharacterSwitching = null;
    resetRotationAudit();
}
