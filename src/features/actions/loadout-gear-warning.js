/**
 * Worse gear than a saved loadout
 *
 * One line in a gathering or production action panel when a loadout saved for that skill would do at least 3% more
 * actions per hour than the gear the action would start in (the panel's Loadout pick), or, while an action of the
 * skill runs, than the gear worn now. One press sets the panel's own picker (before Start, nothing is sent) or wears
 * the loadout through the game's own handler (while running, one press is one game action).
 *
 * Each side is scored by `calculateActionStats` as the game would run it: loading a loadout replaces only the slots it
 * names (a blank slot keeps the worn piece, measured live), and brings its own teas, or keeps the slotted ones when it
 * names none. A task badge counts for the side that wears it. A loadout that is faster but gives up rare find, essence
 * find, gathering, experience, a talisman line, task speed or a tea's effect is not called better, nor is one naming a
 * piece that is not owned. Alchemy and Enhancing are left out: their speed depends on the item chosen.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { loadoutStore } from '../skilling-optimizer/skilling-setup.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveLoadoutContext } from '../../utils/action-context.js';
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
import {
    attachTalismanBonuses,
    computeLoadoutTalismanBonuses,
    talismanBonusesOf,
} from '../../utils/talisman-bonuses.js';
import { MIN_ACTION_TIME_SECONDS } from '../../utils/profit-constants.js';
import { bagPieceNamed, wearsAsGood } from '../../utils/gear-mismatch.js';
import { runningAction } from '../../utils/combat-actions.js';
import { calculateEfficiencyMultiplier } from '../../utils/efficiency.js';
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
.${LINE_CLASS} button { flex: 0 0 auto; width: auto; height: 30px; min-width: 64px; margin: 0; padding: 0 10px;
    border-radius: 4px; border: 1px solid rgba(255, 255, 255, 0.25); background: transparent;
    color: var(--text-color-secondary, #b8b8c8); font-size: 0.8125rem; font-weight: 400; cursor: pointer;
    touch-action: manipulation; }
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
 * A loadout's named pieces at the levels it would wear them.
 * @returns {Array<Object>|null} Null when it names a piece that is not owned, or at its exact level no longer
 */
function namedPieces(store, snapshot) {
    const rows = (dataManager.getInventory() || []).filter((row) => row?.itemHrid && row.count !== 0);
    const held = new Set(rows.map((row) => row.itemHrid));
    const exact = new Set(rows.map((row) => `${row.itemHrid}|${row.enhancementLevel || 0}`));
    const all = (snapshot.equipment || []).every((item) =>
        snapshot.useExactEnhancement
            ? exact.has(`${item.itemHrid}|${item.enhancementLevel || 0}`)
            : held.has(item.itemHrid)
    );
    return all ? store.resolveEquipment(snapshot) : null;
}

/** The worn gear after a loadout's pieces go on: only the slots it names change */
function overlay(worn, pieces) {
    const items = dataManager.getInitClientData()?.itemDetailMap || {};
    const twoHanded = (item) => items[item?.itemHrid]?.equipmentDetail?.type === '/equipment_types/two_hand';
    const gear = new Map(worn || []);
    const named = new Set(pieces.map((piece) => piece.itemLocationHrid));
    // A two-handed piece takes both hands, and a one-hand or off-hand piece puts a two-handed one away
    const both = pieces.some(twoHanded);
    const hand = pieces.some((piece) =>
        ['/item_locations/main_hand', '/item_locations/off_hand'].includes(piece.itemLocationHrid)
    );
    for (const [slot, item] of gear) {
        if (named.has(slot)) continue;
        const inHands = /\/(main_hand|off_hand|two_hand)$/.test(slot);
        if ((both && inHands) || (hand && (slot.endsWith('/two_hand') || twoHanded(item)))) gear.delete(slot);
    }
    for (const piece of pieces) gear.set(piece.itemLocationHrid, piece);
    return gear;
}

/** The first `slots` teas: what the gear's pouch lets be drunk */
function drunk(gear, drinks) {
    return drinks.slice(0, getDrinkSlotCount(gear, dataManager.getInitClientData()?.itemDetailMap || {}));
}

/** The worn gear and the slotted teas: what runs now, and what "No Loadout" starts in */
function wornSide(type) {
    const gear = dataManager.getEquipment();
    return gear && { gear, drinks: drunk(gear, resolveLoadoutContext(type, 0).drinks) };
}

/**
 * The talismans slotted after a loadout is put on (measured live): a map with every slot blank unslots them all, a map
 * naming some slots keeps what is in the others, and a loadout with no map (saved before talismans, or a server without
 * them) says nothing, so the slotted ones stay. A talisman the map puts in one slot leaves the slot it was in.
 *
 * @param {Object<string, number>|undefined} named - The loadout's `talismanIdMap`; 0 is a blank slot
 * @returns {Object<string, number>} Slot to talisman id
 */
function talismansAfter(named) {
    const slotted = (dataManager.getSlottedTalismans?.() || []).map((row) => [String(row.slotIndex), row.id]);
    const slots = Object.entries(named || {});
    if (!slots.length) return Object.fromEntries(slotted);
    const chosen = slots.filter(([, id]) => id);
    if (!chosen.length) return {};
    const moved = new Set(chosen.map(([, id]) => String(id)));
    return Object.fromEntries([...slotted.filter(([, id]) => !moved.has(String(id))), ...chosen]);
}

/**
 * The gear, talismans and teas after a loadout is put on over what is worn.
 * @returns {{gear: Map, drinks: Array}|null} Null when it names a piece that is not owned
 */
function loadoutSide(type, snapshot) {
    const pieces = namedPieces(loadoutStore(), snapshot);
    if (!pieces) return null;
    const gear = overlay(dataManager.getEquipment(), pieces);
    const data = dataManager.getInitClientData();
    attachTalismanBonuses(
        gear,
        computeLoadoutTalismanBonuses({
            talismanIdMap: talismansAfter(snapshot.talismanIdMap),
            equipment: [...gear].map(([slot, item]) => ({ ...item, itemLocationHrid: slot })),
            ownedTalismans: dataManager.getCharacterTalismans?.() || [],
            itemDetailMap: data?.itemDetailMap,
            modifierDetailMap: data?.talismanModifierDetailMap,
            enhancementTable: data?.enhancementLevelTotalBonusMultiplierTable,
        })
    );
    // Its own teas, or the slotted ones when it names none
    return { gear, drinks: drunk(gear, resolveLoadoutContext(type, Number(snapshot.id)).drinks) };
}

/** The task speed of the badge a gear set wears, at that badge's level (a fraction) */
function badgeSpeed(gear) {
    const badge = gear.get('/item_locations/trinket');
    const detail = dataManager.getInitClientData()?.itemDetailMap?.[badge?.itemHrid];
    if (!detail) return 0;
    const { base, enhancement } = dataManager.getTaskSpeedParts(detail, badge.enhancementLevel || 0);
    return base ? base + enhancement : 0;
}

/**
 * Actions finished per hour, efficiency repeats included.
 * @returns {number|null}
 */
function actionRate(actionHrid, details, side) {
    // Without the action's hrid the calculator adds no task speed: it would add the worn badge's to both sides
    const stats = calculateActionStats(details, {
        skills: dataManager.getSkills() || [],
        equipment: side.gear,
        itemDetailMap: dataManager.getInitClientData()?.itemDetailMap || {},
        includeCommunityBuff: true,
        actionContext: { drinks: side.drinks },
    });
    if (!stats || !(stats.actionTime > 0)) return null;
    let time = stats.actionTime;
    if (dataManager.isTaskAction?.(actionHrid)) {
        time = Math.max(MIN_ACTION_TIME_SECONDS, time / (1 + badgeSpeed(side.gear)));
    }
    return calculateEfficiencyMultiplier(stats.totalEfficiency || 0) / time;
}

/**
 * Everything a side gives a skill that must not be lost: higher is better for each.
 * @returns {Object<string, number>}
 */
function sideStats(actionHrid, skill, type, { gear, drinks }) {
    const items = dataManager.getInitClientData()?.itemDetailMap || {};
    const stats = {
        rareFind: parseRareFindBonus(gear, type, items),
        essenceFind: parseEssenceFindBonus(gear, items, type),
        experience: parseEquipmentSkillingExperience(gear, items),
        skillExperience: parseEquipmentSkillExperience(gear, type, items),
    };
    if (GATHERING.has(skill)) stats.gathering = parseGatheringQuantityBonus(gear, items);
    if (dataManager.isTaskAction?.(actionHrid)) stats.taskSpeed = badgeSpeed(gear);
    const concentration = getDrinkConcentration(gear, items);
    for (const drink of drinks) {
        for (const buff of items[drink.itemHrid]?.consumableDetail?.buffs || []) {
            // Artisan's Action Level is the price of the tea, not an effect to keep
            if (buff.typeHrid === '/buff_types/action_level') continue;
            const value = ((buff.flatBoost || 0) + (buff.ratioBoost || 0)) * (1 + concentration);
            stats[`tea:${buff.typeHrid}`] = (stats[`tea:${buff.typeHrid}`] || 0) + value;
        }
    }
    const talismans = talismanBonusesOf(gear);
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
 * The saved loadout for an action's skill that does clearly more than one side.
 *
 * @param {string} actionHrid
 * @param {Object} [options]
 * @param {{gear: Map, drinks: Array}|null} [options.current] - The side compared against; the worn one by default
 * @param {Set<string>|null} [options.offered] - Only these loadout ids (what a picker can take); null for all
 * @param {Object|null} [options.bagPiece] - The bag piece the header pill names: a loadout must wear one as good
 * @returns {{id: string, name: string, gain: number}|null} Null when none is clearly better, the store is not loaded,
 *   or the action is not one this warns on
 */
export function findBetterLoadout(actionHrid, { current, offered = null, bagPiece = null } = {}) {
    const action = warnedAction(actionHrid);
    const store = loadoutStore();
    if (!action || !config.getSetting('loadoutSnapshot') || !store.snapshotsReady) return null;
    const { skill, type, details } = action;
    const against = current || wornSide(type);
    const base = against && actionRate(actionHrid, details, against);
    if (!base) return null;
    const baseStats = sideStats(actionHrid, skill, type, against);

    let best = null;
    for (const snapshot of store.getAllSnapshots()) {
        if (snapshot.actionTypeHrid !== type && snapshot.actionTypeHrid !== '') continue;
        if (offered && !offered.has(String(snapshot.id))) continue;
        if (!snapshot.equipment?.length) continue;
        const side = loadoutSide(type, snapshot);
        if (!side || (bagPiece && !wearsAsGood(bagPiece, side.gear))) continue;
        const rate = actionRate(actionHrid, details, side);
        const gain = rate ? rate / base - 1 : 0;
        if (gain < MIN_GAIN - 1e-9 || (best && gain <= best.gain)) continue;
        if (givesUp(sideStats(actionHrid, skill, type, side), baseStats)) continue;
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

/** The values of a picker's options, however the game nests them */
function optionValues(children, out = []) {
    if (Array.isArray(children)) children.forEach((child) => optionValues(child, out));
    else if (children && typeof children === 'object') out.push(children.props?.value);
    return out;
}

/** The option values of a fiber that is the Loadout picker, else null */
function pickerValues(fiber, known) {
    const props = fiber.memoizedProps;
    if (typeof props?.onChange !== 'function') return null;
    if (props.value === '' || props.value === null || !Number.isFinite(Number(props.value))) return null;
    const values = optionValues(props.children).map(String);
    if (!values.some((value) => known.has(value))) return null;
    return values.every((value) => value === '0' || known.has(value)) ? values : null;
}

function rootFiber() {
    const container = document.getElementById('root')?._reactRootContainer;
    return container?.current || container?._internalRoot?.current || null;
}

/** The first DOM element a fiber renders */
function hostOf(fiber) {
    let host = fiber;
    while (host && !(host.stateNode instanceof Element)) host = host.child;
    return host?.stateNode || null;
}

/** The fiber a remembered path leads to in the tree on screen now (a kept fiber may be a stale alternate) */
function follow(path) {
    let fiber = rootFiber();
    for (const index of path) {
        fiber = fiber?.child;
        for (let i = 0; i < index; i++) fiber = fiber?.sibling;
    }
    return fiber || null;
}

/** Walk the whole tree for the picker under a panel: the fiber, its option values and the path to it */
function search(panel, known) {
    const stack = [{ fiber: rootFiber(), trail: null, inside: false }];
    let guard = 0;
    while (stack.length && guard++ < 500000) {
        const { fiber, trail, inside } = stack.pop();
        if (!fiber) continue;
        const values = inside ? pickerValues(fiber, known) : null;
        if (values) {
            const path = [];
            for (let step = trail; step; step = step.up) path.unshift(step.index);
            return { fiber, values, path };
        }
        if (fiber.sibling && trail) {
            stack.push({ fiber: fiber.sibling, trail: { index: trail.index + 1, up: trail.up }, inside });
        }
        stack.push({ fiber: fiber.child, trail: { index: 0, up: trail }, inside: inside || fiber.stateNode === panel });
    }
    return null;
}

/**
 * The action panel's own Loadout picker: the one controlled component under the panel whose options are saved
 * loadout ids (and 0, "No Loadout"). Found by those values, so the game's language does not matter. This is the only
 * place that knows the picker's shape; null when it cannot be told apart.
 *
 * @param {Element} panel
 * @param {WeakMap<Element, Object>} [found] - Where earlier searches ended, so a redraw does not walk the whole tree.
 *   A panel with no picker is remembered too, until its entry is deleted
 * @returns {{id: number, offered: Set<string>, element: Element|null, choose: function(number): void}|null}
 */
export function readPanelLoadoutChoice(panel, found = new WeakMap()) {
    const known = new Set(
        loadoutStore()
            .getAllSnapshots()
            .map((snapshot) => String(snapshot.id))
    );
    if (!known.size) return null;
    const last = found.get(panel);
    if (last && !last.path) return null;

    let fiber = last ? follow(last.path) : null;
    let values = fiber ? pickerValues(fiber, known) : null;
    if (!values || hostOf(fiber) !== last.element || !panel.contains(last.element)) {
        const hit = search(panel, known);
        if (!hit) {
            found.set(panel, {});
            return null;
        }
        ({ fiber, values } = hit);
        found.set(panel, { path: hit.path, element: hostOf(fiber) });
    }
    const props = fiber.memoizedProps;
    return {
        id: Number(props.value),
        offered: new Set(values),
        element: hostOf(fiber),
        choose: (id) => props.onChange({ target: { value: id } }, null),
    };
}

/**
 * {@link findBetterLoadout}, remembered. The key names what the answer is read from: the action, which side is
 * compared, the pill's piece, the buff version (worn gear, slotted teas and their stock, talismans, loadouts), the
 * skill level and task status. What none of those move (house rooms and other buffs, owned gear, settings) empties
 * the memo through its events.
 */
function rememberedBetter(memo, actionHrid, { currentKey, current, offered = null, bagPiece = null }) {
    const skill = `/skills/${warnedAction(actionHrid)?.skill}`;
    const key = [
        dataManager.getCurrentCharacterId(),
        actionHrid,
        currentKey,
        offered ? [...offered].join() : '',
        bagPiece ? `${bagPiece.better.itemHrid}+${bagPiece.better.enhancementLevel || 0}` : '',
        dataManager.getBuffStateVersion(),
        dataManager.getSkills()?.find((row) => row.skillHrid === skill)?.level,
        !!dataManager.isTaskAction?.(actionHrid),
        !!loadoutStore().snapshotsReady,
    ].join('|');
    if (memo.has(key)) return memo.get(key);
    const better = findBetterLoadout(actionHrid, { current, offered, bagPiece });
    memo.set(key, better);
    return better;
}

/**
 * What a panel's line should say now.
 * @param {Element} panel
 * @param {Map} [memo] - Answers already worked out
 * @param {WeakMap} [found] - See {@link readPanelLoadoutChoice}
 * @returns {{mode: 'start'|'running', id: string, name: string, gain: number, picker: Object|null}|null}
 */
export function suggestionFor(panel, memo = new Map(), found = new WeakMap()) {
    const { actionHrid } = resolveDetailPanel(panel);
    const panelAction = warnedAction(actionHrid);
    if (!panelAction) return null;

    const running = runningAction(dataManager.getCurrentActions?.() || []);
    const sameSkill = warnedAction(running?.actionHrid)?.type === panelAction.type;
    // Never argue with the header pill: while it names a bag piece, a loadout must wear one as good
    const bagPiece =
        sameSkill && config.getSetting('equipmentMismatchWarning') ? bagPieceNamed(running.actionHrid) : null;

    // The running line speaks only on the running action's own panel
    if (running?.actionHrid === actionHrid) {
        const better = rememberedBetter(memo, actionHrid, { currentKey: 'worn', bagPiece });
        if (better) return { ...better, mode: 'running', picker: null };
    }

    // Before Start the pick decides; with the picker unreadable nothing is guessed
    const picker = readPanelLoadoutChoice(panel, found);
    if (!picker) return null;
    let current;
    let currentKey = 'worn';
    if (picker.id > 0) {
        const store = loadoutStore();
        const chosen = store.getAllSnapshots().find((snapshot) => String(snapshot.id) === String(picker.id));
        current = chosen && loadoutSide(panelAction.type, chosen);
        if (!current) return null;
        currentKey = String(picker.id);
    }
    const better = rememberedBetter(memo, actionHrid, {
        currentKey,
        current,
        offered: picker.offered,
        bagPiece,
    });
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
        this.pickers = new WeakMap();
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
        // Saved loadouts moved: a panel remembered as having no picker may have one now
        const loadoutsChanged = () => {
            this.pickers = new WeakMap();
            changed();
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
        store.onUpdate?.(loadoutsChanged);
        this.cleanups.push(() => store.offUpdate?.(loadoutsChanged));
        this.awaitStore(store, loadoutsChanged);

        this.cleanups.push(onDetailPanel(({ panel }) => this.render(panel)));
        this.cleanups.push(config.onSettingChange(SETTING, (value) => (value ? redraw() : this.disable())));
        // Saved loadouts off takes the line away; the pill's switch moves which loadouts may be named
        for (const key of ['loadoutSnapshot', 'equipmentMismatchWarning']) {
            this.cleanups.push(config.onSettingChange(key, changed));
        }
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
            if (!theirs) return;
            // A panel found without a picker may have just drawn one
            if (!this.pickers.get(panel)?.path) this.pickers.delete(panel);
            this.scheduleRedraw();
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
            const suggestion = config.getSetting(SETTING) ? suggestionFor(panel, this.memo, this.pickers) : null;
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
                this.place(panel, line, suggestion.picker || readPanelLoadoutChoice(panel, this.pickers));
            } else if (line.dataset.signature === signature) {
                return;
            }
            line.dataset.signature = signature;
            const percent = Math.round(suggestion.gain * 100);
            const than = suggestion.mode === 'running' ? 'what you have on' : 'what this would start in';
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
        const suggestion = suggestionFor(panel, new Map(), this.pickers);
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
        this.pickers = new WeakMap();
        document.querySelectorAll(`.${LINE_CLASS}`).forEach((node) => node.remove());
        removeStyles(STYLE_ID);
    }

    cleanup() {
        this.disable();
    }
}

const loadoutGearWarning = new LoadoutGearWarning();

export default loadoutGearWarning;
