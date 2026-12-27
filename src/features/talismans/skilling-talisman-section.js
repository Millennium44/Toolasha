/**
 * The Skilling Optimizer's "Talismans" section: which skilling talisman lines are worth most for one of the
 * Optimizer's actions, the set to aim for, value per orb, and Improve mine. Behind
 * `skillingOptimizer_talismans` (a sibling of the Optimizer's own `skillingOptimizer` switch).
 *
 * Exact figures, no sim: each line rides on the equipment Map of the gear the panel shows (the Optimizer's picked
 * loadout, with its Equipment rows as edited; with none picked, the loadout the game puts on for the action's skill),
 * through the action's own profit and experience math. The controls, table, set box, Improve mine
 * and Aim for this are shared with the Combat Sim (talisman-ranking-view.js).
 */

import dataManager from '../../core/data-manager.js';
import { escapeHtml } from '../../utils/html-escape.js';
import { beltLabel } from '../../utils/talisman-belt-aliases.js';
import {
    describeActionContextSource,
    resolveActionContext,
    resolveActionTalismans,
} from '../../utils/action-context.js';
import {
    RANKABLE_SKILLING_TYPES,
    SKILLING_RANKING_METRICS,
    SKILLING_TALISMAN_TYPE,
    runSkillingLineRanking,
} from '../../utils/talisman-line-sets.js';
import {
    BELT_LOCATION,
    attachTalismanBonuses,
    computeTalismanBonuses,
    getBeltSlotCount,
    getTalismanPower,
    talismanBonusesOf,
} from '../../utils/talisman-bonuses.js';
import { beltCandidates, runSkillingBeltAdvisor } from './talisman-belt-advisor.js';
import { triedBeltKey } from './try-belt.js';
import {
    SELECT_STYLE,
    TalismanRankingSectionBase,
    UNPRICED_INPUTS_NOTE,
    evaluateSkillingAction,
    solverOrbReference,
    talismanRankingAvailableFor,
} from './talisman-ranking-view.js';

/** What the Belt advisor says with no belt worn: it compares belts against the one worn, so a tried one is not used */
const NO_BELT_TO_COMPARE =
    'Check belts compares belts against the one worn. Use Try a belt above to see what one would add.';

const ACTION_TIP =
    'The action the lines are ranked for: the actions chosen in the Optimizer, with the gear the header names.';

const SECTION_HELP =
    'Ranks every skilling talisman line by what it adds to the chosen action, with the loadout ' +
    'picked in the Optimizer (its belt and talismans, its Equipment rows as shown; none picked: the loadout this ' +
    'skill equips, or while an action of this skill runs, the loadout it was started with), from the profit and experience math (exact, no sim), and builds the set your belt can hold. ' +
    'With no belt on that gear, pick one to try: the figures are then over wearing no belt. ' +
    'Practical sets (the default) cap the grades; Budget sets fit an expected orb cost per talisman.';

/**
 * Whether the section belongs on the page: the game data's skilling talisman lines have loaded.
 * @returns {boolean}
 */
export function skillingTalismansAvailable() {
    return talismanRankingAvailableFor(SKILLING_TALISMAN_TYPE);
}

/**
 * The actions the section can rank for the Optimizer's skill and selection.
 * @param {string} skillName - The Optimizer's skill ("Woodcutting")
 * @param {Set<string>|Array<string>|null} selected - The Optimizer's chosen actions (null: all, empty: none)
 * @returns {{type: string, actions: Array<Object>}}
 */
export function rankableActions(skillName, selected) {
    const type = `/action_types/${String(skillName || '').toLowerCase()}`;
    const map = dataManager.getInitClientData?.()?.actionDetailMap || {};
    let actions = Object.values(map)
        .filter((a) => a?.type === type)
        .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
    // The Optimizer keeps its choice as a Set (an array is read the same way); null is every action, and an empty
    // choice is none
    if (selected instanceof Set || Array.isArray(selected)) {
        const chosen = new Set(selected);
        actions = actions.filter((a) => chosen.has(a.hrid));
    }
    return { type, actions };
}

/** The Optimizer's Talismans section */
/**
 * What a gear context is, item by item: each slot's item and enhancement level, the drinks, and the worn talismans'
 * lines. The loadout's name (the gear key) does not change when a tool or a tea does, so a figure that must be for
 * exactly this gear is compared by this instead.
 * @param {{equipment: Map, drinks: Array}|null} context
 * @param {Array<Object>|null} talismans
 * @returns {string}
 */
export function gearFingerprint(context, talismans) {
    const equipment = [...(context?.equipment?.entries?.() || [])]
        .map(([location, item]) => [location, item?.itemHrid || null, item?.enhancementLevel || 0])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    const drinks = (context?.drinks || []).map((d) => d?.itemHrid || null);
    const worn = (talismans || [])
        .map((t) => [t.slotIndex, (t.modifiers || []).map((m) => [m.hrid, m.grade])])
        .sort((x, y) => x[0] - y[0]);
    return JSON.stringify({ equipment, drinks, worn });
}

export class SkillingTalismanSection extends TalismanRankingSectionBase {
    /**
     * @param {Object} host - `{getSkill(): string, getSelectedActions(): Set<string>|string[]|null,
     *   getGearContext?(): {key: string, label: string, detail?: string, note?: string, equipment: Map,
     *   drinks: Array}|null}`. `getGearContext` is the gear the Optimizer shows (a picked loadout, its rows as edited),
     *   a fresh Map each call; null (or absent) means the skill's own loadout / worn gear.
     */
    constructor(host) {
        super({
            typeHrid: SKILLING_TALISMAN_TYPE,
            metrics: SKILLING_RANKING_METRICS,
            title: 'Talismans',
            subtitle: 'which lines to aim for on this action, and the best set',
            help: SECTION_HELP,
            rootId: 'toolasha-skilling-talismans',
            exact: true,
        });
        this.host = host;
        this._actionHrid = null;
    }

    _extraControlsHtml() {
        return `<label style="color:#888; font-size:11px;" title="${escapeHtml(ACTION_TIP)}">Action</label>
            <select data-role="action" class="toolasha-select" style="${SELECT_STYLE} max-width:180px;" title="${escapeHtml(ACTION_TIP)}"></select>`;
    }

    _afterMount() {
        this._on(this._q('action'), 'change', (e) => {
            this._actionHrid = e.target.value || null;
            this._syncTryBelt();
            this._refreshStale();
        });
        // Worn gear moves mid-run without the gear key moving (the key names the run's loadout), so a ranking
        // taken on other gear is marked stale from the item updates the swap arrives in. The belt and core checks
        // are stamped with the same gear (their inputs carry the fingerprint and the worn lines), and a belt check
        // can be on screen with no ranking. A talisman's lines or slot change in talismans_updated, which need not
        // come with an item update
        this._itemsHandler = () => {
            if (this._result?.gearFingerprint || this._belt?.inputs || this._core?.inputs) this._refreshStale();
            // A belt put on or taken off (or bought) moves the picker, and the lines that say what a run will do
            const before = this._tryHtml;
            if (this._open) this._syncTryBelt();
            if (this._tryHtml !== before) this._updateEstimate();
        };
        dataManager.on?.('items_updated', this._itemsHandler);
        dataManager.on?.('talismans_updated', this._itemsHandler);
        this.refreshActions();
    }

    /**
     * The gear a run would rank on right now, and the words for it: the host's shown gear, else the loadout the game
     * equips for the skill. A loadout's blank slots are read as the worn gear, which the game leaves on.
     * @param {string} type - The action's type hrid
     * @returns {{own: Object|null, key: string, label: string}}
     */
    _gearSource(type) {
        const own = this.host.getGearContext?.() || null;
        if (own) return { own, key: own.key, label: own.label };
        const { key, label } = describeActionContextSource(type);
        return { own: null, key, label };
    }

    /**
     * The context a run values, with the source it names, taken in one call. Gear with no belt gets the tried one.
     * @param {string} type - The action's type hrid
     * @returns {{context: {equipment: Map, drinks: Array}, source: Object, talismans: Array<Object>|null,
     *   tried: Object|null, tryState: Object|null}} The talismans are the gear's own records (null when the host does not
     *   say), taken in the same call
     */
    _gearContextFor(type) {
        const real = this._wornGearContextFor(type);
        const state = this._tryBeltNow(this._subjectOf(real));
        const tried = state?.tried || null;
        if (!tried) return { ...real, tryState: state, tried: null };
        // The tried belt goes on a copy of the gear, with the bonuses the gear's own slotted talismans give on it
        const items = this._tryBeltItems();
        const gameData = dataManager.getInitClientData?.() || {};
        const belt = { itemLocationHrid: BELT_LOCATION, itemHrid: tried.hrid, enhancementLevel: tried.level };
        const equipment = new Map(real.context.equipment);
        equipment.set(BELT_LOCATION, belt);
        attachTalismanBonuses(
            equipment,
            computeTalismanBonuses({
                talismans: real.talismans || [],
                belt,
                itemDetailMap: items,
                modifierDetailMap: gameData.talismanModifierDetailMap,
                enhancementTable: gameData.enhancementLevelTotalBonusMultiplierTable,
            })
        );
        return { ...real, context: { ...real.context, equipment }, tryState: state, tried };
    }

    /**
     * Whose gear a tried belt goes on: this character's, for the loadout (or worn gear) the header names, so a pick is
     * not carried to another loadout. A tool or a tea changed in the rows keeps it.
     * @param {{context: Object, source: Object}} real - From {@link _wornGearContextFor}
     * @returns {{identity: string, isSelf: boolean}|null|undefined} null when that gear has a belt
     */
    _subjectOf({ context, source }) {
        const equipment = context?.equipment;
        if (!equipment?.get) return undefined;
        const belt = equipment.get(BELT_LOCATION);
        if (belt?.itemHrid && getBeltSlotCount(belt, this._tryBeltItems()) > 0) return null;
        return {
            identity: JSON.stringify([
                dataManager.getCurrentCharacterId(),
                source.own ? `own:${source.label}` : source.key,
            ]),
            isSelf: true,
        };
    }

    _tryBeltSubject() {
        const actionHrid = this._q('action')?.value || this._actionHrid;
        const type = dataManager.getInitClientData?.()?.actionDetailMap?.[actionHrid]?.type;
        // Only for an action the section can rank: the picker has nothing to say on the others
        if (!type || !RANKABLE_SKILLING_TYPES.includes(type)) return undefined;
        return this._subjectOf(this._wornGearContextFor(type));
    }

    /** {@link _gearContextFor} without a tried belt: the gear as it is */
    _wornGearContextFor(type) {
        const source = this._gearSource(type);
        const context = source.own
            ? { equipment: source.own.equipment, drinks: source.own.drinks }
            : resolveActionContext(type);
        const talismans = source.own
            ? Array.isArray(source.own.talismans)
                ? source.own.talismans
                : null
            : resolveActionTalismans(type);
        return { context, source, talismans };
    }

    detach() {
        if (this._itemsHandler) {
            dataManager.off?.('items_updated', this._itemsHandler);
            dataManager.off?.('talismans_updated', this._itemsHandler);
        }
        this._itemsHandler = null;
        super.detach();
    }

    /** The host's gear, picked loadout or its rows, changed: a shown ranking may be for other gear */
    gearChanged() {
        // The picker belongs to the gear shown: other gear drops the pick, and gear with a belt has no picker
        this._updateEstimate();
        this._refreshStale();
    }

    /** Fill the action list from the Optimizer's skill and selection (its skill or selection changed) */
    refreshActions() {
        const select = this._q('action');
        if (!select) return;
        const { actions } = rankableActions(this.host.getSkill(), this.host.getSelectedActions());
        if (!actions.some((a) => a.hrid === this._actionHrid))
            this._actionHrid = actions[actions.length - 1]?.hrid || null;
        select.innerHTML = actions
            .map(
                (a) =>
                    `<option value="${escapeHtml(a.hrid)}"${a.hrid === this._actionHrid ? ' selected' : ''}>${escapeHtml(a.name)}</option>`
            )
            .join('');
        this._updateEstimate();
        this._refreshStale();
    }

    _updateEstimate() {
        this._syncTryBelt();
        this._updateBeltEstimate();
        const estimate = this._q('estimate');
        if (!estimate || this._running) return;
        const { type, actions } = rankableActions(this.host.getSkill(), this.host.getSelectedActions());
        if (actions.length === 0) {
            estimate.textContent = 'No action selected: pick one in the Optimizer first.';
        } else if (!RANKABLE_SKILLING_TYPES.includes(type)) {
            estimate.textContent = 'Only gathering and production actions are ranked (not Alchemy or Enhancing).';
        } else {
            const state = this._tryBeltNow();
            estimate.textContent =
                state && !state.tried
                    ? 'The lines are measured on a belt: pick one to try.'
                    : this._readControls().setMode === 'budget'
                      ? 'No sims: exact figures, then orb-cost solves.'
                      : 'No sims: exact figures from the skilling math.';
        }
    }

    _refreshStale() {
        this._refreshBeltStale();
        const note = this._q('stale');
        if (!note) return;
        const was = this._result?.actionHrid;
        const otherAction = !this._running && was && this._actionHrid && was !== this._actionHrid;
        const otherBudget = !this._running && this._budgetStale();
        const result = this._result;
        const gearType = rankableActions(this.host.getSkill(), null).type;
        // The key names the gear's source (a loadout, or "the gear you wear now" for a run); the fingerprint is
        // the items in it, which move when a tool or a tea is swapped mid-run
        const otherGear =
            !this._running &&
            result?.gearKey &&
            (result.gearKey !== this._gearSource(gearType).key ||
                (result.gearFingerprint &&
                    gearType &&
                    result.gearFingerprint !==
                        (({ context, talismans }) => gearFingerprint(context, talismans))(
                            this._gearContextFor(gearType)
                        )));
        // Of the gear's changes, the tried belt is named as itself: another one picked, or a real one put on
        const triedNow = otherGear && result.triedBelt && gearType ? this._gearContextFor(gearType).tried : null;
        const otherTried = otherGear && result.triedBelt && triedBeltKey(triedNow) !== triedBeltKey(result.triedBelt);
        const stale = otherAction || otherGear || otherBudget;
        note.style.display = stale ? 'block' : 'none';
        note.textContent = otherAction
            ? 'These figures are for another action. Rank again.'
            : otherTried
              ? `These figures are for ${result.gearLabel} with a tried ${result.triedBelt.label}, not the belt it has now. Rank again.`
              : otherGear
                ? `These figures are for ${result.gearLabel}, not the gear the Optimizer shows now. Rank again.`
                : otherBudget
                  ? 'These figures are for another budget. Rank again.'
                  : '';
    }

    /** What a belt result was valued for, by the words the stale note uses */
    _beltInputs() {
        const actionHrid = this._q('action')?.value || this._actionHrid;
        const type = dataManager.getInitClientData?.()?.actionDetailMap?.[actionHrid]?.type;
        let gear = null;
        if (type) {
            const { context, source, talismans } = this._gearContextFor(type);
            const belt = context?.equipment?.get?.(BELT_LOCATION);
            gear = {
                source: source.key,
                belt: belt ? [belt.itemHrid, belt.enhancementLevel || 0] : null,
                talismans: talismanBonusesOf(context?.equipment),
                // The lines themselves: the core advisor values the next line of each
                worn: (talismans || []).map((t) => [t.slotIndex, (t.modifiers || []).map((m) => [m.hrid, m.grade])]),
                // Each slot's item and level and the drinks: the loadout's name and key do not change with them
                fingerprint: gearFingerprint(context, talismans),
            };
        }
        return { character: dataManager.getCurrentCharacterId(), action: actionHrid || null, gear };
    }

    _beltEstimateText() {
        const actionHrid = this._q('action')?.value || this._actionHrid;
        const gameData = dataManager.getInitClientData?.();
        const type = gameData?.actionDetailMap?.[actionHrid]?.type;
        if (!type) return 'No action selected: pick one in the Optimizer first.';
        if (!RANKABLE_SKILLING_TYPES.includes(type)) return 'Only gathering and production actions are valued.';
        const { context, source } = this._wornGearContextFor(type);
        const belt = context?.equipment?.get?.(BELT_LOCATION);
        if (!belt?.itemHrid) return `${source.label} has no Talisman Belt. ${NO_BELT_TO_COMPARE}`;
        const count = beltCandidates(
            { hrid: belt.itemHrid, enhancementLevel: belt.enhancementLevel || 0 },
            gameData.itemDetailMap,
            gameData.enhancementLevelTotalBonusMultiplierTable
        ).length;
        return count === 0
            ? 'No larger or stronger belt or higher level to check.'
            : `No sims: exact figures for ${count} candidate belts.`;
    }

    /**
     * What the core advisor values, for the gear a run would use now: the belt's power and slots and the worn
     * talisman records (slots the belt does not have are dropped).
     * @returns {Promise<{status: 'refused', message: string}|{talismans: Array<Object>, power: number, slots: number,
     *   rankingId: *}>}
     */
    async _coreContext() {
        const result = this._result;
        const actionHrid = result?.actionHrid || this._q('action')?.value || this._actionHrid;
        const gameData = dataManager.getInitClientData?.();
        const type = gameData?.actionDetailMap?.[actionHrid]?.type;
        if (!type) return { status: 'refused', message: 'No action selected: pick one in the Optimizer first.' };
        const { context, source, talismans } = this._gearContextFor(type);
        const belt = context?.equipment?.get?.(BELT_LOCATION);
        const slots = getBeltSlotCount(belt, gameData.itemDetailMap);
        if (!belt?.itemHrid || slots === 0) {
            return { status: 'refused', message: `${source.label} has no Talisman Belt. Put one on first.` };
        }
        if (!Array.isArray(talismans)) {
            return { status: 'refused', message: `The talismans of ${source.label} could not be read.` };
        }
        const picked = this._q('action')?.value || this._actionHrid;
        if (
            (result?.gearKey && result.gearKey !== source.key) ||
            (result?.gearFingerprint && result.gearFingerprint !== gearFingerprint(context, talismans)) ||
            (picked && result?.actionHrid && picked !== result.actionHrid)
        ) {
            return {
                status: 'refused',
                message: 'The ranking is out of date for this gear. Rank again, then check the cores.',
            };
        }
        return {
            talismans: talismans.filter(
                (t) =>
                    Number.isInteger(t?.slotIndex) &&
                    t.slotIndex >= 1 &&
                    t.slotIndex <= slots &&
                    Array.isArray(t.modifiers) &&
                    t.modifiers.length > 0
            ),
            power: getTalismanPower(belt, gameData.itemDetailMap, gameData.enhancementLevelTotalBonusMultiplierTable),
            slots,
            gearKey: source.key,
        };
    }

    async _runBelts(current, metricKey) {
        const actionHrid = this._q('action')?.value || this._actionHrid;
        if (!actionHrid) return { status: 'refused', message: 'No action selected: pick one in the Optimizer first.' };
        this._progress('Valuing every candidate belt…');
        // Gear and its name taken in one call, as in the ranking: the header names what the figures used
        let source = null;
        const result = await runSkillingBeltAdvisor(
            { actionHrid, metricKey },
            {
                getGameData: () => dataManager.getInitClientData(),
                resolveContext: (type) => {
                    const picked = this._wornGearContextFor(type);
                    source = picked.source;
                    return picked.context;
                },
                evaluate: evaluateSkillingAction,
                onProgress: ({ current: done, total, description }) => {
                    if (current()) this._progress(`${done} / ${total} · ${description}`);
                },
            },
            { abortSignal: () => this._aborted || !current() }
        );
        if (!current()) return null;
        if (source) {
            result.gearKey = source.key;
            result.gearLabel = source.label;
            if (result.status === 'refused' && result.reason === 'no_belt') {
                result.message = `${source.label} has no Talisman Belt. ${NO_BELT_TO_COMPARE}`;
            } else if (result.status === 'refused' && result.reason === 'no_talismans') {
                result.message = `No skilling talisman is slotted in ${source.label}, so a belt changes nothing here.`;
            } else if (result.actionName) {
                result.context = `${result.actionName} · ${source.label}`;
            }
        }
        return result;
    }

    async _runRanking(current, orbs) {
        const { metricKey, grade, setMode, capGrade, budget } = this._readControls(solverOrbReference(orbs));
        const actionHrid = this._q('action')?.value || this._actionHrid;
        if (!actionHrid) {
            this._renderMessage('No action selected: pick one in the Optimizer first.');
            return null;
        }
        this._progress('Valuing every skilling line…');
        // The gear and the words for it are taken in one call, at the run's start, so the header can only name the
        // gear the figures used
        let source = null;
        let fingerprint = null;
        let tried = null;
        let tryState = null;
        let talismans = null;
        const result = await runSkillingLineRanking(
            { actionHrid, grade, metricKey, setMode, capGrade, budget },
            {
                getGameData: () => dataManager.getInitClientData(),
                resolveContext: (type) => {
                    const picked = this._gearContextFor(type);
                    source = picked.source;
                    fingerprint = gearFingerprint(picked.context, picked.talismans);
                    tryState = picked.tryState;
                    talismans = picked.talismans;
                    tried = this._pinTriedBelt(tryState);
                    return picked.context;
                },
                evaluate: evaluateSkillingAction,
                orbs,
            },
            { abortSignal: () => this._aborted || !current() }
        );
        if (!current()) return null;
        if (source) {
            result.gearKey = source.key;
            result.gearFingerprint = fingerprint;
            result.gearLabel = source.label;
            result.gearDetail = source.own?.detail || '';
            result.gearNote = source.own?.note || '';
            if (tried) {
                const slotted = (talismans || []).filter(
                    (t) => Number.isInteger(t?.slotIndex) && t.slotIndex >= 1 && t.slotIndex <= tried.slots
                );
                result.triedBelt = { ...tried, slotted: slotted.length };
            }
            if (result.status === 'refused' && result.reason === 'no_belt') {
                result.message = this._noBeltMessage(
                    source.own
                        ? `${source.label} has no Talisman Belt. Pick a loadout that wears one, or put a belt on it.`
                        : `${source.label} has no Talisman Belt. Put one on first.`,
                    tryState
                );
            }
        }
        return result;
    }

    _rankingContext(result) {
        return {
            kind: 'action',
            actionHrid: result.actionHrid || null,
            actionName: result.actionName || '',
            ...(result.triedBelt ? { triedBelt: result.triedBelt.label } : {}),
        };
    }

    _headerParts(result, metric) {
        const gameData = dataManager.getInitClientData?.() || {};
        const beltName = result.belt
            ? beltLabel(gameData.itemDetailMap, result.belt.itemHrid, result.belt.enhancementLevel)
            : '';
        const source = result.gearLabel ? `${escapeHtml(result.gearLabel)}: ` : '';
        const header =
            `<b>${escapeHtml(result.actionName || '')}</b> · ranked by ${escapeHtml(metric.label)} at G${result.grade} · ` +
            `${source}${escapeHtml(beltName)}, Talisman Power ${(result.power * 100).toFixed(1)}%, ${result.slots} slot${result.slots === 1 ? '' : 's'} · ` +
            `exact (skilling math${result.evaluations ? `, ${result.evaluations} evaluations` : ''}, no sampling error), ` +
            'at live market prices, read as each figure was worked out, with ' +
            (result.gearLabel
                ? `${escapeHtml(result.gearLabel)}${result.gearDetail ? ` (${escapeHtml(result.gearDetail)})` : ''} gear`
                : 'the gear shown') +
            ' as it was at the start.';
        const parts = [`<div style="color:#bbb; font-size:11px; margin:2px 0 6px;">${header}</div>`];
        if (result.gearNote) {
            parts.push(
                `<div style="color:#ff9800; font-size:11px; margin-bottom:4px;">${escapeHtml(result.gearNote)}</div>`
            );
        }
        if (metric.key === 'profit' && result.hasMissingPrices) {
            parts.push(
                `<div style="color:#ff9800; font-size:11px; margin-bottom:4px;">Some prices are missing and are left out: profit figures are floors.</div>`
            );
        }
        if (metric.key === 'profit' && result.hasUnpricedInputs) {
            parts.push(`<div style="color:#ff9800; font-size:11px; margin-bottom:4px;">${UNPRICED_INPUTS_NOTE}.</div>`);
        }
        return parts;
    }

    _setCheckLines(result, metric) {
        return result.combined ? [`Exact for the whole set: ${this._formatValue(result.combined.value, metric)}.`] : [];
    }
}
