/**
 * Labyrinth Skip-Threshold Recommendations
 *
 * The highest skip threshold whose rooms still clear at least as often as the
 * panel's Target Win % asks for, searched per room, plus the fingerprinting
 * that decides when a previous run has been made untrue by a gear or setting
 * change, and the controls and badges the answer is shown through.
 *
 * Mixed into LabyrinthClearRate.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import loadoutSnapshot from './loadout-snapshot.js';
import { resolveLoadoutTalismans } from '../../utils/talisman-bonuses.js';
import { getAnnotationContainer } from './labyrinth-annotations.js';
import { SKIP_THRESHOLD_RANGE } from './labyrinth-formulas.js';
import {
    abilitiesPart,
    combatLevelsPart,
    fingerprintInput,
    houseRoomsPart,
    tagFingerprint,
} from './labyrinth-fingerprint.js';
import {
    DEFAULT_RECOMMEND_TARGET_SECONDS,
    MAX_RECOMMEND_TARGET_SECONDS,
    MIN_RECOMMEND_TARGET_SECONDS,
    findHighestLevelWithinSeconds,
    normalizeTargetSeconds,
    recommendationBasisKey,
} from './labyrinth-recommend-time.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { labyrinthCratesInForce } from '../../utils/labyrinth-session.js';

export const RECOMMEND_CLASS = 'mwi-labyrinth-recommend';
export const RECOMMEND_CONTROLS_CLASS = 'mwi-labyrinth-recommend-controls';
export const STOP_ESTIMATES_CLASS = `${RECOMMEND_CONTROLS_CLASS}-stop-estimates`;
export const RECOMMEND_SECONDS_BUTTON_CLASS = `${RECOMMEND_CONTROLS_CLASS}-run-seconds`;
/** Fallback for the recommend panel's Target Win %, matching settings-schema */
const DEFAULT_RECOMMEND_TARGET_PCT = 70;

/*
 * The fingerprint's constants live in labyrinth-fingerprint.js — a
 * dependency-free module the recorder, the calibration split and the export can
 * all import without dragging the sim graph in. Re-exported here because this
 * is where callers have always looked for them.
 */
export { FINGERPRINT_SPEC, FINGERPRINT_VERSION } from './labyrinth-fingerprint.js';

/** Prototype methods mixed into LabyrinthClearRate */
export const recommendationMethods = {
    /**
     * Binary search for the maximum skip threshold where clear chance >= targetRate
     */
    findRecommendedThreshold(skillHrid, targetRate) {
        const effectiveLevel = this.getEffectiveLevel(skillHrid);
        const isEnhancing = skillHrid === '/skills/enhancing';
        let low = -SKIP_THRESHOLD_RANGE;
        let high = SKIP_THRESHOLD_RANGE;
        let bestThreshold = null;

        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            const roomLevel = Math.floor(effectiveLevel + mid - 1);
            if (roomLevel <= 0) {
                low = mid + 1;
                continue;
            }
            const result = isEnhancing
                ? this.computeEnhancingClear(roomLevel)
                : this.computeSkillingClear(skillHrid, roomLevel);
            if (result.clearChance >= targetRate) {
                bestThreshold = mid;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return bestThreshold;
    },

    /**
     * Async binary search for combat room recommended threshold
     */
    async findRecommendedThresholdCombat(monsterHrid, targetRate) {
        const effectiveCombatLevel = this.getPlayerEffectiveCombatLevel();
        // No character data means no anchor for the search; a recommendation
        // built on an invented combat level is worse than none
        if (!(effectiveCombatLevel > 0)) return null;
        let low = -SKIP_THRESHOLD_RANGE;
        let high = SKIP_THRESHOLD_RANGE;
        let bestThreshold = null;

        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            const roomLevel = Math.floor(effectiveCombatLevel + mid - 1);
            if (roomLevel <= 0) {
                low = mid + 1;
                continue;
            }
            if (this.simCancelled(this._recommendBatch)) return null;
            // The search only needs this level placed above or below the bar,
            // not measured against it — at the Automation tab's own precision
            // and fight ceiling, which is what every sim this tab runs uses
            const result = await this.computeCombatClear(monsterHrid, roomLevel, {
                ...this.automationSimOptions(),
                decideAgainst: targetRate,
            });
            // A cancelled probe means the search never finished, and not every
            // cancel comes through this panel's own button: the Lab Sim's Stop
            // and a fresh Combat Sim run both kill every worker without setting
            // this batch's flag. The partial bestThreshold at that point is a
            // lower bound, not the answer, and returning it had the badge
            // present it as final — so an interrupted room reports nothing.
            //
            // A probe that could not run at all (inputs still loading, a worker
            // error) is no measurement either. Scoring it as a 0% clear sent the
            // search below the real answer and stored that as the room's
            // recommendation; the time search already abandons on it.
            if (result.cancelled || result.failed) return null;
            if (result.clearChance >= targetRate) {
                bestThreshold = mid;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return bestThreshold;
    },

    /**
     * Highest skip threshold whose expected seconds per clear (failed runs
     * included) is within a target, for a skilling or enhancing room.
     *
     * Time is not monotone in room level, so this brackets and then sweeps
     * rather than bisecting blind — see {@link findHighestLevelWithinSeconds}.
     * Closed-form clears are cheap, so the sweep is long.
     * @param {string} skillHrid - Skill room
     * @param {number} targetSeconds - Time limit
     * @returns {Promise<{threshold: number, seconds: number, qualifies: boolean}|null>}
     */
    async findRecommendedThresholdSeconds(skillHrid, targetSeconds) {
        const effectiveLevel = this.getEffectiveLevel(skillHrid);
        if (!(effectiveLevel > 0)) return null;
        const isEnhancing = skillHrid === '/skills/enhancing';
        return this._searchSeconds(
            effectiveLevel,
            targetSeconds,
            async (roomLevel) => {
                const result = isEnhancing
                    ? this.computeEnhancingClear(roomLevel)
                    : this.computeSkillingClear(skillHrid, roomLevel);
                return { seconds: result?.expectedSeconds };
            },
            { sweepSteps: 48, failStreak: 14 }
        );
    },

    /**
     * Highest skip threshold whose expected seconds per clear is within a
     * target, for a combat room. Every probe is a measured simulation — a
     * decision sim stops as soon as the win rate is placed against a bar, which
     * leaves too few fights for a time figure — so these share the ordinary
     * precision-keyed cache slot with the table badges.
     * @param {string} monsterHrid - Labyrinth monster
     * @param {number} targetSeconds - Time limit
     * @returns {Promise<{threshold: number, seconds: number, qualifies: boolean}|null>}
     *   Null when cancelled or there is no combat level to anchor on
     */
    async findRecommendedThresholdSecondsCombat(monsterHrid, targetSeconds) {
        const effectiveCombatLevel = this.getPlayerEffectiveCombatLevel();
        if (!(effectiveCombatLevel > 0)) return null;
        return this._searchSeconds(
            effectiveCombatLevel,
            targetSeconds,
            async (roomLevel) => {
                if (this.simCancelled(this._recommendBatch)) return { cancelled: true };
                const result = await this.computeCombatClear(monsterHrid, roomLevel, this.automationSimOptions());
                // A sim that could not run (inputs still loading, a worker error) is no measurement:
                // abandon the search rather than score the room as never clearing
                if (result?.cancelled || result?.failed) return { cancelled: true };
                return { seconds: result?.expectedSeconds };
            },
            { sweepSteps: 14, failStreak: 5 }
        );
    },

    /**
     * Shared body of the two time searches: maps the search's room-level
     * offsets onto skip thresholds (threshold t is room effective + t − 1).
     * @private
     */
    async _searchSeconds(effectiveLevel, targetSeconds, evaluateRoom, tuning) {
        const found = await findHighestLevelWithinSeconds({
            evaluate: (delta) => evaluateRoom(Math.floor(effectiveLevel + delta)),
            // A room below level 1 does not exist; the threshold window is ±RANGE
            // Threshold t is room effective + t - 1, so the game's lowest threshold, -999, is a delta of
            // -SKIP_THRESHOLD_RANGE
            minDelta: Math.max(-SKIP_THRESHOLD_RANGE, 1 - Math.floor(effectiveLevel)),
            maxDelta: SKIP_THRESHOLD_RANGE - 1,
            targetSeconds,
            ...tuning,
        });
        if (!found) return null;
        return { threshold: found.delta + 1, seconds: found.seconds, qualifies: found.qualifies };
    },

    /**
     * A room's recommendation as a reader should see it. While a run is going
     * and its inputs have changed under it, a record written before the change
     * answers for gear that is gone, so it reads as absent until the run's
     * re-search replaces it. Every reader of the map goes through here: the
     * badges, the skip-edit autofill and Lab Sim's recommended room level.
     * @param {string} roomHrid
     * @returns {Object|undefined} The record, or undefined when none is current
     */
    getCurrentRecommendation(roomHrid) {
        const rec = this.recommendations?.get(roomHrid);
        if (!rec) return undefined;
        if (this.recommendRunning && this._recommendInputsChangedMidRun) {
            const written = this._recommendRecordSerial?.get(roomHrid) ?? -1;
            if (written < (this._recommendChangeSerial || 0)) return undefined;
        }
        return rec;
    },

    /**
     * The room level a Recommend run says this fight should be skipped to.
     *
     * The recommendation is a *threshold* — an offset — and the room it picks
     * out is `effectiveCombatLevel + threshold − 1`, the same arithmetic
     * `getCombatSkipRoomLevel` does for the threshold actually configured. What
     * makes it worth having separately is the objective behind it: a
     * recommendation is the highest offset whose rooms still clear at the
     * panel's Target Win %, where the configured one is only whatever the player
     * last typed into the automation table.
     *
     * Zero when no Recommend run has produced one for this monster — it is a
     * search over simulations and is never run on demand from here. A caller
     * wanting a level regardless falls back to the configured skip.
     *
     * @param {string} monsterHrid - Labyrinth monster
     * @returns {number} Room level, 0 when there is no recommendation
     */
    getRecommendedCombatRoomLevel(monsterHrid) {
        const rec = this.getCurrentRecommendation(monsterHrid);
        // A closest-miss from Recommend by Time is shown, not applied: it is
        // the level nearest the limit, not one that meets it
        if (rec?.qualifies === false) return 0;
        const threshold = rec?.threshold;
        if (!Number.isFinite(threshold)) return 0;

        const effectiveCombatLevel = this.getPlayerEffectiveCombatLevel();
        if (!(effectiveCombatLevel > 0)) return 0;
        return Math.max(0, Math.floor(effectiveCombatLevel + threshold - 1));
    },

    /**
     * djb2 string hash — cheap change detection for snapshot contents
     * @private
     */
    _hashString(str) {
        let hash = 5381;
        for (let i = 0; i < str.length; i++) {
            hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
        }
        return String(hash);
    },

    /**
     * Fingerprint of the settings recommendations depend on: labyrinth loadout
     * assignments and crate selections. Skip thresholds are deliberately not
     * included — changing one doesn't change what any room's recommendation is.
     * @private
     */
    _recommendSettingsFingerprint() {
        const charSetting = dataManager.characterData?.characterSetting || {};
        const parts = [];
        for (const [key, value] of Object.entries(charSetting)) {
            if (key.startsWith('labyrinthLoadout')) {
                parts.push(`${key}=${value}`);
            }
        }
        parts.sort();
        parts.push(`crates=${this.getCrateHrids().join(',')}`);
        return parts.join('|');
    },

    /**
     * The combat-level half of the fingerprint's input, as the hashed string.
     *
     * Only the seven levels the sim reads. `buildPlayerDTO` also carries the
     * fifteen skilling levels, but `Player.createFromDTO` never copies one onto
     * the simulated player, so none of them can move a combat sim's answer —
     * and hashing them would drop the whole combat cache on every skilling
     * level-up, which is minutes of sims for no change in the result.
     * @private
     */
    _combatLevelsFingerprintPart() {
        return combatLevelsPart(this._combatSkillLevels?.() ?? null);
    },

    /**
     * Fingerprint of the build a sim would run: loadout snapshot contents (gear
     * + enhancement levels), the seven combat skill levels the sim reads, the
     * equipped ability slots and the house rooms.
     * savedAt is excluded — snapshots are rebuilt with a fresh timestamp every
     * time the game re-broadcasts loadouts (e.g. when the lab equips the next
     * room's loadout), which is not a content change.
     *
     * Inputs and algorithm are pinned by {@link FINGERPRINT_SPEC}: stored
     * records key on the value, so neither may change *within a version*. The
     * value carries its version — `v3:<hash>` — so a record made under the
     * gear-only v1 or the gear+levels v2 can never match one made now, and
     * nothing pools across a change by accident.
     *
     * By default the worn ability kit drops out while every combat room is on a
     * saved loadout (no labyrinth sim reads it). A caller whose sim does fight
     * with the worn kit — a zone-context probe — passes `wornKit` so a swap of
     * worn abilities still moves the value.
     * @private
     * @param {{wornKit?: boolean}} [options]
     */
    _snapshotContentFingerprint({ wornKit = false } = {}) {
        try {
            const stored = JSON.stringify(loadoutSnapshot.snapshots || {}, (key, value) =>
                key === 'savedAt' ? undefined : value
            );
            // The stored level is not the worn level for a loadout in "highest
            // owned" mode: enhancing an item changes what it puts on without
            // changing anything above, and a sim cached against the old level
            // would otherwise outlive the upgrade that made it wrong
            const owned = dataManager.getCharacterTalismans?.() || [];
            let worn = Object.values(loadoutSnapshot.snapshots || {})
                .map((snapshot) => {
                    const gear = loadoutSnapshot
                        .resolveEquipment(snapshot)
                        .map((equip) => `${equip.itemHrid}+${equip.enhancementLevel}`)
                        .join(',');
                    // A loadout's talismans are named by id and an id outlives a reroll, so the stored
                    // snapshot cannot see one: the resolved lines go in, and only when there are some, so a
                    // character without talismans keeps the fingerprint it already has
                    const lines = resolveLoadoutTalismans(snapshot.talismanIdMap, owned)
                        .sort((x, y) => x.slotIndex - y.slotIndex)
                        .map(
                            (t) => `${t.slotIndex}:${(t.modifiers || []).map((m) => `${m.hrid}@${m.grade}`).join('+')}`
                        )
                        .join(';');
                    return lines ? `${gear}~${lines}` : gear;
                })
                .join('|');
            // A room with no usable loadout fights with the talismans slotted now; with a loadout on every room
            // the live ones are never read (and the lab's own swaps change them), so they stay out then
            const liveTalismans =
                wornKit || !this._everyCombatRoomHasLoadout?.() ? this._liveTalismanLines?.() || '' : '';
            if (liveTalismans) worn += `|live~${liveTalismans}`;
            const levels = this._combatLevelsFingerprintPart();
            const build = this._simBuildInputs?.({ wornKit }) ?? null;
            return tagFingerprint(
                this._hashString(
                    fingerprintInput({
                        stored,
                        worn,
                        levels,
                        abilities: abilitiesPart(build?.abilities ?? null),
                        houseRooms: houseRoomsPart(build?.houseRooms ?? null),
                    })
                )
            );
        } catch {
            // Unhashable → treat as changed so stale sims never survive. Still
            // version-tagged: an untagged value would read as a v1 fingerprint.
            return tagFingerprint(`err-${Date.now()}`);
        }
    },

    /**
     * Drop recommendations (and, for loadout content changes, cached sims)
     * only when the inputs they were computed from actually changed. Events
     * like setting_updated and snapshot rebuilds fire constantly — on every
     * skip-threshold edit and every lab room switch — and used to wipe
     * minutes of recommendation work for no reason.
     * @private
     * @returns {boolean} True when something was invalidated
     */
    _invalidateIfInputsChanged() {
        const settingsFp = this._recommendSettingsFingerprint();
        const snapshotFp = this._snapshotContentFingerprint();
        let stale = false;

        if (this._settingsFingerprint !== null && settingsFp !== this._settingsFingerprint) {
            stale = true;
        }
        this._settingsFingerprint = settingsFp;

        if (this._snapshotFingerprint !== null && snapshotFp !== this._snapshotFingerprint) {
            stale = true;
            // Snapshot content is not part of the combat cache key — gear
            // changes genuinely invalidate cached sims, in memory and in the
            // persisted mirror alike
            this.combatCache.clear();
            this._clearPersistedCombatCache();
        }
        this._snapshotFingerprint = snapshotFp;

        // Other gear in the blank slots of a combat room's loadout: only those rooms' answers go. Their sims stay
        // cached, under a key that names the gear, and swapping back finds them again
        const keptGear = this._keptGearSignature();
        const keptMoved = this._keptGearBaseline !== null && keptGear !== this._keptGearBaseline;
        this._keptGearBaseline = keptGear;
        let dropped = false;
        if (keptMoved && !this.recommendRunning) {
            for (const [roomHrid, rec] of [...this.recommendations]) {
                if (!roomHrid.startsWith('/monsters/')) continue;
                if ((rec.keptGear || '') === this._keptGearPart(this.getLabyrinthLoadoutId(roomHrid))) continue;
                this.recommendations.delete(roomHrid);
                dropped = true;
            }
        }

        if (stale || (keptMoved && this.recommendRunning)) {
            if (this.recommendRunning) {
                // A run in flight owns the map. Clearing it here emptied every
                // room the run had already settled — the skilling rows, written
                // in the first instant, and the combat rows before the change —
                // while the rooms after it kept writing, so the run finished
                // with only its tail on screen. In a live labyrinth this fires
                // mid-run whenever the lab swaps loadouts or a level comes in.
                // The run re-searches, at the end, every room settled before
                // the latest change: the skilling rooms, and the combat rooms
                // whose search started before it.
                this._recommendInputsChangedMidRun = true;
                this._recommendChangeSerial = (this._recommendChangeSerial || 0) + 1;
            } else {
                this.recommendations.clear();
            }
        }
        return stale || dropped;
    },

    /**
     * What a skilling room's recommendation is searched under, as one string: the skill level (with and without
     * the tea crate) and every bonus the clear chance reads.
     * @private
     * @param {string} skillHrid
     * @returns {string}
     */
    _skillingRecommendInputs(skillHrid) {
        const skillId = skillHrid.replace('/skills/', '');
        const level = dataManager.getSkills()?.find((skill) => skill.skillHrid === skillHrid)?.level || 1;
        const metrics = this.getSkillingMetrics(skillId, `/action_types/${skillId}`);
        return `${level}|${this.getEffectiveLevel(skillHrid)}|${JSON.stringify(metrics)}`;
    },

    /**
     * Search again every skilling room whose inputs moved since its recommendation was made. The fingerprints
     * `_invalidateIfInputsChanged` compares cover the combat build and the saved loadouts, so a skilling
     * level, a worn tool or a buff left the old threshold on the badge and in the skip-edit autofill. These
     * rooms are closed-form, so they are searched again rather than dropped. A run in flight owns the map and
     * calls this itself when it ends.
     * @returns {Promise<void>}
     */
    async _refreshSkillingRecommendations() {
        if (this.recommendRunning || this.recommendations.size === 0) return;
        // The latest call covers whatever an earlier one had left to do
        const serial = (this._skillRecommendSerial = (this._skillRecommendSerial || 0) + 1);
        let changed = false;
        for (const [roomHrid, rec] of [...this.recommendations]) {
            if (!roomHrid.startsWith('/skills/')) continue;
            const inputs = this._skillingRecommendInputs(roomHrid);
            if (rec.inputs === inputs) continue;
            let next;
            if (rec.basis === 'seconds') {
                const found = await this.findRecommendedThresholdSeconds(roomHrid, rec.target);
                if (serial !== this._skillRecommendSerial) return;
                next = {
                    threshold: found ? found.threshold : null,
                    qualifies: found ? found.qualifies : false,
                    seconds: found ? found.seconds : null,
                };
            } else {
                next = { threshold: this.findRecommendedThreshold(roomHrid, rec.target / 100) };
            }
            // Cleared or replaced while the search was out: a switch, a gear change or a new run
            if (this.recommendations.get(roomHrid) !== rec) continue;
            this.recommendations.set(roomHrid, { ...rec, ...next, inputs });
            changed = true;
        }
        if (changed && !this.recommendRunning) this.injectRecommendationBadges();
    },

    /**
     * The recommend panel's Target Win %, read from the input, clamped, and
     * written back to the setting.
     *
     * Persisted the same way the path panel's own threshold is: the two knobs
     * sit in the same UI and used to behave differently, the path one surviving
     * a reload and this one silently reverting to the default. The input is the
     * authority while it exists; the setting is what a fresh panel reads.
     * @returns {number} 1..100
     */
    getRecommendTargetPct() {
        const input = document.getElementById('mwi-recommend-target-rate');
        const stored = config.getSettingValue('labyrinthRecommendTargetRate', DEFAULT_RECOMMEND_TARGET_PCT);
        const pct = Math.min(100, Math.max(1, Math.floor(Number(input?.value) || stored)));
        if (input) input.value = String(pct);
        config.setSettingValue('labyrinthRecommendTargetRate', pct);
        return pct;
    },

    /**
     * The recommend panel's Target Time (s), read from the input, clamped to
     * 1..100000 and written back to the setting — the same
     * input-is-authority, setting-is-what-a-fresh-panel-reads arrangement as
     * {@link getRecommendTargetPct}.
     * @returns {number} Whole seconds
     */
    getRecommendTargetSeconds() {
        const input = document.getElementById('mwi-recommend-target-seconds');
        const stored = config.getSettingValue('labyrinthRecommendTargetSeconds', DEFAULT_RECOMMEND_TARGET_SECONDS);
        const seconds = normalizeTargetSeconds(input?.value, normalizeTargetSeconds(stored));
        if (input) input.value = String(seconds);
        config.setSettingValue('labyrinthRecommendTargetSeconds', seconds);
        return seconds;
    },

    /**
     * Start a search from a button press. If only the per-room estimate queue
     * is running, it is stopped first and its unfinished rooms (the one in
     * flight included) are remembered so they fill in again once the search is
     * done. The search's own beginSimBatch reopens the cancellation scope, so
     * the stop does not reach it.
     * @param {'winRate'|'seconds'} [basis]
     * @returns {Promise<void>}
     */
    async startRecommendations(basis = 'winRate') {
        if (this.recommendRunning) return;
        if (this.simRunning) {
            const stash = [...(this._simRetryEntries || []), ...(this._simInFlight ? [this._simInFlight] : [])];
            stash.push(...(this.simQueue || []));
            this._preemptedSims = stash;
            this.cancelRunningSims({ stop: false });
        }
        await this.runRecommendations(basis);
    },

    /**
     * Stop the per-room estimate queue without starting a search.
     */
    stopRowEstimates() {
        this._preemptedSims = [];
        this.cancelRunningSims();
        this.refreshAutomationRunningState();
    },

    /**
     * Put the rooms a search preempted back on the estimate queue.
     * @private
     */
    _resumePreemptedSims(batch) {
        const stash = this._preemptedSims || [];
        this._preemptedSims = [];
        if (this.simCancelled(batch)) {
            // A cancelled search does not bring estimates back, the rows a
            // rerender queued during it included
            this.simQueue = [];
            return;
        }
        // Rows a rerender queued during the search are already waiting; a
        // preempted row whose badge is among them is not queued twice
        const waiting = new Set((this.simQueue || []).map((entry) => entry.badge));
        for (const entry of stash) {
            if (!entry.badge?.isConnected || waiting.has(entry.badge)) continue;
            this.queueCombatSim(entry.monsterHrid, entry.roomLevel, entry.badge, entry.attempt || 0);
            waiting.add(entry.badge);
        }
        if ((this.simQueue || []).length > 0) this.processSimQueue();
    },

    /**
     * Run recommendations for all visible rooms
     * @param {'winRate'|'seconds'} [basis] - Highest threshold that still clears
     *   at the Target Win %, or the highest whose expected clear time is within
     *   the Target Time
     */
    async runRecommendations(basis = 'winRate') {
        if (this.recommendRunning) return;
        this.recommendRunning = true;
        const batch = this.beginSimBatch();
        this._recommendBatch = batch;
        const epoch = this.simEpoch();
        this.refreshAutomationRunningState();
        this.recommendations.clear();
        // The combat cache is deliberately kept. A search run does not make a
        // cached sim wrong — only a gear change does, and
        // _invalidateIfInputsChanged already clears both layers for that.
        // Clearing it here threw away the sims just read back off disk and,
        // because _persistCombatCacheEntry rebuilds the stored list from what
        // is still in the Map, the next completed sim wrote that empty Map back
        // out — so one Recommend press also evicted the whole persisted cache.
        // Anchor the invalidation baselines to the state this run computes from
        this._settingsFingerprint = this._recommendSettingsFingerprint();
        this._snapshotFingerprint = this._snapshotContentFingerprint();
        this._keptGearBaseline = this._keptGearSignature();

        const bySeconds = basis === 'seconds';
        this._recommendTargetPct = this.getRecommendTargetPct();
        const targetRate = this._recommendTargetPct / 100;
        const targetSeconds = bySeconds ? this.getRecommendTargetSeconds() : 0;
        // Stamped on every record so a badge, an autofill or a Lab Sim read can
        // say which question the number answers
        const basisKey = recommendationBasisKey(
            bySeconds ? 'seconds' : 'winRate',
            bySeconds ? targetSeconds : this._recommendTargetPct
        );
        this._recommendBasis = bySeconds ? 'seconds' : 'winRate';

        this._recommendInputsChangedMidRun = false;
        this._recommendChangeSerial = 0;
        /** room -> the change serial its record was computed under */
        this._recommendRecordSerial = new Map();
        /** combat room -> the change serial its search started under */
        const combatSearchedAt = new Map();

        const secondsRecord = (found) => ({
            threshold: found ? found.threshold : null,
            basis: 'seconds',
            basisKey,
            target: targetSeconds,
            qualifies: found ? found.qualifies : false,
            seconds: found ? found.seconds : null,
        });
        // Skilling rooms are closed-form: no sims, nothing to cancel
        const searchSkillRoom = async (roomHrid) => {
            const startedAt = this._recommendChangeSerial;
            const inputs = this._skillingRecommendInputs(roomHrid);
            if (bySeconds) {
                const found = await this.findRecommendedThresholdSeconds(roomHrid, targetSeconds);
                if (this.simEpoch() !== epoch) return;
                this.recommendations.set(roomHrid, { ...secondsRecord(found), inputs });
                this._recommendRecordSerial.set(roomHrid, startedAt);
                return;
            }
            this._recommendRecordSerial.set(roomHrid, startedAt);
            this.recommendations.set(roomHrid, {
                threshold: this.findRecommendedThreshold(roomHrid, targetRate),
                basis: 'winRate',
                basisKey,
                target: this._recommendTargetPct,
                inputs,
            });
        };

        // One combat room's search; false when the batch was cancelled or torn down
        const searchCombatRoom = async (roomHrid) => {
            const startedAt = this._recommendChangeSerial;
            combatSearchedAt.set(roomHrid, startedAt);
            // What the room's loadout keeps on in its blank slots, which this answer is for
            const keptGear = this._keptGearPart(this.getLabyrinthLoadoutId(roomHrid));
            if (bySeconds) {
                const found = await this.findRecommendedThresholdSecondsCombat(roomHrid, targetSeconds);
                if (this.simCancelled(this._recommendBatch) || this.simEpoch() !== epoch) return false;
                // An interrupted combat room reports nothing, as win-rate does — and a retry
                // that could not run drops the record it was retrying, rather than leave a
                // threshold for the inputs that changed
                if (found) {
                    this.recommendations.set(roomHrid, { ...secondsRecord(found), keptGear });
                    this._recommendRecordSerial.set(roomHrid, startedAt);
                } else this.recommendations.delete(roomHrid);
                return true;
            }
            const threshold = await this.findRecommendedThresholdCombat(roomHrid, targetRate);
            if (this.simCancelled(this._recommendBatch) || this.simEpoch() !== epoch) return false;
            this.recommendations.set(roomHrid, {
                threshold,
                basis: 'winRate',
                basisKey,
                target: this._recommendTargetPct,
                keptGear,
            });
            this._recommendRecordSerial.set(roomHrid, startedAt);
            return true;
        };

        const cells = document.querySelectorAll('[class*="LabyrinthPanel_skipThreshold"]');
        const rooms = [];

        for (const cell of cells) {
            const roomHrid = this.extractRoomHrid(cell);
            if (!roomHrid) continue;
            const isSkill = roomHrid.startsWith('/skills/');
            const isMonster = roomHrid.startsWith('/monsters/');
            if (!isSkill && !isMonster) continue;
            rooms.push({ roomHrid, isSkill });
        }

        const totalRooms = rooms.length;
        let completed = 0;

        try {
            for (const { roomHrid, isSkill } of rooms) {
                // Cancelling a batch has to stop the queue of rooms behind the
                // one being simulated, not only that room's sim
                if (this.simCancelled(this._recommendBatch) || this.simEpoch() !== epoch) break;
                if (isSkill) {
                    await searchSkillRoom(roomHrid);
                } else {
                    this.refreshAutomationRunningState(completed + 1, totalRooms);
                    if (!(await searchCombatRoom(roomHrid))) break;
                }
                completed++;
            }
            // The inputs moved under the run. Every room settled before the latest
            // change answers for the old inputs: the skilling rooms (closed-form,
            // settled in the first instant) and the combat rooms whose search
            // started before it are searched again against what is current now,
            // so one run never mixes thresholds from two sets of gear.
            // Repeated until a whole pass completes without the inputs moving again, bounded so
            // inputs that keep changing (a lab cycling loadouts) cannot hold the run open forever
            let skillSerial = 0;
            for (let pass = 0; pass < 3; pass++) {
                if (
                    !this._recommendInputsChangedMidRun ||
                    this.simCancelled(this._recommendBatch) ||
                    this.simEpoch() !== epoch
                )
                    break;
                const latest = this._recommendChangeSerial;
                if (skillSerial === latest) break;
                let aborted = false;
                for (const { roomHrid, isSkill } of rooms) {
                    if (this.simCancelled(this._recommendBatch) || this.simEpoch() !== epoch) {
                        aborted = true;
                        break;
                    }
                    if (isSkill) {
                        if (this.recommendations.has(roomHrid)) await searchSkillRoom(roomHrid);
                    } else if (combatSearchedAt.has(roomHrid) && combatSearchedAt.get(roomHrid) < latest) {
                        this.refreshAutomationRunningState(completed, totalRooms);
                        if (!(await searchCombatRoom(roomHrid))) {
                            aborted = true;
                            break;
                        }
                    }
                }
                skillSerial = latest;
                // A whole pass with the inputs holding still: every record now answers for them
                if (!aborted && this._recommendChangeSerial === latest) {
                    this._recommendInputsChangedMidRun = false;
                    break;
                }
                if (aborted) break;
            }
        } finally {
            // Nothing here belongs to a run the feature was torn down under: the
            // flag has already been cleared by `disable()` and reclaimed by the
            // arriving character, and the button is that character's button.
            if (this.simEpoch() === epoch) {
                // The inputs changed and the recovery never finished (cancelled, or still moving
                // after its last pass): what was settled before the latest change answers for
                // gear that is gone, so it is dropped rather than shown as current
                if (this._recommendInputsChangedMidRun) {
                    const latest = this._recommendChangeSerial;
                    for (const { roomHrid, isSkill } of rooms) {
                        const stale = isSkill || (combatSearchedAt.get(roomHrid) ?? -1) < latest;
                        if (stale) this.recommendations.delete(roomHrid);
                    }
                }
                this.recommendRunning = false;
                this._recommendBatch = null;
                this._recommendInputsChangedMidRun = false;
                this.refreshAutomationRunningState();
            }
        }
        // Whatever the run did settle stays on screen — a cancelled batch keeps
        // the rooms it got through rather than throwing the work away. A torn
        // down one has nothing on screen to keep: drawing here would paint this
        // character's thresholds onto the next one's table.
        if (this.simEpoch() !== epoch) return;
        this.injectRecommendationBadges();
        this._resumePreemptedSims(batch);
        // A level or a tool that moved during the run is no change of combat build, so the run did not see it
        await this._refreshSkillingRecommendations();
    },

    /**
     * The Automation tab's Recommend button, in whichever of its two roles it
     * is currently in: it starts a run, and while one is going it stops it.
     * Also covers the badge queue behind the per-room table, so a long uncapped
     * batch there is cancellable too.
     * @param {number} [done] - Rooms started so far, for the progress hint
     * @param {number} [total] - Rooms in this run
     */
    refreshAutomationRunningState(done = 0, total = 0) {
        const button = document.querySelector(`.${RECOMMEND_CONTROLS_CLASS} .${RECOMMEND_CONTROLS_CLASS}-run`);
        const secondsButton = document.querySelector(`.${RECOMMEND_CONTROLS_CLASS} .${RECOMMEND_SECONDS_BUTTON_CLASS}`);
        if (!button && !secondsButton) return;
        // Only a search occupies the buttons. The row-estimate queue behind the
        // table is preempted by a press, so it never turns Recommend into Cancel
        const running = !!this.recommendRunning;
        // The button that started a time batch becomes its Cancel; every other
        // run state keeps the original button as the Cancel, and the time
        // button is disabled so a second batch cannot start on top of it
        const timeRun = !!this.recommendRunning && this._recommendBasis === 'seconds';
        const hint = total > 0 ? ` (${done}/${total})` : '';
        const stopButton = document.querySelector(`.${RECOMMEND_CONTROLS_CLASS} .${STOP_ESTIMATES_CLASS}`);
        if (stopButton) {
            // Shown while only the row queue is running: a long uncapped batch
            // must be stoppable without starting a search
            stopButton.style.display = this.simRunning && !this.recommendRunning && !this.simCancelled() ? '' : 'none';
        }
        if (button) {
            if (running && !timeRun) {
                button.textContent = `Cancel${hint}`;
                button.title = 'Stop the run. Rooms already simulated keep their results.';
            } else {
                button.textContent = 'Recommend';
                button.title =
                    'Search every room for the highest skip threshold that still clears at the target win rate';
            }
            button.disabled = timeRun;
        }
        if (secondsButton) {
            if (timeRun) {
                secondsButton.textContent = `Cancel${hint}`;
                secondsButton.title = 'Stop the run. Rooms already simulated keep their results.';
            } else {
                secondsButton.textContent = 'Recommend by Time';
                secondsButton.title =
                    'Search every room for the highest skip threshold whose expected time per clear, ' +
                    'failed runs included, is within the target time';
            }
            secondsButton.disabled = running && !timeRun;
        }
    },

    /**
     * Inject recommendation badges onto visible cells
     */
    injectRecommendationBadges() {
        document.querySelectorAll(`.${RECOMMEND_CLASS}`).forEach((el) => el.remove());
        if (this.recommendations.size === 0) return;

        const cells = document.querySelectorAll('[class*="LabyrinthPanel_skipThreshold"]');
        for (const cell of cells) {
            const roomHrid = this.extractRoomHrid(cell);
            if (!roomHrid) continue;

            const rec = this.getCurrentRecommendation(roomHrid);
            if (!rec || rec.threshold === null) continue;

            const isSkill = roomHrid.startsWith('/skills/');
            const currentThreshold = isSkill ? this.getSkipThreshold(roomHrid) : this.getCombatSkipThreshold(roomHrid);

            const badge = document.createElement('span');
            badge.className = RECOMMEND_CLASS;
            badge.style.cssText = 'font-size:0.7rem; white-space:nowrap; font-weight:bold;';
            // A best threshold still sitting on the search window's top edge is
            // the clamp, not a measurement — every probed room cleared, so the
            // real answer is "at least this". Shown as ≥ rather than as a number
            // the search never actually placed.
            const atCeiling = rec.threshold >= SKIP_THRESHOLD_RANGE;
            badge.textContent = `Rec: ${atCeiling ? '≥' : ''}${rec.threshold >= 0 ? '+' : ''}${rec.threshold}`;

            // Four states, not three. Sitting below the recommendation used to
            // share the color of sitting exactly on it, which hid the one case
            // that is costing you rooms rather than risking them: a threshold
            // under the recommendation skips fights you would have cleared.
            // Above it is the opposite error and is graded by how far.
            const gap = currentThreshold - rec.threshold;
            const bySeconds = rec.basis === 'seconds';
            const target = bySeconds
                ? `${rec.target}s expected clear time`
                : `≥${this._recommendTargetPct}% clear rate`;
            let note;
            if (bySeconds && rec.qualifies === false) {
                badge.style.color = '#d9534f';
                const took = Number.isFinite(rec.seconds) ? `${rec.seconds}s` : 'never clearing';
                note = `No level meets the ${target}; this is the closest (${took})`;
            } else if (gap === 0) {
                badge.style.color = '#00c896';
                note = `On the recommendation for a ${target}`;
            } else if (gap < 0) {
                badge.style.color = '#5aa9e6';
                note =
                    `${-gap} below the recommendation — safe, but skipping rooms that would have ` +
                    `cleared at a ${target}`;
            } else if (gap <= 10) {
                badge.style.color = '#f0ad4e';
                note = `${gap} above the recommendation — fighting rooms below a ${target}`;
            } else {
                badge.style.color = '#d9534f';
                note = `${gap} above the recommendation — well below a ${target}`;
            }
            badge.title = this._recommendationTooltip(roomHrid, rec, currentThreshold, note, target);

            getAnnotationContainer(cell).appendChild(badge);
        }
    },

    /**
     * Hover text for a recommendation badge. A skilling row shows its working —
     * the room the recommended trigger maps to (and why it is trigger − 1 above
     * you), the effective level, the success formula, the clear, and the crates
     * behind it — the same breakdown the Lab Sim's Skilling tab now gives. A
     * combat row keeps the short form: its clear rate is an async simulation, not
     * a closed-form formula, so there is nothing to spell out here.
     * @private
     */
    _recommendationTooltip(roomHrid, rec, currentThreshold, note, target) {
        const atCeiling = rec.threshold >= SKIP_THRESHOLD_RANGE;
        const head =
            `Recommended skip trigger for a ${target}: ` +
            `${atCeiling ? 'at least ' : ''}${rec.threshold >= 0 ? '+' : ''}${rec.threshold}`;
        const ceilingNote = atCeiling
            ? `Every room searched cleared — the search hit the top of its ±${SKIP_THRESHOLD_RANGE} window, ` +
              `so the true trigger may be higher`
            : null;
        const tail = `Currently set to ${currentThreshold}. ${note}.`;
        if (!roomHrid.startsWith('/skills/')) {
            return [head, ceilingNote, tail].filter(Boolean).join('\n');
        }

        const lines = [head];
        if (ceilingNote) lines.push(ceilingNote);
        const effLevel = this.getEffectiveLevel(roomHrid);
        if (Number.isFinite(effLevel) && Number.isFinite(rec.threshold)) {
            const room = Math.floor(effLevel + rec.threshold - 1);
            lines.push(
                `At ${rec.threshold >= 0 ? '+' : ''}${rec.threshold}: room ${room} — the hardest room you still fight`
            );
            lines.push(
                `  a room is skipped once it's ≥${rec.threshold} above you (≥${effLevel + rec.threshold}), so ${room} is the top`
            );
            const isEnhancing = roomHrid === '/skills/enhancing';
            const result =
                room > 0
                    ? isEnhancing
                        ? this.computeEnhancingClear(room)
                        : this.computeSkillingClear(roomHrid, room)
                    : null;
            if (result && isEnhancing) {
                // An enhancing room is a run of attempts that must reach a target level, not a
                // progress bar: the ordinary skilling success formula would quote the wrong chance
                const bonus = Number(result.effectiveLevel) - Number(result.baseLevel);
                lines.push(
                    `Effective level ${result.effectiveLevel} = base ${result.baseLevel}${bonus ? ` + ${+bonus.toFixed(2)} buffs` : ''}`
                );
                // The model's own terms: base (0.8, 0.7 on the test server) × (1 + level bonus + gear bonus), held to 5%–100%
                const lb = Number(result.levelBonus) || 0;
                const sb = Number(result.successBonus) || 0;
                const base = Number(result.successBase) || 0.8;
                const raw = base * (1 + lb + sb);
                const limited = Math.abs(raw - (result.successChance || 0)) > 1e-9;
                lines.push(
                    `Success = ${base} × (1 ${lb >= 0 ? '+' : '−'} ${Math.abs(lb * 100).toFixed(1)}%` +
                        `${sb ? ` + ${(sb * 100).toFixed(1)}% gear` : ''}) = ${((result.successChance || 0) * 100).toFixed(1)}%` +
                        `${limited ? ' (limited to 5%–100%)' : ''}`
                );
                lines.push(
                    `${result.attempts} attempts to reach +${result.targetLevel} in the room` +
                        `${result.doubleChance ? ` (${(result.doubleChance * 100).toFixed(1)}% double)` : ''}`
                );
                lines.push(`Clear ${((result.clearChance || 0) * 100).toFixed(1)}% at that room`);
            } else if (result) {
                const bonus = Number(result.skillLevelBonus) || 0;
                lines.push(
                    `Effective level ${result.effectiveLevel} = base ${result.baseLevel}${bonus ? ` + ${+bonus.toFixed(2)} buffs` : ''}`
                );
                const lb = Number(result.levelBonus) || 0;
                const sb = Number(result.successBonus) || 0;
                const base = Number(result.successBase) || 0.8;
                const limited = Math.abs(base * (1 + lb + sb) - (result.successChance || 0)) > 1e-9;
                lines.push(
                    `Success = ${base} × (1 ${lb >= 0 ? '+' : '−'} ${Math.abs(lb * 100).toFixed(1)}%` +
                        `${sb ? ` + ${(sb * 100).toFixed(1)}% gear` : ''}) = ${((result.successChance || 0) * 100).toFixed(1)}%` +
                        `${limited ? ' (limited to 5%–100%)' : ''}`
                );
                lines.push(`Clear ${((result.clearChance || 0) * 100).toFixed(1)}% at that room`);
            }
        }
        const crates = this._equippedCrateSummary();
        if (crates) lines.push(`Crates: ${crates}`);
        lines.push(tail);
        return lines.join('\n');
    },

    /**
     * The equipped tea crate tier as "Expert tea", for the skilling recommendation
     * tooltip's crate line. Only the tea crate reaches a skilling room; the coffee
     * and food crates are combat-only, so naming them would claim they contributed.
     * @private
     */
    _equippedCrateSummary() {
        return [labyrinthCratesInForce(dataManager.characterData).tea]
            .map((hrid) => {
                const match = /\/items\/(\w+?)_(tea|coffee|food)_crate/.exec(hrid || '');
                return match ? `${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}` : '';
            })
            .filter(Boolean)
            .join(' · ');
    },

    /**
     * Inject recommend controls (button + target input) into the automation panel
     */
    injectRecommendControls() {
        const defaultRate = config.getSettingValue('labyrinthRecommendTargetRate', DEFAULT_RECOMMEND_TARGET_PCT);

        if (document.querySelector(`.${RECOMMEND_CONTROLS_CLASS}`)) {
            const rateInput = document.getElementById('mwi-recommend-target-rate');
            // The setting is the source of truth, so re-injection just resyncs
            // to it. A `userEdited` flag used to be set on the first keystroke
            // and never cleared, which pinned the input to that session's value
            // and made every later change to the setting invisible here. Edits
            // now write straight through to the setting, so the only thing left
            // to protect is a field being typed into right now.
            if (rateInput && document.activeElement !== rateInput) rateInput.value = defaultRate;
            const secondsInput = document.getElementById('mwi-recommend-target-seconds');
            if (secondsInput && document.activeElement !== secondsInput) {
                secondsInput.value = String(
                    normalizeTargetSeconds(
                        config.getSettingValue('labyrinthRecommendTargetSeconds', DEFAULT_RECOMMEND_TARGET_SECONDS)
                    )
                );
            }
            const precisionInput = document.getElementById('mwi-automation-sim-precision');
            if (precisionInput && document.activeElement !== precisionInput) {
                precisionInput.value = String(this.getAutomationSimPrecisionPct());
            }
            this.refreshAutomationRunningState();
            return;
        }

        const table = document.querySelector('[class*="LabyrinthPanel_automationTable"]');
        if (!table) return;

        const container = document.createElement('div');
        container.className = RECOMMEND_CONTROLS_CLASS;
        container.style.cssText =
            'display:flex; align-items:center; gap:8px; margin-bottom:6px; font-size:0.8rem; flex-wrap:wrap;';

        const inputStyle =
            'width:50px; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:2px 4px; font-size:0.75rem; text-align:center;';
        const labelStyle = 'color:#888; font-size:0.75rem; white-space:nowrap;';

        const rateLabel = document.createElement('span');
        rateLabel.style.cssText = labelStyle;
        rateLabel.textContent = 'Target Win %';

        const rateInput = document.createElement('input');
        rateInput.type = 'number';
        rateInput.id = 'mwi-recommend-target-rate';
        rateInput.min = '1';
        rateInput.max = '100';
        rateInput.step = '1';
        rateInput.value = defaultRate;
        rateInput.style.cssText = inputStyle;
        rateInput.title =
            'Recommendations pick the highest skip threshold whose rooms still clear at least this often. ' +
            'Saved as you change it, so it survives a reload.';
        // Persist on commit rather than on every keystroke: typing "7" on the
        // way to "70" should not store 7
        rateInput.addEventListener('change', () => this.getRecommendTargetPct());

        const secondsLabel = document.createElement('span');
        secondsLabel.style.cssText = labelStyle;
        secondsLabel.textContent = 'Target time (s)';

        const secondsInput = document.createElement('input');
        secondsInput.type = 'number';
        secondsInput.id = 'mwi-recommend-target-seconds';
        secondsInput.min = String(MIN_RECOMMEND_TARGET_SECONDS);
        secondsInput.max = String(MAX_RECOMMEND_TARGET_SECONDS);
        secondsInput.step = '1';
        secondsInput.value = String(
            normalizeTargetSeconds(
                config.getSettingValue('labyrinthRecommendTargetSeconds', DEFAULT_RECOMMEND_TARGET_SECONDS)
            )
        );
        secondsInput.style.cssText = inputStyle.replace('width:50px', 'width:64px');
        secondsInput.title =
            'Recommend by Time picks the highest skip threshold whose expected seconds per clear, ' +
            'failed runs included, is within this. If no level qualifies it shows the closest miss. ' +
            'Saved as you change it.';
        secondsInput.addEventListener('change', () => this.getRecommendTargetSeconds());

        // The Automation tab's own precision. The per-room table and the floor
        // map ask different questions — the table is a plan and is worth
        // waiting longer for — and they used to share one number, so tightening
        // the plan also slowed every tile badge down. Left empty it follows the
        // map's setting, which is exactly what it did before this existed.
        const precisionLabel = document.createElement('span');
        precisionLabel.style.cssText = labelStyle;
        precisionLabel.textContent = 'Precision ±';

        const precisionInput = document.createElement('input');
        precisionInput.type = 'number';
        precisionInput.id = 'mwi-automation-sim-precision';
        precisionInput.min = '0.1';
        precisionInput.max = '10';
        precisionInput.step = '0.5';
        precisionInput.value = String(this.getAutomationSimPrecisionPct());
        precisionInput.style.cssText = inputStyle;
        precisionInput.title =
            'How tightly this tab pins a room down before its sim stops, in percentage points. ' +
            'Separate from the floor map’s precision, and saved as you change it.';
        precisionInput.addEventListener('change', () => {
            const n = Math.min(10, Math.max(0.1, Number(precisionInput.value) || this.getSimPrecisionPct()));
            precisionInput.value = String(n);
            config.setSettingValue('labyrinthSimPrecision', n);
        });

        const uncappedButton = document.createElement('button');
        uncappedButton.id = 'mwi-automation-uncapped';
        uncappedButton.textContent = 'Uncapped';
        uncappedButton.title =
            'Off: a room’s sim stops after the standard fight budget even if its clear chance is ' +
            'still loose, and the result is marked "(capped)". On: this tab’s sims keep going until ' +
            'the precision above is met, bounded by a safety backstop of 100× the normal budget. ' +
            'Slow, and cancellable at any time.';
        const syncUncapped = () => {
            const on = this.getAutomationUncapped();
            uncappedButton.style.cssText =
                'padding:2px 10px; cursor:pointer; font-size:0.75rem; border-radius:4px; border:1px solid #555; ' +
                `background:${on ? '#2f6b4f' : '#333'}; color:${on ? '#e8fff2' : '#ccc'};`;
            uncappedButton.setAttribute('aria-pressed', on ? 'true' : 'false');
        };
        uncappedButton.addEventListener('click', () => {
            // One stopping rule for every labyrinth sim; this button is a view
            // onto it rather than a setting of its own
            config.setSettingValue('labyrinthSimCaps', this.getAutomationUncapped() ? 'capped' : 'precision');
            syncUncapped();
        });
        syncUncapped();

        const button = document.createElement('button');
        button.className = `${RECOMMEND_CONTROLS_CLASS}-run`;
        button.textContent = 'Recommend';
        button.style.cssText =
            'padding:2px 10px; cursor:pointer; font-size:0.75rem; border-radius:4px; border:1px solid #555; background:#333; color:#ccc;';
        // The same button stops the run it started — an uncapped batch across
        // every room can take a very long time, and there is nowhere else the
        // stop would obviously belong
        button.addEventListener('click', () => {
            if (this.recommendRunning) {
                this.cancelRunningSims();
                this.refreshAutomationRunningState();
            } else {
                this.startRecommendations();
            }
        });

        const secondsButton = document.createElement('button');
        secondsButton.className = RECOMMEND_SECONDS_BUTTON_CLASS;
        secondsButton.textContent = 'Recommend by Time';
        secondsButton.style.cssText = button.style.cssText;
        // Starts a time run, and while that one is going it stops it
        secondsButton.addEventListener('click', () => {
            if (this.recommendRunning) {
                this.cancelRunningSims();
                this.refreshAutomationRunningState();
            } else {
                this.startRecommendations('seconds');
            }
        });

        container.appendChild(rateLabel);
        container.appendChild(rateInput);
        container.appendChild(secondsLabel);
        container.appendChild(secondsInput);
        container.appendChild(precisionLabel);
        container.appendChild(precisionInput);
        container.appendChild(uncappedButton);
        container.appendChild(button);
        const stopButton = document.createElement('button');
        stopButton.className = STOP_ESTIMATES_CLASS;
        stopButton.textContent = 'Stop estimates';
        stopButton.title = 'Stop filling in the per-room estimates. Rooms already estimated keep their numbers.';
        stopButton.style.cssText = button.style.cssText;
        stopButton.style.display = 'none';
        stopButton.addEventListener('click', () => this.stopRowEstimates());

        container.appendChild(secondsButton);
        container.appendChild(stopButton);
        table.parentNode.insertBefore(container, table);
        this.refreshAutomationRunningState();
    },
};
