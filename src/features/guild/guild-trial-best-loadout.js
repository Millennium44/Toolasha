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

const SETTING = 'guildTrialBestLoadout';
const LINE_CLASS = 'mwi-trial-best-loadout';
const MODAL_SELECTOR = '[class*="GuildPanel_signupModal"]';

/** Seconds each tier 1-21 took in a foraging trial measured on the test server, 2026-12-27 */
export const TRIAL_TIER_SECONDS = Object.freeze([
    12, 13, 12, 15, 21, 16, 18, 17, 20, 22, 28, 25, 27, 29, 39, 34, 43, 48, 57, 70, 89,
]);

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
    'Gear only, teas do not count.\n' +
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
 *   game data or loadout is not loaded
 */
export function trialLoadoutStats(loadoutId, skillId) {
    const character = dataManager.characterData;
    const reader = labyrinthClearRate();
    const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === `/skills/${skillId}`)?.level;
    if (!character || !reader || !(level > 0) || !dataManager.getInitClientData?.()?.itemDetailMap) return null;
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
 * @returns {number} Expected work over the measured tiers
 */
export function expectedTrialWork(stats) {
    const rates = memberTierRates(stats);
    return TRIAL_TIER_SECONDS.reduce((sum, seconds, index) => sum + seconds * rates[index + 1], 0);
}

/** The first trial hrid stated by the window or the components just above it */
function trialFromFiber(fiber) {
    for (let hops = 0; fiber && hops < 8; hops++, fiber = fiber.return) {
        for (const source of [fiber.memoizedProps, fiber.stateNode?.state]) {
            if (!source || typeof source !== 'object') continue;
            for (const [key, value] of Object.entries(source)) {
                // A sign-up held by a parent names whichever trial was signed up for, not this window's
                if (!/trial/i.test(key) || /signedup/i.test(key)) continue;
                const hrid = typeof value === 'string' ? value : (value?.trialHrid ?? value?.hrid);
                if (typeof hrid === 'string' && TRIAL_HRID.test(hrid)) return hrid;
            }
        }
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
 * What the sign-up window says: its trial and its loadout picker. The only place that knows the window's shape.
 *
 * @param {Element} modal - The window
 * @param {Set<string>} known - This character's loadout ids
 * @returns {{trialHrid: string|null, picked: string|null, picker: Element|null}} `picked` is '0' or '' for none
 *   picked, and null when no picker was found
 */
export function readSignupWindow(modal, known) {
    const fiber = fiberFor(modal);
    const picker = findPicker(fiber, known);
    const element = picker?.element && modal.contains(picker.element) ? picker.element : null;
    return {
        trialHrid: trialFromFiber(fiber) || trialFromIcons(modal, element),
        picked: picker ? picker.value : null,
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
 * @returns {{text: string, title: string, picker: Element|null}|null}
 */
export function bestLoadoutLine(modal) {
    const store = loadoutSnapshot();
    const loadouts = dataManager.characterData?.characterLoadoutMap;
    if (dataManager.isCharacterSwitching || !store?.snapshotsReady || !loadouts) return null;

    // Both the server's list and the store: a store not yet moved to this character offers nothing of the last one
    const known = new Set(Object.keys(loadouts));
    const view = readSignupWindow(modal, known);
    const [, kind, skillId] = TRIAL_HRID.exec(view.trialHrid || '') || [];
    if (kind !== 'skilling') return null;

    const score = (id) => {
        const snapshot = known.has(id) ? store.snapshots[id] : null;
        const stats = snapshot && trialLoadoutStats(id, skillId);
        return stats ? { id, name: snapshot.name, work: expectedTrialWork(stats) } : null;
    };
    const ranked = [...known]
        .filter((id) => {
            const type = store.snapshots[id]?.actionTypeHrid;
            return type === '' || type === `/action_types/${skillId}`;
        })
        .sort((a, b) => (store.snapshots[a].ordinal || 0) - (store.snapshots[b].ordinal || 0))
        .map(score)
        .filter(Boolean)
        .sort((a, b) => b.work - a.work);
    const best = ranked[0];
    if (!(best?.work > 0)) return null;

    const picked = score(view.picked ?? signedUpLoadout(view.trialHrid) ?? '');
    const gain = picked?.work > 0 ? best.work / picked.work - 1 : null;
    let text = `Best saved loadout for this trial: ${best.name}`;
    if (gain !== null && gain < EQUAL_SHARE) text = `Best saved loadout for this trial: ${picked.name} (picked)`;
    else if (gain !== null)
        text = `${best.name} does ${Math.max(1, Math.round(gain * 100))}% more work than ${picked.name}`;

    const rows = ranked.map((row, index) => {
        const short = 1 - row.work / best.work;
        const share = index === 0 ? 'best' : short < EQUAL_SHARE ? 'same' : `-${(short * 100).toFixed(1)}%`;
        return `${index + 1}. ${row.name}: ${share}${row.id === picked?.id ? ' (picked)' : ''}`;
    });
    return { text, title: `${rows.join('\n')}\n\n${HELP_TEXT}`, picker: view.picker };
}

class GuildTrialBestLoadout {
    constructor() {
        this.unregister = [];
        this.modal = null;
        this.node = null;
        this.observer = null;
        this.waiting = null;
        this.redraw = () => this.refresh();
    }

    /** Follow the sign-up window and everything that can change its line */
    initialize() {
        if (this.unregister.length) return;
        this.unregister.push(
            domObserver.onClass('GuildTrialBestLoadout', 'GuildPanel_signupModal', (modal) => this._attach(modal))
        );
        for (const event of [
            'items_updated',
            'talismans_updated',
            'skills_updated',
            'buffs_updated',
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
        this.modal = modal;
        this.observer ||= new MutationObserver(this.redraw);
        this.observer.disconnect();
        this.observer.observe(modal, {
            childList: true,
            subtree: true,
            characterData: true,
            attributeFilter: ['value'],
        });
        this.refresh();
    }

    /** Bring the line in line with the window. Writes nothing that already stands */
    refresh() {
        if (!this.unregister.length || !this.modal) return;
        if (!this.modal.isConnected) {
            this.remove();
            return;
        }
        try {
            if (!config.getSetting(SETTING, true) || !isTrialMaxxingInstalled()) {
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

    /** Subscribe to the loadouts and sign-ups, and have them loaded */
    _follow() {
        const tracker = guildXpTracker();
        if (tracker?.onMetaChanged && !this.offMeta) this.offMeta = tracker.onMetaChanged(this.redraw);
        const store = loadoutSnapshot();
        if (!store) return;
        // Again each time: the store drops its listeners when it is turned off or the character changes
        store.offUpdate?.(this.redraw);
        store.onUpdate?.(this.redraw);
        if (!store.snapshotsReady) void this._load(store);
    }

    /** The store is started by the profit setting alone, so ask for it here, once */
    async _load(store) {
        const character = dataManager.getCurrentCharacterId?.();
        if (this.waiting === character) return;
        this.waiting = character;
        try {
            await store.initialize?.();
            await store.whenReady?.();
        } catch (error) {
            console.error('[GuildTrials] Loading the saved loadouts failed:', error);
        }
        this.waiting = null;
        if (dataManager.getCurrentCharacterId?.() === character && store.snapshotsReady) this.refresh();
    }

    _draw() {
        const line = bestLoadoutLine(this.modal);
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
        this.observer?.disconnect();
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
        this.waiting = null;
    }
}

const guildTrialBestLoadout = new GuildTrialBestLoadout();

export default guildTrialBestLoadout;
