/**
 * Worse gear than a saved loadout
 *
 * One line in a gathering or production action panel when a loadout saved for that skill would do at least 3% more
 * actions per hour than the gear the action would start in (the panel's Loadout pick), or, while an action of the
 * skill runs, than the gear worn now. One press sets the panel's own picker (before Start, nothing is sent) or wears
 * the loadout through the game's own handler (while running, one press is one game action).
 *
 * Both sides are scored by `calculateActionStats` with the same teas, houses and levels, so only gear and talismans
 * differ. A loadout that is faster but gives up rare find, essence find, gathering, experience, a talisman line or a
 * tea slot is not called better. Alchemy and Enhancing are left out: their speed depends on the item chosen.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { loadoutStore } from '../skilling-optimizer/skilling-setup.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { onDetailPanel, resolveDetailPanel, PANEL_SELECTOR } from '../../utils/action-panel-helper.js';
import {
    parseEssenceFindBonus,
    parseEquipmentSkillExperience,
    parseEquipmentSkillingExperience,
    parseGatheringQuantityBonus,
    parseRareFindBonus,
} from '../../utils/equipment-parser.js';
import { getDrinkConcentration } from '../../utils/tea-parser.js';
import { getDrinkSlotCount } from '../../utils/tea-optimizer.js';
import { talismanBonusesOf } from '../../utils/talisman-bonuses.js';
import { runningAction } from '../../utils/combat-actions.js';
import { calculateEfficiencyMultiplier } from '../../utils/efficiency.js';
import { fiberFor } from '../../utils/react-click.js';
import { getGameObject } from '../../utils/item-navigation.js';
import { addStyles, removeStyles } from '../../utils/dom.js';

const SETTING = 'loadoutGearWarning';
const LINE_CLASS = 'mwi-gear-warning';
const STYLE_ID = 'mwi-gear-warning-style';

/** How much more a loadout must do before it is worth a line */
export const MIN_GAIN = 0.03;
/** How long the game has to answer a press before the line says it did not */
export const ANSWER_TIMEOUT_MS = 5000;
const REDRAW_DEBOUNCE_MS = 150;

const SKILLS = ['milking', 'foraging', 'woodcutting', 'cheesesmithing', 'crafting', 'tailoring', 'cooking', 'brewing'];
const GATHERING = new Set(['milking', 'foraging', 'woodcutting']);
const ALL_SKILL_NAMES = [...SKILLS, 'alchemy', 'enhancing'];
const DATA_EVENTS = [
    'items_updated',
    'actions_updated',
    'talismans_updated',
    'consumables_updated',
    'buffs_updated',
    'skills_updated',
];

const STYLES = `
.${LINE_CLASS} { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px 10px;
    margin: 6px 0; grid-column: 1 / -1; max-width: 100%; color: var(--color-warning, #f0ad4e);
    font-size: 0.875rem; line-height: 1.3; text-align: center; }
.${LINE_CLASS} span { min-width: 0; overflow-wrap: anywhere; }
.${LINE_CLASS} button { min-height: 36px; padding: 0 14px; border-radius: 4px; border: 1px solid currentColor;
    background: transparent; color: inherit; cursor: pointer; touch-action: manipulation; }
.${LINE_CLASS} button:disabled { opacity: 0.5; cursor: default; }
`;

/**
 * The skill an action belongs to, when it is one this warns on.
 * @param {string} actionHrid
 * @returns {{skill: string, type: string, details: Object}|null}
 */
function warnedAction(actionHrid) {
    const details = actionHrid ? dataManager.getActionDetails(actionHrid) : null;
    const skill = details?.type?.replace('/action_types/', '');
    return SKILLS.includes(skill) ? { skill, type: details.type, details } : null;
}

/**
 * A loadout's gear as it can be worn today: pieces no longer owned are left out, and so is a "use exact level" piece
 * whose level is gone. Talisman bonuses are the loadout's own, from the talismans still owned.
 * @param {Object} store - The loadout store
 * @param {Object} snapshot
 * @returns {Map|null} Null when nothing of it can be worn
 */
function wearableGear(store, snapshot) {
    const rows = (dataManager.getInventory() || []).filter((row) => row?.itemHrid && row.count !== 0);
    const held = new Set(rows.map((row) => row.itemHrid));
    const exact = new Set(rows.map((row) => `${row.itemHrid}|${row.enhancementLevel || 0}`));
    const equipment = (snapshot.equipment || []).filter((item) =>
        snapshot.useExactEnhancement
            ? exact.has(`${item.itemHrid}|${item.enhancementLevel || 0}`)
            : held.has(item.itemHrid)
    );
    if (!equipment.length) return null;
    return store.equipmentMapOf({ ...snapshot, equipment });
}

/**
 * Actions finished per hour, efficiency repeats included.
 * @returns {number|null}
 */
function actionRate(actionHrid, details, equipment, drinks) {
    const stats = calculateActionStats(details, {
        skills: dataManager.getSkills() || [],
        equipment,
        itemDetailMap: dataManager.getInitClientData()?.itemDetailMap || {},
        actionHrid,
        includeCommunityBuff: true,
        actionContext: { drinks },
    });
    if (!stats || !(stats.actionTime > 0)) return null;
    return calculateEfficiencyMultiplier(stats.totalEfficiency || 0) / stats.actionTime;
}

/**
 * Everything the gear gives a skill besides speed and efficiency: higher is better for each.
 * @returns {Object<string, number>}
 */
function sideStats(actionHrid, skill, type, equipment, drinks) {
    const items = dataManager.getInitClientData()?.itemDetailMap || {};
    const stats = {
        rareFind: parseRareFindBonus(equipment, type, items),
        essenceFind: parseEssenceFindBonus(equipment, items, type),
        experience: parseEquipmentSkillingExperience(equipment, items),
        skillExperience: parseEquipmentSkillExperience(equipment, type, items),
    };
    if (GATHERING.has(skill)) stats.gathering = parseGatheringQuantityBonus(equipment, items);
    if (drinks.length) {
        stats.drinkConcentration = getDrinkConcentration(equipment, items);
        stats.drinkSlots = Math.min(getDrinkSlotCount(equipment, items), drinks.length);
    }
    if (dataManager.isTaskAction?.(actionHrid)) {
        let taskSpeed = 0;
        for (const item of equipment.values()) {
            taskSpeed += items[item.itemHrid]?.equipmentDetail?.noncombatStats?.taskSpeed || 0;
        }
        stats.taskSpeed = taskSpeed;
    }
    const talismans = talismanBonusesOf(equipment);
    for (const [key, value] of Object.entries(talismans.noncombat || {})) {
        const otherSkill = ALL_SKILL_NAMES.some((name) => name !== skill && key.startsWith(name));
        if (!otherSkill && !/(Speed|Efficiency)$/.test(key)) stats[`talisman:${key}`] = value;
    }
    for (const [key, value] of Object.entries(talismans.buffs || {})) stats[`buff:${key}`] = value;
    return stats;
}

/** Whether `candidate` gives up anything `current` has */
function givesUp(candidate, current) {
    return Object.entries(current).some(([key, value]) => (candidate[key] || 0) < value - 1e-9);
}

/**
 * The saved loadout for an action's skill that does clearly more than a gear set.
 *
 * @param {string} actionHrid
 * @param {Map} current - The gear compared against
 * @param {Set<string>|null} [offered] - Only these loadout ids (what a picker can take); null for all
 * @returns {{id: string, name: string, gain: number}|null} Null when none is clearly better, the store is not loaded,
 *   or the action is not one this warns on
 */
export function findBetterLoadout(actionHrid, current, offered = null) {
    const action = warnedAction(actionHrid);
    const store = loadoutStore();
    if (!action || !current || !config.getSetting('loadoutSnapshot') || !store.snapshotsReady) return null;
    const { skill, type, details } = action;
    const drinks = resolveActionContext(type).drinks;
    const base = actionRate(actionHrid, details, current, drinks);
    if (!base) return null;
    const baseStats = sideStats(actionHrid, skill, type, current, drinks);

    let best = null;
    for (const snapshot of store.getAllSnapshots()) {
        if (snapshot.actionTypeHrid !== type && snapshot.actionTypeHrid !== '') continue;
        if (offered && !offered.has(String(snapshot.id))) continue;
        const gear = wearableGear(store, snapshot);
        if (!gear) continue;
        const rate = actionRate(actionHrid, details, gear, drinks);
        const gain = rate ? rate / base - 1 : 0;
        if (gain < MIN_GAIN - 1e-9 || (best && gain <= best.gain)) continue;
        if (givesUp(sideStats(actionHrid, skill, type, gear, drinks), baseStats)) continue;
        best = { id: String(snapshot.id), name: snapshot.name, gain };
    }
    return best;
}

/** What is worn, as one string: tells an answered press from the inventory moving */
function wornSignature() {
    return [...(dataManager.getEquipment()?.entries() || [])]
        .map(([slot, item]) => `${slot}=${item.itemHrid}+${item.enhancementLevel || 0}`)
        .sort()
        .join();
}

/**
 * {@link findBetterLoadout}, remembered. The key names everything the answer is read from: the action, which gear is
 * compared, the buff version (worn gear, teas and their stock, talismans, loadouts), the skill level and task status.
 * What none of those move (houses, buffs, owned gear) empties the memo through its events.
 */
function rememberedBetter(memo, actionHrid, currentKey, current, offered = null) {
    const skill = `/skills/${warnedAction(actionHrid)?.skill}`;
    const key = [
        dataManager.getCurrentCharacterId(),
        actionHrid,
        currentKey,
        offered ? [...offered].join() : '',
        dataManager.getBuffStateVersion(),
        dataManager.getSkills()?.find((row) => row.skillHrid === skill)?.level,
        !!dataManager.isTaskAction?.(actionHrid),
        !!loadoutStore().snapshotsReady,
    ].join('|');
    if (memo.has(key)) return memo.get(key);
    const better = findBetterLoadout(actionHrid, current, offered);
    memo.set(key, better);
    return better;
}

/** The values of a picker's options, however the game nests them */
function optionValues(children, out = []) {
    if (Array.isArray(children)) children.forEach((child) => optionValues(child, out));
    else if (children && typeof children === 'object') out.push(children.props?.value);
    return out;
}

/**
 * The action panel's own Loadout picker: the one controlled component under the panel whose options are saved
 * loadout ids (and 0, "No Loadout"). Found by those values, so the game's language does not matter. This is the only
 * place that knows the picker's shape; null when it cannot be told apart.
 *
 * @param {Element} panel
 * @returns {{id: number, offered: Set<string>, element: Element|null, choose: function(number): void}|null}
 */
export function readPanelLoadoutChoice(panel) {
    const known = new Set(
        loadoutStore()
            .getAllSnapshots()
            .map((snapshot) => String(snapshot.id))
    );
    if (!known.size) return null;
    const stack = [fiberFor(panel)?.child];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
        const fiber = stack.pop();
        if (!fiber) continue;
        stack.push(fiber.sibling, fiber.child);
        const props = fiber.memoizedProps;
        if (typeof props?.onChange !== 'function') continue;
        if (props.value === '' || props.value === null || !Number.isFinite(Number(props.value))) continue;
        const values = optionValues(props.children).map(String);
        if (!values.some((value) => known.has(value))) continue;
        if (!values.every((value) => value === '0' || known.has(value))) continue;
        let host = fiber;
        while (host && !(host.stateNode instanceof Element)) host = host.child;
        return {
            id: Number(props.value),
            offered: new Set(values),
            element: host?.stateNode || null,
            choose: (id) => props.onChange({ target: { value: id } }, null),
        };
    }
    return null;
}

/**
 * What a panel's line should say now.
 * @param {Element} panel
 * @param {Map} [memo] - Answers already worked out
 * @returns {{mode: 'start'|'running', id: string, name: string, gain: number, picker: Object|null}|null}
 */
export function suggestionFor(panel, memo = new Map()) {
    const panelAction = warnedAction(resolveDetailPanel(panel).actionHrid);
    if (!panelAction) return null;

    const running = runningAction(dataManager.getCurrentActions?.() || []);
    const runningSkill = running ? warnedAction(running.actionHrid) : null;
    if (runningSkill?.type === panelAction.type) {
        const better = rememberedBetter(memo, running.actionHrid, 'worn', dataManager.getEquipment());
        if (better) return { ...better, mode: 'running', picker: null };
    }

    // Before Start the pick decides; with the picker unreadable nothing is guessed
    const picker = readPanelLoadoutChoice(panel);
    if (!picker) return null;
    let current = dataManager.getEquipment();
    let currentKey = 'worn';
    if (picker.id > 0) {
        const store = loadoutStore();
        const chosen = store.getAllSnapshots().find((snapshot) => String(snapshot.id) === String(picker.id));
        if (!chosen) return null;
        // A loadout with no gear starts in what is worn
        if (chosen.equipment?.length) {
            current = wearableGear(store, chosen) || current;
            currentKey = String(picker.id);
        }
    }
    const actionHrid = resolveDetailPanel(panel).actionHrid;
    const better = rememberedBetter(memo, actionHrid, currentKey, current, picker.offered);
    return better && { ...better, mode: 'start', picker };
}

class LoadoutGearWarning {
    constructor() {
        this.initialized = false;
        this.cleanups = [];
        this.timer = null;
        /** @type {{id: string, worn: string, send: number, timer: number}|null} A press not answered yet */
        this.pending = null;
        /** @type {string|null} The loadout whose press got no answer */
        this.unanswered = null;
        /** @type {Map<Element, MutationObserver>} */
        this.watched = new Map();
        this.memo = new Map();
    }

    initialize() {
        if (this.initialized || !config.getSetting(SETTING)) return;
        this.initialized = true;
        addStyles(STYLES, STYLE_ID);

        const redraw = () => this.scheduleRedraw();
        const changed = () => {
            this.memo.clear();
            redraw();
        };
        // Items move on every gathered action; only a wearable one can change what a loadout can put on
        const onItems = (data) => {
            const items = dataManager.getInitClientData()?.itemDetailMap || {};
            const rows = data?.endCharacterItems;
            if (!rows || rows.some((row) => items[row.itemHrid]?.equipmentDetail)) this.memo.clear();
            if (this.pending && wornSignature() !== this.pending.worn) this.clearPending();
            if (this.unanswered && wornSignature() !== this.unansweredWorn) this.unanswered = null;
            redraw();
        };
        // A loadout that only swaps talismans is answered by this one
        const onTalismans = () => {
            this.clearPending();
            this.unanswered = null;
            changed();
        };
        const handlers = { items_updated: onItems, talismans_updated: onTalismans, actions_updated: redraw };
        for (const event of DATA_EVENTS) {
            const handler = handlers[event] || changed;
            dataManager.on(event, handler);
            this.cleanups.push(() => dataManager.off(event, handler));
        }
        const onSwitch = () => this.disable();
        dataManager.on('character_switching', onSwitch);
        this.cleanups.push(() => dataManager.off('character_switching', onSwitch));

        const store = loadoutStore();
        store.onUpdate?.(changed);
        this.cleanups.push(() => store.offUpdate?.(changed));
        this.awaitStore(store, changed);

        this.cleanups.push(onDetailPanel(({ panel }) => this.render(panel)));
        this.cleanups.push(config.onSettingChange(SETTING, (value) => (value ? redraw() : this.disable())));
        redraw();
    }

    /** The first read of the saved loadouts announces nothing, so it is waited for */
    async awaitStore(store, changed) {
        await store.whenReady?.();
        if (this.initialized) changed();
    }

    scheduleRedraw() {
        if (!this.initialized || this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.redraw();
        }, REDRAW_DEBOUNCE_MS);
    }

    redraw() {
        if (!this.initialized) return;
        for (const [panel, observer] of this.watched) {
            if (panel.isConnected) continue;
            observer.disconnect();
            this.watched.delete(panel);
        }
        document.querySelectorAll(PANEL_SELECTOR).forEach((panel) => this.render(panel));
    }

    /** Redraw when the game changes the panel (a new Loadout pick), not when the line itself changes */
    watch(panel) {
        if (this.watched.has(panel) || typeof MutationObserver === 'undefined') return;
        const ours = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest(`.${LINE_CLASS}`);
        const observer = new MutationObserver((records) => {
            const theirs = records.some(
                (record) => !ours(record.target) && ![...record.addedNodes, ...record.removedNodes].every(ours)
            );
            // A removed line is detached, so `ours` still knows it
            if (theirs) this.scheduleRedraw();
        });
        observer.observe(panel, { childList: true, characterData: true, subtree: true });
        this.watched.set(panel, observer);
    }

    render(panel) {
        if (!this.initialized || !panel?.isConnected) return;
        let line = panel.querySelector(`.${LINE_CLASS}`);
        try {
            if (!warnedAction(resolveDetailPanel(panel).actionHrid)) {
                line?.remove();
                return;
            }
            this.watch(panel);
            const suggestion = config.getSetting(SETTING) ? suggestionFor(panel, this.memo) : null;
            if (!suggestion) {
                line?.remove();
                return;
            }
            const waiting = !!this.pending;
            const silent = this.unanswered === suggestion.id && suggestion.mode === 'running';
            const signature = [
                suggestion.mode,
                suggestion.id,
                suggestion.name,
                suggestion.gain,
                waiting,
                silent,
            ].join();
            if (!line) {
                line = document.createElement('div');
                line.className = LINE_CLASS;
                this.place(panel, line, suggestion.picker || readPanelLoadoutChoice(panel));
            } else if (line.dataset.signature === signature) {
                return;
            }
            line.dataset.signature = signature;
            const percent = Math.round(suggestion.gain * 100);
            const than = suggestion.mode === 'running' ? 'what you are wearing' : 'what this would start in';
            const text = document.createElement('span');
            text.textContent = silent
                ? `The game did not answer. Load "${suggestion.name}" from your Loadouts.`
                : `⚠ Your "${suggestion.name}" loadout does ${percent}% more actions per hour than ${than}`;
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = waiting ? 'Waiting…' : 'Use it';
            button.disabled = waiting;
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.press(panel, suggestion.id);
            });
            line.replaceChildren(text, button);
        } catch (error) {
            console.error('[LoadoutGearWarning] Could not draw the line:', error);
            line?.remove();
        }
    }

    /** Under the Loadout picker, else above the panel's buttons */
    place(panel, line, picker) {
        let row = picker?.element;
        if (row && panel.contains(row) && row !== panel) {
            while (row.parentElement !== panel && row.parentElement.children.length === 1) row = row.parentElement;
            row.after(line);
            return;
        }
        const buttons = panel.querySelector('[class*="SkillActionDetail_buttonsContainer"]');
        if (buttons) buttons.before(line);
        else panel.appendChild(line);
    }

    /** One player press: everything is read again, and nothing is done when the answer has moved */
    press(panel, loadoutId) {
        if (!this.initialized || this.pending || !panel.isConnected) return;
        const suggestion = suggestionFor(panel);
        if (suggestion?.id !== loadoutId) {
            this.redraw();
            return;
        }
        if (suggestion.mode === 'start') {
            suggestion.picker.choose(Number(loadoutId));
            this.scheduleRedraw();
            return;
        }
        const characterId = dataManager.getCurrentCharacterId();
        this.unanswered = null;
        this.pending = { id: loadoutId, worn: wornSignature(), send: null, timer: null };
        // Sent on the next task, after this click has been handled
        this.pending.send = setTimeout(() => {
            if (dataManager.getCurrentCharacterId() !== characterId) return;
            const game = getGameObject();
            if (typeof game?.handleLoadLoadout !== 'function') {
                this.fail(loadoutId);
                return;
            }
            try {
                game.handleLoadLoadout(Number(loadoutId));
            } catch (error) {
                console.error('[LoadoutGearWarning] The game could not load the loadout:', error);
                this.fail(loadoutId);
            }
        }, 0);
        this.pending.timer = setTimeout(() => this.fail(loadoutId), ANSWER_TIMEOUT_MS);
        this.redraw();
    }

    fail(loadoutId) {
        this.clearPending();
        this.unansweredWorn = wornSignature();
        this.unanswered = loadoutId;
        this.redraw();
    }

    clearPending() {
        if (!this.pending) return;
        clearTimeout(this.pending.send);
        clearTimeout(this.pending.timer);
        this.pending = null;
    }

    disable() {
        this.initialized = false;
        clearTimeout(this.timer);
        this.timer = null;
        this.clearPending();
        this.unanswered = null;
        this.cleanups.forEach((cleanup) => cleanup?.());
        this.cleanups = [];
        this.watched.forEach((observer) => observer.disconnect());
        this.watched.clear();
        this.memo.clear();
        document.querySelectorAll(`.${LINE_CLASS}`).forEach((node) => node.remove());
        removeStyles(STYLE_ID);
    }

    cleanup() {
        this.disable();
    }
}

const loadoutGearWarning = new LoadoutGearWarning();

export default loadoutGearWarning;
