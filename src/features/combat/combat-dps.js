/**
 * Combat DPS
 *
 * How much damage is actually going out, measured from the combat tick stream.
 *
 * ## Where the number comes from, and what it is not
 *
 * The game sends no damage figure. What it sends, several times a second while a
 * fight is on, is every combatant's current and maximum health. Damage is
 * therefore inferred: **health a monster lost between two ticks is damage
 * something did to it.** Summed over a run and divided by the time spent
 * fighting, that is damage per second.
 *
 * Two consequences worth stating plainly, because a DPS figure that quietly
 * means something else is worse than no DPS figure:
 *
 * - **It is the whole party's damage, not yours.** Nothing on the wire says who
 *   struck the blow, so in a party this is everyone's output together. Solo they
 *   are the same number. The row says which it is showing.
 * - **Overkill is not counted.** A hit that takes a monster from 40 health to
 *   dead counts 40, not whatever the hit was worth. This understates by more the
 *   harder you hit relative to what you are fighting.
 *
 * The clock runs on ticks received rather than on wall time, so time spent out
 * of combat — respawns, the gap between runs, an idle night — is not divided
 * into the total. A run that stopped an hour ago holds its last figure instead
 * of decaying towards zero.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { damageBreakdown } from './damage-tracker.js';
import { isLabyrinthFightActive } from './labyrinth-activity.js';
import { newLabyrinthSessionState, noteLabyrinthUpdate } from '../../utils/labyrinth-session.js';
import { newSelfPaidState, selfPaidHealth } from '../../utils/damage-attribution.js';
import { advanceFightClock, newFightClock, noteFightStart } from '../../utils/fight-clock.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { rows, blank, ROW_COLORS } from '../../utils/overlay-format.js';
import { openPlayerProfile, VALID_PLAYER_NAME_RE } from '../../utils/profile-command.js';
import { dpsPanel } from '../../utils/bundle-bridge.js';

/** Accuracy in its own color, so it does not read as part of the damage figure */
const ACCURACY_COLOR = '#ff9800';

/** Below this the average is noise — a single fight says little about a build */
const MIN_SECONDS = 5;

class CombatDPS {
    constructor() {
        this.isInitialized = false;
        this.battleHandler = null;
        this.newBattleHandler = null;
        this.labyrinthHandler = null;
        /** The open labyrinth run, kept through `reset` */
        this.labyrinth = newLabyrinthSessionState();
        this.reset();
    }

    /** Forget the run and start measuring again */
    reset() {
        this.damage = 0;
        this.taken = 0;
        this.seconds = 0;
        this.clock = newFightClock();
        this.monsterHp = new Map();
        this.playerHp = new Map();
        this.monsterCasts = newSelfPaidState();
        this.playerCasts = newSelfPaidState();
        this.partySize = 1;
        // Every slot seen so far, from `new_battle`'s full roster or —
        // before one has arrived — accumulated from `pMap`, which is
        // actor-grouped and sparse (a five-player party averages about one
        // entry per tick). Counting a single tick's `pMap` read the party as
        // whoever happened to act that tick rather than who was in it.
        this.partySlots = new Set();
        this.battleId = null;
        this.battleSeeded = false;
        /** Whether the last `new_battle` was a labyrinth fight; null before one */
        this.inLabyrinth = null;
        /** Which run the last `new_battle` belonged to; null when it could not say */
        this.runKey = null;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('combatDps', true)) return;
        this.isInitialized = true;

        this.battleHandler = (data, context) => this._onBattleUpdated(data, context?.socket);
        this.newBattleHandler = (data, context) => this._onNewBattle(data, context?.socket);
        webSocketHook.on('battle_updated', this.battleHandler);
        webSocketHook.on('new_battle', this.newBattleHandler);
        this.labyrinthHandler = (data) => {
            try {
                noteLabyrinthUpdate(this.labyrinth, data);
            } catch (error) {
                console.error('[CombatDPS] Reading a labyrinth update failed:', error);
            }
        };
        webSocketHook.on('labyrinth_updated', this.labyrinthHandler);
    }

    disable() {
        try {
            if (this.battleHandler) {
                webSocketHook.off('battle_updated', this.battleHandler);
                this.battleHandler = null;
            }
            if (this.newBattleHandler) {
                webSocketHook.off('new_battle', this.newBattleHandler);
                this.newBattleHandler = null;
            }
            if (this.labyrinthHandler) {
                webSocketHook.off('labyrinth_updated', this.labyrinthHandler);
                this.labyrinthHandler = null;
            }
            this.labyrinth = newLabyrinthSessionState();
            this.reset();
            this.isInitialized = false;
        } catch (error) {
            console.error('[Combat DPS] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }

    /**
     * Seed this battle's health maps from the one message that states them
     * before anything has touched them.
     *
     * Without this the tile's own health-diff figure has the same first-hit
     * gap as the attributed one: a monster's first `mMap` entry is usually the
     * tick it is first struck, so a baseline read from that entry is already
     * post-hit and the blow that set it counts nothing. It also re-baselines
     * every wave rather than only when `battleId` changes, which matters in a
     * labyrinth — `battleId` never changes there (`labyrinth-room-logs.js`),
     * so without a `new_battle`-driven seed a room's leftover health map would
     * carry into the next room's different monsters and players.
     *
     * @param {Object} data - `new_battle` payload
     * @param {Object} [socket] - The socket it came over
     */
    _onNewBattle(data, socket) {
        try {
            // Two runs can both be on battle 1 (every labyrinth room is, and so is a run's first fight), so the
            // falling battle id that marks a new run may never come. A change of place marks it, and so does
            // another run: a zone's `combatStartTime`, or the labyrinth run's own stamp, since there each
            // room has its own `combatStartTime`
            const inLabyrinth = isLabyrinthFightActive();
            const run = (inLabyrinth ? this.labyrinth.key : data?.combatStartTime) || null;
            const moved = this.inLabyrinth !== null && this.inLabyrinth !== inLabyrinth;
            // A labyrinth run that ended leaves no stamp, and the next one's first room can be announced before
            // its own update arrives: that room already belongs to the new run
            const ended = inLabyrinth && this.inLabyrinth === true && run === null && this.runKey !== null;
            if (moved || ended || (run !== null && this.runKey !== null && run !== this.runKey)) this.reset();
            this.inLabyrinth = inLabyrinth;
            this.runKey = run ?? this.runKey;
            noteFightStart(this.clock, data, Date.now(), socket);
            for (const [slot, monster] of Object.entries(data?.monsters || {})) {
                const hp = Number(
                    monster?.currentHitpoints ?? monster?.combatDetails?.currentHitpoints ?? monster?.cHP
                );
                const max = Number(monster?.combatDetails?.maxHitpoints ?? monster?.maxHitpoints);
                const seeded = Number.isFinite(hp) ? hp : Number.isFinite(max) ? max : null;
                if (seeded !== null) this.monsterHp.set(slot, seeded);
            }
            // Nothing is spent by a statement; this only notes what everybody opens with
            this.monsterCasts = newSelfPaidState();
            selfPaidHealth(this.monsterCasts, data?.monsters, () => undefined);
            selfPaidHealth(this.playerCasts, data?.players, () => undefined);
            const roster = Object.keys(data?.players || {});
            for (const [slot, player] of Object.entries(data?.players || {})) {
                const hp = Number(player?.currentHitpoints ?? player?.combatDetails?.currentHitpoints ?? player?.cHP);
                if (Number.isFinite(hp)) this.playerHp.set(slot, hp);
            }
            // The one message that states the whole party at once, so it is
            // trusted outright rather than merely folded into the tick-by-tick
            // accumulation below
            if (roster.length > 0) {
                this.partySlots = new Set(roster);
                this.partySize = roster.length;
            }
            this.battleSeeded = true;
        } catch (error) {
            console.error('[CombatDPS] Seeding a new battle failed:', error);
        }
    }

    /** Damage per second dealt so far, or null when too little has been seen */
    get dps() {
        if (this.seconds < MIN_SECONDS) return null;
        return this.damage / this.seconds;
    }

    /** Damage per second taken so far, or null */
    get dtps() {
        if (this.seconds < MIN_SECONDS) return null;
        return this.taken / this.seconds;
    }

    /**
     * Fold one combat tick into the running totals.
     * @param {Object} data - `battle_updated` payload
     * @param {Object} [socket] - The socket it came over
     */
    _onBattleUpdated(data, socket) {
        try {
            const now = Date.now();
            const battleId = data?.battleId;

            // A new battle is a new set of monsters, so last tick's health is
            // about somebody else and comparing against it would count a fresh
            // monster's full health as damage
            if (battleId !== this.battleId) {
                // A battleId that dropped back down, rather than merely
                // changed, is a new run rather than a new wave within the same
                // one — the same signal combat-stats-data-collector's
                // shouldResetTracking uses. Without this the damage/taken/
                // seconds accumulators below never reset, so DPS/DTPS keeps
                // blending in every run played since the feature was enabled.
                if (this.battleId !== null && Number(battleId) < Number(this.battleId)) {
                    this.damage = 0;
                    this.taken = 0;
                    this.seconds = 0;
                }
                this.battleId = battleId;
                // Cleared only when nothing just seeded them: `new_battle`
                // usually ran a moment ago and stated exactly this battle's
                // health, and wiping that seed here would lose the first hit
                // it exists to recover. A battle nothing announced (a reload
                // mid-run) has no seed to protect and starts from nothing.
                if (!this.battleSeeded) {
                    this.monsterHp.clear();
                    this.playerHp.clear();
                }
                this.battleSeeded = false;
            }

            this.damage += this._foldSide(data?.mMap, this.monsterHp, this.monsterCasts);
            this.taken += this._foldSide(data?.pMap, this.playerHp, this.playerCasts);

            // Only a fallback for the ticks before any `new_battle` has
            // arrived (a reload mid-fight): `pMap` is actor-grouped and
            // sparse, so counting one tick's entries reads the party as
            // whoever happened to act that tick rather than who was in it —
            // a five-player party averages about one entry per tick. Every
            // distinct slot seen is kept instead, which converges on the
            // true size as more of the party acts.
            for (const slot of Object.keys(data?.pMap || {})) this.partySlots.add(slot);
            if (this.partySlots.size > this.partySize) this.partySize = this.partySlots.size;

            // From the battle's start to its last kill; the respawn between is no fight
            // Negative on the tick that recognizes a frozen page's backlog, after a count was zeroed mid-burst
            this.seconds = Math.max(0, this.seconds + advanceFightClock(this.clock, data, now, socket).ms / 1000);
        } catch (error) {
            console.error('[CombatDPS] Reading a combat tick failed:', error);
        }
    }

    /**
     * Health lost across one side since the last tick.
     *
     * Health going **up** is a heal or a replacement, never negative damage, so
     * it is recorded and not counted. Treating it as damage of the other sign
     * would let a healer's output cancel the party's. Health a unit spent on its
     * own ability (Insanity) was dealt by nobody and is left out.
     *
     * @param {Object} unitMap - `mMap` or `pMap`
     * @param {Map} previous - Last tick's health, updated in place
     * @param {Object} casts - What the side is casting, updated in place
     * @returns {number} Damage since the last tick
     */
    _foldSide(unitMap, previous, casts) {
        const abilityDetailMap = dataManager.getInitClientData?.()?.abilityDetailMap;
        const spent = selfPaidHealth(casts, unitMap, (slot) => previous.get(slot), abilityDetailMap);
        let lost = 0;
        for (const [slot, unit] of Object.entries(unitMap || {})) {
            const current = Number(unit?.cHP);
            if (!Number.isFinite(current)) continue;

            const before = previous.get(slot) - (spent[slot] || 0);
            if (Number.isFinite(before) && current < before) lost += before - current;
            previous.set(slot, current);
        }
        return lost;
    }
}

const combatDPS = new CombatDPS();

/**
 * A line per player, then the total, which is DPs' shape.
 *
 * A party figure says the group is doing damage and not who is doing it, and
 * "who" is the whole question when somebody is under-geared for the zone. It
 * needs attribution, so it is drawn only when the Damage Tracker has some.
 *
 * The player lines come from attribution — only what could be pinned on
 * somebody. The total does not: it is the Damage Tracker's own team figure
 * (`breakdown.team`, `damage-tracker.js`'s `foldTeam`), every point of health
 * a monster lost whether or not a player could be credited with it. The tile
 * is named "Total DPS", not "Credited DPS", so it does not understate the
 * party's real output by the share attribution could not resolve — a bleed
 * on a tick nothing else can separate, a hit before the counters were known.
 * The two can disagree, and the Per-player panel is where the gap is named.
 *
 * @param {HTMLElement} container - The tile
 * @param {Object} breakdown - From `damageBreakdown`
 */
/**
 * A DPS figure, to a decimal where a decimal means something.
 *
 * DPs writes 347.6 rather than 348, and at these magnitudes the tenth is a real
 * distinction — it is the figure people watch move as they change a rotation.
 * Past ten thousand it is noise on a number that no longer fits, so the compact
 * form takes over.
 *
 * @param {number} value - Damage per second
 * @returns {string}
 */
function dpsFigure(value) {
    return value < 10_000 ? value.toFixed(1) : formatLargeNumber(Math.round(value));
}

function drawPerPlayer(container, breakdown) {
    const lines = [];
    const names = [];

    for (const player of breakdown.players) {
        if (player.dps === null) continue;
        names.push(player.name);

        lines.push([
            { text: player.name, color: ROW_COLORS.gold, ellipsis: true, title: player.name },
            { text: dpsFigure(player.dps), color: ROW_COLORS.good },
            {
                // Null accuracy is no swings seen, which is not a 0% hit rate
                text: player.accuracy === null ? '--' : `${(player.accuracy * 100).toFixed(1)}%`,
                color: ACCURACY_COLOR,
            },
        ]);
    }

    // The team's total, not the sum of the credited rows above it: every point
    // of health a monster lost, attributed or not — a bleed nobody could be
    // credited with, a tick before the counters were known. The rows above
    // add only what could be pinned on somebody, which is the right figure for
    // "who" and the wrong one for a tile whose own name promises the party's
    // whole output. `team.dps` shares this run's `seconds`, so it is null on
    // exactly the same runs the rows above are.
    const total = breakdown.team?.dps ?? 0;

    lines.push([
        { text: 'Total DPS', color: ROW_COLORS.neutral, bold: true },
        { text: dpsFigure(total), color: ROW_COLORS.good, bold: true },
    ]);

    // Aligned: the player rows and the total are the same measurement, and a
    // total sitting a few pixels off the figure above it makes a reader check
    // whether it is even the same kind of number
    rows(container, lines, { align: true });

    // The name cell opens the player's profile: a click fills "/profile <name>"
    // into chat, ready to send. Indexed into the grid the aligned rows just
    // drew — three cells per line, players first, the total last — with the
    // cell's text double-checked so a layout change can never wire a click to
    // the wrong player. Layout untouched: only cursor, underline and a handler.
    names.forEach((name, index) => {
        const nameCell = container.children[index * 3];
        if (!nameCell || nameCell.textContent !== name) return;
        if (!VALID_PLAYER_NAME_RE.test(name)) return;

        Object.assign(nameCell.style, {
            cursor: 'pointer',
            textDecoration: 'underline dotted',
            textUnderlineOffset: '2px',
        });
        nameCell.title = `Open ${name}'s profile`;
        nameCell.addEventListener('click', (event) => {
            event.stopPropagation();
            openPlayerProfile(name, { logPrefix: 'CombatDps' });
        });
        // Stopped too, or two quick clicks on a name would also toggle the
        // panel the tile opens on double-click
        nameCell.addEventListener('dblclick', (event) => event.stopPropagation());
    });

    const dot = breakdown.players.reduce((sum, player) => sum + (player.dotDamage || 0), 0);
    const unattributed = breakdown.team?.unattributed || 0;
    container.title =
        'Per-player lines from attributed hits; Total DPS is the team’s — every point of health a monster ' +
        'lost, whether or not a player could be credited with it.\n' +
        'The game attributes nothing, so the caster is worked out from attack counters, then presence, ' +
        'then whose mana fell — an equal split only in a crowd nothing else can separate.\n' +
        (dot > 0
            ? `Player lines include ${formatLargeNumber(Math.round(dot))} of damage-over-time — health lost with ` +
              'no hit counter behind it, so it moves the damage and not the hit rate.\n'
            : '') +
        (unattributed > 0
            ? `Total DPS also includes ${formatLargeNumber(Math.round(unattributed))} the game never let this ` +
              'client pin on a player, which is why it can run ahead of the lines above it.\n'
            : '') +
        'Double-click for the breakdown by ability.';
}

registerRow({
    key: 'dps',
    empty: 'No damage tracked yet',
    name: 'DPS',
    defaultSize: { width: 200, height: 46 },
    render: (container) => {
        // Attribution first, because per player is the answer people want; the
        // health-diff figure is the fallback for when it is turned off
        const breakdown = damageBreakdown();
        if (breakdown.players.some((player) => player.dps !== null)) {
            return drawPerPlayer(container, breakdown);
        }

        const dealt = combatDPS.dps;
        if (dealt === null) return blank(container);

        const solo = combatDPS.partySize <= 1;
        rows(container, [
            [
                // Named for what it measures — in a party this is everyone's
                // damage, and calling it yours would be a plainly wrong number
                { text: solo ? 'DPS' : `Party DPS ×${combatDPS.partySize}`, color: ROW_COLORS.dim },
                { text: formatLargeNumber(Math.round(dealt)), color: ROW_COLORS.good, bold: true, push: true },
            ],
            [
                { text: 'Taken', color: ROW_COLORS.dim },
                { text: formatLargeNumber(Math.round(combatDPS.dtps || 0)), color: ROW_COLORS.bad, push: true },
            ],
        ]);
        container.title =
            'Damage inferred from health lost between combat ticks, over time spent in combat.\n' +
            'Overkill is not counted — a hit that takes a monster from 40 to dead counts 40.\n' +
            (solo ? '' : 'In a party this is the whole party\u2019s damage; nothing on the wire says who struck.') +
            '\nTurn the Damage Tracker on for a line per player.';
    },
    // The panel behind it: a DPS figure alone cannot say whether you are
    // winning the exchange or merely surviving it
    onOpen: () => dpsPanel()?.toggle(),
});

export default combatDPS;
