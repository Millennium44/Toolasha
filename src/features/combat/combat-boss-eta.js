/**
 * Combat Boss ETA
 * Injects a "battles left / time left until the boss is defeated" chip next
 * to the battle counter in the top-left header panel, for combat zones that
 * cycle a boss every N battles.
 *
 * N (`battlesPerBoss`) comes from the zone's `combatZoneInfo.fightInfo` — the
 * same field `combat-sim/engine/zone.js` reads for the offline simulator, and
 * `utils/combat-drop-model.js` / `utils/expected-kills.js` read for drop and
 * kill modelling. The current battle number comes from `battleId` on the
 * `new_battle` websocket message, falling back to parsing the battle counter
 * span's own text (`combat-battle-counter.js`) when a message ever omits it.
 *
 * Rolling averages of the last several inter-battle gaps (time between
 * consecutive `new_battle` messages), boss fights kept apart from the rest,
 * estimate how long a battle takes in the current zone; see `utils/boss-eta.js` for the arithmetic and the outlier
 * cutoff. The average — and the battle-number tracking — resets on a zone (or
 * tier) change, on combat ending, and on a character switch, so one
 * character's pace never leaks into another's estimate.
 *
 * Target: same `Header_actionName` row the battle counter injects into, so
 * this reuses its `domObserver` watch point.
 */

import webSocketHook from '../../core/websocket.js';
import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import {
    battlesToBoss,
    wavesToDungeonBoss,
    addBattleGap,
    averageBattleMs,
    formatBossEta,
    bossEtaTooltip,
    DEFAULT_MAX_BOSS_GAP_MS,
} from '../../utils/boss-eta.js';
import { battleOpening, battleSpan } from '../../utils/fight-clock.js';
import { compareActionQueueOrder, runningCombatAction } from '../../utils/combat-actions.js';
import { isLabyrinthFightActive } from './labyrinth-activity.js';

const ETA_ID = 'mwi-boss-eta';
const BOSS_MAX_SAMPLES = 3;

// Same in-place-re-render recovery as the battle counter, and for the same
// reason a poll rather than a mutation watcher: the watcher variant fed back
// on the game's ticking header and froze the tab (the 854c04f8 revert).
const REINJECT_POLL_MS = 1500;
const ACTION_NAME_SELECTOR = '[class*="Header_actionName"]';
const CURRENT_ACTION_SELECTOR = '[class*="Header_currentAction"]';
// The battle counter's own span — read only as a fallback when a new_battle
// message ever arrives without a battleId.
const BATTLE_COUNTER_ID = 'mwi-battle-counter';
const BATTLE_ID_TEXT_RE = /Battle #(\d+)/;

// Phone width: the header row is ~220 px, so the battle number steps aside for
// the countdown (kept in the DOM, the fallback above still reads it), the zone
// name keeps its room, and the chip is what truncates — the header never grows.
// Installed only while the chip is on screen, so a dungeon or labyrinth, where
// there is no chip, keeps its counter. Same breakpoint as MARKET_MOBILE_QUERY.
const STYLE_ID = 'mwi-boss-eta-style';
const PHONE_QUERY = '(max-width: 768px)';
const PHONE_CSS = `@media ${PHONE_QUERY} {
    ${ACTION_NAME_SELECTOR}:has(#${ETA_ID}) #${BATTLE_COUNTER_ID} { display: none; }
    ${ACTION_NAME_SELECTOR}:has(#${ETA_ID}) [class*="Header_displayName"] { flex-shrink: 0; }
    #${ETA_ID} { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
}`;

function ensurePhoneStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = PHONE_CSS;
    document.head.appendChild(style);
}

function removePhoneStyle() {
    document.getElementById(STYLE_ID)?.remove();
}

class CombatBossEta {
    constructor() {
        this.initialized = false;
        this.newBattleHandler = null;
        this._onActionsUpdated = null;
        this._onCharacterSwitching = null;
        this.unregisterObserver = null;

        this._resetTracking();
        this.timers = createTimerRegistry();
    }

    _resetTracking() {
        this.zoneKey = null;
        this.battlesPerBoss = 0;
        this.hasBossCycle = false;
        this.battleNumber = 0;
        // Dungeon mode: the boss is the final wave, so there is no cadence to
        // divide — just the current wave out of maxWaves, read off new_battle.
        this.isDungeon = false;
        this.currentWave = 0;
        this.maxWaves = 0;
        // The opening of the battle being timed, null before one is seen
        this.lastOpening = null;
        this.combatStartTime = null;
        this.samples = [];
        this.bossSamples = [];
        // Id of the queue action the last new_battle belonged to; see _checkCombatEnded
        this.combatActionId = null;
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting('combatBossEta')) return;

        this.newBattleHandler = (data) => this._onNewBattle(data);
        webSocketHook.on('new_battle', this.newBattleHandler);

        this._onActionsUpdated = (data) => this._checkCombatEnded(data);
        dataManager.on('actions_updated', this._onActionsUpdated);

        this._onCharacterSwitching = () => this._reset();
        dataManager.on('character_switching', this._onCharacterSwitching);

        this.unregisterObserver = domObserver.onClass('CombatBossEta', 'Header_actionName', () =>
            this._injectOrUpdate()
        );

        // See REINJECT_POLL_MS above.
        this.timers.registerInterval(
            setInterval(() => {
                if (this.battleNumber > 0 || document.getElementById(ETA_ID)) {
                    this._injectOrUpdate();
                }
            }, REINJECT_POLL_MS)
        );

        this.initialized = true;
    }

    _reset() {
        this._resetTracking();
        document.getElementById(ETA_ID)?.remove();
        removePhoneStyle();
    }

    _checkCombatEnded(data) {
        const combatEnded = data.endCharacterActions?.some(
            (a) => a.isDone && a.actionHrid?.startsWith('/actions/combat/')
        );
        const hasCombatAction = data.endCharacterActions?.some(
            (a) => !a.isDone && a.actionHrid?.startsWith('/actions/combat/')
        );
        const hasNewNonCombatAction = data.endCharacterActions?.some(
            (a) => !a.isDone && !a.actionHrid?.startsWith('/actions/combat/') && a.currentCount === 0
        );

        // The delta names only actions that changed, so a queued zone being removed
        // or a cooking action queued behind the fight trips both tests above. The
        // merged queue says whether the fight that sent the last new_battle still runs.
        const running = runningCombatAction(dataManager.getCurrentActions());
        const sameFightRunning = this.combatActionId != null && running?.id === this.combatActionId;

        if ((combatEnded || (hasNewNonCombatAction && !hasCombatAction)) && !sameFightRunning) {
            this._reset();
            return;
        }

        // Mirror the battle counter: re-evaluate on any action change even
        // when none of the above matched, since React can swap the header's
        // text in place without the class observer firing.
        this._injectOrUpdate();
    }

    _onNewBattle(data) {
        const actions = dataManager.getCurrentActions() || [];
        // The running zone is the lowest-ordinal unfinished combat action, not
        // the first in array order: a requeued repeat sits first with a higher
        // ordinal, and reading it printed a queued normal zone's cadence on a
        // dungeon ("9 to boss" on a 50-wave dungeon).
        const combatAction = runningCombatAction(actions);
        this.combatActionId = combatAction?.id ?? null;
        const zoneDetail = combatAction ? dataManager.getActionDetails(combatAction.actionHrid) : null;
        const zoneInfo = zoneDetail?.combatZoneInfo;
        const fightInfo = zoneInfo?.fightInfo;

        // Tier is a separate field on the action, not part of the hrid — two
        // tiers of the same zone share battlesPerBoss but not battle pacing,
        // so both are part of the identity the rolling average is keyed on.
        // A member joining or leaving changes the pace as much as a new tier does
        const party = Object.values(data?.players || {})
            .map((player) => player?.character?.id ?? player?.name)
            .sort()
            .join(',');
        const zoneKey = combatAction
            ? `${combatAction.actionHrid}:${combatAction.difficultyTier ?? ''}:${party}`
            : null;
        if (zoneKey !== this.zoneKey) {
            this.zoneKey = zoneKey;
            this.samples = [];
            this.bossSamples = [];
            this.lastOpening = null;
        }
        // The gap this message closes is the previous battle's duration
        const previousBattle = this.battleNumber;
        const previousWave = this.currentWave;

        const battlesPerBoss = Number(fightInfo?.battlesPerBoss) || 0;
        const hasBossSpawns = Array.isArray(fightInfo?.bossSpawns) && fightInfo.bossSpawns.length > 0;

        // A dungeon has no boss cadence — its boss is the last of maxWaves — so
        // it is tracked by wave number (off new_battle) instead of the cycle.
        this.isDungeon = zoneInfo?.isDungeon === true;
        this.maxWaves = this.isDungeon ? Number(zoneInfo?.dungeonInfo?.maxWaves) || 0 : 0;
        this.currentWave = this.isDungeon ? Number(data?.wave) || 0 : 0;

        this.hasBossCycle = !this.isDungeon && hasBossSpawns && battlesPerBoss > 0;
        this.battlesPerBoss = battlesPerBoss;

        let battleNumber = Number(data?.battleId) || 0;
        if (!battleNumber) {
            const counterText = document.getElementById(BATTLE_COUNTER_ID)?.textContent || '';
            const match = BATTLE_ID_TEXT_RE.exec(counterText);
            battleNumber = match ? Number(match[1]) : 0;
        }
        this.battleNumber = battleNumber;

        // The same battle sent again (a reconnect) is still being fought: its clock runs on from the first message.
        // A restarted fight can carry the same number (battle 1 twice), but not the same start.
        const combatStartTime = data?.combatStartTime ?? null;
        const sameBattle =
            Number(data?.battleId) > 0 &&
            battleNumber === previousBattle &&
            this.currentWave === previousWave &&
            combatStartTime === this.combatStartTime;
        this.combatStartTime = combatStartTime;

        const opening = battleOpening(data, Date.now());
        if (this.lastOpening === null) {
            this.lastOpening = opening;
        } else if (!sameBattle) {
            // The game's own spawn times where the page was behind: battles queued by a frozen tab arrive
            // milliseconds apart, and three of them would fill the whole boss average
            this._addGap(battleSpan(this.lastOpening, opening), previousBattle, previousWave);
            this.lastOpening = opening;
        }

        this._injectOrUpdate();
    }

    /**
     * File a finished battle's duration under boss or normal fights.
     * @param {number} gapMs
     * @param {number} previousBattle - Number of the battle the gap timed
     * @param {number} previousWave - Dungeon wave the gap timed, 0 outside a dungeon
     */
    _addGap(gapMs, previousBattle, previousWave) {
        if (this.isDungeon && this.maxWaves > 0 && previousWave === this.maxWaves) {
            this._addBossGap(gapMs);
            return;
        }
        if (this.hasBossCycle) {
            // A jump or a restart means the gap is not one battle of a known kind
            if (this.battleNumber !== previousBattle + 1) return;
            if (battlesToBoss(previousBattle, this.battlesPerBoss)?.isBossNow) {
                this._addBossGap(gapMs);
                return;
            }
        }
        this.samples = addBattleGap(this.samples, gapMs);
    }

    /**
     * A short window: bosses come one in many battles, so a long one would hold a stalled fight for hours.
     * @param {number} gapMs
     */
    _addBossGap(gapMs) {
        this.bossSamples = addBattleGap(this.bossSamples, gapMs, {
            maxSamples: BOSS_MAX_SAMPLES,
            maxGapMs: DEFAULT_MAX_BOSS_GAP_MS,
        });
    }

    /**
     * The chip's text without the chip, for sharing — "12 to boss · ~3m left".
     * Null when there is no boss to count towards (no cycle, no battle seen yet).
     * @returns {string|null}
     */
    getEtaText() {
        // Whatever the chip would refuse to show, sharing refuses too — the
        // tracking state is not reset while a zone stays queued behind a
        // skilling action, so without this a shared message names a boss
        // countdown the header is not showing
        if (this._suppressed()) return null;

        let info = null;
        if (this.isDungeon && this.maxWaves > 0 && this.currentWave > 0) {
            info = wavesToDungeonBoss(this.currentWave, this.maxWaves);
        } else if (this.hasBossCycle && this.battleNumber > 0) {
            info = battlesToBoss(this.battleNumber, this.battlesPerBoss);
        }
        return info
            ? formatBossEta(
                  info,
                  averageBattleMs(this.samples),
                  averageBattleMs(this.bossSamples),
                  this._battleElapsedMs()
              ) || null
            : null;
    }

    /**
     * How long the battle now being fought has run.
     * @returns {number} Milliseconds
     */
    _battleElapsedMs() {
        return this.lastOpening ? Math.max(0, Date.now() - this.lastOpening.at) : 0;
    }

    /**
     * Same guards as the battle counter: never on a labyrinth fight (no
     * boss-cycle concept there) or beside a skilling action queued in front of
     * a stale combat state.
     * @returns {boolean}
     */
    _suppressed() {
        const isLabyrinthFight = isLabyrinthFightActive();
        const runningAction = (dataManager.getCurrentActions() || [])
            .filter((action) => !action.isDone)
            .sort(compareActionQueueOrder)[0];
        const inSkillingAction =
            !!runningAction && !String(runningAction.actionHrid || '').startsWith('/actions/combat/');
        return isLabyrinthFight || inSkillingAction;
    }

    _injectOrUpdate() {
        const currentAction = document.querySelector(CURRENT_ACTION_SELECTOR);
        const nameRow = currentAction?.querySelector(ACTION_NAME_SELECTOR);
        if (!currentAction || !nameRow) return;

        let text = '';
        let title = '';
        if (!this._suppressed()) {
            let info = null;
            let noun = 'battle';
            if (this.isDungeon && this.maxWaves > 0 && this.currentWave > 0) {
                info = wavesToDungeonBoss(this.currentWave, this.maxWaves);
                noun = 'wave';
            } else if (this.hasBossCycle && this.battleNumber > 0) {
                info = battlesToBoss(this.battleNumber, this.battlesPerBoss);
            }
            if (info) {
                const avgMs = averageBattleMs(this.samples);
                const bossMs = averageBattleMs(this.bossSamples);
                text = formatBossEta(info, avgMs, bossMs, this._battleElapsedMs());
                title = bossEtaTooltip(info, avgMs, noun, bossMs);
            }
        }

        let el = document.getElementById(ETA_ID);
        if (!text) {
            el?.remove();
            removePhoneStyle();
            return;
        }
        ensurePhoneStyle();
        if (!el || !el.isConnected) {
            el = document.createElement('span');
            el.id = ETA_ID;
            el.style.cssText = 'color: rgba(255,255,255,0.6); margin-left: 6px; white-space: nowrap;';
            nameRow.appendChild(el);
        }
        // Only when it changed: this runs on a 1.5 s poll, and rewriting the same
        // text still replaces the text node, which wakes every watcher on the
        // header row (the action bar's re-render among them) for nothing
        const label = `· ${text}`;
        if (el.textContent !== label) el.textContent = label;
        if (el.title !== title) el.title = title;
    }

    disable() {
        // Timers cleared first and unconditionally: a later step throwing (an
        // observer teardown, say) must not leave a live interval running while
        // `finally` marks us disabled — the next enable() would then stack a
        // second poll on top of one nothing ever stopped.
        this.timers.clearAll();
        try {
            if (this.newBattleHandler) {
                webSocketHook.off('new_battle', this.newBattleHandler);
                this.newBattleHandler = null;
            }
            if (this._onActionsUpdated) {
                dataManager.off('actions_updated', this._onActionsUpdated);
                this._onActionsUpdated = null;
            }
            if (this._onCharacterSwitching) {
                dataManager.off('character_switching', this._onCharacterSwitching);
                this._onCharacterSwitching = null;
            }
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
            this._reset();
        } catch (error) {
            console.error('[Combat Boss ETA] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const combatBossEta = new CombatBossEta();

export default combatBossEta;
