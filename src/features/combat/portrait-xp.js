/**
 * Portrait XP
 *
 * On each player's battle portrait, a small box: the two combat skills gaining the most experience in
 * this run, per hour, and how long each takes to its next level.
 *
 * The rate is the Combat Statistics one: `totalSkillExperienceMap` off `new_battle` over
 * `liveRunSeconds`, so the two cannot disagree about your own figures.
 *
 * ## Time to level
 *
 * Yours comes from your own live skills. A teammate's total is only known from a profile: the total it
 * stated plus what `new_battle` has counted since. That "since" is the whole run when the profile was
 * read before it began, and the gain after the read when it arrived while this module was listening. For
 * a saved profile read part-way through a run nothing noted, the run's gain is shared out evenly over
 * its time. No profile is ever requested from here.
 *
 * ## Where it stays off
 *
 * Guild trials (their tiles are fenced off, and the wire carries no experience there), the labyrinth
 * (every room is a run of its own, so there is nothing to measure), and a panel that already carries
 * the box of the "Metz Combat Sim Helper" script, which shows the same figures.
 *
 * Portraits are matched by name, never by position — see `portrait-dps.js`, whose way of finding
 * them this follows.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import webSocketHook from '../../core/websocket.js';
import { localTimeOf } from '../../core/server-clock.js';
import { isTrialArea } from './combat-unit-buff-bars.js';
import { isLabyrinthFightActive } from './labyrinth-activity.js';
import { portraitName } from './portrait-dps.js';
import { liveRunSeconds } from '../../utils/combat-run-clock.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { skillName } from '../../utils/skill-progress.js';
import { ROW_COLORS } from '../../utils/overlay-format.js';

const PLAYERS_AREA = '[class*="BattlePanel_playersArea"]';
const UNIT = '[class*="CombatUnit_combatUnit"]';
const MARK = 'data-toolasha-portrait-xp';
/** Portrait DPS seats itself first in the tile; we sit just under it rather than fight for the place */
const DPS_MARK = 'data-toolasha-portrait-dps';
/** The box the other script draws beside a tile, inside the players area */
const OTHER_BOX = '.mwi-sim-helper-xp-rate';
/** Skills shown on the tile; the rest are in the hover */
const SHOWN = 2;
/** Between two draws from the steady battle traffic; a new wave or profile draws at once */
const REDRAW_MS = 1000;
/** A saved copy stamped this soon after a read heard directly is that same read */
const SAME_READ_MS = 5000;
const FEED_TYPES = ['battle_updated', 'action_completed'];
const DASH = '—';

/**
 * A time to level in at most two units, short enough for a portrait.
 *
 * @param {number} seconds - Seconds left
 * @returns {string} e.g. "3d 4h", "2h 5m", "7m"
 */
export function shortTime(seconds) {
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

/**
 * The next level above a total, from the game's table (total experience on reaching each level).
 *
 * @param {number} experience - Total experience
 * @param {Array<number>} table - `levelExperienceTable`
 * @returns {{level: number, at: number}|null} Null at the maximum level
 */
export function nextLevel(experience, table) {
    for (let level = 1; level < table.length; level++) {
        if (table[level] > experience) return { level, at: table[level] };
    }
    return null;
}

/**
 * A player's skill level as `new_battle` states it, without its level buffs.
 *
 * `combatDetails` carries the buffed figure, (level × (1 + ratio)) + flat over the `_level` buffs in
 * `combatBuffMap`; 153 with the magic coffee reads 194.389.
 *
 * @param {Object} player - A `new_battle` player
 * @param {string} skillHrid - Skill hrid
 * @returns {number|null} Null when it cannot be told
 */
export function wireLevel(player, skillHrid) {
    const skill = skillHrid.split('/').pop();
    const stated = player?.combatDetails?.[`${skill}Level`];
    if (!Number.isFinite(stated)) return null;
    let ratio = 0;
    let flat = 0;
    for (const buff of Object.values(player.combatBuffMap || {})) {
        if (buff?.typeHrid !== `/buff_types/${skill}_level`) continue;
        ratio += buff.ratioBoost || 0;
        flat += buff.flatBoost || 0;
    }
    const level = (stated - flat) / (1 + ratio);
    return Math.abs(level - Math.round(level)) < 0.01 ? Math.round(level) : null;
}

/** @returns {string} A skill's name as the game data states it */
function nameOf(skillHrid) {
    return dataManager.getInitClientData?.()?.skillDetailMap?.[skillHrid]?.name || skillName(skillHrid);
}

/**
 * What one portrait says.
 *
 * Always two pairs of lines, so every portrait is the same height; the second is blank with one skill gaining.
 *
 * @param {Object} input
 * @param {string} input.name - Player name
 * @param {Object<string, number>} input.gained - Skill hrid → experience this run
 * @param {number} input.seconds - How long the run has lasted
 * @param {Object<string, number>|null} input.totals - Skill hrid → total experience now, when known
 * @param {Array<number>|null} input.table - `levelExperienceTable`
 * @param {string} input.note - Why times are missing or estimated, for the hover
 * @param {boolean} input.estimated - Whether times carry a "~"
 * @returns {{rows: Array<[string, string]>, title: string}}
 */
export function boxContent({ name, gained, seconds, totals, table, note, estimated }) {
    const skills = Object.entries(gained || {})
        .filter(([, xp]) => xp > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([hrid, xp]) => {
            const perHour = seconds > 0 ? (xp / seconds) * 3600 : null;
            const total = totals?.[hrid];
            const next = Number.isFinite(total) && table ? nextLevel(total, table) : null;
            const maxed = Number.isFinite(total) && table && !next;
            const left = next && perHour ? ((next.at - total) / perHour) * 3600 : null;
            return { hrid, perHour, next, maxed, left };
        });

    const rows = [];
    for (let i = 0; i < SHOWN; i++) {
        const skill = skills[i];
        if (!skill && i > 0) {
            rows.push(['', ''], ['', '']);
            continue;
        }
        const rate = skill?.perHour ? formatKMB(skill.perHour, 1) : DASH;
        const time = skill?.left ? `${estimated ? '~' : ''}${shortTime(skill.left)}` : DASH;
        rows.push([skill ? `${nameOf(skill.hrid)}/hr` : 'XP/hr', rate], ['Level in', time]);
    }

    const lines = [name];
    const totalRate = skills.reduce((sum, skill) => sum + (skill.perHour || 0), 0);
    lines.push(
        totalRate ? `${formatWithSeparator(Math.round(totalRate))} XP/hr in all, this run` : 'No rate to show yet'
    );
    for (const skill of skills) {
        let line = `${nameOf(skill.hrid)}: ${formatWithSeparator(Math.round(skill.perHour || 0))}/hr`;
        if (skill.maxed) line += ', max level';
        else if (skill.left) line += `, level ${skill.next.level} in ${estimated ? '~' : ''}${shortTime(skill.left)}`;
        lines.push(line);
    }
    if (note) lines.push(note);
    return { rows, title: lines.join('\n') };
}

class PortraitXp {
    constructor() {
        this.isInitialized = false;
        this.observer = null;
        this.panel = null;
        this.unregisterClass = null;
        this.unregisterReady = null;
        this._frame = null;
        this._reset();
        this._onNewBattle = () => {
            this._urgent = true;
            this._sync();
            this._schedule();
        };
        this._onFeed = () => this._schedule();
        this._onProfile = (data) => this._noteLiveProfile(data);
    }

    _reset() {
        /** Character id → what their last profile said and what the run had counted then */
        this._anchors = new Map();
        this._run = null;
        this._boxes = [];
        this._lastDraw = 0;
        this._urgent = true;
        this._generation = (this._generation || 0) + 1;
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('portraitXp')) return;
        this.isInitialized = true;
        this._reset();

        webSocketHook.on('new_battle', this._onNewBattle);
        for (const type of FEED_TYPES) webSocketHook.on(type, this._onFeed);
        webSocketHook.on('profile_shared', this._onProfile);

        this.unregisterClass = domObserver.onClass('PortraitXp', ['BattlePanel_playersArea'], () => {
            this._urgent = true;
            this._attach();
        });
        this.unregisterReady = domObserver.onReady('PortraitXpCatchUp', () => {
            this._attach();
            this._draw();
        });
        this._loadProfiles();
    }

    disable() {
        webSocketHook.off('new_battle', this._onNewBattle);
        for (const type of FEED_TYPES) webSocketHook.off(type, this._onFeed);
        webSocketHook.off('profile_shared', this._onProfile);
        this.unregisterClass?.();
        this.unregisterClass = null;
        this.unregisterReady?.();
        this.unregisterReady = null;
        this.observer?.disconnect();
        this.observer = null;
        this.panel = null;
        if (this._frame) cancelAnimationFrame(this._frame);
        this._frame = null;
        for (const box of document.querySelectorAll(`[${MARK}]`)) box.remove();
        this._reset();
        this.isInitialized = false;
    }

    /** Saved profiles. They change in this tab only by a `profile_shared`, which is heard directly */
    async _loadProfiles() {
        const generation = this._generation;
        try {
            const list = await storage.getJSON('profile_list', 'combatExport', []);
            if (generation !== this._generation || !Array.isArray(list)) return;
            this._sync();
            for (const entry of list) this._anchor(entry, false);
            this._urgent = true;
            this._schedule();
        } catch (error) {
            console.error('[PortraitXp] Reading the saved profiles failed:', error);
        }
    }

    _noteLiveProfile(data) {
        try {
            this._sync();
            this._anchor({ ...data, timestamp: data?.timestamp || Date.now() }, true);
            this._urgent = true;
            this._schedule();
        } catch (error) {
            console.error('[PortraitXp] Reading a shared profile failed:', error);
        }
    }

    /**
     * Note what a profile stated, and where the run stood when it was read.
     *
     * @param {Object} entry - A `profile_shared` message or a saved `profile_list` entry
     * @param {boolean} live - It arrived just now, so the run's counts are the counts at the read
     */
    _anchor(entry, live) {
        const profile = entry?.profile;
        const id =
            entry?.characterID ??
            profile?.sharableCharacter?.id ??
            profile?.characterSkills?.[0]?.characterID ??
            profile?.character?.id;
        const rows = profile?.characterSkills;
        const at = Number(entry?.timestamp);
        if (id === undefined || id === null || !rows?.length || !Number.isFinite(at)) return;
        const held = this._anchors.get(String(id));
        // One heard directly always wins; a saved one only when it is a later read than the one held
        if (held && !live && at <= held.at + SAME_READ_MS) return;

        const xp = {};
        for (const row of rows) {
            if (Number.isFinite(row?.experience)) xp[row.skillHrid] = row.experience;
        }
        const anchor = { at, xp, live, run: null, base: null, last: null };
        const player = live ? this._battlePlayer(id) : null;
        if (player) {
            anchor.run = this._run;
            anchor.base = { ...(player.totalSkillExperienceMap || {}) };
            anchor.last = anchor.base;
        }
        this._anchors.set(String(id), anchor);
        this._sync();
    }

    _battlePlayer(id) {
        return dataManager.battleData?.players?.find((player) => String(player?.character?.id) === String(id)) || null;
    }

    /** Bring every anchor up to the newest `new_battle`, carrying it across a new run */
    _sync() {
        const battle = dataManager.battleData;
        const run = battle?.combatStartTime || null;
        if (!run || !battle.players) return;
        if (run !== this._run) {
            const first = this._run === null;
            this._run = run;
            // A profile another tab saved since the last look
            if (!first) this._loadProfiles();
        }
        const startedAt = localTimeOf(new Date(run).getTime());
        const receivedAt = dataManager.battleDataReceivedAt;

        for (const player of battle.players) {
            const anchor = this._anchors.get(String(player?.character?.id));
            if (!anchor) continue;
            const gained = player.totalSkillExperienceMap || {};
            if (anchor.run !== run) {
                if (anchor.at <= startedAt) {
                    // Everything in this run is after the read. Gain noted in the run before is kept
                    if (anchor.base) {
                        for (const [skill, last] of Object.entries(anchor.last)) {
                            if (skill in anchor.xp) {
                                anchor.xp[skill] += Math.max(0, last - (anchor.base[skill] || 0));
                            }
                        }
                    }
                    anchor.base = {};
                } else if (anchor.live && receivedAt >= anchor.at) {
                    // Read before any battle was held: count from the first one after it
                    anchor.base = { ...gained };
                } else if (anchor.live) {
                    continue;
                } else {
                    const share = Math.min(1, (anchor.at - startedAt) / Math.max(1, receivedAt - startedAt));
                    anchor.base = Object.fromEntries(
                        Object.entries(gained).map(([skill, xp]) => [skill, (xp || 0) * share])
                    );
                }
                anchor.run = run;
            }
            anchor.last = gained;
        }
    }

    /**
     * @param {Object} player - A `new_battle` player
     * @returns {{totals: Object|null, note: string, estimated: boolean}}
     */
    _totals(player) {
        const id = player.character?.id;
        if (String(id) === String(dataManager.getCurrentCharacterId())) {
            const totals = {};
            for (const skill of dataManager.getSkills?.() || []) totals[skill.skillHrid] = skill.experience;
            return { totals, note: '', estimated: false };
        }
        const anchor = this._anchors.get(String(id));
        if (!anchor) return { totals: null, note: 'Open their profile once to see time to level.', estimated: false };
        if (!anchor.base || anchor.run !== this._run) {
            return {
                totals: null,
                note: 'Time to level shows from the next battle.',
                estimated: false,
            };
        }
        const totals = {};
        for (const [skill, xp] of Object.entries(anchor.xp)) {
            totals[skill] = xp + (Math.max(0, (anchor.last[skill] || 0) - (anchor.base[skill] || 0)) || 0);
        }
        // A total that does not give the level they are fighting at has missed experience (an old
        // profile) or counted some twice
        const table = dataManager.getInitClientData?.()?.levelExperienceTable;
        const levels = table ? Object.values(table) : null;
        for (const [skill, total] of Object.entries(totals)) {
            const level = levels && wireLevel(player, skill);
            if (!level) continue;
            const next = nextLevel(total, levels);
            if ((next ? next.level - 1 : levels.length - 1) !== level) {
                return {
                    totals: null,
                    note: 'Their profile is out of date. Open it again to see time to level.',
                    estimated: false,
                };
            }
        }
        // Always an estimate: the run's counts come with each battle, so a read between two of them can
        // count one battle's experience twice
        const note = `~ estimated from their profile, read ${new Date(anchor.at).toLocaleString()}.`;
        return { totals, note, estimated: true };
    }

    _attach() {
        const area = this._ownArea();
        if (!area) return;
        const panel = area.closest('[class*="BattlePanel_battlePanel"]') || area.parentElement || area;
        if (panel !== this.panel || !this.observer) {
            this.observer?.disconnect();
            this.panel = panel;
            this.observer = new MutationObserver(() => this._schedule());
            this.observer.observe(panel, { childList: true, subtree: true });
        }
        this._schedule();
    }

    /** At most one look per frame, however many messages and mutations asked for it */
    _schedule() {
        if (this._frame) return;
        this._frame = requestAnimationFrame(() => {
            this._frame = null;
            this._drawFrame();
        });
    }

    _drawFrame() {
        const settled =
            !this._urgent &&
            Date.now() - this._lastDraw < REDRAW_MS &&
            this._boxes.every((box) => box.isConnected) &&
            !(this._boxes.length && this.panel?.querySelector(OTHER_BOX));
        if (!settled) this._draw();
    }

    /** The party's own players area; a spectated trial's is cleared and left alone */
    _ownArea() {
        let own = null;
        for (const area of document.querySelectorAll(PLAYERS_AREA)) {
            if (isTrialArea(area)) {
                for (const box of area.querySelectorAll(`[${MARK}]`)) box.remove();
            } else if (!own) own = area;
        }
        return own;
    }

    _draw() {
        if (!this.isInitialized) return;
        try {
            this._urgent = false;
            this._lastDraw = Date.now();
            this._sync();
            const area = this._ownArea();
            if (!area) return;

            const battle = dataManager.battleData;
            const drawn = [];
            if (battle?.combatStartTime && !area.querySelector(OTHER_BOX) && !isLabyrinthFightActive()) {
                const byName = new Map();
                for (const player of battle.players || []) {
                    const name = player?.character?.name || player?.name;
                    if (name) byName.set(name, player);
                }
                const seconds = liveRunSeconds({
                    combatStartTime: battle.combatStartTime,
                    timestamp: dataManager.battleDataReceivedAt,
                });
                const table = dataManager.getInitClientData?.()?.levelExperienceTable;
                for (const unit of area.querySelectorAll(UNIT)) {
                    const name = portraitName(unit);
                    const player = byName.get(name);
                    if (!player) continue;
                    const content = boxContent({
                        name,
                        gained: player.totalSkillExperienceMap,
                        seconds,
                        table: table ? Object.values(table) : null,
                        ...this._totals(player),
                    });
                    drawn.push(this._box(unit, content));
                }
            }
            for (const box of area.querySelectorAll(`[${MARK}]`)) {
                if (!drawn.includes(box)) box.remove();
            }
            this._boxes = drawn;
        } catch (error) {
            console.error('[PortraitXp] Drawing the portrait boxes failed:', error);
        }
    }

    /**
     * Put a box on a tile, or update the one there, writing only what differs.
     * It takes pointer events so the hover works, and has no handlers, so a click reaches the tile.
     */
    _box(unit, { rows, title }) {
        let box = unit.querySelector(`:scope > [${MARK}]`);
        if (!box) {
            box = document.createElement('div');
            box.setAttribute(MARK, '1');
            Object.assign(box.style, {
                width: '100%',
                boxSizing: 'border-box',
                // The words never widen the tile: a long skill name is cut instead
                contain: 'inline-size',
                overflow: 'hidden',
                padding: '1px 3px',
                fontSize: '10px',
                lineHeight: '12px',
                fontVariantNumeric: 'tabular-nums',
                background: 'rgba(0, 0, 0, 0.35)',
                borderRadius: '3px',
            });
            for (let i = 0; i < rows.length; i++) {
                const row = document.createElement('div');
                Object.assign(row.style, {
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: '3px',
                    height: '12px',
                    whiteSpace: 'nowrap',
                });
                // On a narrow tile (a phone) the last word wraps out of sight, so "Ranged/hr" becomes "Ranged"
                const label = document.createElement('span');
                Object.assign(label.style, {
                    display: 'flex',
                    flexWrap: 'wrap',
                    flex: '1 1 0',
                    minWidth: '0',
                    height: '12px',
                    overflow: 'hidden',
                    color: ROW_COLORS.dim,
                });
                const word = document.createElement('span');
                Object.assign(word.style, { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' });
                const rest = document.createElement('span');
                rest.style.whiteSpace = 'pre';
                label.append(word, rest);
                const value = document.createElement('span');
                value.style.color = i % 2 ? ROW_COLORS.neutral : ROW_COLORS.good;
                row.append(label, value);
                box.appendChild(row);
            }
        }
        const first = unit.firstElementChild;
        const seat = first?.hasAttribute(DPS_MARK) ? first.nextElementSibling : first;
        if (seat !== box) unit.insertBefore(box, seat);

        rows.forEach(([label, value], i) => {
            const [labelEl, valueEl] = box.children[i].children;
            if (labelEl.textContent !== label) {
                const [, word, rest] = label.match(/^(.*?)(\/hr| in)?$/);
                labelEl.children[0].textContent = word;
                labelEl.children[1].textContent = rest || '';
            }
            if (valueEl.textContent !== value) valueEl.textContent = value;
        });
        if (box.title !== title) box.title = title;
        return box;
    }
}

const portraitXp = new PortraitXp();

/** The singleton, exposed for tests. */
export { portraitXp as _instance };

export default {
    name: 'Portrait XP',
    initialize: () => portraitXp.initialize(),
    cleanup: () => {
        try {
            portraitXp.disable();
        } catch (error) {
            console.error('[PortraitXp] Disable failed part-way:', error);
        } finally {
            portraitXp.isInitialized = false;
        }
    },
};
