/**
 * In a skilling trial's sign-up window: which saved loadout is expected to do the most work, and how the picked
 * one compares. Shown beside TrialMaxxing only.
 *
 * The trial reads a loadout's gear again at every tier, so the loadout as saved now is what counts. Teas,
 * labyrinth upgrades and crates do not apply in a trial and are never counted. It only reads the window: picking a
 * loadout there signs up at once, so nothing here picks one.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { guildXpTracker, labyrinthClearRate, loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { fiberFor } from '../../utils/react-click.js';
import { trialSignup } from '../../utils/trial-signup.js';
import { isTrialMaxxingInstalled } from '../../utils/trialmaxxing-dom.js';
import { memberTierRates } from '../combat-sim/guild-trial-assign.js';
import { clearedTier, FOREIGN_CYCLE_REASON } from './guild-trial-history.js';
import { matchTrialHrid } from './guild-trials-scrape.js';
import { recordProvenance } from './guild-trials-store.js';

const SETTING = 'guildTrialBestLoadout';
const LINE_CLASS = 'mwi-trial-best-loadout';
const MODAL_SELECTOR = '[class*="GuildPanel_signupModal"]';

/** Seconds each tier 1-21 took in a foraging trial measured on the test server, 2026-12-27 */
export const TRIAL_TIER_SECONDS = Object.freeze([
    12, 13, 12, 15, 21, 16, 18, 17, 20, 22, 28, 25, 27, 29, 39, 34, 43, 48, 57, 70, 89,
]);

const MAX_TIER = TRIAL_TIER_SECONDS.length;
const PROFIT_SNAPSHOT_SETTING = 'loadoutSnapshot';
const BASE_ACTION_MS = 10000;
/** Loadouts within this share of each other do the same work */
const EQUAL_SHARE = 0.005;
const GATHERING_SKILLS = ['milking', 'foraging', 'woodcutting'];
const SKILLING_SKILLS = [
    ...GATHERING_SKILLS,
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
    'alchemy',
    'enhancing',
];
const TRIAL_HRID = /^\/guild_(skilling|combat)\/([a-z_]+)$/;
const HELP_TEXT =
    'Expected work over the trial; later tiers count more because they take longer.\n' +
    'Teas do not count. House, shrine, achievement and community bonuses are included.\n' +
    'Gear changes in a saved loadout count from the next tier, even during a trial.';

/**
 * The guild building's level bonus to a skill, 0 when the table or level is not known.
 * @param {string} skillId - e.g. 'foraging'
 * @returns {number} Levels
 */
function buildingLevelBonus(skillId) {
    const details = dataManager.getInitClientData?.()?.guildBuildingDetailMap || {};
    for (const [hrid, detail] of Object.entries(details)) {
        const buff = (detail?.buffs || []).find(
            (entry) =>
                entry?.typeHrid === `/buff_types/${skillId}_level` &&
                entry.uniqueHrid?.startsWith('/buff_uniques/guild_building_')
        );
        if (!buff) continue;
        const level = dataManager.getGuildBuildingLevel?.(hrid) || 0;
        return level > 0 ? (buff.flatBoost || 0) + (level - 1) * (buff.flatBoostLevelBonus || 0) : 0;
    }
    return 0;
}

/**
 * What a saved loadout brings to a skilling trial: its gear, house, guild shrine, achievements, community and
 * Moo Pass.
 *
 * @param {number|string} loadoutId - A characterLoadoutID
 * @param {string} skillId - e.g. 'foraging'
 * @returns {Object|null} Inputs for `memberTierRates` plus `efficiency` and `actionMs`; null while the level,
 *   game data, building levels or loadout is not loaded
 */
export function trialLoadoutStats(loadoutId, skillId) {
    const character = dataManager.characterData;
    const reader = labyrinthClearRate();
    const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === `/skills/${skillId}`)?.level;
    if (!character || !reader || !(level > 0) || !dataManager.getInitClientData?.()?.itemDetailMap) return null;
    // Levels not sent yet are not the same as no building
    if (!dataManager.isGuildBuildingMapKnown?.()) return null;
    if (!loadoutSnapshot()?.snapshots?.[loadoutId]) return null;

    const actionType = `/action_types/${skillId}`;
    const sources = [
        reader.getLoadoutEquipmentBuffs(loadoutId, skillId, { skillSuccessStat: false }),
        character.houseActionTypeBuffsMap?.[actionType],
        character.guildActionTypeBuffsMap?.[actionType],
        character.achievementActionTypeBuffsMap?.[actionType],
        character.communityActionTypeBuffsMap?.[actionType],
        character.mooPassActionTypeBuffsMap?.[actionType],
    ];
    const gathers = GATHERING_SKILLS.includes(skillId);
    let efficiency = 0;
    let speed = 0;
    let successBonus = 0;
    let doubleChance = 0;
    sources.forEach((buffs, index) => {
        for (const buff of Array.isArray(buffs) ? buffs : []) {
            const amount = (buff?.flatBoost || 0) + (buff?.ratioBoost || 0);
            const type = buff?.typeHrid;
            if (type === '/buff_types/efficiency') efficiency += amount;
            else if (type === '/buff_types/action_speed') speed += amount;
            else if (type === '/buff_types/labyrinth_double_progress') doubleChance += amount;
            else if (type === '/buff_types/gathering' && gathers) doubleChance += amount;
            // Success comes from the loadout's own gear and talismans alone
            else if (type === `/buff_types/${skillId}_success` && index === 0) successBonus += amount;
        }
    });

    const effectiveLevel = level + buildingLevelBonus(skillId);
    const actionMs = Math.floor(BASE_ACTION_MS / (1 + speed));
    return {
        effectiveLevel,
        successBonus,
        efficiency,
        workPower: effectiveLevel * (1 + efficiency),
        actionMs,
        actionSeconds: actionMs / 1000,
        doubleChance,
    };
}

/**
 * @param {Object} stats - From {@link trialLoadoutStats}
 * @param {number} [tiers] - The last tier counted
 * @returns {number} Expected work over the measured tiers up to it
 */
export function expectedTrialWork(stats, tiers = MAX_TIER) {
    const rates = memberTierRates(stats);
    return TRIAL_TIER_SECONDS.slice(0, tiers).reduce((sum, seconds, index) => sum + seconds * rates[index + 1], 0);
}

/**
 * How far this guild gets in a skilling trial, from the record's archived cycles.
 *
 * @param {{record: Object|null, guildId: *, guildName: string|null}|null|undefined} held - The trials record and the
 *   guild it is held for
 * @param {string} trialHrid - The window's trial
 * @returns {{tier: number, last: boolean}|null} The tier this trial finished on last (`last`), else the median of
 *   the guild's archived skilling trials; null without either, or for another guild's record
 */
export function reachedTier(held, trialHrid) {
    const record = held?.record;
    if (!record || !held.guildName || recordProvenance(record, held) === 'foreign') return null;

    const finished = [];
    let last = null;
    for (const cycle of Array.isArray(record.history) ? record.history : []) {
        if (!cycle || cycle.reason === FOREIGN_CYCLE_REASON) continue;
        for (const tile of Object.values(cycle.tiles || {})) {
            // A tile last read while the trial ran states how far it had got, not where it stopped
            if (tile?.kind !== 'skilling' || !(tile.serverDone || tile.completed)) continue;
            const tier = clearedTier(tile);
            // Tier 0 is a trial nobody worked on, which says nothing about how far the guild gets
            if (!(tier > 0)) continue;
            finished.push(tier);
            // The archive is oldest first
            if (matchTrialHrid(tile.name, [trialHrid]) === trialHrid) last = tier;
        }
    }
    if (last !== null) return { tier: last, last: true };
    if (!finished.length) return null;
    finished.sort((x, y) => x - y);
    const middle = (finished.length - 1) / 2;
    return { tier: Math.floor((finished[Math.floor(middle)] + finished[Math.ceil(middle)]) / 2), last: false };
}

/** Whether two work figures are the same work */
function sameWork(a, b) {
    return Math.max(a, b) / Math.min(a, b) - 1 < EQUAL_SHARE;
}

/** The loadouts by expected work up to a tier, most first; equals keep their order */
function rankTo(rows, tiers) {
    return rows.map((row) => ({ ...row, work: expectedTrialWork(row.stats, tiers) })).sort((a, b) => b.work - a.work);
}

/** Whether a loadout is among the best up to a tier */
function winsAt(rows, id, tiers) {
    const ranked = rankTo(rows, tiers);
    return sameWork(ranked.find((row) => row.id === id).work, ranked[0].work);
}

/**
 * For a guild whose stopping tier is not known: which loadout does the most up to each tier.
 * @param {Array<{id: string, name: string, stats: Object}>} rows - The loadouts
 * @returns {Array<{row: Object, upTo: number}>|null} One entry per run of tiers, in order; null when one loadout
 *   wins wherever the trial stops
 */
export function winnerStretches(rows) {
    const stretches = [];
    const always = new Set(rows.map((row) => row.id));
    for (let tiers = 1; tiers <= MAX_TIER; tiers++) {
        for (const id of always) if (!winsAt(rows, id, tiers)) always.delete(id);
        const current = stretches.at(-1);
        if (current && winsAt(rows, current.row.id, tiers)) current.upTo = tiers;
        else stretches.push({ row: rankTo(rows, tiers)[0], upTo: tiers });
    }
    return always.size ? null : stretches;
}

/** "A up to tier 4, B up to tier 10, C beyond"; a different loadout of the same name says so */
function stretchText(stretches) {
    return stretches
        .map(({ row, upTo }, index) => {
            const twin = stretches.slice(0, index).some((past) => past.row.name === row.name && past.row.id !== row.id);
            const name = twin ? `another loadout named ${row.name}` : row.name;
            return index === stretches.length - 1 ? `${name} beyond` : `${name} up to tier ${upTo}`;
        })
        .join(', ');
}

/** What the hover says about how far the count goes */
function reachText(rows, reach, named) {
    if (!reach) return 'How far your guild gets is not known yet.';
    const counted = Math.min(MAX_TIER, reach.tier + 1);
    const where = reach.last ? 'where your guild stopped last time' : "about where your guild's skilling trials stop";
    const elsewhere = [MAX_TIER, Math.max(1, Math.floor(reach.tier / 2))]
        .filter((tiers) => !winsAt(rows, named.id, tiers))
        .map((tiers) => `\n${rankTo(rows, tiers)[0].name} does the most up to tier ${tiers}.`);
    return `Counted up to tier ${counted}, ${where}.${elsewhere.join('')}`;
}

/**
 * The state of the component that holds the window's trial and pick (`selectedTrialHrid`, `signupLoadoutId`). Read
 * off the test server on 2026-12-27: a class component 16 above the window, with no trial prop anywhere between
 */
function signupState(fiber) {
    for (let hops = 0; fiber && hops <= 30; hops++, fiber = fiber.return) {
        const state = fiber.stateNode?.state;
        if (typeof state?.selectedTrialHrid === 'string' && TRIAL_HRID.test(state.selectedTrialHrid)) return state;
    }
    return null;
}

/** The one skilling skill whose icon the window shows, outside the member list and the picker */
function trialFromIcons(modal, picker) {
    const found = new Set();
    for (const use of modal.querySelectorAll('svg use')) {
        if (use.closest(`[class*="GuildPanel_memberList"], .${LINE_CLASS}`) || picker?.contains(use)) continue;
        const [sheet, fragment] = (use.getAttribute('href') || use.getAttribute('xlink:href') || '').split('#');
        if (sheet.includes('skills_sprite') && SKILLING_SKILLS.includes(fragment)) found.add(fragment);
    }
    return found.size === 1 ? `/guild_skilling/${[...found][0]}` : null;
}

/** The controlled component under the window whose options are saved loadout ids (and 0, "No Loadout") */
function findPicker(modalFiber, known) {
    const stack = [modalFiber?.child];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
        const fiber = stack.pop();
        if (!fiber) continue;
        stack.push(fiber.sibling, fiber.child);
        const props = fiber.memoizedProps;
        if (typeof props?.onChange !== 'function') continue;
        const values = [props.children]
            .flat(Infinity)
            .map((child) => child?.props?.value)
            .filter((value) => value !== undefined)
            .map(String);
        if (!values.some((value) => known.has(value))) continue;
        if (!values.every((value) => value === '0' || value === '' || known.has(value))) continue;
        let host = fiber;
        while (host && !(host.stateNode instanceof Element)) host = host.child;
        return { value: String(props.value ?? ''), element: host?.stateNode || null };
    }
    return null;
}

/**
 * What the sign-up window says: its trial and the loadout picked in it. The only place that knows the window's shape.
 *
 * @param {Element} modal - The window
 * @param {Set<string>} known - This character's loadout ids
 * @returns {{trialHrid: string|null, picked: string|null, picker: Element|null}} `picked` is the picker's value, else
 *   the window's own record of the sign-up ('0' or '' for none), and null when neither is found
 */
export function readSignupWindow(modal, known) {
    const fiber = fiberFor(modal);
    const state = signupState(fiber);
    const picker = findPicker(fiber, known);
    const element = picker?.element && modal.contains(picker.element) ? picker.element : null;
    const held = typeof state?.signupLoadoutId === 'number' ? String(state.signupLoadoutId) : null;
    return {
        trialHrid: state?.selectedTrialHrid || trialFromIcons(modal, element),
        picked: picker ? picker.value : held,
        picker: element,
    };
}

/** The loadout this character is signed up with for this trial, or null */
function signedUpLoadout(trialHrid) {
    const tracker = guildXpTracker();
    const meta = tracker?.getMemberMeta?.(String(dataManager.getCurrentCharacterId?.()));
    const signup = trialSignup(meta, tracker?.getCurrentWeekStartAt?.());
    if (!signup?.skilling || meta.signedUpSkillingTrialHrid !== trialHrid) return null;
    return String(signup.skillingLoadoutId);
}

/**
 * The line and its hover for the window, or null when there is nothing to say or something is not loaded.
 * @param {Element} modal - The window
 * @param {Function|null} [trialsRecord] - Gives the held trials record, see {@link reachedTier}
 * @returns {{text: string, title: string, picker: Element|null}|null}
 */
export function bestLoadoutLine(modal, trialsRecord = null) {
    const store = loadoutSnapshot();
    const loadouts = dataManager.characterData?.characterLoadoutMap;
    if (dataManager.isCharacterSwitching || !store?.snapshotsReady || !loadouts) return null;

    // Both the server's list and the store: a store not yet moved to this character offers nothing of the last one
    const known = new Set(Object.keys(loadouts));
    const view = readSignupWindow(modal, known);
    const [, kind, skillId] = TRIAL_HRID.exec(view.trialHrid || '') || [];
    if (kind !== 'skilling') return null;

    const tagged = (id) => {
        const type = store.snapshots[id]?.actionTypeHrid;
        return type === '' || type === `/action_types/${skillId}`;
    };
    const candidates = [...known].filter(tagged);
    if (!candidates.length) return null;
    const pickedId = view.picked ?? signedUpLoadout(view.trialHrid) ?? '';
    // The picked one is ranked whatever it is tagged with, so it is never called best over a stronger one
    const ids = known.has(pickedId) && !candidates.includes(pickedId) ? [...candidates, pickedId] : candidates;
    const rows = ids
        .sort((a, b) => (store.snapshots[a]?.ordinal || 0) - (store.snapshots[b]?.ordinal || 0))
        .map((id) => {
            const stats = store.snapshots[id] && trialLoadoutStats(id, skillId);
            return stats ? { id, name: store.snapshots[id].name, stats } : null;
        })
        .filter((row) => row && expectedTrialWork(row.stats) > 0);
    if (!rows.length) return null;

    const reach = reachedTier(trialsRecord?.(), view.trialHrid);
    const ranked = rankTo(rows, reach ? Math.min(MAX_TIER, reach.tier + 1) : MAX_TIER);
    const best = ranked[0];
    const picked = ranked.find((row) => row.id === pickedId);
    const stretches = reach ? null : winnerStretches(rows);

    // The one the line calls best: the picked one where it does the same work
    const named = picked && sameWork(picked.work, best.work) ? picked : best;
    let text = `Best saved loadout for this trial: ${best.name}`;
    if (stretches) {
        text = stretchText(stretches);
    } else if (named === picked) {
        text = `Best saved loadout for this trial: ${picked.name} (picked)`;
    } else if (picked) {
        const more = `${Math.max(1, Math.round((best.work / picked.work - 1) * 100))}% more work than`;
        text =
            best.name === picked.name
                ? `Another loadout named ${best.name} does ${more} the picked one`
                : `${best.name} does ${more} ${picked.name}`;
    }

    const list = ranked.map((row, index) => {
        const less = `${((1 - row.work / best.work) * 100).toFixed(1)}% less`;
        const share = index === 0 ? 'best' : sameWork(row.work, best.work) ? 'same' : less;
        return `${index + 1}. ${row.name}: ${share}${row.id === picked?.id ? ' (picked)' : ''}`;
    });
    return {
        text,
        title: `${list.join('\n')}\n\n${reachText(rows, reach, named)}\n${HELP_TEXT}`,
        picker: view.picker,
    };
}

class GuildTrialBestLoadout {
    constructor() {
        this.unregister = [];
        this.modal = null;
        this.node = null;
        this.observer = null;
        this.watched = null;
        this.trialsRecord = null;
        this.frame = null;
        this.onVisible = null;
        this.redraw = () => this.schedule();
    }

    /**
     * Follow the sign-up window and everything that can change its line
     * @param {Function|null} [trialsRecord] - Gives `{record, guildId, guildName}` of the held trials record
     */
    initialize(trialsRecord = null) {
        if (this.unregister.length) return;
        this.trialsRecord = trialsRecord;
        this.unregister.push(
            domObserver.onClass('GuildTrialBestLoadout', 'GuildPanel_signupModal', (modal) => this._attach(modal))
        );
        for (const event of [
            'items_updated',
            'talismans_updated',
            'skills_updated',
            'buffs_updated',
            'guild_shrine_levels_updated',
            'character_initialized',
        ]) {
            dataManager.on?.(event, this.redraw);
            this.unregister.push(() => dataManager.off?.(event, this.redraw));
        }
        const off = config.onSettingChange?.(SETTING, this.redraw);
        if (typeof off === 'function') this.unregister.push(off);
        const open = document.querySelector(MODAL_SELECTOR);
        if (open) this._attach(open);
    }

    /** Watch a window: a pick, or the game redrawing it, redraws the line */
    _attach(element) {
        // Parts of the window can carry the same class prefix; the window is the outermost
        let modal = element;
        while (modal.parentElement?.closest(MODAL_SELECTOR)) modal = modal.parentElement.closest(MODAL_SELECTOR);
        if (modal === this.modal) {
            this.schedule();
            return;
        }
        this._unwatch();
        this.modal = modal;
        this.observer ||= new MutationObserver(this.redraw);
        this.observer.observe(modal, {
            childList: true,
            subtree: true,
            characterData: true,
            attributeFilter: ['value'],
        });
        // A pick in a controlled select changes no attribute, and the game re-renders after this event
        modal.addEventListener('change', this.redraw, true);
        this.watched = modal;
        this.refresh();
    }

    _unwatch() {
        this.observer?.disconnect();
        this.watched?.removeEventListener('change', this.redraw, true);
        this.watched = null;
    }

    /** Redraw on the next frame, once however much asked for it; a hidden page waits until it is shown */
    schedule() {
        if (!this.unregister.length || !this.modal || this.frame !== null || this.onVisible) return;
        if (document.hidden) {
            this.onVisible = () => {
                if (document.hidden) return;
                this._cancel();
                this.schedule();
            };
            document.addEventListener('visibilitychange', this.onVisible);
            return;
        }
        this.frame = requestAnimationFrame(() => {
            this.frame = null;
            this.refresh();
        });
    }

    _cancel() {
        if (this.frame !== null) cancelAnimationFrame(this.frame);
        this.frame = null;
        if (this.onVisible) document.removeEventListener('visibilitychange', this.onVisible);
        this.onVisible = null;
    }

    /** Bring the line in line with the window. Writes nothing that already stands */
    refresh() {
        if (!this.unregister.length || !this.modal) return;
        if (!this.modal.isConnected) {
            this.remove();
            return;
        }
        try {
            // Without loadout reading the store is left alone: subscribing to it would start it
            const wanted = config.getSetting(SETTING, true) && config.getSetting(PROFIT_SNAPSHOT_SETTING, true);
            if (!wanted || !isTrialMaxxingInstalled()) {
                this._removeNode();
                return;
            }
            this._follow();
            this._draw();
        } catch (error) {
            console.error('[GuildTrials] Ranking the trial loadouts failed:', error);
            this._removeNode();
        }
    }

    /** Follow the loadouts and sign-ups */
    _follow() {
        const tracker = guildXpTracker();
        if (tracker?.onMetaChanged && !this.offMeta) this.offMeta = tracker.onMetaChanged(this.redraw);
        const store = loadoutSnapshot();
        if (!store) return;
        // Again each time: the store drops its listeners when it is turned off or the character changes
        store.offUpdate?.(this.redraw);
        store.onUpdate?.(this.redraw);
    }

    _draw() {
        const line = bestLoadoutLine(this.modal, this.trialsRecord);
        if (!line) {
            this._removeNode();
            return;
        }
        if (!this.node) {
            this.node = document.createElement('div');
            this.node.className = LINE_CLASS;
            this.node.style.cssText =
                'width:100%; box-sizing:border-box; margin:4px 0; font-size:12px; line-height:1.3; color:#9aa0c8; ' +
                'overflow-wrap:anywhere;';
        }
        if (this.node.textContent !== line.text) this.node.textContent = line.text;
        if (this.node.title !== line.title) this.node.title = line.title;
        this._place(line.picker);
    }

    /** Under the picker; without one, above the window's buttons. Moved only when it stands somewhere wrong */
    _place(picker) {
        const anchor = picker || this.modal.querySelector('[class*="GuildPanel_buttonsContainer"]');
        const after = Boolean(picker);
        if (!anchor) {
            if (this.node.parentElement !== this.modal) this.modal.appendChild(this.node);
            return;
        }
        const side = after ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING;
        if (this.node.parentElement === anchor.parentElement && anchor.compareDocumentPosition(this.node) & side)
            return;
        if (after) anchor.after(this.node);
        else anchor.before(this.node);
    }

    _removeNode() {
        this.node?.remove();
        this.node = null;
    }

    /** Take the line down and let the window go */
    remove() {
        this._removeNode();
        this._cancel();
        this._unwatch();
        this.modal = null;
        this.offMeta?.();
        this.offMeta = null;
        loadoutSnapshot()?.offUpdate?.(this.redraw);
    }

    /** Stop following and take the line down */
    cleanup() {
        for (const off of this.unregister.splice(0)) off();
        this.remove();
        this.observer = null;
        this.trialsRecord = null;
    }
}

const guildTrialBestLoadout = new GuildTrialBestLoadout();

export default guildTrialBestLoadout;
