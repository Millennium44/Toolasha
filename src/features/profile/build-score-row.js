/**
 * Build Score overlay row
 *
 * Your own combat score, without opening your own profile.
 *
 * Toolasha already computes this — it is the figure on the profile card, the
 * coin cost of the build split into house, abilities and equipment. It is only
 * ever shown for a profile you have opened, which means the one profile you
 * cannot casually see it for is your own.
 *
 * ## Assembling a profile for yourself
 *
 * `calculateCombatScore` takes a `profile_shared` payload, and reads exactly
 * these things out of it: the house rooms, the equipped abilities, the worn
 * items, the guild shrines and the slotted talismans. All are already known for the current character, so rather than
 * waiting for the game to share your profile with you, the same shape is built
 * from what the client already holds. The same function then gives the same
 * answer as the card.
 *
 * ## When it recalculates
 *
 * Not on the overlay's timer. Scoring a build prices every worn item, and prices
 * a +13 by simulating what it cost to get there — a worker-pool job, not
 * something to repeat once a second for a figure that changes when you change
 * gear. So it recomputes on equipment, ability, house, guild shrine and talisman changes and when a
 * new set of market prices lands, debounced, and holds the last answer in between.
 * Prices and shrine levels can arrive after the login's first score, which would
 * otherwise stay short of them until the next item moved.
 *
 * It also starts working only once something asks: the listeners are attached by
 * the first render, so a row nobody has switched on costs nothing at all.
 */

import config from '../../core/config.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { pricingStamp } from '../../utils/enhancement-input-pricing.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { calculateCombatScore } from './score-calculator.js';
import { buildScorePanel, setScoreSource } from './build-score-panel.js';
import { withoutTalismansText } from './without-talismans.js';
import { registerCommand } from '../../utils/command-registry.js';

/** Equipment changes arrive in bursts — a loadout swap is one event per slot */
const DEBOUNCE_MS = 3000;

/** However often changes arrive, the score is not worth recomputing faster than this */
const MIN_INTERVAL_MS = 30000;

/**
 * The current character in the shape `calculateCombatScore` reads.
 *
 * Exported because it is the part worth checking against a real profile: if the
 * row and the card ever disagree, it is this assembly that is wrong, not the
 * scoring.
 *
 * @returns {Object|null} A `profile_shared`-shaped object, or null before the
 *   character has loaded
 */
export function ownProfileData() {
    const characterData = dataManager.characterData;
    const combined = dataManager.getCombinedData();
    if (!characterData || !combined) return null;

    const wearableItemMap = {};
    for (const [slot, item] of dataManager.getEquipment()) {
        if (!item?.itemHrid) continue;
        wearableItemMap[slot] = {
            itemLocationHrid: slot,
            itemHrid: item.itemHrid,
            enhancementLevel: item.enhancementLevel || 0,
        };
    }

    // Levels are character-scoped and the equipped list is not, so the two are
    // read separately: `combatAbilities` says which are slotted, and
    // `characterAbilities` says what level each has actually reached
    const levels = {};
    for (const ability of characterData.characterAbilities || []) {
        if (ability?.abilityHrid) levels[ability.abilityHrid] = ability.level || 1;
    }
    const equippedAbilities = (characterData.combatUnit?.combatAbilities || [])
        .filter((ability) => ability?.abilityHrid)
        .map((ability) => ({
            abilityHrid: ability.abilityHrid,
            level: levels[ability.abilityHrid] || ability.level || 1,
        }));

    // Only the slotted ones and their settled lines, the shape a shared profile has. Left out where the server
    // sends no talismans; a pending roll is not one of the lines
    const slottedTalismans = dataManager.hasTalismansLoaded?.()
        ? dataManager.getSlottedTalismans().map(({ talismanTypeHrid, modifiers, slotIndex }) => ({
              talismanTypeHrid,
              modifiers,
              slotIndex,
          }))
        : undefined;

    return {
        profile: {
            ...(slottedTalismans ? { slottedTalismans } : {}),
            characterHouseRoomMap: combined.characterHouseRoomMap || {},
            equippedAbilities,
            wearableItemMap,
            // Not part of a shared profile — the game never tells you what
            // another player has put into their guild's shrines — so this is the
            // one place the guild-shrine component can be scored at all
            characterGuildBuffMap: dataManager.characterGuildBuffMap || {},
            // Your own equipment is never hidden from you, whatever the profile
            // privacy setting says about showing it to other people
            hideWearableItems: false,
        },
    };
}

/**
 * Everything outside the character's gear that moves the score: the pricing rule's inputs and the order book's version.
 * A cache over scores puts it in its key; a score computed under another stamp is out of date.
 * @returns {string}
 */
export function scorePricingStamp() {
    // The high-enhancement valuation settings change what a worn piece costs but are not in pricingStamp()
    const useCost = config.getSetting('networth_highEnhancementUseCost') ? 'cost' : 'market';
    const minLevel = config.getSetting('networth_highEnhancementMinLevel') || 13;
    // calculateCombatScore costs high-enhancement pieces on this bench, so a changed bench is a changed score
    let bench = '';
    try {
        const p = getEnhancingParams() || {};
        bench = [
            p.enhancingLevel,
            p.toolBonus,
            p.speedBonus,
            p.teas?.blessed,
            p.guzzlingBonus,
            p.blessedTeaBonus,
            p.conservation || 0,
        ].join(',');
    } catch {
        bench = '?';
    }
    return `${pricingStamp()}|${marketAPI.priceVersion}|${useCost}|${minLevel}|${bench}`;
}

/**
 * Everything `calculateCombatScore` reads for the own profile, as one string: worn items with their enhancement,
 * equipped abilities with their levels, house rooms, guild shrine levels and slotted talismans' grades. Two builds with the same fingerprint
 * score the same; a swap of gear changes it before the debounced refresh has run.
 * @param {{profile: Object}|null} profileData - {@link ownProfileData}
 * @returns {string|null} null before the character has loaded
 */
export function buildFingerprint(profileData) {
    const p = profileData?.profile;
    if (!p) return null;
    const sortedEntries = (map) => Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify([
        sortedEntries(p.wearableItemMap).map(([slot, item]) => [slot, item.itemHrid, item.enhancementLevel]),
        (p.equippedAbilities || []).map((a) => [a.abilityHrid, a.level]),
        sortedEntries(p.characterHouseRoomMap),
        sortedEntries(p.characterGuildBuffMap),
        // null (none sent) is told apart from [] (none slotted); only grades move the score
        p.slottedTalismans
            ? [...p.slottedTalismans]
                  .sort((a, b) => a.slotIndex - b.slotIndex)
                  .map((t) => [
                      t.slotIndex,
                      t.talismanTypeHrid,
                      (t.modifiers || []).map((m) => m.grade).sort((a, b) => a - b),
                  ])
            : null,
    ]);
}

/**
 * Whether a combat score of zero is a real answer: skilling gear was priced, so the market is there, or the
 * build holds nothing to price. Anything else may be a pricing pass that came back empty.
 * @param {Object|undefined} result - From `calculateCombatScore`
 * @param {{profile: Object}} profileData - {@link ownProfileData}
 * @returns {boolean}
 */
function isZeroAnswer(result, profileData) {
    if (!result) return false;
    if (result.skillerTotal > 0) return true;
    const { wearableItemMap, equippedAbilities } = profileData.profile;
    return (
        Object.keys(wearableItemMap).length === 0 &&
        equippedAbilities.length === 0 &&
        !result.breakdown?.houses?.length &&
        !result.breakdown?.guildShrines?.length &&
        !result.breakdown?.talismans?.length &&
        !result.skillerBreakdown?.talismans?.length
    );
}

class BuildScore {
    constructor() {
        this.watching = false;
        this.score = null;
        /**
         * A result of zero that is the answer, not a failed pricing pass: for the panel only, so it does not
         * say "Scoring" for ever. Never `score`, which the tile and the party tuner read.
         */
        this.zeroScore = null;
        this.computedAt = 0;
        /** The {@link scorePricingStamp} the held score was computed under */
        this.stamp = null;
        /** The {@link buildFingerprint} of the build the held score was computed for */
        this.fingerprint = null;
        this.inflight = null;
        this.pending = null;
        this.running = false;
        /** A talisman changed what is slotted: the next score is not held back by MIN_INTERVAL_MS */
        this.urgent = false;
        // Bumped by disable(). calculateCombatScore prices every worn item and
        // can simulate enhancement chains, so a refresh can still be awaiting
        // it when the character switches; the generation it captured before
        // that await lets it recognise, once the result comes back, that it is
        // no longer answering for anyone current.
        this.generation = 0;
    }

    /**
     * Start listening, the first time anyone asks for the figure.
     *
     * Called from `render` rather than from a feature's `initialize`, so the
     * cost is paid by switching the row on and by nothing else.
     */
    ensureWatching() {
        if (this.watching) return;
        if (!config.getSetting('combatScore')) return;
        this.watching = true;

        const onChange = () => this.schedule();
        webSocketHook.on('items_updated', onChange);
        webSocketHook.on('house_rooms_updated', onChange);
        // Single prices patched while browsing the market are not worth a rescore; a whole new snapshot is
        const onPrices = (change) => {
            if (change?.full !== false) this.schedule();
        };
        marketAPI.on?.(onPrices);
        dataManager.on?.('guild_buffs_updated', onChange);
        dataManager.on?.('guild_shrine_levels_updated', onChange);
        // Equipping or unequipping an ability moves no item, so items_updated does not cover it
        dataManager.on?.('abilities_updated', onChange);
        // Slotting or rerolling a talisman moves no item either
        // Not so often as gear bursts that it needs the rate limit, and an open panel is watched while it is done.
        // A pending roll leaves the build as it was, and waits like any other change
        const onTalismans = () => {
            if (buildFingerprint(ownProfileData()) !== this.fingerprint) this.urgent = true;
            this.schedule();
        };
        dataManager.on?.('talismans_updated', onTalismans);
        this.detach = () => {
            webSocketHook.off('items_updated', onChange);
            webSocketHook.off('house_rooms_updated', onChange);
            marketAPI.off?.(onPrices);
            dataManager.off?.('guild_buffs_updated', onChange);
            dataManager.off?.('guild_shrine_levels_updated', onChange);
            dataManager.off?.('abilities_updated', onChange);
            dataManager.off?.('talismans_updated', onTalismans);
        };

        this.refresh();
    }

    /**
     * Recompute soon, once the burst of changes has settled. A change that lands while a score is being computed
     * or is still fresh waits its turn instead of being dropped: that score may not have seen it.
     * @param {number} [delay] - Milliseconds to wait
     */
    schedule(delay = DEBOUNCE_MS) {
        clearTimeout(this.pending);
        this.pending = setTimeout(() => {
            const held = this.score && !this.urgent;
            const wait = this.running ? DEBOUNCE_MS : held ? this.computedAt + MIN_INTERVAL_MS - Date.now() : 0;
            if (wait > 0) this.schedule(wait);
            else this.refresh();
        }, delay);
    }

    /** Recompute now, unless one is already running or the last is still fresh */
    refresh() {
        if (this.running) return this.inflight || Promise.resolve();
        this.inflight = this._refresh();
        return this.inflight;
    }

    /** @private */
    async _refresh() {
        if (this.score && !this.urgent && Date.now() - this.computedAt < MIN_INTERVAL_MS) return;

        const profileData = ownProfileData();
        if (!profileData) return;

        const generation = this.generation;
        const stamp = scorePricingStamp();
        const fingerprint = buildFingerprint(profileData);
        this.running = true;
        const urgent = this.urgent;
        this.urgent = false;
        try {
            const result = await calculateCombatScore(profileData);
            // disable() bumps `generation` on a character switch; a result that
            // lands after that is priced from the departing character's gear
            // and must not be written under whoever is current now
            if (generation !== this.generation) return;
            // A score of zero means the pricing came back empty, not that the
            // build is worthless — keeping the last real answer beats replacing
            // it with a wrong one
            if (result?.total > 0) {
                this.score = result;
                this.computedAt = Date.now();
                this.stamp = stamp;
                this.fingerprint = fingerprint;
                this.zeroScore = null;
            } else {
                this.zeroScore = isZeroAnswer(result, profileData) ? result : null;
            }
            // Without waiting for the panel's own timer
            if (urgent && buildScorePanel.isOpen()) buildScorePanel.render?.();
        } catch (error) {
            console.error('[BuildScore] Scoring the build failed:', error);
        } finally {
            // Same guard: a stale call's finally must not clear the `running`
            // flag a newer generation's refresh has since set
            if (generation === this.generation) this.running = false;
        }
    }

    disable() {
        clearTimeout(this.pending);
        this.detach?.();
        this.detach = null;
        this.watching = false;
        this.score = null;
        this.zeroScore = null;
        this.stamp = null;
        this.fingerprint = null;
        this.running = false;
        this.urgent = false;
        this.inflight = null;
        this.generation += 1;
    }
}

const buildScore = new BuildScore();

/**
 * The current character's score, for whatever wants to read it.
 *
 * Asking for it is what starts the watcher, so opening the panel on a character
 * whose score has never been computed computes it rather than showing an empty
 * shell.
 *
 * Exported because the panel can be pointed at another player's profile and has
 * to be pointed back: the profile card hands this in when the profile it is
 * drawing is yours, and the alternative — the panel quietly remembering a
 * previous source — is how you end up reading somebody else's numbers as your
 * own.
 *
 * @returns {Object|null} The result of `calculateCombatScore`, or null before
 *   the first one has landed
 */
export function readOwnScore() {
    buildScore.ensureWatching();
    return buildScore.score || buildScore.zeroScore;
}

/**
 * The current character's score as of a pricing stamp: the held one when it was computed under that stamp,
 * otherwise a fresh one (a price or pricing setting moved since). For a caller that compares against the score and
 * must not read a stale figure.
 * @param {Object} [options]
 * @param {string|null} [options.stamp] - {@link scorePricingStamp} to be fresh for; null takes whatever is held
 * @param {number} [options.timeoutMs] - Longest wait for a score to land
 * @returns {Promise<Object|null>} null when no score under that stamp could be had
 */
export async function ensureOwnScore({ stamp = null, timeoutMs = 15000 } = {}) {
    buildScore.ensureWatching();
    // Fresh means priced under this stamp AND for the build worn now: a gear swap changes what is worn well before
    // the debounced refresh scores it
    const fresh = () =>
        buildScore.score &&
        (stamp === null || buildScore.stamp === stamp) &&
        buildScore.fingerprint === buildFingerprint(ownProfileData());
    if (fresh()) return buildScore.score;
    const deadline = Date.now() + timeoutMs;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
    // The first score may not have landed (the watcher was just started, the character still loading), or the held
    // one is out of date: ask for a fresh one, and wait for it up to the timeout
    for (;;) {
        if (buildScore.score) buildScore.computedAt = 0;
        await Promise.race([buildScore.refresh(), sleep(deadline - Date.now())]);
        if (fresh()) return buildScore.score;
        if (Date.now() >= deadline) return null;
        await sleep(Math.min(500, deadline - Date.now()));
    }
}

// The panel behind the tile reads the same figure the tile does.
setScoreSource(readOwnScore);

/**
 * Open (or put away) the breakdown for the tile and the command, both of which are about YOUR build. A profile's
 * "breakdown" link points the panel at that player and nothing points it back, so a panel opened from here after
 * looking at someone else's profile showed their build under your own tile. Re-pointed when it is not on screen;
 * one already open is a plain toggle, as before.
 */
function toggleOwnBreakdown() {
    if (!buildScorePanel.isOpen()) setScoreSource(readOwnScore);
    buildScorePanel.toggle();
}

// This module lives outside the feature registry — it starts lazily from the
// overlay row's render rather than from an initialize(), the same shape
// combat-replay-check.js had — so nothing ever called disable() on a switch.
// `ensureWatching()` early-returns once `watching` is true, so without this,
// `this.score` stayed the departing character's indefinitely: house rooms and
// equipment changes are what schedule a recompute, and a character who has not
// touched their gear or house since arriving would never trigger one, leaving
// the Build Score tile showing the previous character's score — main and
// ironcow alike — under the arriving character's name for the rest of the
// session, not just for the redraw gap the other tiles in this sweep have.
dataManager.on?.('character_switching', () => buildScore.disable());

registerRow({
    key: 'buildScore',
    empty: 'No build score yet',
    name: 'Build Score',
    defaultSize: { width: 180, height: 30 },
    /**
     * Every component the tile draws, at the one decimal it draws them to.
     *
     * The score is not computed here — it is recomputed on the game's own item
     * and house messages, debounced, and left on `buildScore.score` — so a
     * transcript of that object is a complete summary of what the render reads.
     * The components are in it as well as the total, because they are the
     * tooltip, and a tooltip is part of the tile.
     *
     * `ensureWatching()` is called from here as well as from the render: it is
     * what starts the score being computed at all, it early-returns once it has,
     * and a memo that skipped it would be a tile that never starts.
     */
    version: () => {
        buildScore.ensureWatching();

        const score = buildScore.score;
        if (!score) return 'blank';
        const figures = [
            score.total,
            score.equipment,
            score.ability,
            score.house,
            score.guildShrineCombat || 0,
            score.skillerTotal,
            score.guildShrine,
            score.guildShrineTokens,
            score.talismanCombat,
            score.skillerTalisman,
        ]
            .map((value) => Number(value || 0).toFixed(1))
            .join('|');
        // A "≥" can come or go with every figure unchanged
        const floors = [score.incomplete, score.skillerIncomplete, score.guildShrineUnpricedCredits > 0];
        return `${figures}|${floors.map(Number).join('')}`;
    },
    render: (container) => {
        buildScore.ensureWatching();

        const score = buildScore.score;
        if (!score) {
            container.replaceChildren();
            return;
        }

        container.replaceChildren();
        Object.assign(container.style, { display: 'flex', justifyContent: 'space-between', gap: '10px' });

        const label = document.createElement('span');
        label.textContent = 'Build score';

        const value = document.createElement('span');
        // At least: something worn, learned or bought has no price, so the total is a floor
        value.textContent = `${score.incomplete ? '≥ ' : ''}${score.total.toFixed(1)}`;
        value.style.color = '#4ade80';
        value.style.whiteSpace = 'nowrap';

        container.append(label, value);
        // Shrine value is part of the combat and skiller totals now (the game
        // shares shrine levels on every profile), so it sits alongside the other
        // components; the guild tokens behind it still have no price.
        const shrineLine =
            score.guildShrine > 0
                ? `Guild shrines ${score.guildShrineUnpricedCredits > 0 ? '≥ ' : ''}${score.guildShrine.toFixed(1)} (+${score.guildShrineTokens} tokens, unpriced)\n`
                : '';
        const bare = withoutTalismansText(score, 'combat');
        container.title =
            `Equipment ${score.equipment.toFixed(1)} · Abilities ${score.ability.toFixed(1)} · ` +
            `House ${score.house.toFixed(1)} · Shrines ${(score.guildShrineCombat || 0).toFixed(1)}` +
            (score.talismanKnown ? ` · Talismans ${(score.talismanCombat || 0).toFixed(1)}` : '') +
            '\n' +
            (bare ? `${bare}\n` : '') +
            `Skiller ${score.skillerIncomplete ? '≥ ' : ''}${score.skillerTotal.toFixed(1)}\n` +
            shrineLine +
            (score.incomplete ? 'At least this much: something in the build has no price.\n' : '') +
            'The same score as your profile card: the build’s cost in millions of coins.\n' +
            'Double-click for what the score is made of.';
    },
    onOpen: () => toggleOwnBreakdown(),
});

// Module scope, like the tile: there is no initialize. The score is not worked
// out at all with the setting off, so the panel would have nothing to show.
registerCommand({
    name: 'Build Score',
    row: 'buildScore',
    hint: 'What your build score is made of',
    run: () => toggleOwnBreakdown(),
    when: () => config.getSetting('combatScore'),
});

export default buildScore;
