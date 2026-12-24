/**
 * Mana tracker
 *
 * What your abilities are costing you, per fight.
 *
 * Mana is the constraint nobody watches. Damage is in the combat log; mana is
 * visible only as the moment an ability does not fire, and by then the fight has
 * already gone differently. The figure worth having is per fight rather than the
 * running total, because a total only says how long you have been playing.
 *
 * ## The game says what was cast, not what it cost
 *
 * `battle_consumable_ability_updated` announces a cast. The cost comes from
 * `abilityDetailMap[hrid].manaCost`, so a cast is a message and its mana is a
 * lookup. An ability the game has never described contributes casts and no mana,
 * and the summary says so rather than reporting a short total as a measurement.
 *
 * The arithmetic is in `utils/mana-spend.js` with tests. This module subscribes,
 * looks costs up, and draws one line.
 *
 * The model is MAna's, from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The code is
 * Toolasha's own.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { findOwnBattlePlayer } from '../../core/character-abilities.js';
import webSocketHook from '../../core/websocket.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { row, blank, ROW_COLORS, glyph } from '../../utils/overlay-format.js';
import { createPanel, panelCard, panelLine, panelNote } from '../../utils/simple-panel.js';
import { styleGameButton } from '../../utils/game-look.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { newManaTally, recordCast, recordFight, manaSummary } from '../../utils/mana-spend.js';
import {
    foldRefusalTick,
    forgetRefusalBaseline,
    newRefusalState,
    noteRefusalBattle,
    refusalSummary,
} from '../../utils/refused-casts.js';
import { buildMpCandidates, findBestOptimAllocation, findMaxMpAllocation } from '../../utils/mp-optimizer.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';
import { registerCommand } from '../../utils/command-registry.js';

/** A rate over less wall-clock time than this is noise, not a measurement */
const MIN_RATE_SPAN_MS = 60_000;

/**
 * A silence longer than this between counted events means the character left combat (skilling, away), not
 * that it is still fighting. In combat a cast, `new_battle` or auto-cycle arrives every few seconds, the
 * wave respawn gap is about 3 s, and a player death in a trial can idle up to about 150 s; 5 minutes clears
 * all of those, so only a real departure is cut out of the rate's denominator.
 */
const COMBAT_GAP_MS = 5 * 60_000;

/**
 * Wall-clock span of the tally, for a per-minute rate. Kept beside the tally
 * rather than in it: `mana-spend.js` counts fights and casts and has no clock.
 */
let firstEventAt = null;
let lastEventAt = null;
/**
 * Observed time banked from earlier stretches of the tally. The tracker being disabled pauses the clock:
 * `cleanup()` banks the stretch so far and clears `firstEventAt`, and the next event opens a new one, so
 * the disabled interval never reaches the rate's denominator.
 */
let bankedMs = 0;
/**
 * Mana already counted when the clock started. A cast that opens the span (tracking began mid-fight, with
 * no `new_battle` before it) marks the start of the interval rather than filling it, so it stays out of
 * the rate's numerator; a `new_battle` starts the clock with none. A stretch resumed after a pause adds its
 * opening cast here the same way.
 */
let baselineMana = 0;

/**
 * Time the local player spent at 0 HP inside the observed span, so the regen deduction can leave it out: the game
 * skips regen ticks for a dead unit. `deadMsStretch` holds closed intervals of the current stretch, `bankedDeadMs`
 * those of earlier stretches, and `deadSince` the open interval's start. Each is clipped to the stretch's observed
 * window (first to last counted event) so dead time inside a skipped gap never exceeds what the rate divides by.
 */
let deadMsStretch = 0;
let bankedDeadMs = 0;
let deadSince = null;
/** The local player's key in `battle_updated`'s `pMap`, from the last `new_battle`; null until seen */
let ownSlot = null;

/** The character's own food haste and drink concentration, from the last `new_battle` */
let haste = { foodHaste: 0, drinkConcentration: 0 };
/** Base capacity before the pouch-adjusted slot counts arrive from `new_battle` */
const BASE_SLOTS = { food: 1, drink: 1 };
/** The character's own consumable slots, from `new_battle`; null until seen */
let slots = null;
/** The character's own max MP, from `new_battle`; null until seen (instant restores are then uncapped) */
let maxMana = null;
/**
 * The character's own MP regen per 10 s as a fraction of max MP, from the last `new_battle`; null until seen.
 * The wire stat is the full rate: the game floors it at 0.01 (`Math.max(.01, mpRegenPer10)` in the client) rather than
 * adding a base on top — measured live on a 2,608-MP character at 0.048, whose regen ticks were +125 (not +151).
 */
let mpRegenPer10 = null;
/** True from an equipment change until the next `new_battle`: haste, slots and max MP were dropped and not yet re-read */
let plannerStale = false;

/** What the MP optimizer panel section was last asked for; null until typed, so the measured rate fills it */
let optimTarget = null;
/** An unsubmitted target survives a body redraw; null means the measured or applied target is shown */
let optimTargetDraft = null;

/**
 * The running tally, at module scope so the row can read it.
 *
 * Kept across the feature being disabled and re-enabled: a mana figure is only
 * useful over a run, and throwing it away on a settings change would make it
 * impossible to measure a long one.
 */
let tally = newManaTally();

/**
 * Casts the bar refused, an estimate (see `utils/refused-casts.js`). Kept and reset with the tally: the same
 * run, the same character.
 */
let refusals = newRefusalState();

/** The battle the refusal baseline was read from; a tick from another battle has no baseline to compare with */
let refusalBattleId = null;

/**
 * The character the tally, typed target, haste and slots belong to. While the feature is disabled its
 * `character_switching` handler is unregistered, so a switch then resets nothing; `initialize()` compares
 * this against the current character instead. Null until something is written.
 */
let ownerCharacterId = null;

/** Mark the retained state as the current character's; called wherever that state is written */
function claimState() {
    ownerCharacterId = dataManager.getCurrentCharacterId?.() ?? ownerCharacterId;
}

/**
 * Forget the supply planner's per-character state: the typed target, haste and slots.
 * Called on a character switch, and by tests between cases.
 */
export function resetMpPlanner() {
    haste = { foodHaste: 0, drinkConcentration: 0 };
    slots = null;
    maxMana = null;
    mpRegenPer10 = null;
    plannerStale = false;
    optimTarget = null;
    optimTargetDraft = null;
    ownSlot = null;
}

/**
 * MP per minute the character regenerates on its own: a floored share of max MP every 10 s, as the simulator
 * ticks it, scaled by the share of the observed span the player was alive (a dead unit does not regenerate).
 * Measured spend is gross of this, so the supply items only have to cover the difference.
 * @returns {number|null} Null until both max MP and the regen stat have been read from a `new_battle`
 */
export function naturalRegenPerMinute() {
    if (!(maxMana > 0) || mpRegenPer10 === null) return null;
    return Math.floor(maxMana * Math.max(0.01, mpRegenPer10)) * 6 * aliveFraction();
}

/** Start the count again from here */
export function resetManaTally() {
    tally = newManaTally();
    refusals = newRefusalState();
    refusalBattleId = null;
    firstEventAt = null;
    lastEventAt = null;
    bankedMs = 0;
    baselineMana = 0;
    deadMsStretch = 0;
    bankedDeadMs = 0;
    deadSince = null;
}

/**
 * Dead time of the interval [deadSince, end] that falls inside the current stretch's observed window.
 * @param {number} end - Where the interval ends; later than the last counted event is clipped to it
 * @returns {number} Milliseconds, zero when no interval is open or no stretch has started
 */
function deadOverlap(end) {
    if (deadSince === null || firstEventAt === null) return 0;
    return Math.max(0, Math.min(end, lastEventAt) - Math.max(deadSince, firstEventAt));
}

/** Pause the span clock: bank the stretch observed so far; the next event opens a new one */
function pauseSpan() {
    if (firstEventAt === null) return;
    bankedMs += lastEventAt - firstEventAt;
    // An interval still open is clipped to the stretch being closed and not carried over: the gap is not observed
    bankedDeadMs += deadMsStretch + deadOverlap(Infinity);
    deadMsStretch = 0;
    deadSince = null;
    firstEventAt = null;
}

/** The local player reached 0 HP */
function markDead(now = Date.now()) {
    if (deadSince === null) deadSince = now;
}

/** The local player is above 0 HP again: close the open dead interval */
function markAlive(now = Date.now()) {
    if (deadSince === null) return;
    // A revive inside the battle is itself an event: a dead player casts nothing, so without it the interval
    // would be clipped to the last cast before the death and count as no time at all
    if (firstEventAt !== null && now - lastEventAt <= COMBAT_GAP_MS) lastEventAt = now;
    deadMsStretch += deadOverlap(now);
    deadSince = null;
}

/** Wall-clock time counted toward the rate: banked stretches plus the open one */
function observedSpanMs() {
    return bankedMs + (firstEventAt === null ? 0 : lastEventAt - firstEventAt);
}

/**
 * Share of the observed span the local player was alive.
 * @returns {number} 1 when no death was seen
 */
function aliveFraction() {
    const observed = observedSpanMs();
    if (!(observed > 0)) return 1;
    const dead = bankedDeadMs + deadMsStretch + deadOverlap(Infinity);
    return Math.min(1, Math.max(0, 1 - dead / observed));
}

/**
 * Note that something was counted, for the span a per-minute rate divides by.
 * @param {number} [openingMana] - Mana of the event, when it is a cast: kept out of the rate if it starts the span
 * @param {number} [now] - Clock reading, injectable for tests
 */
function markEvent(openingMana = 0, now = Date.now()) {
    // A gap this long is time spent outside combat: bank the stretch before it and open a new one here
    if (firstEventAt !== null && now - lastEventAt > COMBAT_GAP_MS) pauseSpan();
    if (firstEventAt === null) {
        firstEventAt = now;
        baselineMana += openingMana;
    }
    lastEventAt = now;
}

/**
 * Mana spent per minute of observed wall-clock time, from the first counted event to the last, idle gaps
 * between fights included and time the tracker was disabled or the character was out of combat excluded — the rate consumables must sustain.
 * @returns {number|null} Null until a minute has been observed, and while any observed ability has no
 *   stated cost: its casts add no mana, so the known subtotal would understate the spend.
 *   Zero once a minute has been observed with a complete tally and nothing spent
 */
export function manaPerMinuteMeasured() {
    const observedMs = observedSpanMs();
    if (observedMs < MIN_RATE_SPAN_MS) return null;
    const summary = manaSpend();
    if (summary.incomplete) return null;
    const mana = summary.mana - baselineMana;
    // A complete tally over a full span that spent nothing is a real rate: zero, not "still measuring"
    if (!(mana > 0)) return 0;
    return (mana / observedMs) * 60_000;
}

/**
 * Cheapest and maximum MP supply for a target, priced at the current pricing mode.
 *
 * @param {number} targetMpPerMinute - MP per minute the items must supply
 * @returns {{best: Object|null, max: Object|null, candidates: number}} `best` is null when out of reach
 */
export function mpSupplyPlan(targetMpPerMinute) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap || {};
    const candidates = buildMpCandidates(itemDetailMap, {
        priceOf: (hrid) => {
            const resolved = resolveItemPrice(hrid, { context: 'profit', side: 'buy' });
            // A partial craft cost counted an unpriced input as 0: unpriced, not cheap
            return resolved.partial ? null : resolved.price;
        },
        ...haste,
        maxMana,
    });
    // Until a battle or gear update gives the pouch-adjusted counts, use the
    // game's base capacity. Assuming the optimizer's maxed-pouch defaults here
    // can recommend two foods to a character who only has one food slot.
    const options = { maxSlots: slots || BASE_SLOTS };
    return {
        best: findBestOptimAllocation(candidates, targetMpPerMinute, options),
        max: findMaxMpAllocation(candidates, options),
        candidates: candidates.length,
    };
}

/** @returns {{turns: number, abilities: Array<{abilityHrid: string, refused: number}>}} From `refusalSummary` */
export function manaRefusals() {
    return refusalSummary(refusals);
}

/**
 * @param {string} abilityHrid - The ability
 * @returns {?{manaCost: number, cooldownMs: number}} Its stated cost and base cooldown, null when unknown
 */
function abilityTiming(abilityHrid) {
    const detail = dataManager.getInitClientData?.()?.abilityDetailMap?.[abilityHrid];
    if (!detail) return null;
    return { manaCost: detail.manaCost || 0, cooldownMs: (Number(detail.cooldownDuration) || 0) / 1e6 };
}

/** @returns {Object} From `manaSummary` */
export function manaSpend() {
    return manaSummary(tally);
}

/**
 * An ability's readable name.
 * @param {string} abilityHrid - The ability
 * @returns {string}
 */
export function abilityLabel(abilityHrid) {
    const detail = dataManager.getInitClientData?.()?.abilityDetailMap?.[abilityHrid];
    if (detail?.name) return detail.name;

    return String(abilityHrid || '')
        .split('/')
        .pop()
        .replace(/_/g, ' ');
}

/**
 * @param {string} abilityHrid - The ability
 * @returns {number} Its mana cost, or 0 when the game has not said
 */
function manaCostOf(abilityHrid) {
    return dataManager.getInitClientData?.()?.abilityDetailMap?.[abilityHrid]?.manaCost || 0;
}

/** What the refused-cast figure is, said where it is shown */
const REFUSED_HELP =
    'An estimate. Auto attacks chosen while an ability you have cast was off cooldown (base cooldown with your ' +
    'ability haste) but cost more mana than you had: the game takes the first ready ability in slot order and, ' +
    'when it cannot pay for it, auto attacks rather than casting a later one. One refusal per auto attack, filed ' +
    'under that first ability. Ability triggers are not on the wire, so a ready ability whose trigger did not ' +
    'hold can still be counted.';

let onNewBattle = null;
let onAbility = null;
let onBattleUpdated = null;
let onCharacterSwitching = null;
let onItemsUpdated = null;

/** Equipment lives at every location but the inventory; a delta message lists only the items that changed */
const INVENTORY_LOCATION = '/item_locations/inventory';

export default {
    name: 'Mana Tracker',
    initialize: () => {
        // getSetting, not isFeatureEnabled: this key is not in the legacy
        // features map, so the registry's own check always passed and the
        // checkbox did nothing
        if (!config.getSetting('manaTracker')) return;

        // A switch made while disabled reached no handler: what is retained belongs to the previous character
        const currentId = dataManager.getCurrentCharacterId?.();
        if (ownerCharacterId !== null && currentId && currentId !== ownerCharacterId) {
            resetManaTally();
            resetMpPlanner();
            ownerCharacterId = null;
        }
        // Ticks missed while disabled: the last reading no longer describes the bar
        forgetRefusalBaseline(refusals);

        onNewBattle = (data) => {
            claimState();
            recordFight(tally);
            markEvent();

            const characterId = dataManager.getCurrentCharacterId?.();
            // Id first, then name: a player entry is not guaranteed to carry an id
            const characterName = dataManager.getCurrentCharacterName?.();
            const self = findOwnBattlePlayer(data, { characterId, characterName });
            // A new battle is the respawn: the player starts it alive unless the message says otherwise
            const startHp = Number(self?.currentHitpoints ?? self?.combatDetails?.currentHitpoints);
            if (startHp <= 0) markDead();
            else markAlive();
            ownSlot = self ? (Object.entries(data?.players || {}).find(([, p]) => p === self)?.[0] ?? null) : null;
            // `new_battle` lists the kit in server order; the slots come from the character's own equipped list
            const abilitySlots = {};
            for (const row of dataManager.getEquippedAbilities?.() || []) {
                if (row?.abilityHrid && Number(row.slotNumber) > 0)
                    abilitySlots[row.abilityHrid] = Number(row.slotNumber);
            }
            noteRefusalBattle(refusals, self, { slots: abilitySlots });
            refusalBattleId = self ? (data?.battleId ?? null) : null;
            const stats = self?.combatDetails?.combatStats;
            // A live new_battle player carries max MP at the top level; combatDetails only has combatStats
            const max = Number(self?.maxManapoints ?? self?.combatDetails?.maxManapoints);
            if (max > 0) maxMana = max;
            plannerStale = false;
            if (stats) {
                // combatStats is sparse (zero fields are omitted): absent means no gear regen, so the 1% floor applies
                mpRegenPer10 = Number.isFinite(stats.mpRegenPer10) ? stats.mpRegenPer10 : 0;
                haste = { foodHaste: stats.foodHaste || 0, drinkConcentration: stats.drinkConcentration || 0 };
                // The live client reports pouch bonuses in combatStats; the
                // character's base one slot is added when it builds slot counts.
                // These stats are sparse, so an omitted bonus means zero.
                slots = {
                    food: 1 + (Number.isFinite(stats.foodSlots) ? Math.max(0, stats.foodSlots) : 0),
                    drink: 1 + (Number.isFinite(stats.drinkSlots) ? Math.max(0, stats.drinkSlots) : 0),
                };
            }
        };
        onAbility = (data) => {
            // A spectated guild trial's own casts ride this same message,
            // flagged `isGuildBattle` (KikiMeter reads the same flag off it).
            // `new_battle` never fires for a trial being watched, so those
            // casts would add mana with no fight ever recorded to divide it
            // by — inflating Mana/fight and every per-ability share for
            // whoever happens to be spectating one.
            if (data?.isGuildBattle) return;
            claimState();

            // The message carries either the ability object or its hrid, and
            // both shapes have been seen in the wild
            const abilityHrid = data?.ability?.abilityHrid || data?.ability;
            if (typeof abilityHrid !== 'string') return;
            const cost = manaCostOf(abilityHrid);
            recordCast(tally, abilityHrid, cost);
            markEvent(cost);
        };
        // Only a state change matters: the player's HP reaching 0, and rising above it again
        onBattleUpdated = (data) => {
            // A watched guild trial's ticks are not this character's fight: neither their bar nor their HP
            if (ownSlot === null || data?.isGuildBattle) return;
            const entry = data?.pMap?.[ownSlot];
            if (entry) {
                // A slot is a seat in one battle: another battle's ticks have no baseline here until it is announced
                if (data?.battleId !== refusalBattleId) {
                    forgetRefusalBaseline(refusals);
                    refusalBattleId = data?.battleId ?? null;
                }
                foldRefusalTick(refusals, entry, { at: Date.now(), abilityInfo: abilityTiming });
            }
            const hp = Number(entry?.cHP);
            if (!Number.isFinite(hp)) return;
            if (hp <= 0) markDead();
            else markAlive();
        };
        // The tally is kept across a settings toggle on purpose — see the
        // module note — but a character switch is a different character's run
        // and not the same one continuing, the same distinction
        // rotation-tracker.js draws on the same event for the same reason.
        // Without this, mana spent by whoever was played before the switch
        // stayed in the total and was shown as this character's.
        onCharacterSwitching = () => {
            resetManaTally();
            // Another character's haste would price this one's items wrongly
            resetMpPlanner();
            ownerCharacterId = null;
        };

        // Pouch, max-MP and haste gear change these between fights, and `new_battle` is the only message that
        // carries them: drop the captured values so the planner falls back rather than plan on the old gear
        onItemsUpdated = (data) => {
            const items = data?.endCharacterItems;
            if (!Array.isArray(items)) return;
            if (!items.some((item) => item?.itemLocationHrid && item.itemLocationHrid !== INVENTORY_LOCATION)) return;
            haste = { foodHaste: 0, drinkConcentration: 0 };
            slots = null;
            maxMana = null;
            mpRegenPer10 = null;
            plannerStale = true;
        };

        webSocketHook.on('new_battle', onNewBattle);
        webSocketHook.on('battle_consumable_ability_updated', onAbility);
        webSocketHook.on('battle_updated', onBattleUpdated);
        dataManager.on?.('character_switching', onCharacterSwitching);
        dataManager.on?.('items_updated', onItemsUpdated);
    },
    cleanup: () => {
        if (onNewBattle) webSocketHook.off('new_battle', onNewBattle);
        if (onAbility) webSocketHook.off('battle_consumable_ability_updated', onAbility);
        if (onBattleUpdated) webSocketHook.off('battle_updated', onBattleUpdated);
        if (onCharacterSwitching) dataManager.off?.('character_switching', onCharacterSwitching);
        if (onItemsUpdated) dataManager.off?.('items_updated', onItemsUpdated);
        onNewBattle = null;
        onAbility = null;
        onBattleUpdated = null;
        onCharacterSwitching = null;
        onItemsUpdated = null;
        pauseSpan();
    },
};

/**
 * One allocation as panel lines and a total.
 * @param {HTMLElement} card - Card to fill
 * @param {{items: Array<Object>, mpPerMinute: number, costPerHour: number}} allocation
 */
function drawAllocation(card, allocation) {
    for (const item of allocation.items) {
        card.appendChild(
            panelLine(
                item.name,
                `${formatWithSeparator(Math.round(item.mpPerMinute))} MP/min  ·  ${formatWithSeparator(Math.round(item.costPerHour))}/h`,
                ROW_COLORS.gold,
                `${formatWithSeparator(item.mpPerUse)} MP per use, ${item.usesPerMinute.toFixed(2)} uses per minute at ` +
                    `${formatWithSeparator(Math.round(item.price))} each` +
                    (item.alsoHeals ? '. It also heals, so it takes an HP slot type as well.' : '')
            )
        );
    }
    card.appendChild(
        panelLine('Total', `${formatWithSeparator(Math.round(allocation.mpPerMinute))} MP/min`, ROW_COLORS.accent)
    );
    card.appendChild(
        panelLine('Cost', `${formatWithSeparator(Math.round(allocation.costPerHour))}/h`, ROW_COLORS.accent)
    );
}

/**
 * The cheapest mana foods and drinks for a target, and the most the slots allow.
 * @param {HTMLElement} body - Panel body
 */
function drawMpSupply(body) {
    const measured = manaPerMinuteMeasured();
    // The auto-filled target is what the items must supply: gross spend less the regeneration that covers part of it
    const regen = naturalRegenPerMinute();
    const target = optimTarget ?? (measured === null ? null : Math.ceil(Math.max(0, measured - (regen ?? 0))));

    const card = panelCard(body, 'Cheapest MP supply');

    const controls = document.createElement('div');
    Object.assign(controls.style, { display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '3px' });

    const label = document.createElement('span');
    label.textContent = 'Target MP/min';
    label.style.color = 'rgba(232, 236, 245, 0.5)';

    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.dataset.mpTarget = 'true';
    input.value = optimTargetDraft ?? (target === null ? '' : String(target));
    Object.assign(input.style, {
        width: '80px',
        background: 'rgba(255, 255, 255, 0.08)',
        border: '1px solid rgba(255, 255, 255, 0.10)',
        borderRadius: '3px',
        color: '#e8ecf5',
        padding: '2px 6px',
    });

    const apply = () => {
        const typed = parseFloat(input.value);
        optimTarget = Number.isFinite(typed) && typed >= 0 ? typed : null;
        optimTargetDraft = null;
        claimState();
        manaPanel.render();
    };
    input.addEventListener('input', () => {
        optimTargetDraft = input.value;
        claimState();
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') apply();
    });

    const go = document.createElement('button');
    go.textContent = 'Calculate';
    go.dataset.mpCalculate = 'true';
    styleGameButton(go, 'quiet', true);
    go.addEventListener('click', apply);

    controls.append(label, input, go);
    card.appendChild(controls);

    const unknownCosts = measured === null && manaSpend().incomplete;
    if (unknownCosts) {
        card.appendChild(panelNote('Measured spend unavailable: unknown ability costs. Enter a target to plan for.'));
    }
    if (measured !== null) {
        card.appendChild(
            panelLine(
                'Measured spend',
                `${formatWithSeparator(Math.round(measured))} MP/min`,
                ROW_COLORS.accent,
                'Mana spent over the time between the first and last counted cast or fight, idle gaps included.'
            )
        );
    }

    if (measured !== null && regen !== null && optimTarget === null) {
        card.appendChild(
            panelLine(
                'Natural regen',
                `${formatWithSeparator(Math.round(regen))} MP/min`,
                ROW_COLORS.dim,
                'Subtracted from the measured spend to fill the target; time spent dead is left out. ' +
                    'A target you type is used as given.'
            )
        );
    }

    if (plannerStale) {
        card.appendChild(panelNote('Equipment changed: slots, max MP and haste refresh after the next fight.'));
    } else if (slots === null) {
        card.appendChild(
            panelNote(
                'Pouch slots are not known yet: showing base capacity of one food and one drink until the next fight.'
            )
        );
    }

    const plan = mpSupplyPlan(target ?? 0);
    if (plan.candidates === 0) {
        card.appendChild(panelNote('No priced mana food or drink to choose from yet. Open the market to load prices.'));
        return;
    }
    if (target === null && !unknownCosts) {
        card.appendChild(panelNote('Enter a target, or fight for a minute so the measured spend can fill it in.'));
    } else if (target === 0) {
        card.appendChild(panelNote('No MP needed: nothing has been spent, so no mana food or drink is required.'));
    } else if (plan.best) {
        drawAllocation(card, plan.best);
    } else {
        card.appendChild(panelNote(`${formatWithSeparator(target)} MP/min is out of reach with the slots available.`));
    }

    if (plan.max && (target === null || !plan.best || plan.max.mpPerMinute > plan.best.mpPerMinute + 1e-9)) {
        const max = panelCard(body, 'Most MP the slots allow');
        drawAllocation(max, plan.max);
    }

    body.appendChild(
        panelNote('Rates assume each item is used every time its cooldown ends. Prices follow your pricing mode.')
    );
}

/**
 * What the run has cost in mana, ability by ability.
 *
 * The tile carries one figure; the question behind it is which ability is
 * spending it, because that is the one a rotation change moves.
 */
export const manaPanel = createPanel({
    id: 'manaPanel',
    title: 'Mana',
    size: { width: 400, height: 560 },
    draw: (body) => {
        const summary = manaSpend();

        const run = panelCard(body, 'This run');
        run.append(
            panelLine('Fights', formatWithSeparator(summary.fights)),
            panelLine('Mana spent', formatWithSeparator(Math.round(summary.mana)), ROW_COLORS.accent),
            panelLine(
                'Per fight',
                summary.manaPerFight === null ? 'measuring…' : formatWithSeparator(Math.round(summary.manaPerFight)),
                summary.manaPerFight === null ? 'rgba(232, 236, 245, 0.5)' : ROW_COLORS.accent
            ),
            panelLine('Casts per fight', summary.castsPerFight === null ? '—' : summary.castsPerFight.toFixed(2))
        );
        const refused = manaRefusals();
        const refusedOf = new Map(refused.abilities.map((row) => [row.abilityHrid, row.refused]));
        run.appendChild(
            panelLine(
                'Refused casts (est.)',
                // Nothing measured yet (no fight of this character's seen) is not "none refused"
                refused.measured ? formatWithSeparator(refused.turns) : '—',
                refused.turns > 0 ? ROW_COLORS.bad : ROW_COLORS.dim,
                REFUSED_HELP
            )
        );

        const reset = document.createElement('button');
        reset.textContent = 'Reset';
        reset.dataset.resetMana = 'true';
        styleGameButton(reset, 'quiet', true);
        Object.assign(reset.style, { marginTop: '4px', alignSelf: 'flex-start' });
        reset.addEventListener('click', () => {
            resetManaTally();
            manaPanel.render();
        });
        run.appendChild(reset);

        drawMpSupply(body);

        if (!summary.abilities.length) {
            body.appendChild(panelNote('Nothing cast yet. Mana is counted from the game announcing a cast.'));
            return;
        }

        const byAbility = panelCard(body, 'Where it goes');
        for (const ability of summary.abilities) {
            const share = summary.mana > 0 ? (ability.mana / summary.mana) * 100 : 0;
            const times = refusedOf.get(ability.abilityHrid) || 0;
            refusedOf.delete(ability.abilityHrid);
            byAbility.appendChild(
                panelLine(
                    abilityLabel(ability.abilityHrid),
                    `${formatWithSeparator(Math.round(ability.mana))}  ·  ${share.toFixed(0)}%` +
                        (times > 0 ? `  ·  ${formatWithSeparator(times)} refused` : ''),
                    ability.unknownCost ? ROW_COLORS.bad : ROW_COLORS.gold,
                    (ability.unknownCost
                        ? 'The game states no mana cost for this ability, so its casts are counted and its mana is not.'
                        : `${formatWithSeparator(ability.casts)} casts` +
                          (ability.perFight === null ? '' : `, ${ability.perFight.toFixed(2)} per fight`)) +
                        (times > 0
                            ? `
${formatWithSeparator(times)} casts refused for lack of mana (estimate).`
                            : '')
                )
            );
        }
        // Refused, but no cast announced in this tally (the announcement and the tick stream disagree)
        for (const [abilityHrid, times] of refusedOf) {
            byAbility.appendChild(
                panelLine(
                    abilityLabel(abilityHrid),
                    `${formatWithSeparator(times)} refused`,
                    ROW_COLORS.bad,
                    `${formatWithSeparator(times)} casts refused for lack of mana (estimate).`
                )
            );
        }

        if (summary.incomplete) {
            body.appendChild(
                panelNote(
                    'Some abilities have no stated mana cost, so the total is a lower bound rather than a figure.'
                )
            );
        }
    },
});

registerRow({
    key: 'manaPerFight',
    empty: 'No casts yet',
    name: 'Mana/fight',
    defaultSize: { width: 200, height: 30 },
    render: (container) => {
        const summary = manaSpend();
        // Nothing rather than a zero: no fights recorded is not a mana cost of
        // nothing, it is not having watched a fight yet
        if (summary.manaPerFight === null) return blank(container);

        row(container, [
            glyph('mana'),
            { text: `${formatWithSeparator(Math.round(summary.manaPerFight))}/fight`, color: ROW_COLORS.accent },
            { text: `${summary.castsPerFight.toFixed(1)} casts`, color: ROW_COLORS.dim, push: true },
            summary.incomplete ? { text: '⚠', color: ROW_COLORS.bad } : null,
        ]);

        const worst = summary.abilities[0];
        container.title =
            `${formatWithSeparator(Math.round(summary.mana))} mana over ${summary.fights} fights.` +
            (worst ? `\nMost of it on ${abilityLabel(worst.abilityHrid)}.` : '') +
            (summary.incomplete ? '\nSome abilities have no stated mana cost, so the total is a lower bound.' : '') +
            '\nDouble-click for the breakdown by ability.';
    },
    onOpen: () => manaPanel.toggle(),
});

// Module scope, gated on the same setting `initialize` returns on
registerCommand({
    name: 'Mana',
    row: 'manaPerFight',
    hint: 'Mana spent this run and per ability',
    run: () => manaPanel.toggle(),
    when: () => config.getSetting('manaTracker'),
});
