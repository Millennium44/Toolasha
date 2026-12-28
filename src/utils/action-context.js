/**
 * Action context resolver
 *
 * Returns the equipment and active drinks to use when predicting an action's
 * outcome (XP, time, profit, materials). When the loadoutSnapshot feature is
 * enabled and a saved loadout matches the action type, that snapshot is used
 * — so predictions reflect the gear the user would auto-equip rather than
 * whatever happens to be on their character right now. A slot the loadout leaves
 * blank keeps the worn piece, as the game does.
 *
 * Resolution priority (handled inside loadoutSnapshot._findSnapshot):
 *   1. Skill-specific default loadout
 *   2. All-skills default loadout
 *   3. Fall back to currently-equipped gear / current drinks (a non-default loadout is never picked;
 *      combat skips the All Skills one)
 *
 * One exception: while an action of the asked-for type is RUNNING, the answer is the gear, talismans and
 * drinks worn now, whatever loadout the action was started with (its `characterLoadoutID`): the game
 * equipped that loadout on start, then applies worn gear at once (measured), so a mid-run gear change
 * counts. Other skills keep the pick below, what pressing Start would equip.
 *
 * Equipment and drinks are resolved independently — it's valid to inherit the
 * snapshot's equipment while no snapshot drinks exist, in which case the
 * current drinks are used (and vice-versa).
 */

import dataManager from '../core/data-manager.js';
import bundledLoadoutSnapshot from '../features/combat/loadout-snapshot.js';
import { loadoutSnapshot } from './bundle-bridge.js';
import { resolveLoadoutTalismans, talismanIdsAfterLoadout } from './talisman-bonuses.js';
import { runningAction } from './combat-actions.js';

/**
 * The loadout store that actually has the loadouts in it.
 *
 * In the multi-bundle build every bundle that imports this file gets its own
 * copy of the snapshot singleton, and only the Combat one has `initialize`
 * called on it — the others never read storage, so they answer "no loadout" to
 * everything and every caller quietly falls back to whatever is worn right now.
 * The global is the initialized one. The bundled copy is the dev build, where
 * there is only ever one.
 *
 * @returns {Object} The snapshot store
 */
function loadouts() {
    return loadoutSnapshot() || bundledLoadoutSnapshot;
}

/**
 * The loadout id the running action carries, when that action is of this type.
 *
 * Through `runningAction`, never `actions[0]`, which may be queued behind it.
 *
 * @param {string} actionTypeHrid - e.g. "/action_types/enhancing"
 * @returns {number|null} The id (0 for "No Loadout"), or null when no action of this type runs or it carries no id
 */
function runningLoadoutIdFor(actionTypeHrid) {
    const running = runningAction(dataManager.getCurrentActions?.() || []);
    if (!running?.actionHrid) return null;
    if (dataManager.getActionDetails?.(running.actionHrid)?.type !== actionTypeHrid) return null;
    const id = running.characterLoadoutID;
    return typeof id === 'number' && Number.isFinite(id) ? id : null;
}

/**
 * Which gear the three public readers below describe, picked once so context, talismans and label agree.
 *
 * - `{kind: 'worn'}`: the running action of this type was started with No Loadout (or a saved loadout that names
 *   no gear), so it runs on what is worn and slotted now. `unloaded` when its id is one this build has no loadout
 *   for (deleted, loadouts off, not loaded): the game put it on at the start, so the worn kit is that loadout.
 * - null: no action of this type runs, or it carries no numeric id: the per-skill pick.
 *
 * @param {string} actionTypeHrid
 * @returns {{kind: 'worn', id: number, unloaded?: boolean, startedWith?: Object}|null}
 */
function runningPick(actionTypeHrid) {
    const id = runningLoadoutIdFor(actionTypeHrid);
    if (id === null) return null;
    if (id <= 0) return { kind: 'worn', id: 0 };
    const snapshot = loadouts().getSnapshotById?.(id) ?? null;
    // The game applies worn gear at once (measured), so a saved loadout the run started under is only a name here
    if (!snapshot) return { kind: 'worn', id, unloaded: true };
    if (!snapshot.equipment?.length) return { kind: 'worn', id };
    return { kind: 'worn', id, startedWith: snapshot };
}

/** The setup an action panel is being drawn for, see {@link withActionContext} */
let panelOverride = null;

/**
 * Run `fn` with `context` as what {@link resolveActionContext} answers for one action type. For a panel's
 * figures, so every calculator under them reads the loadout picked there. `fn` must be synchronous.
 *
 * @param {string} actionTypeHrid
 * @param {{equipment: Map, drinks: Array}} context
 * @param {Function} fn
 * @returns {*} What `fn` returns
 */
export function withActionContext(actionTypeHrid, context, fn) {
    const previous = panelOverride;
    panelOverride = { actionTypeHrid, context };
    try {
        return fn();
    } finally {
        panelOverride = previous;
    }
}

/** Answers kept for one {@link withSharedActionContexts} call, by action type; null outside one */
let sharedContexts = null;

/**
 * Run `fn` with each action type's context resolved once and handed to every ask. Building a loadout's equipment map
 * walks the whole inventory, and a costing pass asks thousands of times for answers that cannot change while it runs.
 * `fn` must be synchronous (nothing the answer is read from can then move) and must not mutate what it is given.
 * Nothing is kept past the call.
 *
 * @param {Function} fn
 * @returns {*} What `fn` returns
 */
export function withSharedActionContexts(fn) {
    if (sharedContexts) return fn();
    sharedContexts = new Map();
    try {
        return fn();
    } finally {
        sharedContexts = null;
    }
}

/**
 * The equipment and drinks to predict an action of this type with: the running action's own loadout while one of
 * this type runs (see the file header), else the per-skill pick.
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {{equipment: Map, drinks: Array}}
 */
export function resolveActionContext(actionTypeHrid) {
    if (panelOverride && panelOverride.actionTypeHrid === actionTypeHrid) return panelOverride.context;
    const kept = sharedContexts?.get(actionTypeHrid);
    if (kept) return kept;
    const context = runningPick(actionTypeHrid)
        ? resolveLoadoutContext(actionTypeHrid, 0)
        : skillDefaultContext(actionTypeHrid);
    sharedContexts?.set(actionTypeHrid, context);
    return context;
}

/**
 * The per-skill pick, ignoring any running action: what a fresh action of this type would start with.
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {{equipment: Map, drinks: Array}}
 */
function skillDefaultContext(actionTypeHrid) {
    const loadoutSnapshot = loadouts();
    const rawDrinks =
        loadoutSnapshot.getSnapshotDrinksForSkill(actionTypeHrid) ?? dataManager.getActionDrinkSlots(actionTypeHrid);

    return {
        equipment: loadoutSnapshot.getSnapshotForSkill(actionTypeHrid) ?? dataManager.getEquipment(),
        drinks: activeDrinksOf(rawDrinks),
    };
}

/**
 * The talisman records the gear {@link resolveActionContext} puts on carries: the slotted ones with the skill's
 * loadout put over them (`talismanIdsAfterLoadout`), else those slotted now. The context's
 * equipment Map holds their summed bonuses only; a reader that needs the lines themselves takes them here, in the
 * same tick as the context.
 *
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {Array<Object>} `{id, talismanTypeHrid, modifiers, slotIndex}` records; empty for none
 */
export function resolveActionTalismans(actionTypeHrid) {
    if (runningPick(actionTypeHrid)) return dataManager.getSlottedTalismans?.() || [];
    const snapshot = loadouts().findSnapshotForSkill?.(actionTypeHrid) ?? null;
    const slotted = dataManager.getSlottedTalismans?.() || [];
    if (!snapshot) return slotted;
    return resolveLoadoutTalismans(
        talismanIdsAfterLoadout(snapshot.talismanIdMap, slotted),
        dataManager.getCharacterTalismans?.() || []
    );
}

/**
 * Which teas {@link resolveActionContext} counts for this action type, in words. A loadout that names no teas leaves
 * the slotted ones in, and a tea with no stock and no time left counts for nothing, so neither is credited here.
 * @param {string} actionTypeHrid - e.g. "/action_types/crafting"
 * @returns {string} "with your <loadout> teas", "with the teas you have on now" or "with no teas"
 */
function describeActionTeas(actionTypeHrid) {
    if (!resolveActionContext(actionTypeHrid).drinks.length) return 'with no teas';
    const own = !runningPick(actionTypeHrid) && loadouts().getSnapshotDrinksForSkill(actionTypeHrid);
    const name = own ? loadouts().getSnapshotInfoForSkill?.(actionTypeHrid)?.name : null;
    return name ? `with your ${name} teas` : 'with the teas you have on now';
}

/**
 * Which gear {@link resolveActionContext} puts on for this action type, in words: the loadout it wears, or the gear
 * worn now. Read in the same tick as the context so a label never names other gear than the numbers used.
 *
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @returns {{key: string, label: string, teas: string}} `teas` names the drinks alone, for a figure only they change
 */
export function describeActionContextSource(actionTypeHrid) {
    return { ...describeGearSource(actionTypeHrid), teas: describeActionTeas(actionTypeHrid) };
}

/**
 * The gear half of {@link describeActionContextSource}.
 * @param {string} actionTypeHrid
 * @returns {{key: string, label: string}}
 */
function describeGearSource(actionTypeHrid) {
    const pick = runningPick(actionTypeHrid);
    if (pick?.kind === 'worn' && pick.unloaded) {
        return {
            key: `running:${actionTypeHrid}:${pick.id}:unloaded`,
            label: "The gear you wear now (this run's loadout is not loaded)",
        };
    }
    if (pick?.startedWith) {
        return {
            key: `running:${actionTypeHrid}:${pick.id}:${pick.startedWith.name}`,
            label: `The gear you wear now (this run started with ${pick.startedWith.name})`,
        };
    }
    if (pick) {
        return { key: `running:${actionTypeHrid}:${pick.id}`, label: 'No loadout: the gear you wear now' };
    }
    const snapshot = loadouts().findSnapshotForSkill?.(actionTypeHrid) ?? null;
    if (!snapshot) return { key: `worn:${actionTypeHrid}`, label: 'The gear you wear now (no loadout for this skill)' };
    return {
        key: `skill:${actionTypeHrid}:${snapshot.name}`,
        label: `${snapshot.name}${snapshot.isDefault ? ' ★' : ''} (the loadout this skill equips)`,
    };
}

/**
 * Only the drinks that will actually buff the next action.
 * @param {Array|null} rawDrinks - Slotted drinks
 * @returns {Array} The ones in stock or still running
 */
function activeDrinksOf(rawDrinks) {
    // Only include drinks that will actually buff the next action. A slot with no stock left
    // brews nothing — but the buff from the last cup keeps running until it expires, and the
    // slot says so (`isActive` with time remaining). Dropping it the moment the stack hit zero
    // made every prediction jump the instant the last tea was consumed, minutes before the buff
    // it was still enjoying actually ended.
    // The bag is copied each time it is asked for, and pricing asks for a context once per crafted item: it
    // is read only for a drink that is not running
    let inventory = null;
    const inStock = (hrid) => {
        inventory ??= dataManager.getInventory() || [];
        return inventory.some((i) => i.itemHrid === hrid && (i.count || 0) > 0);
    };
    const stillRunning = (d) => d.isActive === true && (d.duration || 0) > 0;
    return (rawDrinks || []).filter((d) => d?.itemHrid && (stillRunning(d) || inStock(d.itemHrid)));
}

/**
 * The equipment and drinks a QUEUED action actually runs with. Every queued action carries the
 * characterLoadoutID it was queued under: a saved loadout's id, or 0 for "No Loadout" (the
 * gear worn right now). The per-skill default pick of 
esolveActionContext answers a different
 * question — what a fresh action would start with — and would cost a row at gear the game never
 * puts on for it.
 *
 * An id that is not a number (a row from before the field existed), or a saved id this build
 * has no snapshot for (loadout feature off, not yet loaded), falls back to
 * 
esolveActionContext. A saved loadout with no equipment (or no drinks) inherits the worn
 * gear (or current drinks) for that half, as the game does.
 *
 * @param {string} actionTypeHrid - e.g. "/action_types/cooking"
 * @param {number|null|undefined} characterLoadoutID - The queued action's loadout id
 * @param {{running?: boolean}} [options] - `running`: the action is the one running now, so it reads the gear and
 *   drinks worn and slotted now whatever its id, as {@link resolveRunningContext} does
 * @returns {{equipment: Map, drinks: Array}}
 */
export function resolveLoadoutContext(actionTypeHrid, characterLoadoutID, { running = false } = {}) {
    if (typeof characterLoadoutID !== 'number' || !Number.isFinite(characterLoadoutID)) {
        return skillDefaultContext(actionTypeHrid);
    }
    // The server runs the RUNNING action on the gear and drinks worn now, whatever loadout it was started
    // under (measured live: it kept the saved loadout's id after the player changed gear mid-run, and its
    // tick time, efficiency and XP matched the worn gear, not the loadout)
    if (characterLoadoutID <= 0 || running) {
        return {
            equipment: dataManager.getEquipment(),
            drinks: activeDrinksOf(dataManager.getActionDrinkSlots(actionTypeHrid)),
        };
    }
    const store = loadouts();
    const snapshot = store.getSnapshotById?.(characterLoadoutID) ?? null;
    // A saved id this build has no loadout for (deleted, loadouts off, not loaded) falls back to the per-skill pick
    if (!snapshot) return skillDefaultContext(actionTypeHrid);

    const worn = snapshot.equipment?.length
        ? (store.equipmentMapOf?.(snapshot) ??
          new Map(store.resolveEquipment(snapshot).map((e) => [e.itemLocationHrid, e])))
        : null;
    const filled = (snapshot.drinks || []).filter((d) => d.itemHrid);
    return {
        equipment: worn ?? dataManager.getEquipment(),
        drinks: activeDrinksOf(filled.length > 0 ? filled : dataManager.getActionDrinkSlots(actionTypeHrid)),
    };
}

/**
 * The drinks a panel's Loadout pick runs with, in stock or not: the saved loadout's, else the skill's slots.
 *
 * @param {string} actionTypeHrid
 * @param {number} characterLoadoutID - 0 for "No Loadout"
 * @returns {Array<Object>}
 */
export function loadoutDrinks(actionTypeHrid, characterLoadoutID) {
    const snapshot = characterLoadoutID > 0 ? loadouts().getSnapshotById?.(characterLoadoutID) : null;
    const filled = (snapshot?.drinks || []).filter((d) => d.itemHrid);
    return filled.length > 0 ? filled : dataManager.getActionDrinkSlots(actionTypeHrid);
}

/**
 * The gear and drinks the RUNNING action is using, by the loadout id it carries.
 *
 * The game applies a loadout when its action starts (gear swap, drink slots rewritten), so what
 * is worn and slotted now is what the action runs on. Unlike {@link resolveLoadoutContext} this
 * never answers with the per-skill default pick: an id that is 0 ("No Loadout"), or a saved id
 * this build has no snapshot for (deleted, feature off, not loaded), reads the live gear and
 * slots, which are what is really in force. Null for an action with no numeric id.
 *
 * @param {string} actionTypeHrid - e.g. "/action_types/foraging"
 * @param {number|null|undefined} characterLoadoutID - The running action's loadout id
 * @returns {{equipment: Map, drinks: Array}|null}
 */
export function resolveRunningContext(actionTypeHrid, characterLoadoutID) {
    if (typeof characterLoadoutID !== 'number' || !Number.isFinite(characterLoadoutID)) return null;
    return resolveLoadoutContext(actionTypeHrid, characterLoadoutID, { running: true });
}

export default {
    resolveActionContext,
    resolveActionTalismans,
    describeActionContextSource,
    resolveLoadoutContext,
    resolveRunningContext,
};
