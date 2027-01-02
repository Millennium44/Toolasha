/**
 * Shared Sim Editor
 * Loadout editor used by both Combat Sim and Lab Sim.
 * Manages equipment, abilities, consumables, skill levels, and house rooms.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { simEntityLabelHtml, simSkillHrid, simScrollItemHrid } from './sim-entity-label.js';
import { registerSimIconPopup } from './sim-icon-refresh.js';
import { simItemLabelHtml } from './sim-item-label.js';
import {
    buildGameDataPayload,
    buildAllPlayerDTOs,
    buildPlayerDTO,
    parseShykaiImport,
    buildShykaiExportPlayer,
    applyLoadoutSnapshotToDTO,
    getGuildBuffDetailMap,
    guildBuffMaxLevel,
    applyGuildBuffLevel,
    readGuildShrineLevels,
    readGuildShrineCaps,
    readGuildShrineSnapshot,
    recomputeLevelGapDebuffs,
} from './combat-sim-adapter.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { savedCombatLoadout } from '../../utils/loadout-equipment.js';
import { applyTouchTarget } from '../../utils/touch-target.js';
import { runningCombatAction } from '../../utils/combat-actions.js';
import { abilitySlotUnlocks, moveAbilitySlot } from './ability-order.js';
import { simLevelWarnings } from './sim-level-warnings.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { COMBAT_SCROLL_LABELS, COMBAT_SCROLL_BUFF_TYPES } from '../../utils/combat-scroll-buffs.js';
import {
    achievementBuffLabel,
    achievementScenarioCatalog,
    activeAchievementBuffTypes,
    resolveAchievementScenario,
} from '../../utils/achievement-combat-buffs.js';
import { readScoped, writeScoped } from '../../utils/character-key.js';
import {
    formatProfileAge,
    isProfileStale,
    profileAgeMs,
    sharedProfileWarning,
} from '../../utils/shared-profile-status.js';
import {
    fetchLoadout,
    getLoadout,
    isViewLoadoutAvailable,
    onPartyLoadoutsRestored,
    VIEW_LOADOUT_CONTEXT,
} from '../../utils/view-loadout.js';
import { skillingGearPieces } from '../../utils/party-lint.js';
import { addStyles } from '../../utils/dom.js';
import {
    describeScaledValue,
    getBeltSlotCount,
    getTalismanPower,
    deadSpecialLines,
    scaleTalismanModifier,
    talismanLineName,
    toSimTalismans,
} from '../../utils/talisman-bonuses.js';
import { getItemDetailResolved, resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { COMBAT_TALISMAN_TYPE, talismanLimits, talismanLines } from '../../utils/talisman-line-sets.js';
import {
    addTalismanLine,
    removeTalismanLine,
    replaceBeltTalismans,
    setTalismanLineGrade,
    setTalismanLineType,
    talismanInSlot,
    talismanListSignature,
} from './sim-talisman-edit.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { MAX_TRIGGERS, triggersForStorage } from './trigger-tuning.js';
import { applyTriggerRows, rowSignature } from './lab-condition-search.js';
import { buildShykaiLabyrinth } from './lab-token-buffs.js';
import { neverFiresReason } from './trigger-checks.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { maxEnhancementLevel, maxHouseRoomLevel, maxLevel } from '../../utils/game-maximums.js';
import {
    MAX_SAVED_PARTIES,
    MAX_SAVED_ROSTERS,
    SAVED_PARTIES_KEY,
    SAVED_ROSTERS_KEY,
    cappedNoteText,
    dismissCapped,
    loadCappedSeen,
    loadSavedParties,
    loadSavedRosters,
    removeRoster,
    saveRoster,
    updateRoster,
    unseenCapped,
    usableMembers,
    withoutOwnCharacter,
} from './party-saved.js';

const ACCENT = '#4a9eff';
const ACCENT_BG = 'rgba(74, 158, 255, 0.12)';
const ACCENT_BORDER = 'rgba(74, 158, 255, 0.5)';
const ACCENT_BTN_BORDER = 'rgba(74, 158, 255, 0.4)';
// The editor's pickers use the game's plain frame and blue buttons; ACCENT stays on the selected player tab,
// current-item marker and figures.
const GAME_BTN_CSS = `background:${BUTTON_LOOK.primary.rest}; color:${GAME_COLORS.text}; border:none;`;

/**
 * Highest level a community buff reaches in game — a maxed one reads
 * "Level: 20 (Max)".
 *
 * The inputs used to accept 30, which let the editor sim a state the game
 * cannot reach and put the sim at odds with the upgrade advisor's own ceiling
 * (`MAX_COMMUNITY_BUFF_LEVEL` in upgrade-advisor.js, the same 20).
 */
const MAX_COMMUNITY_BUFF_LEVEL = 20;

/**
 * The most players the sim (and the game's own party) ever holds. Enforced on
 * "Add as new member" — importing past it is refused rather than silently
 * dropping whoever would not fit, with the message pointing at replacing a
 * slot instead.
 */
const MAX_PARTY_SIZE = 5;

/** The skill inputs that make up the combat level, which the level-gap debuff is measured from */
const COMBAT_LEVEL_KEYS = new Set([
    'staminaLevel',
    'intelligenceLevel',
    'attackLevel',
    'meleeLevel',
    'defenseLevel',
    'rangedLevel',
    'magicLevel',
]);

/**
 * A game mode as a player reads it.
 * @param {string} mode - As the game sends it (`standard`, `ironcow`, …)
 * @returns {string}
 */
function gameModeLabel(mode) {
    if (mode.includes('ironcow')) return 'Iron Cow';
    if (mode === 'standard') return 'Standard';
    return mode;
}

/**
 * What a loaded roster's saved game modes mean for its prices: each player keeps the mode they were saved with, so
 * say when that is not the mode you are playing, or (only from hand-edited data) when the players disagree.
 * @param {Array<Object>} players - The loaded builds
 * @param {string|null|undefined} liveMode - The live character's mode
 * @returns {string} A sentence starting with a space, or ''
 */
function savedModeNote(players, liveMode) {
    const modes = [...new Set(players.map((dto) => dto?.gameMode).filter((m) => typeof m === 'string' && m))];
    if (modes.length > 1) {
        return ` Its players are saved in different game modes (${modes.map(gameModeLabel).join(', ')}); each keeps their own for prices and tax.`;
    }
    if (modes.length === 1 && liveMode && modes[0] !== liveMode) {
        return ` Saved as ${gameModeLabel(modes[0])}; you are playing ${gameModeLabel(liveMode)} — prices and tax follow the saved players' mode.`;
    }
    return '';
}

/**
 * Escape a string for interpolation into this file's `innerHTML` templates.
 * Import text is pasted by the user, so an item hrid that reaches the DOM as a
 * fallback label is not trusted markup.
 * @param {string} text
 * @returns {string}
 */
function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Where the last Loadout dropdown selection is remembered, per character.
 *
 * Only the combat sim's own Configure tab uses it: the lab editor drives the
 * dropdown itself, one loadout per fight, and the skilling editor has no
 * dropdown at all.
 */
const LOADOUT_MEMORY_KEY = 'simEditorLoadoutName';
/**
 * The server id of the remembered loadout, kept beside the name rather than inside it: an older build reads only
 * the name key (a plain string) and ignores this one, and a newer build reading memory an older build wrote finds
 * no id and restores by name as before. The id is trusted only while the snapshot it names still carries the
 * remembered name, so a name written by an older build over a stale id is never overridden by it.
 */
const LOADOUT_ID_MEMORY_KEY = 'simEditorLoadoutId';

const EDITOR_ROW_STYLE_ID = 'mwi-csim-editor-row-styles';
const EDITOR_ROW_CSS = `
.mwi-csim-row { padding: 2px 4px; border-radius: 3px; }
.mwi-csim-row-alt { background: rgba(255, 255, 255, 0.035); }
.mwi-csim-row:hover { background: rgba(74, 158, 255, 0.12); }
.mwi-tal-wrap { container-type: inline-size; }
.mwi-tal-grid { display: grid; grid-template-columns: repeat(var(--tal-cols, 3), minmax(0, 1fr)); gap: 6px; padding: 2px 4px; }
@container (max-width: 520px) { .mwi-tal-grid { grid-template-columns: minmax(0, 1fr); } }
.mwi-tal-card { min-width: 0; display: flex; flex-direction: column; gap: 2px; padding: 4px 5px; border: 1px solid #333; border-radius: 4px; background: rgba(255, 255, 255, 0.03); }
.mwi-tal-title { color: #888; font-size: 11px; }
.mwi-tal-line { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; align-items: center; gap: 3px; border-radius: 3px; }
.mwi-tal-line:hover { background: rgba(74, 158, 255, 0.12); }
.mwi-tal-line select { min-width: 0; max-width: 100%; text-overflow: ellipsis; }
.mwi-tal-remove { opacity: 0; }
.mwi-tal-line:hover .mwi-tal-remove, .mwi-tal-line:focus-within .mwi-tal-remove, .mwi-tal-remove:focus { opacity: 1; }
@media (hover: none) { .mwi-tal-remove { opacity: 1; } }
`;

/**
 * Opening tag of an editor list row (equipment, abilities, food, drinks).
 * Odd rows get the stripe class so the eye can follow a row across the gap
 * between the name and its controls; the hover rule lives in the stylesheet.
 * @param {number} index - Row position within its list
 * @param {string} [extraClass] - Another class for the row (the phone stylesheet's hook)
 * @returns {string} HTML
 */
function editorRowOpen(index, extraClass = '') {
    const alt = (index % 2 === 1 ? ' mwi-csim-row-alt' : '') + (extraClass ? ` ${extraClass}` : '');
    return `<div class="mwi-csim-row${alt}" style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
}

export class SimEditor {
    /**
     * @param {Object} options
     * @param {HTMLElement} options.editorEl - Container element the editor renders into
     * @param {boolean} [options.labMode=false] - When true, only this character is loaded, without food and drinks
     * @param {boolean} [options.skillingMode=false] - When true, shows skilling skills/loadouts/token upgrades
     * @param {boolean} [options.soloMode=false] - Initial state of the Solo checkbox (combat mode only)
     * @param {function(): boolean} [options.openWithSelf] - Whether a load brings in only this character (combat only)
     * @param {Function} [options.onSoloModeChange] - Called with the new boolean whenever the
     *   Solo checkbox is toggled by hand, so the owner can persist it
     * @param {function(): {levels: Object|null, crates: Array<string>}} [options.labyrinthSetup] - What the Lab's
     *   sims run under, for the export
     * @param {function({levels: Object|null, crates: Array<string>|null}): void} [options.onLabyrinthImport] - Lab
     *   only: what an imported build runs under, null for what its export does not say
     * @param {Function} [options.onRender] - Called after every full editor render, so the owner
     *   can follow the loaded roster (e.g. offer a mode only while a party is loaded)
     * @param {Function} [options.onScenarioReplaced] - Called when the whole loaded roster is swapped for
     *   another (an external profile, a party load, a pasted party), so the owner can drop results that
     *   were measured for the players that are gone. Not called by a Fetch, an Apply or an edit.
     * @param {Function} [options.onPlayerReplaced] - Called with `(hrid, wasSelf)` when one loaded player's build
     *   is replaced by an import ("Replace <name>"): the slot keeps its hrid, and `wasSelf` says it held the live
     *   character. Adding players (`importPlayers`) does not call it: nobody is gone.
     * @param {Function} [options.onRosterReloaded] - Called when the live character (and party) were loaded back
     *   (Reset to Me, Reset to Party, Fetch), so the owner can drop results that were measured for a stranger.
     *   Not called by a first load or the automatic rebuild when a party member's profile arrives.
     * @param {Function} [options.onWeaponSwitch] - Called with the open player's hrid when "Switch weapon ▾" beside the
     *   weapon slot is pressed; the button is drawn only when this is given (the Combat Sim, not the Lab)
     * @param {Function} [options.onResetToParty] - Called with `{zoneHrid, tier}` when the Reset to Party
     *   button is clicked and the party has a combat zone; applies it to the owner's Zone and Tier
     *   selects and returns a short note when it could not ('' otherwise)
     * @param {Function} [options.gameDataSource] - Returns the initClientData this editor shows (the Combat Sim's
     *   test-server rules overlay), or undefined for the live data
     */
    constructor({
        editorEl,
        labMode = false,
        skillingMode = false,
        soloMode = false,
        openWithSelf,
        onSoloModeChange = null,
        onRender = null,
        labyrinthSetup = null,
        onLabyrinthImport = null,
        onScenarioReplaced = null,
        onRosterReloaded = null,
        onPlayerReplaced = null,
        onResetToParty = null,
        onWeaponSwitch = null,
        gameDataSource = null,
    }) {
        this._editorEl = editorEl;
        // The owning panel's game data (the Combat Sim's test-server rules overlay); live when unset or when it
        // answers undefined. Per editor, never module-wide: the Lab's editors stay on live data.
        this._gameDataSource = typeof gameDataSource === 'function' ? gameDataSource : null;
        this.labMode = labMode;
        this.skillingMode = skillingMode;

        this._editedDTOs = null;
        this._editedPlayerInfo = null;
        this._originalDTOs = null;
        this._openSections = new Set();
        this._activeEditPlayer = null;
        this._selfHrid = null;
        this._missingMembers = [];
        this._missingMemberIds = [];
        // The `profile_shared` listener that adds a missing member when their profile opens;
        // held only while a loaded party has someone missing (see _syncProfileWatch)
        this._profileListener = null;
        // Unsubscribe from view-loadout's restore signal; held only while a member wears profile gear
        this._offLoadoutsRestored = null;
        // One entry per other party member from the last party load: the cached profile's
        // capture time and whether it carried gear (see shared-profile-status.js)
        this._profileStatus = [];
        this._importSkipped = [];
        this._importNotes = [];
        this._editorInitialized = false;
        this._selectedLoadoutName = '';
        // The server id of the snapshot applied by object (two loadouts can share a name); '' when picked by name
        this._selectedLoadoutId = '';
        // Snapshot of each player's DTO taken right after a loadout was applied,
        // keyed by hrid — `generateSimLabel` diffs against this instead of
        // `_originalDTOs` while a loadout is selected, so a loadout that
        // legitimately differs from current gear does not itself read as edited.
        this._loadoutBaselineDTOs = null;
        // hrid → the loadout name that baseline was built from; the selection
        // itself is panel-wide, so presence of a baseline cannot say which one
        this._loadoutAppliedNames = null;
        this._loadoutAppliedIds = null;
        // The party the loaded player list was built from, so a party that has
        // moved since can be said out loud rather than sat on. Null means the
        // list makes no claim to be a party (an import, an external DTO).
        this._partyKeyAtLoad = null;
        /** The roster came from a pasted Export Party (Replace party), not the game's party */
        this._rosterFromPaste = false;
        // A line about the loaded player the editor was opened with (an external DTO)
        this._externalNote = '';
        // Progress or outcome of the last "Fetch <name>'s loadout" click
        this._loadoutFetchNote = '';
        this._fetchingLoadouts = false;
        // Bumped by every action that replaces the loaded player scenario
        // (importPlayers, resetToSelf, resetToParty/initEditor,
        // openWithExternalDTO): a party-loadout fetch captures this before its
        // await and only rebuilds the party if it is still the scenario the
        // fetch was started for, so a reply that lands after the user has
        // moved on cannot overwrite what they moved on to.
        this._scenarioToken = 0;
        // The token the last initEditor build made (see resetToParty)
        this._builtToken = 0;
        // Combat mode only (see the checkbox in renderEditor()): when on, a run
        // simulates only the player whose tab is open here, leaving the loaded
        // roster, fetched loadouts and edits untouched underneath it.
        this._soloMode = Boolean(soloMode);
        /** Reads the "Open with only you" setting; the lab and skilling editors pass none */
        this._openWithSelf = typeof openWithSelf === 'function' ? openWithSelf : null;
        // What the loaded roster was built as: 'self' (only this character, party hints quiet), 'party' (the
        // game's party, or this character when there is none), null before anything has decided
        this._partyMode = null;
        this._onSoloModeChange = onSoloModeChange;
        this._onRender = onRender;
        this._labyrinthSetup = labyrinthSetup;
        this._onLabyrinthImport = onLabyrinthImport;
        this._onScenarioReplaced = onScenarioReplaced;
        this._onRosterReloaded = onRosterReloaded;
        this._onPlayerReplaced = onPlayerReplaced;
        this._onResetToParty = onResetToParty;
        this._onWeaponSwitch = onWeaponSwitch;
        // The last Export click's outcome ("Copied Milkman's build." or, when
        // the clipboard is unavailable, a note plus the text itself so the user
        // can copy it by hand) and the timer that clears it a few seconds later.
        this._exportNote = '';
        this._exportNoteText = '';
        this._exportNoteTimer = null;
        // Save party / Load party (combat Configure only): which form is open ('save', 'load' or null), the
        // lists read when Load opened (null while reading), the name being typed, the last outcome, the saved
        // roster whose delete waits on a second click, and a token bumped whenever the form closes or reopens
        // so a read that lands after cannot redraw a list nobody asked for
        this._savedForm = null;
        this._savedLists = null;
        this._savedDraft = '';
        this._savedNote = '';
        this._savedNoteWarn = false;
        this._savedNoteScenario = 0;
        this._savedPendingDelete = null;
        // The saved roster whose update waits on a second click, and the one last loaded or saved (listed first)
        this._savedPendingUpdate = null;
        this._savedPendingScenario = 0;
        this._savedLastId = null;
        this._savedBusy = false;
        this._savedToken = 0;
    }

    /**
     * The game-data payload this editor shows: the owner's source when it has one, the live data otherwise.
     * @returns {Object|null}
     * @private
     */
    _simGameData() {
        const clientData = this._gameDataSource?.();
        return clientData ? buildGameDataPayload(clientData) : buildGameDataPayload();
    }

    /**
     * The game data this editor's builds are read and written against: its source's (the Combat Sim's test-server
     * rules overlay while that applies) or the page's. Import and Export use it, so a preview talisman or a
     * test-server item survives a round trip.
     * @returns {Object|null}
     * @private
     */
    _simClientData() {
        return this._gameDataSource?.() || dataManager.getInitClientData?.() || null;
    }

    getEditedDTOs() {
        this._syncSelfFromGame();
        return this._editedDTOs;
    }

    /**
     * Bring every reading of the self row that nobody has edited up to what the
     * game says now: house rooms, guild shrines, ability levels, skill levels
     * and the enhancement level of the gear being worn.
     *
     * Every part follows the same rule: a value still equal to the copy the
     * Configure label diffs against (`_originalDTOs`, or the loadout baseline
     * while a loadout is worn) follows the game, and anything edited away from
     * it is the user's what-if and is left alone. Each sync moves the edited
     * copy and that reference together, so a followed value never reads as
     * "(edited)".
     * @returns {boolean} True when a value the editor shows moved
     * @private
     */
    _syncSelfFromGame() {
        // Every one runs: an array, not `||`, which would stop at the first change
        const moved = [
            this._syncHouseRoomsFromGame(),
            this._syncGuildShrinesFromGame(),
            this._syncAbilityLevelsFromGame(),
            this._syncSkillLevelsFromGame(),
            this._syncEquipmentLevelsFromGame(),
            this._syncTalismansFromGame(),
        ];
        return moved.some(Boolean);
    }

    /**
     * The self row's three copies: what runs (edited), what the game said
     * (original), and the copy the label diffs against while a loadout is worn
     * (the loadout baseline, else null). Null when no row is the live self —
     * an import, an external DTO, or a Party Finder build that is not live.
     * @returns {{edited: Object, original: Object, baseline: Object|null}|null}
     * @private
     */
    _selfSyncTargets() {
        const self = this._selfHrid;
        if (!self) return null;
        const edited = this._editedDTOs?.[self];
        const original = this._originalDTOs?.[self];
        if (!edited || !original) return null;
        // The same choice `generateSimLabel` makes for its reference copy
        const baseline = this.getLoadoutNameFor(self) ? this._loadoutBaselineDTOs?.[self] || null : null;
        return { edited, original, baseline };
    }

    /**
     * Learned ability levels as the game holds them now, by ability hrid.
     * The learned list, not the equipped kit: a loadout can wear an ability
     * the game does not have equipped, and `applyLoadoutSnapshotToDTO` reads
     * its level from this same list. An entry without a usable level is left
     * out rather than read as level 1.
     * @returns {Map<string, number>|null} Null when nothing was read
     * @private
     */
    _readLiveAbilityLevels() {
        let learned;
        try {
            learned = dataManager.getLearnedAbilities?.();
        } catch (error) {
            console.error('[SimEditor] Failed to read the ability levels:', error);
            return null;
        }
        if (!Array.isArray(learned) || learned.length === 0) return null;
        const levels = new Map();
        for (const entry of learned) {
            const level = Math.floor(Number(entry?.level));
            if (entry?.abilityHrid && level > 0) levels.set(entry.abilityHrid, level);
        }
        return levels.size ? levels : null;
    }

    /**
     * Skill levels as the game holds them now, as DTO keys (`attackLevel`).
     * @returns {Map<string, number>|null} Null when nothing was read
     * @private
     */
    _readLiveSkillLevels() {
        let skills;
        try {
            skills = dataManager.getSkills?.();
        } catch (error) {
            console.error('[SimEditor] Failed to read the skill levels:', error);
            return null;
        }
        if (!Array.isArray(skills) || skills.length === 0) return null;
        const levels = new Map();
        for (const skill of skills) {
            const name = typeof skill?.skillHrid === 'string' ? skill.skillHrid.split('/').pop() : '';
            const level = Math.floor(Number(skill?.level));
            if (name && level > 0) levels.set(name + 'Level', level);
        }
        return levels.size ? levels : null;
    }

    /**
     * The gear worn now, keyed by equipment type the way the DTO keys it,
     * resolved through the item sheet exactly as `buildPlayerDTO` does.
     * @returns {Object<string, {hrid: string, enhancementLevel: number}>|null} Null when nothing was read
     * @private
     */
    _readLiveEquipment() {
        let worn;
        let itemDetailMap;
        try {
            worn = dataManager.getEquipment?.();
            itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
        } catch (error) {
            console.error('[SimEditor] Failed to read the equipped items:', error);
            return null;
        }
        if (!worn || typeof worn.forEach !== 'function' || !itemDetailMap) return null;
        const bySlot = {};
        worn.forEach((item) => {
            const type = getItemDetailResolved(itemDetailMap, item?.itemHrid)?.equipmentDetail?.type;
            if (!type) return;
            bySlot[type] = {
                hrid: item.itemHrid,
                enhancementLevel: Math.max(0, Math.floor(Number(item.enhancementLevel) || 0)),
            };
        });
        return Object.keys(bySlot).length ? bySlot : null;
    }

    /**
     * Bring the self player's ability levels up to what the game says now.
     *
     * The DTO is built once, and a loadout applied later reads the levels at
     * that moment; an ability leveled since showed its old level (Fierce Aura
     * 43 against the game's 45) until "Reset to Me". Slots are matched by
     * position and ability against the label's reference copy, so a loadout
     * that wears different abilities still follows, and a slot whose ability
     * or level was changed by hand is left alone. An ability the game does not
     * report is left as it is.
     * @returns {boolean} True when an edited slot moved
     * @private
     */
    _syncAbilityLevelsFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets) return false;
        const live = this._readLiveAbilityLevels();
        if (!live) return false;
        const { edited, original, baseline } = targets;
        const reference = baseline || original;
        let moved = false;
        (edited.abilities || []).forEach((slot, index) => {
            if (!slot?.hrid) return;
            const level = live.get(slot.hrid);
            if (level === undefined) return;
            // The slot's own reference first; else by ability, so one moved up or down keeps following the game
            let ref = reference.abilities?.[index];
            if (ref?.hrid !== slot.hrid) ref = (reference.abilities || []).find((entry) => entry?.hrid === slot.hrid);
            // A slot leveled by hand is theirs
            if (!ref || ref.level !== slot.level) return;
            if (slot.level === level) return;
            slot.level = level;
            ref.level = level;
            moved = true;
        });
        // While a loadout is worn the original is only the current-gear copy the
        // dropdown's "Current Gear" restores, and nothing writes it by hand
        if (baseline) {
            for (const slot of original.abilities || []) {
                if (!slot?.hrid) continue;
                const level = live.get(slot.hrid);
                if (level !== undefined) slot.level = level;
            }
        }
        return moved;
    }

    /**
     * Bring the self player's skill levels up to what the game says now. A
     * level typed by hand is left alone. The level-gap debuffs are measured
     * from combat levels, so they are recomputed when anything moved.
     * @returns {boolean} True when a level moved
     * @private
     */
    _syncSkillLevelsFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets) return false;
        const live = this._readLiveSkillLevels();
        if (!live) return false;
        const { edited, original, baseline } = targets;
        const reference = baseline || original;
        let moved = false;
        for (const [key, level] of live) {
            // Only the levels the DTO carries
            if (original[key] === undefined) continue;
            const was = reference[key];
            if (edited[key] !== was) continue; // hand-edited: theirs
            if (level === was) continue;
            edited[key] = level;
            original[key] = level;
            if (baseline) baseline[key] = level;
            moved = true;
        }
        if (moved) this._recomputeLevelGapDebuffs();
        return moved;
    }

    /**
     * Bring the enhancement level of the self player's worn gear up to what
     * the game says now — the same item in the same slot, worn at a new level.
     *
     * Only for current gear. A worn loadout's levels come from the loadout
     * store ("highest owned" resolves to the best copy owned), not from the
     * item worn, so that gear is left as the loadout put it; only the
     * current-gear copy the dropdown restores is kept fresh underneath it. A
     * different item worn in a slot is not followed either: which gear is in
     * the scenario is the user's call.
     * @returns {boolean} True when an edited slot moved
     * @private
     */
    _syncEquipmentLevelsFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets) return false;
        const live = this._readLiveEquipment();
        if (!live) return false;
        const { edited, original, baseline } = targets;
        if (baseline) {
            for (const [slot, piece] of Object.entries(original.equipment || {})) {
                const now = live[slot];
                if (piece?.hrid && now?.hrid === piece.hrid) piece.enhancementLevel = now.enhancementLevel;
            }
            return false;
        }
        let moved = false;
        for (const [slot, piece] of Object.entries(edited.equipment || {})) {
            const now = live[slot];
            const ref = original.equipment?.[slot];
            if (!piece?.hrid || !now || !ref) continue;
            // A piece swapped or re-leveled by hand is theirs
            if (ref.hrid !== piece.hrid || ref.enhancementLevel !== piece.enhancementLevel) continue;
            if (now.hrid !== piece.hrid) continue;
            if (piece.enhancementLevel === now.enhancementLevel) continue;
            piece.enhancementLevel = now.enhancementLevel;
            ref.enhancementLevel = now.enhancementLevel;
            moved = true;
        }
        return moved;
    }

    /**
     * A player's pre-loadout, current-gear DTO — the same one the Loadout
     * dropdown's own "Current Gear" option reverts to (see the dropdown's
     * change handler). `getEditedDTOs()` carries whatever loadout is
     * currently selected for that player; this is what their build looked
     * like before that selection was applied, for a caller (a per-sweep
     * "Current Gear" pick, say) that needs to run that player's own gear
     * regardless of what the Configure tab's dropdown currently shows.
     * @param {string} playerHrid
     * @returns {Object|null}
     */
    getOriginalDTO(playerHrid) {
        return this._originalDTOs?.[playerHrid] || null;
    }

    /**
     * The build a player's edits are measured from: the loadout picked for them as it was applied, else the build as
     * loaded. A build equal to it has not been edited.
     * @param {string} playerHrid
     * @returns {Object|null}
     */
    getReferenceDTO(playerHrid) {
        return this._talismanReference(playerHrid);
    }

    /**
     * Bring the self player's house rooms up to what the game says now.
     *
     * The DTO is built once, when the editor opens, and a room upgraded in
     * the House tab afterwards was invisible to every run until the panel
     * was reset — the Upgrade tab kept proposing the level already built. A
     * room the user has edited by hand in the editor is theirs and is left
     * alone; only rooms still at their opening value follow the game.
     */
    _syncHouseRoomsFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets) return false;
        const { edited, original, baseline } = targets;
        let live;
        try {
            live = dataManager.getHouseRooms?.();
        } catch {
            return false;
        }
        if (!live || typeof live.forEach !== 'function') return false;
        edited.houseRooms = edited.houseRooms || {};
        original.houseRooms = original.houseRooms || {};
        let moved = false;
        live.forEach((room, hrid) => {
            const level = Number(room?.level) || 0;
            const was = original.houseRooms[hrid] || 0;
            if ((edited.houseRooms[hrid] || 0) !== was) return; // hand-edited: theirs
            if (level === was) return;
            edited.houseRooms[hrid] = level;
            original.houseRooms[hrid] = level;
            if (baseline) baseline.houseRooms = { ...(baseline.houseRooms || {}), [hrid]: level };
            moved = true;
        });
        return moved;
    }

    /**
     * Bring the self player's guild shrine levels up to what the game says now.
     *
     * The DTO is built once, when the editor opens, and a shrine bought after
     * that was invisible until the panel was reset — which is exactly what the
     * maintainer hit: upgrade the shrines, open the sim, see the old numbers,
     * click "Reset to Me", see the new ones. That button rebuilds the DTO
     * through `buildPlayerDTO`, which reads the live levels; nothing else did.
     *
     * The fix is deliberately the same one the House rooms got, and not a blunt
     * refresh on open. The editor is a what-if tool: a level typed in by hand —
     * "what would Force 9 buy me?" — is the user's work, has no undo, and
     * rewriting it on the next open would make "Reset to Me" redundant. So only
     * shrines still sitting at the value they were built with follow the game;
     * anything edited away from that is theirs and is left alone.
     *
     * A combat shrine's resolved buff array is rebuilt with the level, because
     * the engine reads the buffs and never looks at the level itself.
     * @private
     */
    _syncGuildShrinesFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets) return false;
        const { edited, original, baseline } = targets;
        let live;
        try {
            live = readGuildShrineLevels();
        } catch (error) {
            console.error('[SimEditor] Failed to read the guild shrine levels:', error);
            return false;
        }
        if (!live || typeof live !== 'object') return false;
        // Nothing read at all (no guild, or guild traffic that never arrived)
        // is not the same as every shrine sitting at zero, and must not
        // overwrite levels the DTO was built with
        if (Object.keys(live).length === 0) return false;
        let moved = false;
        edited.guildShrineLevels = edited.guildShrineLevels || {};
        original.guildShrineLevels = original.guildShrineLevels || {};
        const detailMap = getGuildBuffDetailMap();
        for (const [buffHrid, rawLevel] of Object.entries(live)) {
            const level = Math.max(0, Math.floor(Number(rawLevel) || 0));
            const was = original.guildShrineLevels[buffHrid] || 0;
            if ((edited.guildShrineLevels[buffHrid] || 0) !== was) continue; // hand-edited: theirs
            if (level === was) continue;
            edited.guildShrineLevels[buffHrid] = level;
            original.guildShrineLevels[buffHrid] = level;
            // The label diffs shrines against the baseline while a loadout is
            // worn; left behind, a followed shrine read as a hand edit
            if (baseline) baseline.guildShrineLevels = { ...(baseline.guildShrineLevels || {}), [buffHrid]: level };
            const detail = detailMap[buffHrid];
            if (detail?.isCombat) {
                edited.guildCombatBuffs = applyGuildBuffLevel(edited.guildCombatBuffs, detail, level);
                original.guildCombatBuffs = applyGuildBuffLevel(original.guildCombatBuffs, detail, level);
                if (baseline) baseline.guildCombatBuffs = applyGuildBuffLevel(baseline.guildCombatBuffs, detail, level);
            }
            moved = true;
        }
        return moved;
    }

    /**
     * Recompute every loaded player's level-gap debuff for the roster as it
     * stands right now.
     *
     * The debuff is measured against whoever in the roster is highest level
     * (see `recomputeLevelGapDebuffs`), so replacing, adding or removing a
     * player can change who that is — or whether there is a party to be
     * penalized in at all — and every other member's `debuffOnLevelGap` left
     * over from the *old* roster would pay, or dodge, a penalty that no
     * longer applies, skewing every XP/drop/profit figure downstream of it.
     *
     * Run on `_editedDTOs` and `_originalDTOs` independently, not the same
     * numbers copied across: a player whose skill levels were hand-edited
     * away from their loaded build has a different combat level in each, and
     * each map's own debuff must be measured against its own roster's own
     * highest level. Not user-editable through this panel, so keeping the
     * two in lockstep here never reads as "(edited)" — see `generateSimLabel`.
     * @private
     */
    _recomputeLevelGapDebuffs() {
        if (this._editedDTOs) recomputeLevelGapDebuffs(Object.values(this._editedDTOs));
        if (this._originalDTOs) recomputeLevelGapDebuffs(Object.values(this._originalDTOs));
    }

    /**
     * Adopt whatever the game has changed since the editor was built, and
     * redraw if anything moved.
     *
     * Reopening the panel does not rebuild an editor that is already
     * initialized — that is the point, the loadout on screen is the user's
     * scenario — so this is the hook that lets an *unedited* reading follow the
     * game without anything else being touched. Nothing changed means no
     * redraw, so a user who is mid-edit never has the section rebuilt under
     * them.
     *
     * @returns {boolean} True when something moved and the editor was redrawn
     */
    refreshFromGame() {
        if (!this._editorInitialized) return false;
        const moved = this._syncSelfFromGame();
        // The party is checked here too, and deliberately only redrawn rather
        // than reloaded: the loaded players are the user's scenario, and a panel
        // that silently replaced them on reopen would throw away edits. What
        // changes is the note and the Reset to Party button, which is the hint
        // the user needs to make that call themselves.
        // The lab and skilling editors draw no party hints, so a party change would redraw them for nothing.
        const partyMoved =
            !this.labMode &&
            !this.skillingMode &&
            !this.ignoresParty() &&
            this._partyKeyAtLoad !== null &&
            this._partySignature().key !== this._partyKeyAtLoad;
        if (!moved && !partyMoved) return false;
        this.renderEditor();
        return true;
    }

    /**
     * Whether "Open with only you" is keeping the party out: the roster was built as only this character, or
     * nothing is built yet and the setting is on. Turning the setting on or off does not change a roster
     * already loaded.
     * @returns {boolean}
     */
    ignoresParty() {
        if (this.labMode || this.skillingMode) return false;
        return this._partyMode === null ? Boolean(this._openWithSelf?.()) : this._partyMode === 'self';
    }

    getPlayerInfo() {
        return this._editedPlayerInfo;
    }
    /**
     * Open one player's tab, as clicking it would.
     * @param {string} hrid - e.g. `player2`
     * @returns {boolean} Whether the editor holds that player
     */
    showPlayer(hrid) {
        if (!(this._editedPlayerInfo || []).some((p) => p.hrid === hrid)) return false;
        this._activeEditPlayer = hrid;
        if (this._editorInitialized) this.renderEditor();
        return true;
    }
    getSelfHrid() {
        return this._selfHrid;
    }
    /**
     * The player whose tab is open in the editor right now — the "Player/editor
     * view" a Solo run simulates.
     * @returns {string|null}
     */
    getActiveEditPlayer() {
        return this._activeEditPlayer;
    }
    /**
     * Whether the Solo checkbox is on. Combat mode only; always false for the
     * lab and skilling editors, which never render the control.
     * @returns {boolean}
     */
    getSoloMode() {
        return this._soloMode;
    }
    /**
     * Adopt a Solo value changed elsewhere (the Settings page) while the panel is open.
     * @param {boolean} value
     */
    setSoloMode(value) {
        const next = Boolean(value);
        if (next === this._soloMode) return;
        this._soloMode = next;
        if (this._editorInitialized) this.renderEditor();
    }
    /**
     * The loadout a player's DTO was built from, else ''. The per-player applied
     * record is what a DTO wears; the panel-wide selection is only the dropdown's
     * state, so a Current Gear pick on another tab must not hide a loadout this
     * player still wears. Only before anything has been applied does the
     * selection stand in, for self (or the active tab).
     * @param {string} playerHrid
     * @returns {string}
     */
    getLoadoutNameFor(playerHrid) {
        if (this._loadoutAppliedNames) return this._loadoutAppliedNames[playerHrid] || '';
        if (!this._selectedLoadoutName) return '';
        return playerHrid === (this._selfHrid || this._activeEditPlayer) ? this._selectedLoadoutName : '';
    }

    /**
     * Stable id of the loadout this player's DTO wears, or '' for a name-only pick.
     * Like the name, the applied record wins over another tab's dropdown selection.
     * @param {string} playerHrid
     * @returns {string}
     */
    getLoadoutIdFor(playerHrid) {
        if (this._loadoutAppliedNames) return this._loadoutAppliedIds?.[playerHrid] || '';
        return this.getLoadoutNameFor(playerHrid) ? this._selectedLoadoutId || '' : '';
    }

    /**
     * What the Loadout dropdown shows for the active tab: the loadout that tab's
     * DTO wears, so switching tabs never shows a build the tab is not wearing.
     * @returns {string}
     * @private
     */
    _dropdownLoadoutName() {
        if (this._loadoutAppliedNames) return this._loadoutAppliedNames[this._activeEditPlayer] || '';
        return this._selectedLoadoutName;
    }

    /**
     * The id of the loadout the Loadout dropdown shows for the active tab, or '' when only its name is known.
     * @returns {string}
     * @private
     */
    _dropdownLoadoutId() {
        if (this._loadoutAppliedNames) return this._loadoutAppliedIds?.[this._activeEditPlayer] || '';
        // Resets clear the name only: an id left behind marked the old loadout over current gear
        return this._selectedLoadoutName ? this._selectedLoadoutId || '' : '';
    }

    /**
     * The combat loadout a picker entry names: by its server id when it has one that is still saved, else the
     * first combat loadout of that name. Never a skilling or All Skills loadout that happens to share the name,
     * which a lookup over every snapshot returns when it sorts first.
     * @param {string} name - The loadout's name
     * @param {string} [id] - Its server id, when known
     * @returns {Object|null} The snapshot, or null when no combat loadout answers
     * @private
     */
    _combatSnapshotFor(name, id = '') {
        const all = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots?.() || [];
        const combat = all.filter((snap) => snap?.actionTypeHrid === '/action_types/combat');
        const byId = id ? combat.find((snap) => snap.id != null && String(snap.id) === String(id)) : null;
        return byId || combat.find((snap) => snap.name === name) || null;
    }
    /**
     * Forget which loadout a player's DTO was built from, once that DTO no longer
     * wears it: one player reverted to current gear, or (no argument) every
     * player, when the loaded DTOs are replaced or reset wholesale.
     * @param {string} [playerHrid]
     * @private
     */
    _forgetAppliedLoadouts(playerHrid) {
        if (playerHrid === undefined) {
            this._loadoutFromSetting = false;
            this._loadoutBaselineDTOs = null;
            this._loadoutAppliedNames = null;
            this._loadoutAppliedIds = null;
            return;
        }
        if (this._loadoutBaselineDTOs) delete this._loadoutBaselineDTOs[playerHrid];
        if (this._loadoutAppliedNames) delete this._loadoutAppliedNames[playerHrid];
        if (this._loadoutAppliedIds) delete this._loadoutAppliedIds[playerHrid];
    }
    getMissingMembers() {
        return this._missingMembers;
    }
    /**
     * Cached-profile status of the party members still loaded.
     * @returns {Array<{hrid: string|null, name: string, found: boolean, capturedAt: number|null,
     *   gearless: boolean, hidden: boolean}>}
     */
    getProfileStatus() {
        const loaded = new Set((this._editedPlayerInfo || []).map((entry) => entry.hrid));
        return (this._profileStatus || []).filter((entry) => !entry.hrid || loaded.has(entry.hrid));
    }
    isInitialized() {
        return this._editorInitialized;
    }
    getSelectedLoadoutName() {
        return this._selectedLoadoutName;
    }

    /**
     * Move an ability one slot up (-1, cast earlier) or down (+1) among the ordinary slots, taking its level and
     * trigger rows with it. See {@link moveAbilitySlot} for what may not move. Slot order is the casting order:
     * the engine casts the first ability whose trigger fires, and when that one cannot be afforded it blocks
     * the later slots for that tick (`skipNextAbility`), so moving an ability changes what the others get to do. A hand edit like any other: the
     * DTO changes in place, so the build signature a trigger or upgrade result was measured against no longer
     * matches and those results read as stale.
     *
     * @param {number} slotIndex - Slot to move from
     * @param {number} direction - -1 or +1
     * @param {string} [playerHrid] - Defaults to the player whose tab is open
     * @returns {{moved: boolean, reason: string}} `reason` is '' when moved
     */
    moveAbility(slotIndex, direction, playerHrid = this._activeEditPlayer) {
        const dto = this._editedDTOs?.[playerHrid];
        if (!dto || !Array.isArray(dto.abilities)) return { moved: false, reason: 'invalid' };
        const unlocked = abilitySlotUnlocks(dto, this._simGameData());
        const result = moveAbilitySlot(dto.abilities, slotIndex, direction, unlocked);
        if (!result.moved) return { moved: false, reason: result.reason };
        dto.abilities = result.abilities;
        this.renderEditor();
        return { moved: true, reason: '' };
    }

    /**
     * Apply a named loadout to the active player DTO and re-render.
     *
     * A name no snapshot answers to leaves the editor exactly as it was — the
     * remembered selection below is restored through here, and a loadout the
     * user has since deleted must fall back to current gear rather than half-
     * applying anything.
     *
     * A snapshot object is applied as given rather than looked up by its name: a caller that resolved a
     * loadout by the server's id (the Lab's per-monster assignment) must not get the first of two loadouts
     * that share a name.
     *
     * @param {string|Object} loadoutName - Snapshot name to apply, or the snapshot itself
     * @param {{remember?: boolean}} [options] - remember: false for a loadout the player did not pick (the
     *   setting's, on a first opening), which must not be saved as their pick
     * @returns {boolean} True when a snapshot of that name was applied
     */
    applyLoadoutByName(loadoutName, { remember = true } = {}) {
        if (!loadoutName || !this._editedDTOs) return false;
        // The combat editor takes combat loadouts only: an All Skills (or skilling) loadout is not combat gear,
        // and a remembered pick of one must not be re-applied or re-saved
        if (!this.labMode && !this.skillingMode) {
            if (typeof loadoutName === 'object') {
                if (loadoutName.actionTypeHrid !== '/action_types/combat') return false;
            } else {
                const all = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots?.() || [];
                const candidates = all.filter((snap) => snap?.name === loadoutName);
                // A name is resolved to the combat loadout itself: applied by name, the adapter would take the
                // first snapshot of any kind, and an All Skills loadout sharing the name sorts first
                const combat = this._combatSnapshotFor(loadoutName);
                if (candidates.length && !combat) return false;
                if (combat) loadoutName = combat;
            }
        }
        if (!this._applyLoadoutToDTO(loadoutName)) return false;
        this._selectedLoadoutName = typeof loadoutName === 'object' ? loadoutName.name || '' : loadoutName;
        this._selectedLoadoutId =
            typeof loadoutName === 'object' && loadoutName.id != null ? String(loadoutName.id) : '';
        this._loadoutFromSetting = !remember;
        if (remember) this._saveLoadoutMemory();
        this.renderEditor();
        return true;
    }

    /**
     * The saved loadout snapshot with a server id.
     * @private
     * @param {string} id
     * @returns {Object|null}
     */
    _snapshotById(id) {
        const all = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots?.() || [];
        return all.find((snap) => String(snap?.id) === String(id)) ?? null;
    }

    /**
     * Whether this editor remembers its Loadout selection between openings.
     *
     * Only the combat sim's Configure tab does: the lab editor drives the
     * dropdown itself (one loadout per fight), the skilling editor has no
     * dropdown, and a DTO that is not this character's — an imported export, a
     * party member, a profile-simmed stranger, all of which carry a null
     * `_selfHrid` — keeps the gear it arrived with.
     *
     * @returns {boolean} True when the selection may be saved and restored
     * @private
     */
    _remembersLoadout() {
        if (this.labMode || this.skillingMode) return false;
        return Boolean(this._selfHrid) && this._activeEditPlayer === this._selfHrid;
    }

    /**
     * Persist the current Loadout selection for this character.
     * @private
     */
    async _saveLoadoutMemory() {
        if (!this._remembersLoadout()) return;
        try {
            const name = this._selectedLoadoutName || '';
            // Only an id whose snapshot still wears this name; a pick whose loadout has no id carries none
            const id = name && this._selectedLoadoutId ? this._selectedLoadoutId : '';
            const known = id ? this._snapshotById(id) : null;
            // Both writes are started now, before any await: each resolves the character's key as it starts, so a
            // switch while the first is pending cannot send the id to the arriving character
            await Promise.all([
                writeScoped(LOADOUT_MEMORY_KEY, name),
                writeScoped(LOADOUT_ID_MEMORY_KEY, known && known.name === name ? id : ''),
            ]);
        } catch (error) {
            console.error('[SimEditor] Failed to save the loadout selection:', error);
        }
    }

    /**
     * Persist the selection a reset left behind, but only over a pick already saved: a reset is not a pick, and a
     * saved '' on a character that never picked would read as Current Gear and shut the default loadout setting out.
     * @private
     */
    async _saveLoadoutReset() {
        if (!this._remembersLoadout()) return;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        try {
            const saved = await readScoped(LOADOUT_MEMORY_KEY, 'settings', null);
            if (saved === null || (dataManager.getCurrentCharacterId?.() ?? null) !== owner) return;
            await this._saveLoadoutMemory();
        } catch (error) {
            console.error('[SimEditor] Failed to save the loadout selection:', error);
        }
    }

    /**
     * Re-apply the loadout this character last simmed with.
     *
     * Goes through `applyLoadoutByName` rather than reaching into the DTO, so a
     * restored selection is the same state a manual pick leaves behind — and a
     * snapshot that no longer exists silently leaves current gear in place.
     *
     * A character that has never picked here (nothing saved, which is not the saved '' of Current Gear) gets the
     * "Default loadout" setting's loadout instead.
     * @private
     */
    async _restoreLoadoutMemory() {
        if (!this._remembersLoadout()) return;
        // Fixed before the read: `applyLoadoutByName` writes the name straight
        // back through `_saveLoadoutMemory`, whose key is resolved when the
        // write runs. A switch inside the read applied the departing
        // character's remembered loadout to the arriving character's editor —
        // and, where both characters have a loadout of that name, silently
        // simmed them in the wrong gear — then stored that name as the arriving
        // character's own memory.
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const scenario = this._scenarioToken;
        // Another character, or another build opened over this one, gets nothing from this read
        const superseded = () =>
            (dataManager.getCurrentCharacterId?.() ?? null) !== owner || this._scenarioToken !== scenario;
        try {
            const saved = await readScoped(LOADOUT_MEMORY_KEY, 'settings', null);
            if (superseded()) return;
            if (saved === null) {
                this._applySettingLoadout();
                return;
            }
            if (typeof saved !== 'string' || !saved) return;
            const savedId = await readScoped(LOADOUT_ID_MEMORY_KEY, 'settings', '');
            if (superseded()) return;
            // By id first, so the second of two same-named loadouts comes back as itself; by name when there is
            // no id (memory from an older build) or the id no longer names a loadout of that name
            const byId = typeof savedId === 'string' && savedId ? this._snapshotById(savedId) : null;
            this._onOwnTab(() => this.applyLoadoutByName(byId && byId.name === saved ? byId : saved));
        } catch (error) {
            console.error('[SimEditor] Failed to restore the loadout selection:', error);
        }
    }

    /**
     * Run a loadout apply on this character's own player, whatever tab is shown: the restores wait on reads, and a
     * party member's tab opened meanwhile is where an apply would otherwise land.
     * @private
     * @param {() => boolean} apply
     * @returns {boolean} What `apply` returns
     */
    _onOwnTab(apply) {
        const shown = this._activeEditPlayer;
        if (!this._selfHrid || shown === this._selfHrid) return apply();
        this._activeEditPlayer = this._selfHrid;
        try {
            return apply();
        } finally {
            this._activeEditPlayer = shown;
            this.renderEditor();
        }
    }

    /**
     * Put the "Default loadout" setting's loadout on a first opening, without saving it as a pick. Loadouts that
     * have not loaded yet are waited for, without holding up the editor.
     * @private
     */
    _applySettingLoadout() {
        const name = config.getSettingValue('combatSim_defaultLoadout', '');
        if (!name || !this._remembersLoadout()) return;
        const store = loadoutSnapshot() || bundledLoadoutSnapshot;
        const putOn = () => {
            const snap = savedCombatLoadout(store.getAllSnapshots?.(), name);
            return Boolean(snap) && this._onOwnTab(() => this.applyLoadoutByName(snap, { remember: false }));
        };
        if (!putOn() && store.snapshotsReady === false && store.whenReady) this._applyWhenLoaded(store, putOn);
    }

    /**
     * {@link _applySettingLoadout} once the loadouts have loaded: only over the build it was waiting on, and only
     * while nothing has been edited or picked.
     * @private
     */
    async _applyWhenLoaded(store, putOn) {
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const scenario = this._scenarioToken;
        try {
            await store.whenReady();
            const picked = await readScoped(LOADOUT_MEMORY_KEY, 'settings', null);
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) return;
            if (this._scenarioToken !== scenario || picked !== null || !this._isUntouchedParty()) return;
            putOn();
        } catch (error) {
            console.error('[SimEditor] Failed to apply the default loadout:', error);
        }
    }

    /**
     * Load DTOs from live character data.
     * @param {Object} [options]
     * @param {boolean} [options.restoreLoadout=true] - Re-apply the remembered Loadout
     *   selection; false for the explicit resets, whose whole point is current gear
     * @param {boolean} [options.reload=false] - This build puts the live character back in place of whatever was
     *   loaded (Fetch, Reset to Party): the owner is told through `onRosterReloaded`. A first load, and the
     *   automatic rebuild when a party member's profile arrives, are not reloads
     * @param {boolean} [options.party=false] - Load the party whatever "Open with only you" says; the lab and
     *   skilling editors load only this character either way
     */
    async initEditor({ restoreLoadout = true, onlyIf = null, reload = false, party = false } = {}) {
        const editorArea = this._editorEl;
        if (!editorArea) return;

        // Fixed before the build. `buildAllPlayerDTOs()` reads the live
        // character, and everything below is adopted after it: a switch landing
        // inside that window left the departing character's gear, levels and
        // house in the rebuilt panel's editor, with `_editorInitialized` set so
        // nothing rebuilt it. A sim run from there reports the wrong
        // character's numbers as a measurement, and reads as one.
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        // Likewise the scenario: an import, reset to self or external DTO
        // adopted while the build was out is newer than this build, which must
        // not overwrite it (a party-loadout fetch's resetToParty lands here).
        const scenario = this._scenarioToken;
        // A labyrinth run is always solo, and its editor offers no way back to the party
        const selfOnly = this.labMode || this.skillingMode || (!party && this.ignoresParty());

        try {
            const { players, playerInfo, selfHrid, missingMembers, missingMemberIds, profileStatus } =
                await buildAllPlayerDTOs({ selfOnly });
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) {
                // Left uninitialised on purpose: the next show()/initEditor
                // builds the arriving character's own DTOs
                this._editorInitialized = false;
                return;
            }
            if (this._scenarioToken !== scenario) return;
            // An automatic reload asks to be dropped if the user touched the editor while the build was out
            if (onlyIf && !onlyIf()) return;
            if (!players.length) {
                editorArea.innerHTML =
                    '<div style="color:' +
                    GAME_COLORS.textDim +
                    '; font-size:12px; text-align:center; padding:20px 0;">No character data available.</div>';
                return;
            }

            const dtoMap = {};
            for (const p of players) {
                dtoMap[p.hrid] = p;
            }

            this._originalDTOs = structuredClone(dtoMap);
            this._editedDTOs = structuredClone(dtoMap);
            // The setting's loadout is not a selection to carry over: the restore below puts it on again
            if (this._loadoutFromSetting) this._selectedLoadoutName = '';
            this._forgetAppliedLoadouts();
            this._editedPlayerInfo = playerInfo;
            this._selfHrid = selfHrid;
            this._activeEditPlayer = selfHrid;
            this._missingMembers = missingMembers;
            // A fresh build from the game: nothing on this roster was placed by hand yet
            this._rosterEdited = false;
            this._missingMemberIds = Array.isArray(missingMemberIds) ? missingMemberIds.map(String) : [];
            this._profileStatus = Array.isArray(profileStatus) ? profileStatus : [];
            this._importSkipped = [];
            this._importNotes = [];
            this._externalNote = '';
            this._partyKeyAtLoad = this._partySignature().key;
            this._rosterFromPaste = false;
            this._partyMode = selfOnly ? 'self' : 'party';
            this._editorInitialized = true;
            this._scenarioToken++;
            if (reload) this._notifyRosterReloaded();
            // Which scenario this build made, so a caller can tell its own build from a later replacement
            this._builtToken = this._scenarioToken;

            this.renderEditor();
            if (restoreLoadout) await this._restoreLoadoutMemory();
        } catch (error) {
            console.error('[SimEditor] Failed to init editor:', error);
            editorArea.innerHTML =
                '<div style="color:#f66; font-size:12px; text-align:center; padding:20px 0;">Failed to load character data.</div>';
        }
    }

    /**
     * Pre-load editor with an external DTO (e.g. from character card).
     * @param {Object} dto - Player DTO
     * @param {string} playerName - Display name
     * @param {Object} [options]
     * @param {string} [options.note] - A line shown above the editor about where the DTO came from
     */
    openWithExternalDTO(dto, playerName, { note = '' } = {}) {
        dto.hrid = 'player1';
        const dtoMap = { player1: structuredClone(dto) };
        this._originalDTOs = structuredClone(dtoMap);
        this._editedDTOs = structuredClone(dtoMap);
        this._editedPlayerInfo = [{ hrid: 'player1', name: playerName }];
        // Not self: the DTO is another character's profile, and the self house
        // sync in getEditedDTOs would overwrite their rooms with this player's
        this._selfHrid = null;
        this._activeEditPlayer = 'player1';
        this._missingMembers = [];
        this._missingMemberIds = [];
        this._profileStatus = [];
        this._importSkipped = [];
        this._importNotes = [];
        this._partyKeyAtLoad = null;
        this._externalNote = note || '';
        this._loadoutFetchNote = '';
        // The whole scenario is replaced, so no applied loadout belongs to the
        // new player1. The selection is cleared but never saved: the external
        // build must not overwrite the character's remembered loadout.
        this._forgetAppliedLoadouts();
        this._selectedLoadoutName = '';
        this._editorInitialized = true;
        this._scenarioToken++;
        this._notifyScenarioReplaced();
        this.renderEditor();
    }

    /**
     * Tell the owner the whole roster was swapped for another one.
     * @private
     */
    _notifyScenarioReplaced() {
        try {
            this._onScenarioReplaced?.();
        } catch (error) {
            console.error('[SimEditor] onScenarioReplaced listener failed:', error);
        }
    }

    /**
     * Tell the owner one slot now holds a different person.
     * @param {string} hrid - The slot
     * @param {boolean} wasSelf - Whether it held the live character
     * @private
     */
    _notifyPlayerReplaced(hrid, wasSelf) {
        try {
            this._onPlayerReplaced?.(hrid, wasSelf);
        } catch (error) {
            console.error('[SimEditor] onPlayerReplaced listener failed:', error);
        }
    }

    /**
     * Tell the owner the live character was loaded back in (Fetch, Reset to Party, Reset to Me).
     * @private
     */
    _notifyRosterReloaded() {
        try {
            this._onRosterReloaded?.();
        } catch (error) {
            console.error('[SimEditor] onRosterReloaded listener failed:', error);
        }
    }

    /**
     * Replace the loaded scenario with a whole party — the Party Finder's "load this party". Player 1 is you;
     * `selfIsLive` says whether that build is the live character (so the live house-room and shrine sync keeps
     * applying to it) or an imported or edited one that must be left alone.
     * @param {Array<Object>} players - Player DTOs, you first; copied, never kept
     * @param {Array<string>} names - Display names, same order
     * @param {Object} [options]
     * @param {boolean} [options.selfIsLive=false]
     * @param {string} [options.note] - A line shown above the editor about where the party came from
     */
    loadParty(players, names, { selfIsLive = false, note = '' } = {}) {
        const dtoMap = {};
        const info = [];
        players.forEach((dto, index) => {
            const hrid = `player${index + 1}`;
            dtoMap[hrid] = { ...structuredClone(dto), hrid };
            info.push({ hrid, name: names[index] || `Player ${index + 1}` });
        });
        this._originalDTOs = structuredClone(dtoMap);
        // The live self's original holds the game's house rooms, shrines, ability and skill levels and worn
        // enhancement levels, which is what the live syncs measure a hand edit against: the build handed over may
        // carry a what-if level, and recorded as the original it would read as unedited and be put back to the
        // game's level on the next read
        if (selfIsLive && this._originalDTOs.player1) this._seedLiveBaseline(this._originalDTOs.player1);
        this._editedDTOs = dtoMap;
        this._editedPlayerInfo = info;
        this._selfHrid = selfIsLive ? 'player1' : null;
        this._activeEditPlayer = 'player1';
        this._missingMembers = [];
        this._missingMemberIds = [];
        this._profileStatus = [];
        this._importSkipped = [];
        this._importNotes = [];
        this._partyKeyAtLoad = null;
        this._externalNote = note || '';
        this._loadoutFetchNote = '';
        this._forgetAppliedLoadouts();
        this._selectedLoadoutName = '';
        this._editorInitialized = true;
        this._scenarioToken++;
        this._notifyScenarioReplaced();
        this._recomputeLevelGapDebuffs();
        this.renderEditor();
    }

    /**
     * Set a live self's original house rooms, guild shrines, ability levels, skill levels and worn enhancement
     * levels to what the game says now, read from the same sources the live syncs read (never from an outgoing
     * original, whose hand-edited fields those syncs leave behind). Anything the game does not report — an
     * ability it has no level for, a slot holding a different item than the one worn — keeps the value the DTO
     * was handed with.
     * @param {Object} original - The live self's entry in `_originalDTOs`; mutated
     * @private
     */
    _seedLiveBaseline(original) {
        // The slotted talismans: without this a what-if set loaded with the live self reads as the untouched build
        // and the first sync overwrites it
        if (typeof dataManager.getSlottedTalismans === 'function') {
            const live = toSimTalismans(dataManager.getSlottedTalismans() || []);
            if (live.length > 0) original.talismans = live;
            else delete original.talismans;
        }
        try {
            const rooms = dataManager.getHouseRooms?.();
            if (rooms && typeof rooms.forEach === 'function') {
                original.houseRooms = { ...(original.houseRooms || {}) };
                rooms.forEach((room, hrid) => {
                    original.houseRooms[hrid] = Number(room?.level) || 0;
                });
            }
        } catch (error) {
            console.error('[SimEditor] Failed to read the house rooms:', error);
        }
        const abilityLevels = this._readLiveAbilityLevels();
        if (abilityLevels && Array.isArray(original.abilities)) {
            original.abilities = original.abilities.map((slot) =>
                slot?.hrid && abilityLevels.has(slot.hrid) ? { ...slot, level: abilityLevels.get(slot.hrid) } : slot
            );
        }
        const skillLevels = this._readLiveSkillLevels();
        if (skillLevels) {
            for (const [key, level] of skillLevels) {
                if (original[key] !== undefined) original[key] = level;
            }
        }
        const worn = this._readLiveEquipment();
        if (worn && original.equipment) {
            for (const [slot, piece] of Object.entries(original.equipment)) {
                if (piece?.hrid && worn[slot]?.hrid === piece.hrid) {
                    original.equipment[slot] = { ...piece, enhancementLevel: worn[slot].enhancementLevel };
                }
            }
        }
        let shrines = null;
        try {
            shrines = readGuildShrineLevels();
        } catch (error) {
            console.error('[SimEditor] Failed to read the guild shrine levels:', error);
        }
        // Nothing read is not every shrine at zero (see `_syncGuildShrinesFromGame`)
        if (!shrines || typeof shrines !== 'object' || !Object.keys(shrines).length) return;
        const detailMap = getGuildBuffDetailMap();
        original.guildShrineLevels = { ...(original.guildShrineLevels || {}) };
        for (const [buffHrid, rawLevel] of Object.entries(shrines)) {
            const level = Math.max(0, Math.floor(Number(rawLevel) || 0));
            original.guildShrineLevels[buffHrid] = level;
            const detail = detailMap[buffHrid];
            if (detail?.isCombat)
                original.guildCombatBuffs = applyGuildBuffLevel(original.guildCombatBuffs, detail, level);
        }
    }

    /**
     * Import players from parsed export data.
     * @param {Array<Object>} players - Player DTOs
     * @param {Array<string>} names - Player names
     * @param {Array<Object>} [skipped] - Equipment `parseShykaiImport` could not place
     * @param {Array<{slot: number, text: string}>} [notes] - What the import clamped or cut, per pasted slot
     */
    importPlayers(players, names, skipped = [], notes = []) {
        if (!this._editedDTOs) {
            this._editedDTOs = {};
            this._originalDTOs = {};
            this._editedPlayerInfo = [];
        }

        // The lowest vacant slot, not always max+1: removing player1 and then
        // adding a member used to land the newcomer on player6, which
        // Export Party then wrote as key "6" — a key parseShykaiImport's own
        // multi-slot loop never looks at (it only ever reads "1" through
        // "5"), so that player silently vanished on the next Import. Filling
        // gaps first keeps every hrid this editor ever hands out inside the
        // 1-5 range Export Party and parseShykaiImport agree on, as long as
        // the party itself never exceeds five (already enforced by callers).
        const usedSlots = new Set(
            this._editedPlayerInfo
                .map((p) => parseInt(p.hrid.match(/player(\d+)/)?.[1], 10))
                .filter((n) => Number.isFinite(n))
        );
        let candidateSlot = 1;
        const allocateSlot = () => {
            while (usedSlots.has(candidateSlot)) candidateSlot++;
            usedSlots.add(candidateSlot);
            return candidateSlot;
        };

        // Each skipped entry is tagged by the pasted export's own slot number
        // (1-5, see parseShykaiImport), not the hrid it lands under here —
        // this maps the former to the latter so replacePlayer can later tell
        // which accumulated entries are this player's own (see its own
        // comment on the same subject).
        const originalSlotToNewHrid = {};

        for (let i = 0; i < players.length; i++) {
            const dto = players[i];
            const originalSlot = parseInt(dto.hrid?.match(/player(\d+)/)?.[1], 10);
            const slot = allocateSlot();
            dto.hrid = `player${slot}`;
            if (Number.isFinite(originalSlot)) originalSlotToNewHrid[originalSlot] = dto.hrid;
            this._editedDTOs[dto.hrid] = dto;
            this._originalDTOs[dto.hrid] = structuredClone(dto);
            this._editedPlayerInfo.push({ hrid: dto.hrid, name: names[i] || `Player ${slot}` });
        }
        this._rosterEdited = true;

        this._activeEditPlayer = this._editedPlayerInfo[this._editedPlayerInfo.length - 1]?.hrid;
        this._selfHrid = this._selfHrid || null;
        this._missingMembers = [];
        this._missingMemberIds = [];
        // The loaded members keep their notes; the missing ones went with `_missingMembers`
        this._profileStatus = (this._profileStatus || []).filter((entry) => entry.hrid);
        // Added to, not replaced: an import *appends* its players to the ones
        // already loaded (`nextSlot` above continues the numbering), so a second
        // import that placed everything would otherwise clear the note about the
        // first import's dropped gear while those players are still in the party
        // — the hole silently back, which is the whole thing the note is for.
        // The paths that genuinely replace the loaded players clear it outright.
        const taggedSkipped = (Array.isArray(skipped) ? skipped : []).map((entry) => ({
            ...entry,
            hrid: originalSlotToNewHrid[entry.slot] ?? null,
        }));
        this._importSkipped = [...(this._importSkipped || []), ...taggedSkipped];
        const taggedNotes = (Array.isArray(notes) ? notes : []).map((entry) => ({
            text: entry.text,
            hrid: originalSlotToNewHrid[entry.slot] ?? null,
        }));
        this._importNotes = [...(this._importNotes || []), ...taggedNotes];
        this._partyKeyAtLoad = null;
        this._editorInitialized = true;
        this._selectedLoadoutName = '';
        this._scenarioToken++;
        // The imported players may have moved who is highest level, or turned
        // a solo build into a party — see _recomputeLevelGapDebuffs.
        this._recomputeLevelGapDebuffs();

        this.renderEditor();
    }

    /**
     * Load a pasted build into the Lab, in place of whoever is there: a labyrinth run is one player's, and every Lab
     * sim must be of the build on screen. Reset to Me brings this character back.
     * @private
     * @param {Object} result - From `parseShykaiImport`
     */
    _importIntoLab({ players, names, skipped, notes, labyrinthSetups }) {
        const setup = labyrinthSetups?.[0] ?? { levels: null, crates: null };
        this._onLabyrinthImport?.(setup);
        const missing = [!setup.crates && 'crates', !setup.levels && 'shop levels'].filter(Boolean).join(' or ');
        const parts = [
            missing
                ? `This export does not say ${names[0]}'s ${missing}, so yours are used.`
                : `Running with ${names[0]}'s crates and shop levels.`,
            players.length > 1 ? `Only the first of the ${players.length} pasted builds was loaded.` : '',
            'Reset to Me brings yours back.',
        ];
        this.replaceParty(players.slice(0, 1), names, skipped, { note: parts.filter(Boolean).join(' '), notes });
    }

    /**
     * How many players are currently loaded, for the party-size cap on adding more.
     * @returns {number}
     */
    playerCount() {
        return (this._editedPlayerInfo || []).length;
    }

    /**
     * Replace one loaded player's build with an imported one, in place: the
     * slot (hrid) stays the same, so its position in the tab row does not move,
     * and every other loaded player's DTO is left completely untouched.
     *
     * This is the "Replace <name>" import option, as opposed to "Add as new
     * member" (`importPlayers`), which appends a new slot instead.
     *
     * @param {string} hrid - The slot to replace; must already be loaded
     * @param {Object} dto - Imported player DTO
     * @param {string} name - Imported player's display name
     * @param {Array<Object>} [skipped] - Equipment `parseShykaiImport` could not place
     * @returns {boolean} False when `hrid` is not a currently loaded slot
     */
    replacePlayer(hrid, dto, name, skipped = [], notes = []) {
        if (!this._editedDTOs || !this._editedDTOs[hrid]) return false;
        // Read before the slot stops being "you" below
        const wasSelf = this._selfHrid === hrid;

        // The panel-wide Loadout dropdown is applied to whichever player was
        // `_activeEditPlayer` at the moment it was applied (see
        // `_applyLoadoutToDTO`), which is not always self (or the currently
        // active tab) — a self-loaded player can switch tabs to someone
        // else's build, apply a loadout there, then switch back, leaving the
        // selection targeting that other tab. `getLoadoutNameFor` already
        // knows the real target: it reads `_loadoutAppliedNames`, the same
        // map `_applyLoadoutToDTO` writes to, falling back to the self/active
        // guess only when nothing has actually been applied yet. Read before
        // any of this function's own mutations, since those are what would
        // make that lookup stale.
        const wasLoadoutTarget = Boolean(this.getLoadoutNameFor(hrid));

        dto.hrid = hrid;
        this._editedDTOs[hrid] = dto;
        this._originalDTOs[hrid] = structuredClone(dto);
        // Both maps move together here, so only this flag tells an automatic reload it was a hand edit
        this._rosterEdited = true;

        const infoIdx = this._editedPlayerInfo.findIndex((p) => p.hrid === hrid);
        if (infoIdx >= 0) {
            this._editedPlayerInfo[infoIdx] = { hrid, name: name || this._editedPlayerInfo[infoIdx].name };
        }

        // The replaced slot is no longer the party member (or profile) it was
        // loaded from, so any note about that loaded state no longer applies to it.
        this._profileStatus = (this._profileStatus || []).filter((entry) => entry.hrid !== hrid);
        // The replaced slot's own prior skipped-equipment entries (from the
        // import that first put a player in this slot, or an earlier Replace
        // of it) are dropped before the new ones are added — a replacement is
        // a fresh build, and the old build's "not equipped" warning must not
        // survive it once nothing here still wears that build. Entries tagged
        // for a *different* slot (see importPlayers/this same tagging) are
        // untouched, same as a second import never clearing another slot's note.
        const taggedSkipped = (Array.isArray(skipped) ? skipped : []).map((entry) => ({ ...entry, hrid }));
        this._importSkipped = [...(this._importSkipped || []).filter((entry) => entry.hrid !== hrid), ...taggedSkipped];
        this._importNotes = [
            ...(this._importNotes || []).filter((entry) => entry.hrid !== hrid),
            ...(Array.isArray(notes) ? notes : []).map((entry) => ({ text: entry.text, hrid })),
        ];
        // Replacing yourself means the slot is no longer "you" — the live
        // house-room/guild-shrine sync in getEditedDTOs targets `_selfHrid`
        // and must stop touching a slot that now holds an imported build.
        if (this._selfHrid === hrid) this._selfHrid = null;
        this._forgetAppliedLoadouts(hrid);
        // The panel-wide Loadout selection (see the comment above
        // `wasLoadoutTarget`) no longer names anything this replaced build
        // wears — cleared to "Current Gear" rather than left pointing at a
        // loadout the fresh import was never given.
        if (wasLoadoutTarget) this._selectedLoadoutName = '';
        this._activeEditPlayer = hrid;
        this._editorInitialized = true;
        this._scenarioToken++;
        this._notifyPlayerReplaced(hrid, wasSelf);
        // The replaced player may be a different level than whoever they took
        // the slot from, which can move who in the roster is highest (or lift
        // a solo build into a party for the first time) — every other
        // member's stale, old-roster debuff must not survive that unchanged.
        this._recomputeLevelGapDebuffs();

        this.renderEditor();
        return true;
    }

    /**
     * Replace the whole loaded party with imported players: the "Replace party" import option.
     *
     * Every piece of per-player state goes with the old roster (the same wholesale reset
     * `loadParty` and `resetToSelf` do), so nothing keyed by an old hrid can be read as a
     * new player's. The pasted players take `player1`..`playerN` in pasted order whatever
     * slot numbers the export carried, and the first one becomes the active tab. The
     * Solo checkbox is panel-wide rather than per player, so it is left as it is.
     *
     * @param {Array<Object>} players - Player DTOs from `parseShykaiImport`; their hrids carry the pasted slot numbers
     * @param {Array<string>} names - Player names, same order
     * @param {Array<Object>} [skipped] - Equipment `parseShykaiImport` could not place, tagged by pasted slot number
     * @param {Object} [options]
     * @param {string} [options.note] - A line shown above the editor about where the players came from
     * @param {Array<{slot: number, text: string}>} [options.notes] - What the import clamped or cut, per pasted slot
     * @returns {boolean} False when there is nothing to load
     */
    replaceParty(players, names, skipped = [], { note = '', notes = [] } = {}) {
        const incoming = (Array.isArray(players) ? players : []).slice(0, MAX_PARTY_SIZE);
        if (!incoming.length) return false;

        const dtoMap = {};
        const info = [];
        const pastedSlotToHrid = {};
        incoming.forEach((dto, index) => {
            const hrid = `player${index + 1}`;
            const pastedSlot = parseInt(dto.hrid?.match(/player(\d+)/)?.[1], 10);
            if (Number.isFinite(pastedSlot)) pastedSlotToHrid[pastedSlot] = hrid;
            dto.hrid = hrid;
            dtoMap[hrid] = dto;
            info.push({ hrid, name: names?.[index] || `Player ${index + 1}` });
        });
        // Only entries for a player that was actually loaded; the rest have nobody to be shown on
        const taggedSkipped = (Array.isArray(skipped) ? skipped : [])
            .filter((entry) => pastedSlotToHrid[entry.slot])
            .map((entry) => ({ ...entry, hrid: pastedSlotToHrid[entry.slot] }));

        this._originalDTOs = structuredClone(dtoMap);
        this._editedDTOs = dtoMap;
        this._editedPlayerInfo = info;
        // An imported build is nobody's live character, so the house/shrine sync has no row to follow
        this._selfHrid = null;
        this._activeEditPlayer = info[0].hrid;
        this._missingMembers = [];
        this._missingMemberIds = [];
        this._profileStatus = [];
        this._importSkipped = taggedSkipped;
        this._importNotes = (Array.isArray(notes) ? notes : [])
            // A slot that could not be read has no player to hang on, and is said all the same
            .filter((entry) => entry.damaged || pastedSlotToHrid[entry.slot])
            .map((entry) => ({ text: entry.text, hrid: pastedSlotToHrid[entry.slot] ?? null }));
        this._externalNote = note || '';
        this._loadoutFetchNote = '';
        this._partyKeyAtLoad = null;
        this._forgetAppliedLoadouts();
        // Cleared and not saved: the remembered selection belongs to the live character, not these builds
        this._selectedLoadoutName = '';
        this._rosterEdited = true;
        // Not the game's party: Fetch would reload the game party over the pasted roster
        this._rosterFromPaste = true;
        this._editorInitialized = true;
        this._scenarioToken++;
        this._notifyScenarioReplaced();
        this._recomputeLevelGapDebuffs();

        this.renderEditor();
        return true;
    }

    /**
     * Whether this editor offers Save party / Load party: the combat sim's Configure tab only (the lab and skilling
     * editors hold one player, and a skilling build carries fields a saved build does not keep).
     * @returns {boolean}
     * @private
     */
    _offersSavedParties() {
        return !this.labMode && !this.skillingMode;
    }

    /**
     * Close the Save party / Load party form and forget what it held. Any read still out is dropped when it lands.
     * @private
     */
    _closeSavedForm() {
        this._savedForm = null;
        this._savedLists = null;
        this._savedPendingDelete = null;
        this._savedPendingUpdate = null;
        this._savedToken++;
    }

    /**
     * The outcome line under the Save party / Load party form.
     * @param {string} text
     * @param {boolean} [warn=false]
     * @private
     */
    _setSavedNote(text, warn = false) {
        this._savedNote = text || '';
        this._savedNoteWarn = Boolean(text) && warn;
        // Shown only until the loaded players are next replaced (a reset, an import, another load)
        this._savedNoteScenario = this._scenarioToken;
    }

    /**
     * Every loaded player as Save party stores them: in tab order, you included, each with the build a run uses now.
     * @returns {Array<{name: string, dto: Object, gameMode: string|null}>}
     * @private
     */
    _rosterForSaving() {
        const dtos = this.getEditedDTOs() || {};
        const players = [];
        for (const { hrid, name } of this._editedPlayerInfo || []) {
            const dto = dtos[hrid];
            if (!dto) continue;
            const liveMode = hrid === this._selfHrid ? dataManager.getCurrentCharacterGameMode?.() : null;
            players.push({ name, dto: structuredClone(dto), gameMode: dto.gameMode || liveMode || null });
        }
        return players;
    }

    /**
     * Save every loaded player under a name (Save party). The roster is read before the write, so an edit made
     * while the write is out is not part of it.
     * @param {string} name
     * @returns {Promise<Object|null>} The `saveRoster` result, or null when nothing was asked
     */
    async saveLoadedRoster(name) {
        if (!this._offersSavedParties() || !this._editedDTOs || this._savedBusy) return null;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const players = this._rosterForSaving();
        this._savedBusy = true;
        let result = null;
        try {
            result = await saveRoster(name, players);
        } finally {
            this._savedBusy = false;
        }
        // Another character's editor now: the outcome belongs to the one that left
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) return result;
        if (result.ok) {
            const skipped = result.skipped.length
                ? ` Left out (no build that can be saved): ${result.skipped.map((s) => s.name).join(', ')}.`
                : '';
            const count = players.length - result.skipped.length;
            this._setSavedNote(
                `Saved "${result.name}" (${count} player${count === 1 ? '' : 's'})` +
                    `${result.duplicate ? ' — another saved party already has that name' : ''}.${skipped}`,
                result.duplicate || result.skipped.length > 0
            );
            this._savedLastId = result.id;
            this._savedDraft = '';
            this._closeSavedForm();
        } else if (result.reason) {
            this._setSavedNote(`Not saved: ${result.reason}.`, true);
        } else {
            this._setSavedNote('Not saved: the list could not be written.', true);
        }
        this.renderEditor();
        return result;
    }

    /**
     * Replace the players of a roster saved here with the loaded ones, keeping its name: the first call asks, the
     * second (for the same one) writes. The roster is read before the write, as in {@link saveLoadedRoster}.
     * @param {string} id
     * @returns {Promise<boolean>} Whether it was updated
     */
    async updateSavedRoster(id) {
        if (!this._offersSavedParties() || !this._editedDTOs || this._savedBusy) return false;
        // Other players loaded since the question was asked: ask again
        if (this._savedPendingUpdate !== id || this._savedPendingScenario !== this._scenarioToken) {
            this._savedPendingUpdate = id;
            this._savedPendingScenario = this._scenarioToken;
            this._setSavedNote('');
            this.renderEditor();
            // The redraw puts a long list back at its top: keep the row being asked about in view
            this._editorEl?.querySelector('[data-saved-update-pending]')?.scrollIntoView?.({ block: 'nearest' });
            return false;
        }
        this._savedPendingUpdate = null;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const token = this._savedToken;
        const players = this._rosterForSaving();
        // The copy on screen is the one agreed to: a later one in storage is not overwritten
        const seen = this._savedLists?.rosters.find((p) => p.id === id)?.updatedAt;
        this._savedBusy = true;
        let result;
        try {
            result = await updateRoster(id, players, seen);
        } finally {
            this._savedBusy = false;
        }
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) return result.ok;
        if (result.ok) {
            const count = players.length;
            this._savedLastId = id;
            this._setSavedNote(`Updated "${result.name}" (${count} player${count === 1 ? '' : 's'}).`);
            if (token === this._savedToken) this._closeSavedForm();
        } else {
            let why = 'the list could not be written';
            if (result.reason) why = result.reason;
            else if (result.changed)
                why =
                    'that party was changed in another tab or by a sync; it is shown as it is now, press Update again';
            else if (!result.found && result.saved && !result.saved.parties.some((p) => p.id === id))
                why = 'that party is no longer saved (deleted, or removed by a sync)';
            this._setSavedNote(`Not updated: ${why}.`, true);
            if (token === this._savedToken && this._savedLists) {
                this._savedLists = { ...this._savedLists, rosters: result.saved.parties };
            }
        }
        this.renderEditor();
        return result.ok;
    }

    /**
     * Open Load party: read both saved lists (this tab's and the Party tab's) and show them.
     * @returns {Promise<void>}
     */
    async openSavedList() {
        if (!this._offersSavedParties()) return;
        this._closeSavedForm();
        this._savedForm = 'load';
        this._setSavedNote('');
        this.renderEditor();
        await this._readSavedLists();
    }

    /**
     * Read both saved lists into the open Save party or Load party form and redraw it; dropped if the form was closed or
     * reopened, or the character changed, while the read was out.
     * @returns {Promise<void>}
     * @private
     */
    async _readSavedLists() {
        const token = this._savedToken;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const [rosters, parties, rosterSeen, partySeen] = await Promise.all([
            loadSavedRosters(),
            loadSavedParties(),
            loadCappedSeen(SAVED_ROSTERS_KEY),
            loadCappedSeen(SAVED_PARTIES_KEY),
        ]);
        if (token !== this._savedToken || (dataManager.getCurrentCharacterId?.() ?? null) !== owner) return;
        // What a sync fold dropped past the cap is on the records themselves, so it is reported here even if
        // nothing was open when the fold ran
        const lost = [
            { unseen: unseenCapped(rosters, rosterSeen), max: MAX_SAVED_ROSTERS, what: 'saved here' },
            { unseen: unseenCapped(parties, partySeen), max: MAX_SAVED_PARTIES, what: 'from the Party tab' },
        ].filter((list) => list.unseen.length);
        this._savedLists = { rosters: rosters.parties, parties: parties.parties, lost };
        // A name being typed while the lists were read keeps its place
        const typing = document.activeElement?.id === 'mwi-csim-save-party-name' ? document.activeElement : null;
        const caret = typing?.selectionStart ?? null;
        this.renderEditor();
        if (!typing) return;
        const input = this._editorEl?.querySelector('#mwi-csim-save-party-name');
        input?.focus();
        if (caret !== null) input?.setSelectionRange?.(caret, caret);
    }

    /**
     * Dismiss the sync-eviction notes in the open Load party form, on this device only.
     * @returns {Promise<void>}
     * @private
     */
    async _dismissSavedLost() {
        const lists = this._savedLists;
        if (!lists?.lost?.length) return;
        const token = this._savedToken;
        const stamps = [
            [SAVED_ROSTERS_KEY, lists.lost.find((l) => l.what === 'saved here')],
            [SAVED_PARTIES_KEY, lists.lost.find((l) => l.what === 'from the Party tab')],
        ].filter(([, list]) => list);
        // Hidden at once; a stamp that could not be written just shows the note again on the next read
        if (token === this._savedToken && this._savedLists === lists) {
            this._savedLists = { ...lists, lost: [] };
            this.renderEditor();
        }
        await Promise.all(
            stamps.map(([key, list]) =>
                dismissCapped(
                    key,
                    list.unseen.map((entry) => entry.id)
                )
            )
        );
    }

    /**
     * Replace the loaded players with a saved one, read fresh from storage (a sync pull or another tab may have
     * changed or deleted it since the list was drawn).
     *
     * A roster saved here loads every player as saved, you included: the record is account-wide, so the "you" in
     * it may be another character's build, and no row becomes the live self. Like Replace party, the roster is not
     * the game's party, so Fetch loadout stays hidden unless it names the party you are in.
     *
     * A party saved on the Party tab holds the players besides you; it loads as you (live) plus them, the way the
     * Party tab's own "load into the editor" does.
     *
     * @param {'roster'|'party'} source - Which list the id is from
     * @param {string} id
     * @returns {Promise<boolean>} Whether anything was loaded
     */
    async loadSavedEntry(source, id) {
        if (!this._offersSavedParties() || this._savedBusy) return false;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const scenario = this._scenarioToken;
        const token = this._savedToken;
        this._savedBusy = true;
        let saved;
        try {
            saved = source === 'roster' ? await loadSavedRosters() : await loadSavedParties();
        } finally {
            this._savedBusy = false;
        }
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) return false;
        // Something else replaced the players, or the form was closed, while the list was read: that wins
        if (this._scenarioToken !== scenario || this._savedToken !== token) return false;
        const entry = saved.parties.find((p) => p.id === id);
        if (!entry) {
            this._setSavedNote('That party is no longer saved (deleted, or removed by a sync).', true);
            this._savedLists = null;
            this._savedPendingDelete = null;
            this.renderEditor();
            await this._readSavedLists();
            return false;
        }
        const { members, skipped } = usableMembers(entry);
        const skippedText = skipped.length ? ` ${skipped.join(', ')} could not be loaded.` : '';
        if (!members.length) {
            this._setSavedNote(`"${entry.name}" has no player this version can load.`, true);
            this.renderEditor();
            return false;
        }
        const note = `From the saved party "${entry.name}"`;
        if (source === 'roster') {
            if (members.length > MAX_PARTY_SIZE) {
                this._setSavedNote(`"${entry.name}" has more than ${MAX_PARTY_SIZE} players.`, true);
                this.renderEditor();
                return false;
            }
            this._closeSavedForm();
            // Each player keeps the mode they were saved with (what prices and taxes them as someone other than
            // the live you), put back on a build that did not carry it, the live you's among them
            const players = members.map((m) =>
                m.dto.gameMode || !m.gameMode ? m.dto : { ...m.dto, gameMode: m.gameMode }
            );
            this.replaceParty(
                players,
                members.map((m) => m.name),
                [],
                { note }
            );
            this._savedLastId = id;
            const modeText = savedModeNote(players, dataManager.getCurrentCharacterGameMode?.());
            this._setSavedNote(`Loaded "${entry.name}".${skippedText}${modeText}`, skipped.length > 0 || !!modeText);
            this.renderEditor();
            return true;
        }
        const others = withoutOwnCharacter(members, dataManager.characterData?.character?.name);
        const ownText = others.note ? ` ${others.note}` : '';
        if (!others.members.length) {
            this._setSavedNote(`"${entry.name}" has nobody else to load:${ownText}`, true);
            this.renderEditor();
            return false;
        }
        if (1 + others.members.length > MAX_PARTY_SIZE) {
            this._setSavedNote(
                `"${entry.name}" and you would be more than ${MAX_PARTY_SIZE} players, more than the editor holds.`,
                true
            );
            this.renderEditor();
            return false;
        }
        const self = buildPlayerDTO();
        if (!self) {
            this._setSavedNote('No character data available.', true);
            this.renderEditor();
            return false;
        }
        const mode = dataManager.getCurrentCharacterGameMode?.() || undefined;
        const teammates = others.members.map((m) => {
            // Priced and taxed as the live character's mode, as the Party tab loads them
            const dto = { ...m.dto };
            if (mode) dto.gameMode = mode;
            else delete dto.gameMode;
            return dto;
        });
        this._closeSavedForm();
        this.loadParty(
            [self, ...teammates],
            [dataManager.characterData?.character?.name || 'You', ...others.members.map((m) => m.name)],
            {
                selfIsLive: true,
                note,
            }
        );
        // A saved party is not the game's party: Fetch loadout would reload that over it, and an automatic reload
        // must not throw it away
        this._rosterEdited = true;
        this._rosterFromPaste = true;
        this._setSavedNote(
            `Loaded "${entry.name}" with you.${skippedText}${ownText}`,
            skipped.length > 0 || Boolean(ownText)
        );
        this.renderEditor();
        return true;
    }

    /**
     * Delete a roster saved here: the first call asks, the second (for the same one) deletes.
     * @param {string} id
     * @returns {Promise<boolean>} Whether it was deleted
     */
    async deleteSavedRoster(id) {
        if (!this._offersSavedParties() || this._savedBusy) return false;
        if (this._savedPendingDelete !== id) {
            this._savedPendingDelete = id;
            this.renderEditor();
            return false;
        }
        this._savedPendingDelete = null;
        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const token = this._savedToken;
        this._savedBusy = true;
        let result;
        try {
            result = await removeRoster(id);
        } finally {
            this._savedBusy = false;
        }
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) return result.ok && result.found;
        if (!result.ok) this._setSavedNote('Could not delete: the list could not be written.', true);
        else this._setSavedNote(result.found ? 'Deleted.' : 'That party was already deleted.');
        if (token === this._savedToken && this._savedLists) {
            this._savedLists = { ...this._savedLists, rosters: result.saved.parties };
        }
        this.renderEditor();
        return result.ok && result.found;
    }

    /**
     * The Save party / Load party buttons for the player tab row.
     * @returns {string} HTML
     * @private
     */
    _renderSavedButtons() {
        if (!this._offersSavedParties()) return '';
        const style = (open) =>
            open
                ? `background:${ACCENT_BG}; border:1px solid ${ACCENT_BORDER}; color:${ACCENT};`
                : 'background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;';
        const base = 'padding:3px 8px; border-radius:5px; font-size:11px; cursor:pointer; font-family:inherit;';
        return (
            `<button id="mwi-csim-save-party-btn" style="${style(this._savedForm === 'save')} ${base}"
                title="Save every loaded player, you included, with their build, to load again later, or update a party already saved here">Save party</button>` +
            `<button id="mwi-csim-load-party-btn" style="${style(this._savedForm === 'load')} ${base}"
                title="Replace the loaded players with a saved party (saved here or on the Party tab)">Load party</button>`
        );
    }

    /**
     * The open Save party / Load party form and the last outcome.
     * @returns {string} HTML, or '' when neither is open and there is nothing to say
     * @private
     */
    _renderSavedForm() {
        if (!this._offersSavedParties()) return '';
        let html = '';
        const small = 'padding:3px 10px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;';
        const plain = `background:rgba(255,255,255,0.04); border:1px solid #333; color:#888; ${small}`;
        if (this._savedForm === 'save') {
            const count = (this._editedPlayerInfo || []).length;
            html += `<div data-saved-form="save" style="display:flex; gap:6px; margin-bottom:8px; flex-wrap:wrap; align-items:center;">
                <input id="mwi-csim-save-party-name" type="text" maxlength="40" placeholder="Party name"
                    value="${escapeHtml(this._savedDraft)}" style="flex:1; min-width:120px;
                    background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                    border-radius:4px; padding:3px 6px; font-size:12px; font-family:inherit;">
                <button id="mwi-csim-save-party-go" style="${GAME_BTN_CSS} ${small} font-weight:600;"${
                    this._savedBusy ? ' disabled' : ''
                }>Save ${count} player${count === 1 ? '' : 's'}</button>
                <button id="mwi-csim-saved-cancel" style="${plain}">Cancel</button>
            </div>`;
            html += this._renderUpdateList(small, plain);
        } else if (this._savedForm === 'load') {
            html += `<div data-saved-form="load" style="margin-bottom:8px; padding:6px 8px; border:1px solid #333;
                border-radius:5px; background:rgba(255,255,255,0.02); font-size:11px;">`;
            const lists = this._savedLists;
            if (lists?.lost?.length) {
                const text = lists.lost
                    .map(
                        (list) =>
                            `${list.what[0].toUpperCase()}${list.what.slice(1)}: ${cappedNoteText(list.unseen, list.max)}`
                    )
                    .join(' ');
                html += `<div data-saved-lost style="display:flex; gap:6px; align-items:center; color:#ff9800; margin-bottom:6px;">
                    <span style="flex:1; min-width:0;">${escapeHtml(text)}</span>
                    <button id="mwi-csim-saved-lost-dismiss" style="${plain}">Dismiss</button>
                </div>`;
            }
            if (!lists) {
                html += `<div style="color:#888;">Reading the saved parties…</div>`;
            } else if (!lists.rosters.length && !lists.parties.length) {
                html += `<div style="color:#888;">No saved parties yet. Save one here with Save party, or on the Party tab.</div>`;
            } else {
                const row = (source, entry, players) => {
                    const pending = source === 'roster' && this._savedPendingDelete === entry.id;
                    const del =
                        source === 'roster'
                            ? `<button data-saved-delete="${escapeHtml(entry.id)}" style="${plain} ${
                                  pending ? 'color:#f66; border-color:#f66;' : 'color:#f44;'
                              }" title="Delete this saved party">${pending ? 'Delete?' : '×'}</button>`
                            : '';
                    return `<div style="display:flex; gap:6px; align-items:center; margin:3px 0;">
                        <span style="color:#ddd; font-weight:600;">${escapeHtml(entry.name)}</span>
                        <span style="color:#888; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"
                            title="${escapeHtml(players)}">${escapeHtml(players)}</span>
                        <button data-saved-load="${source}:${escapeHtml(entry.id)}" style="${GAME_BTN_CSS} ${small}"${
                            this._savedBusy ? ' disabled' : ''
                        }>Load</button>${del}
                    </div>`;
                };
                if (lists.rosters.length) {
                    html += `<div style="color:#aaa; margin-bottom:2px;">Saved here</div>`;
                    for (const entry of lists.rosters) {
                        html += row('roster', entry, entry.members.map((m) => m.name).join(', '));
                    }
                }
                if (lists.parties.length) {
                    html += `<div style="color:#aaa; margin:${lists.rosters.length ? '6px' : '0'} 0 2px;"
                        title="Parties saved on the Party tab hold the players besides you; you load as you are now">From the Party tab (loads with you)</div>`;
                    for (const entry of lists.parties) {
                        html += row('party', entry, ['You', ...entry.members.map((m) => m.name)].join(', '));
                    }
                }
            }
            html += `<div style="margin-top:4px;"><button id="mwi-csim-saved-cancel" style="${plain}">Close</button></div>`;
            html += '</div>';
        }
        if (this._savedNote && this._savedNoteScenario === this._scenarioToken) {
            html += `<div data-saved-note style="color:${this._savedNoteWarn ? '#c9a227' : '#8c8'}; font-size:11px; margin:-4px 0 8px;">${escapeHtml(this._savedNote)}</div>`;
        }
        return html;
    }

    /**
     * The rosters saved here, each with an Update button, under Save party's name box: the last one loaded or saved
     * first, the rest in the order Load party shows them.
     * @param {string} small - Button size CSS
     * @param {string} plain - Plain button CSS
     * @returns {string} HTML, or '' while the list is read or when nothing is saved
     * @private
     */
    _renderUpdateList(small, plain) {
        const rosters = this._savedLists?.rosters || [];
        if (!rosters.length) return '';
        const last = rosters.filter((entry) => entry.id === this._savedLastId);
        const ordered = [...last, ...rosters.filter((entry) => entry.id !== this._savedLastId)];
        const loaded = (this._editedPlayerInfo || []).map((p) => p.name).join(', ');
        let html = `<div data-saved-update-list style="margin:-2px 0 8px; padding:6px 8px; border:1px solid #333;
            border-radius:5px; background:rgba(255,255,255,0.02); font-size:11px; max-height:170px; overflow-y:auto;">
            <div style="color:#aaa; margin-bottom:2px;">Or update a saved party with the loaded players</div>`;
        for (const entry of ordered) {
            const players = entry.members.map((m) => m.name).join(', ');
            const pending = this._savedPendingUpdate === entry.id && this._savedPendingScenario === this._scenarioToken;
            // Asked with both line-ups in view: what is there now, and what replaces it
            const detail = pending ? `${players} → ${loaded}` : players;
            html += `<div style="display:flex; gap:6px; align-items:center; margin:3px 0;">
                <span style="color:#ddd; font-weight:600;">${escapeHtml(entry.name)}</span>
                <span style="color:${pending ? '#c9a227' : '#888'}; flex:1; min-width:0; ${
                    pending ? '' : 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap;'
                }" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>
                <button data-saved-update="${escapeHtml(entry.id)}"${pending ? ' data-saved-update-pending' : ''} style="${
                    pending ? `${plain} color:#c9a227; border-color:#c9a227;` : `${GAME_BTN_CSS} ${small}`
                }" title="Replace this saved party's players and builds with the ones loaded now; its name stays"${
                    this._savedBusy ? ' disabled' : ''
                }>${pending ? 'Replace?' : 'Update'}</button>
            </div>`;
        }
        return `${html}</div>`;
    }

    /**
     * Wire the Save party / Load party controls after a render.
     * @param {HTMLElement} editorArea
     * @private
     */
    _bindSavedForm(editorArea) {
        if (!this._offersSavedParties()) return;
        editorArea.querySelector('#mwi-csim-save-party-btn')?.addEventListener('click', () => {
            const open = this._savedForm === 'save';
            this._closeSavedForm();
            this._setSavedNote('');
            if (!open) this._savedForm = 'save';
            this.renderEditor();
            if (open) return;
            editorArea.querySelector('#mwi-csim-save-party-name')?.focus();
            // The parties it can update instead
            this._readSavedLists();
        });
        editorArea.querySelector('#mwi-csim-load-party-btn')?.addEventListener('click', () => {
            if (this._savedForm === 'load') {
                this._closeSavedForm();
                this.renderEditor();
                return;
            }
            this.openSavedList();
        });
        editorArea
            .querySelector('#mwi-csim-saved-lost-dismiss')
            ?.addEventListener('click', () => this._dismissSavedLost());
        editorArea.querySelector('#mwi-csim-saved-cancel')?.addEventListener('click', () => {
            this._closeSavedForm();
            this._setSavedNote('');
            this.renderEditor();
        });
        const nameInput = editorArea.querySelector('#mwi-csim-save-party-name');
        nameInput?.addEventListener('input', () => {
            this._savedDraft = nameInput.value;
        });
        const save = () => {
            const name = (nameInput?.value ?? this._savedDraft).trim();
            this._savedDraft = nameInput?.value ?? this._savedDraft;
            if (!name) {
                this._setSavedNote('Give the party a name first.', true);
                this.renderEditor();
                return;
            }
            this.saveLoadedRoster(name);
        };
        nameInput?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') save();
        });
        editorArea.querySelector('#mwi-csim-save-party-go')?.addEventListener('click', save);
        editorArea.querySelectorAll('[data-saved-load]').forEach((button) => {
            button.addEventListener('click', () => {
                const value = button.getAttribute('data-saved-load') || '';
                const at = value.indexOf(':');
                this.loadSavedEntry(value.slice(0, at) === 'roster' ? 'roster' : 'party', value.slice(at + 1));
            });
        });
        editorArea.querySelectorAll('[data-saved-update]').forEach((button) => {
            button.addEventListener('click', () => this.updateSavedRoster(button.getAttribute('data-saved-update')));
        });
        editorArea.querySelectorAll('[data-saved-delete]').forEach((button) => {
            button.addEventListener('click', () => this.deleteSavedRoster(button.getAttribute('data-saved-delete')));
        });
    }

    /**
     * Is there a party the editor could load right now?
     *
     * A solo character still carries a `partySlotMap` with one filled slot in it,
     * so "in a party" is two or more slots with a character in them — anything
     * less and "Reset to Party" would be the same button as "Reset to Me" with a
     * more interesting name.
     *
     * @returns {boolean} True when the character is grouped with someone
     */
    hasPartyData() {
        return this._partySignature().count > 1;
    }

    /**
     * The party as the game states it now: who, how many, and where that came from.
     *
     * `dataManager.getPartyMembers()` prefers the roster the last battle named over
     * the one `init_character_data` carried, and a `party_updated` message over
     * both, which is how a party joined after the page loaded reaches this panel.
     *
     * @private
     * @returns {{key: string, count: number, source: string}}
     */
    _partySignature() {
        const { members = [], source = 'none' } = dataManager.getPartyMembers?.() || {};
        return {
            key: members
                .map((member) => member.characterID)
                .sort()
                .join(','),
            count: members.length,
            source,
        };
    }

    /**
     * Throw away the loaded players and load just this character, as they are now.
     *
     * The point of the button is escaping a Configure tab full of imported
     * strangers, so it reads the character live rather than restoring
     * `_originalDTOs` — those are a snapshot of whatever was loaded last, which
     * after an import is the strangers. The selected loadout is cleared for the
     * same reason: what comes back is current gear, and the dropdown must say so.
     *
     * Zone, tier and hours live on the panel rather than in here, so they are
     * untouched by design.
     *
     * @returns {boolean} False when there is no character data to read
     */
    resetToSelf() {
        const selfDTO = buildPlayerDTO();
        if (!selfDTO) return false;

        selfDTO.hrid = 'player1';
        selfDTO.debuffOnLevelGap = 0;
        const dtoMap = { player1: selfDTO };

        this._originalDTOs = structuredClone(dtoMap);
        this._editedDTOs = structuredClone(dtoMap);
        this._editedPlayerInfo = [{ hrid: 'player1', name: dataManager.characterData?.character?.name || 'Player 1' }];
        this._selfHrid = 'player1';
        this._activeEditPlayer = 'player1';
        this._missingMembers = [];
        this._missingMemberIds = [];
        this._profileStatus = [];
        this._importSkipped = [];
        this._importNotes = [];
        this._externalNote = '';
        this._loadoutFetchNote = '';
        this._selectedLoadoutName = '';
        this._forgetAppliedLoadouts();
        this._partyKeyAtLoad = this._partySignature().key;
        this._rosterFromPaste = false;
        // With the setting on, asking for only yourself quiets the party hints again
        this._partyMode = this._openWithSelf?.() ? 'self' : 'party';
        this._editorInitialized = true;
        this._scenarioToken++;
        this._notifyRosterReloaded();

        this.renderEditor();
        this._saveLoadoutReset();
        return true;
    }

    /**
     * Throw away the loaded players and load this character plus the current party.
     *
     * This is `initEditor` again, which is exactly right: that is the path that
     * reads the live party and it re-reads it every time — and what it re-reads
     * now moves, because `dataManager.getPartyMembers()` prefers the roster the
     * last battle stated over the frozen login one. What a party member's
     * loadout is built from is a cached `profile_shared` payload — their gear,
     * skills, abilities and house from the last time their character card was
     * opened, plus live consumables when a fight is in progress — so a member
     * nobody has ever opened cannot be loaded at all. Those come back in
     * `missingMembers` and the editor says so rather than inventing a body for
     * them.
     *
     * @param {Object} [options]
     * @param {boolean} [options.fromButton=false] - The Reset to Party button: also moves the owner's Zone and
     *   Tier to the party's (Fetch never changes a zone the user chose)
     * @param {boolean} [options.withLoadout=fromButton] - Also put this character on the loadout picked for the party
     * @returns {Promise<void>}
     */
    async resetToParty({ fromButton = false, withLoadout = fromButton } = {}) {
        this._selectedLoadoutName = '';
        this._loadoutFetchNote = '';
        // Read before it is cleared below: a reset of an editor that was never loaded is a first load, not a reload
        const wasLoaded = this._editorInitialized;
        this._editorInitialized = false;
        const builtBefore = this._builtToken;
        // Asked for: a later build (one abandoned by a newer scenario, say) still loads the party
        this._partyMode = 'party';
        await this.initEditor({ restoreLoadout: false, reload: wasLoaded, party: true });
        // A character switch or a newer scenario landing inside the build leaves the editor uninitialised, and a
        // reset to self or an import that landed mid-build must win: the scenario must still be the one this build made
        if (
            (fromButton || withLoadout) &&
            this._editorInitialized &&
            this._builtToken !== builtBefore &&
            this._scenarioToken === this._builtToken &&
            this._remembersLoadout()
        ) {
            this._adoptPartyLoadoutAndZone({ withZone: fromButton });
        }
        this._saveLoadoutReset();
    }

    /**
     * The party record, only when it can be believed: the last `party_updated` message set it. A login-time
     * record can describe a party this character has since left.
     *
     * @private
     * @returns {{info: Object|null, stale: boolean}} `stale` is true when a record exists but is not trusted
     */
    _trustedPartyInfo() {
        const info = dataManager.characterData?.partyInfo;
        if (!info) return { info: null, stale: false };
        // Only a `party_updated` message carries the zone and loadout ids: a fight's roster (solo fights
        // included) updates membership and never those, so it does not make a login-time record current
        if (dataManager.partyInfoSource === 'party') return { info, stale: false };
        return { info: null, stale: true };
    }

    /**
     * The saved loadout id this character picked for the party, or 0 for No Loadout.
     *
     * The party's slot for this character is authoritative (0 there is a real "No Loadout"). A dungeon run
     * empties the slot map, and an untrusted record is no reading, so then the running combat action carries
     * the same id.
     *
     * @private
     * @returns {number}
     */
    _partyLoadoutId() {
        const selfId = dataManager.getCurrentCharacterId?.() ?? null;
        const { info } = this._trustedPartyInfo();
        if (info?.party?.status !== 'disbanded') {
            const slot = Object.values(info?.partySlotMap || {}).find(
                (entry) => entry && selfId !== null && String(entry.characterID) === String(selfId)
            );
            if (slot) return Number(slot.characterLoadoutID) || 0;
        }
        const running = runningCombatAction(dataManager.getCurrentActions?.() || []);
        return Number(running?.characterLoadoutID) || 0;
    }

    /**
     * The party record to read the zone from. `party_updated` is the live record. The one `init_character_data`
     * carried is the same record (the My Party tab renders `partyInfo.party.actionHrid` and `difficultyTier`
     * from either), and right after a reload it is the only one there is; it is believed unless a fight's roster
     * names a different set of people than its slots do, which means the party changed after login unseen.
     *
     * @private
     * @returns {{info: Object|null, stale: boolean}}
     */
    _zoneSourceInfo() {
        const info = dataManager.characterData?.partyInfo;
        if (!info) return { info: null, stale: false };
        if (dataManager.partyInfoSource === 'party') return { info, stale: false };
        const slotIds = Object.values(info.partySlotMap || {})
            .filter((entry) => entry?.characterID)
            .map((entry) => String(entry.characterID))
            .sort()
            .join(',');
        const roster = dataManager.battlePartyRoster?.members;
        // Only a roster at least as new as the login record can say it moved on (as getPartyMembers decides)
        const receivedAt = Number.isFinite(dataManager.partyInfoReceivedAt) ? dataManager.partyInfoReceivedAt : null;
        const rosterIsNewer = receivedAt === null || dataManager.battlePartyRoster?.updatedAt >= receivedAt;
        // A roster of one is this character's own solo fight, which says nothing about who is in the party: a
        // member of a party still recruiting fights alone (seen live 2026-11-12 on the test server)
        const selfId = dataManager.getCurrentCharacterId?.() ?? null;
        const soloFight = roster?.length === 1 && String(roster[0]?.characterID) === String(selfId);
        if (slotIds && roster?.length && rosterIsNewer && !soloFight) {
            const rosterIds = roster
                .map((member) => String(member.characterID))
                .sort()
                .join(',');
            if (rosterIds !== slotIds) return { info: null, stale: true };
        }
        return { info, stale: false };
    }

    /**
     * The party's combat zone and tier, or the reason there is none to follow.
     *
     * Order: the party's chosen zone and tier (the party record), then, only when that record carries no combat
     * zone, the combat action this character is running (a party's zone is shared, so a party member's running
     * combat action is the party's). Never a queued action, and never a record that is out of date.
     *
     * @private
     * @returns {{zone: {zoneHrid: string, tier: number}|null, note: string}}
     */
    _partyZone() {
        const outOfDate = { zone: null, note: 'Your party data is out of date, so your zone is unchanged.' };
        const { info, stale } = this._zoneSourceInfo();
        if (stale) return outOfDate;
        const party = info?.party;
        if (!party) return { zone: null, note: 'You are not in a party, so your zone is unchanged.' };
        if (party.status === 'disbanded') return outOfDate;
        const selfId = dataManager.getCurrentCharacterId?.() ?? null;
        const slots = Object.values(info.partySlotMap || {}).filter((entry) => entry?.characterID);
        // An empty map (a dungeon run) cannot say who is in the party; a map that names others can
        if (slots.length && !slots.some((entry) => String(entry.characterID) === String(selfId))) return outOfDate;
        const zoneHrid = String(party.actionHrid || '');
        if (zoneHrid.startsWith('/actions/combat/')) {
            const tier = Number(party.difficultyTier);
            return { zone: { zoneHrid, tier: Number.isInteger(tier) && tier >= 0 ? tier : 0 }, note: '' };
        }
        // A party still forming is not in any fight: a running combat action is then this character's own solo one
        const fighting = party.status === 'battling' || slots.length === 0;
        const running = fighting ? runningCombatAction(dataManager.getCurrentActions?.() || []) : null;
        if (running) {
            const tier = Number(running.difficultyTier);
            return {
                zone: { zoneHrid: running.actionHrid, tier: Number.isInteger(tier) && tier >= 0 ? tier : 0 },
                note: '',
            };
        }
        return { zone: null, note: 'The party has no zone set, so your zone is unchanged.' };
    }

    /**
     * Reset to Party's extra steps: put this character's row on the loadout picked for the party and hand the
     * party's zone to the owner. Synchronous after the rebuild, so nothing can switch character between the
     * reads and the writes.
     *
     * @private
     */
    _adoptPartyLoadoutAndZone({ withZone = true } = {}) {
        const notes = [];

        const loadoutId = this._partyLoadoutId();
        if (loadoutId > 0) {
            const snap = (loadoutSnapshot() || bundledLoadoutSnapshot).getSnapshotById?.(loadoutId) ?? null;
            const combat = Boolean(snap) && snap.actionTypeHrid === '/action_types/combat';
            if (!combat || !this.applyLoadoutByName(snap)) {
                notes.push(
                    snap && !combat
                        ? 'Your party loadout is not a combat loadout, so you are on Current Gear.'
                        : 'Your party loadout is not available (Loadout snapshots is off, or it has not loaded yet), so you are on Current Gear.'
                );
            }
        }

        // Fetch (no zone): the zone stays whatever the user chose
        const found = withZone ? this._partyZone() : null;
        if (found && !found.zone) {
            notes.push(found.note);
        } else if (found && this._onResetToParty) {
            try {
                const note = this._onResetToParty(found.zone);
                if (note) notes.push(note);
            } catch (error) {
                console.error('[SimEditor] onResetToParty listener failed:', error);
            }
        }

        this._loadoutFetchNote = notes.join(' ');
        this.renderEditor();
    }

    /**
     * Reset all editor state.
     */
    reset() {
        this._unwatchProfiles();
        this._unwatchRestore();
        this._partyMode = null;
        this._editorInitialized = false;
        this._editedDTOs = null;
        this._originalDTOs = null;
        this._editedPlayerInfo = null;
        this._selfHrid = null;
        this._missingMembers = [];
        this._missingMemberIds = [];
        this._profileStatus = [];
        this._importSkipped = [];
        this._importNotes = [];
        this._selectedLoadoutName = '';
        this._forgetAppliedLoadouts();
        this._partyKeyAtLoad = null;
        this._externalNote = '';
        this._loadoutFetchNote = '';
        this._closeSavedForm();
        this._savedNote = '';
        this._scenarioToken++;
    }

    /**
     * The other party members, as the game names them now.
     * @private
     * @returns {Array<{characterID: *, characterName: string}>}
     */
    /**
     * Whether a pasted roster is the party you are in now: every other game party member's name is in it.
     * A paste of this group (an older export, say) keeps Fetch; a paste of some other group hides it, since
     * Fetch reloads the game party over the paste.
     * @private
     * @returns {boolean}
     */
    _pasteMatchesParty() {
        const others = this._otherPartyMembers();
        if (others.length === 0) return false;
        const names = new Set((this._editedPlayerInfo || []).map((p) => String(p?.name ?? '').toLowerCase()));
        return others.every((member) => names.has(String(member.characterName ?? '').toLowerCase()));
    }

    _otherPartyMembers() {
        const self = String(dataManager.getCurrentCharacterId?.() ?? '');
        const { members = [] } = dataManager.getPartyMembers?.() || {};
        return members.filter((member) => String(member.characterID) !== self);
    }

    /**
     * The party member the next "Fetch loadout" click asks for: the first with no party
     * loadout captured, else the one whose capture is oldest.
     * @private
     * @returns {{member: {characterID: *, characterName: string}, refresh: boolean}|null}
     */
    _nextLoadoutTarget() {
        let oldest = null;
        for (const member of this._otherPartyMembers()) {
            const captured = getLoadout(member.characterID, VIEW_LOADOUT_CONTEXT.Party);
            if (!captured) return { member, refresh: false };
            if (!oldest || captured.capturedAt < oldest.capturedAt)
                oldest = { member, capturedAt: captured.capturedAt };
        }
        return oldest ? { member: oldest.member, refresh: true } : null;
    }

    /**
     * Fetch one party member's loadout through the game's View Loadout, then reload the party.
     *
     * One click, one request: the game marks a request with no trusted click behind it
     * `isAuto` and the server does not answer it, so the party is fetched a member per
     * click rather than in one scripted run.
     *
     * @param {{characterID: *, characterName: string}} [member] - Defaults to {@link _nextLoadoutTarget}
     * @returns {Promise<Object|null>} The `fetchLoadout` result, or null when nothing was requested
     */
    async fetchPartyMemberLoadout(member = this._nextLoadoutTarget()?.member) {
        if (!member || this._fetchingLoadouts || !isViewLoadoutAvailable()) return null;

        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        // The scenario this fetch is for — importing players, resetting to self
        // or opening an external DTO while the reply is in flight bumps this,
        // and a reply that lands after must not resetToParty over whatever the
        // user moved on to in the meantime
        const scenario = this._scenarioToken;
        const name = member.characterName || String(member.characterID);
        this._fetchingLoadouts = true;
        this._loadoutFetchNote = `Fetching ${name}'s loadout…`;
        this.renderEditor();
        let result = null;
        try {
            result = await fetchLoadout(member, VIEW_LOADOUT_CONTEXT.Party, '');
        } catch (error) {
            console.error('[SimEditor] Fetching a party loadout failed:', error);
        } finally {
            this._fetchingLoadouts = false;
        }
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== owner) {
            this._loadoutFetchNote = '';
            return result;
        }
        if (this._scenarioToken !== scenario) {
            // The party scenario this fetch was asked for is gone; the reply
            // says nothing about whatever is loaded now. The new scenario was
            // drawn mid-fetch, so redraw it with the Fetch button re-enabled
            // and the stale "Fetching…" note cleared.
            this._loadoutFetchNote = '';
            this.renderEditor();
            return result;
        }

        // Only a received loadout is worth rebuilding the party for; a failed fetch
        // must not throw away the user's editor changes
        let selfNote = '';
        if (result?.status === 'done') {
            await this.resetToParty({ withLoadout: true });
            selfNote = this._loadoutFetchNote;
        }
        // A loadout carries no skill levels, house or buffs, so a member with no cached profile is
        // still left out of the rebuilt party; the note has to say what is still needed
        const stillMissing =
            this._missingMemberIds.includes(String(member.characterID)) || this._missingMembers.includes(name);
        this._loadoutFetchNote = [this._describeLoadoutFetch(name, result, stillMissing), selfNote]
            .filter(Boolean)
            .join(' ');
        this.renderEditor();
        return result;
    }

    /**
     * What a fetch got, in a line.
     * @private
     * @param {string} name - Who was asked for
     * @param {Object|null} result - A `fetchLoadout` result
     * @param {boolean} [stillMissing=false] - The fetched member has no cached profile, so the rebuilt party left them out
     * @returns {string}
     */
    _describeLoadoutFetch(name, result, stillMissing = false) {
        switch (result?.status) {
            case 'done':
                if (stillMissing) {
                    return `Fetched ${name}'s party loadout, but the sim still needs their Profile for levels. In My Party, click them → Profile; they are added when it opens.`;
                }
                return result.entry.hasLoadout
                    ? `Fetched ${name}'s party loadout.`
                    : `${name} has no loadout set; their worn gear is used.`;
            case 'no_reply':
                return `No reply for ${name}'s loadout.`;
            case 'busy':
                return 'A loadout fetch is already running.';
            case 'unavailable':
                return 'This game version has no View Loadout.';
            default:
                return `Fetching ${name}'s loadout failed.`;
        }
    }

    /**
     * The two buttons that put the player list back to live data.
     *
     * They sit beside the chips because that is what they act on, and they are
     * rendered in the empty state too — a list emptied by removing everyone is
     * exactly when getting yourself back with one click is worth the most.
     *
     * "Reset to Party" is rendered whether or not there is a party, disabled
     * when there is not: a button that vanishes leaves the reader wondering
     * whether the sim can do it at all, where a greyed one with a reason
     * answers that.
     *
     * @private
     * @returns {string} HTML for the reset buttons
     */
    _renderResetControls() {
        const base =
            'padding:3px 8px; border-radius:5px; font-size:11px; font-family:inherit; ' +
            'background:rgba(255,255,255,0.04); border:1px solid #333;';
        const inParty = this.hasPartyData();
        const partyStyle = inParty
            ? `${base} color:#888; cursor:pointer;`
            : `${base} color:#555; cursor:default; opacity:0.55;`;
        const partyTitle = inParty
            ? 'Reload this character and the party you are in now, replacing everyone in the list'
            : 'You are not in a party right now';

        let html = `<button data-reset-players="self" style="${base} color:#888; cursor:pointer;"
            title="Reload just this character as they are right now, replacing everyone in the list">Reset to Me</button>`;
        // A lab or skilling run is always solo, so there is no party to reset to
        if (!this.labMode && !this.skillingMode) {
            html += `<button data-reset-players="party" style="${partyStyle}" title="${partyTitle}"${
                inParty ? '' : ' disabled'
            }>Reset to Party</button>`;
        }
        // Only where the game can View Loadout at all: a build without it gets no button
        const target =
            inParty &&
            !this.ignoresParty() &&
            (!this._rosterFromPaste || this._pasteMatchesParty()) &&
            !this.labMode &&
            !this.skillingMode &&
            isViewLoadoutAvailable()
                ? this._nextLoadoutTarget()
                : null;
        if (target) {
            const busy = this._fetchingLoadouts;
            const name = escapeHtml(target.member.characterName || String(target.member.characterID));
            const others = this._otherPartyMembers();
            const captured = others.filter((member) =>
                getLoadout(member.characterID, VIEW_LOADOUT_CONTEXT.Party)
            ).length;
            const fetchTitle =
                "Ask the game for this party member's loadout (View Loadout) and reload the party with " +
                'its gear, abilities and consumables. One member per click.';
            html += `<button data-fetch-loadout style="${base} color:${busy ? '#555' : ACCENT}; cursor:${
                busy ? 'default' : 'pointer'
            };" title="${fetchTitle}"${busy ? ' disabled' : ''}>${target.refresh ? 'Refetch' : 'Fetch'} ${name}'s loadout (${captured}/${others.length})</button>`;
        }
        return html;
    }

    /**
     * Where the party on screen came from, and whether it still matches the game.
     *
     * The list is only ever as fresh as its source, and both sources lag: the
     * login payload states the party once and never again, and the battle roster
     * moves only when a fight starts, so a party changed while idle waits for the
     * next one. A reader with no hint of that reads a stale roster as a current
     * one — which is exactly how a panel showing last session's two members went
     * unnoticed. So the panel says which it is, and says so loudly when the party
     * has moved out from under the loaded list.
     *
     * @private
     * @returns {string} HTML for the note, or '' when there is nothing to say
     */
    _renderPartyNote() {
        if (this.labMode || this.skillingMode || this.ignoresParty()) return '';
        const { key, count, source } = this._partySignature();

        if (this._partyKeyAtLoad !== null && key !== this._partyKeyAtLoad) {
            return `<div style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">
                Your party has changed since this list was loaded — Reset to Party to load it.
            </div>`;
        }
        if (count < 2) return '';
        // A party_updated message keeps the map live; there is no lag to warn about.
        if (source === 'party') return '';

        const from = source === 'battle' ? 'your last fight' : 'when the page loaded';
        const why =
            source === 'battle'
                ? 'The game only names the party when a battle starts, so someone joining or leaving while you are idle shows up at your next fight.'
                : 'The game states the party once, at page load. It is re-read when your next battle starts.';
        return `<div style="color:${GAME_COLORS.textDim}; font-size:11px; margin:-4px 0 8px;" title="${why}">
            Party as of ${from}.
        </div>`;
    }

    /**
     * Solo is a saved setting, so it stays on across sessions and characters: say so
     * plainly while it is narrowing a loaded party, or a party-only zone reads as a wipe.
     * @private
     * @param {Array<{hrid: string, name: string}>} playerInfo - Loaded players
     * @param {string|null} activePlayer - The selected player, who is the one Solo runs
     * @returns {string} HTML, or '' when Solo is off or there is no party to narrow
     */
    _renderSoloNote(playerInfo, activePlayer) {
        if (this.labMode || !this._soloMode || playerInfo.length < 2) return '';
        // The same pick as resolveSimParty: the selected player, else self
        const soloHrid = activePlayer || this.getSelfHrid();
        const name = playerInfo.find((p) => p.hrid === soloHrid)?.name || playerInfo[0].name;
        return `<div data-solo-note style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">
            Solo is on: only ${escapeHtml(name)} is simulated, not the ${playerInfo.length} loaded players.
            Untick Solo to simulate the party.
        </div>`;
    }

    /**
     * The external-DTO note and the last loadout fetch's outcome.
     * @private
     * @returns {string} HTML, or '' when there is nothing to say
     */
    _renderLoadoutNotes() {
        let html = '';
        for (const text of [this._externalNote, this._loadoutFetchNote]) {
            if (!text) continue;
            html += `<div style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">${escapeHtml(text)}</div>`;
        }
        return html;
    }

    /**
     * Party members the sim could not build, and why.
     * @private
     * @returns {string} HTML for the note, or '' when everyone loaded
     */
    _renderMissingMembersNote() {
        const missing = this._missingMembers || [];
        if (!missing.length || this.labMode || this.skillingMode) return '';
        return `<div style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">
            Not loaded: ${escapeHtml(missing.join(', '))} — the sim needs their profile for levels.
            In My Party, click them → Profile; they are added when it opens.
        </div>`;
    }

    /**
     * Keep a `profile_shared` listener while a loaded party has someone missing, and drop it
     * the moment nobody is. Called from every render, so each path that changes the roster
     * (import, reset, removal) is covered without naming them all.
     * @private
     */
    _syncProfileWatch() {
        const wanted = this._editorInitialized && (this._missingMemberIds || []).length > 0;
        if (wanted && !this._profileListener) {
            this._profileListener = (data) => this._onProfileShared(data);
            webSocketHook.on('profile_shared', this._profileListener);
        } else if (!wanted && this._profileListener) {
            this._unwatchProfiles();
        }
        // Saved party loadouts can land after the party was built from profiles alone (a sim opened
        // straight after a reload); held only while some member is wearing profile gear
        const wantsRestore =
            this._editorInitialized && (this._profileStatus || []).some((entry) => entry.gearSource === 'profile');
        if (wantsRestore && !this._offLoadoutsRestored) {
            this._offLoadoutsRestored = onPartyLoadoutsRestored(() => this._onPartyLoadoutsRestored());
        } else if (!wantsRestore && this._offLoadoutsRestored) {
            this._unwatchRestore();
        }
    }

    /** @private */
    _unwatchProfiles() {
        if (!this._profileListener) return;
        webSocketHook.off('profile_shared', this._profileListener);
        this._profileListener = null;
    }

    /** @private */
    _unwatchRestore() {
        this._offLoadoutsRestored?.();
        this._offLoadoutsRestored = null;
    }

    /**
     * Saved party loadouts were restored after this party was built. A member built from profile
     * gear who now has one is rebuilt with it: straight away when nothing has been edited,
     * otherwise with a note, never over the user's work.
     * @private
     */
    async _onPartyLoadoutsRestored() {
        if (!this._editorInitialized) return;
        const profileGear = new Set(
            (this._profileStatus || [])
                .filter((entry) => entry.gearSource === 'profile')
                .map((entry) => String(entry.name ?? '').toLowerCase())
        );
        const gains = this._otherPartyMembers().some(
            (member) =>
                profileGear.has(String(member.characterName ?? '').toLowerCase()) &&
                getLoadout(member.characterID, VIEW_LOADOUT_CONTEXT.Party)?.hasLoadout
        );
        if (!gains) return;

        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        const stillCurrent = () =>
            (dataManager.getCurrentCharacterId?.() ?? null) === owner && this._isUntouchedParty();
        if (!stillCurrent()) {
            this._loadoutFetchNote = 'Saved party loadouts loaded — Reset to Party to use them.';
            this.renderEditor();
            return;
        }
        const restoreLoadout = Boolean(this._loadoutFromSetting);
        await this.initEditor({ restoreLoadout, onlyIf: () => stillCurrent(), party: true });
    }

    /**
     * Has the loaded party been left exactly as it was built? Any hand edit, import, removal,
     * picked loadout or a changed party means no: an automatic reload would throw that away.
     * @private
     * @returns {boolean}
     */
    _isUntouchedParty() {
        if (!this._editorInitialized || !this._editedDTOs || !this._originalDTOs) return false;
        if (this._partyKeyAtLoad === null || this._partyKeyAtLoad !== this._partySignature().key) return false;
        // The setting's loadout is not the player's edit: the roster is compared against it instead
        const fromSetting = Boolean(this._loadoutFromSetting && this._selectedLoadoutName);
        if (this._fetchingLoadouts || this._externalNote) return false;
        if (!fromSetting && this._selectedLoadoutName) return false;
        if (!fromSetting && this._loadoutAppliedNames && Object.keys(this._loadoutAppliedNames).length) return false;
        if ((this._importSkipped || []).length) return false;
        // Replace, import and remove rewrite the baseline as well as the edit, so the comparison below cannot see them
        if (this._rosterEdited) return false;
        // Values the game moves on its own are brought along first, so they do not read as edits
        this._syncSelfFromGame();
        const infoIds = (this._editedPlayerInfo || []).map((p) => p.hrid).join(',');
        const editedIds = Object.keys(this._editedDTOs);
        if (infoIds !== editedIds.join(',') || infoIds !== Object.keys(this._originalDTOs).join(',')) return false;
        const self = this._selfHrid;
        const built = fromSetting
            ? { ...this._originalDTOs, [self]: this._loadoutBaselineDTOs?.[self] }
            : this._originalDTOs;
        return JSON.stringify(this._editedDTOs) === JSON.stringify(built);
    }

    /**
     * A profile was opened in game. If it is a party member the sim could not load, add them:
     * straight away when nothing has been edited, otherwise with a note, never over the user's work.
     * @private
     * @param {Object} data - The `profile_shared` message
     */
    async _onProfileShared(data) {
        const profile = data?.profile;
        const id =
            profile?.sharableCharacter?.id || profile?.characterSkills?.[0]?.characterID || profile?.character?.id;
        if (!id || !(this._missingMemberIds || []).includes(String(id))) return;

        const owner = dataManager.getCurrentCharacterId?.() ?? null;
        // Not the scenario token: another member's profile-driven rebuild bumps it, and a
        // second profile arriving while the first rebuild was in flight then gave up with its
        // member still excluded. What protects the user's work is the untouched-party check,
        // which every step below (and initEditor's onlyIf) applies.
        const stillCurrent = () =>
            (dataManager.getCurrentCharacterId?.() ?? null) === owner &&
            this._isUntouchedParty() &&
            this._missingMemberIds.includes(String(id));

        if (!this._isUntouchedParty()) {
            const at = this._missingMemberIds.indexOf(String(id));
            const name = this._missingMembers[at] || profile?.sharableCharacter?.name || 'A party member';
            this._loadoutFetchNote = `${name}'s profile arrived — Reset to Party to add them.`;
            this.renderEditor();
            return;
        }

        // The profile is written behind this chain; reading the list before it lands finds nothing
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await webSocketHook._profileChain;
            } catch {
                /* a failed write is logged where it happens */
            }
            if (!stillCurrent()) return;
            const restoreLoadout = Boolean(this._loadoutFromSetting);
            await this.initEditor({ restoreLoadout, onlyIf: () => stillCurrent(), party: true });
            if (!stillCurrent()) return;
            // Still missing: the write had not landed yet; give it one more beat
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (!stillCurrent()) return;
        }
    }

    /**
     * How old each loaded party member's cached profile is, and who was loaded with no gear.
     *
     * A member's loadout is whatever their profile showed when it was last opened, and nothing
     * refreshes it on its own, so the age is the reader's only way to tell a build from this
     * evening from one from last month. Aged at render time, not load time: the panel can sit
     * open for hours.
     * @private
     * @param {number} [now=Date.now()] - Reference time
     * @returns {string} HTML for the note, or '' when no party member was loaded from a profile
     */
    _renderProfileAgeNote(now = Date.now()) {
        const loaded = this.getProfileStatus().filter((entry) => entry.found && entry.hrid);
        if (!loaded.length) return '';

        const ages = loaded.map((entry) => {
            const ageMs = profileAgeMs(entry.capturedAt, now);
            const color = isProfileStale(ageMs) ? '#c9a227' : GAME_COLORS.textDim;
            const label = `<span style="color:${color};">${escapeHtml(entry.name)} ${formatProfileAge(ageMs)}</span>`;
            return label + this._gearSourceLabel(entry, now);
        });
        let html = `<div style="color:${GAME_COLORS.textDim}; font-size:11px; margin:-4px 0 8px;"
            title="Party members are loaded from their cached profiles, captured whenever their profile is opened in game. Older than a day is highlighted.">
            Party profiles: ${ages.join(' · ')}
        </div>`;

        const warnings = loaded
            .map((entry) => sharedProfileWarning(entry.name, entry, now))
            .filter((warning) => warning?.level === 'gearless');
        for (const warning of warnings) {
            html += `<div style="color:#e0703a; font-size:11px; margin:-4px 0 8px;">${escapeHtml(warning.text)}</div>`;
        }
        const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
        for (const hint of this.profileSkillingGearHints(itemDetailMap, now)) {
            html += `<div data-skilling-profile-hint style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">${escapeHtml(hint.text)}</div>`;
        }
        return html;
    }

    /**
     * Members built from a cached profile that shows skilling gear in combat slots.
     *
     * A profile is whatever the member wore when it was last opened, so a gatherer's
     * outfit from this morning sims as their combat build and a party that clears a zone
     * reads as a wipe. The fix is one press of Fetch (their party loadout), or opening
     * their profile again where this game build has no View Loadout. Reads the edited
     * DTOs, so a member whose gear was changed by hand is not flagged.
     * @param {Object} [itemDetailMap] - Game data
     * @param {number} [now=Date.now()] - Reference time for the age
     * @returns {Array<{hrid: string, name: string, text: string}>} Plain text, one per member
     */
    profileSkillingGearHints(itemDetailMap, now = Date.now()) {
        if (this.labMode || this.skillingMode || !itemDetailMap) return [];
        const dtos = this.getEditedDTOs() || {};
        const canFetch =
            this.hasPartyData() && (!this._rosterFromPaste || this._pasteMatchesParty()) && isViewLoadoutAvailable();
        const hints = [];
        for (const status of this.getProfileStatus()) {
            if (!status?.found || !status.hrid || status.gearSource !== 'profile') continue;
            if (!skillingGearPieces(dtos[status.hrid], itemDetailMap).length) continue;
            const name = status.name || status.hrid;
            const age = formatProfileAge(profileAgeMs(status.capturedAt, now));
            const fix = canFetch
                ? 'Press Fetch for their party loadout.'
                : 'Open their profile in game while they wear combat gear.';
            hints.push({
                hrid: status.hrid,
                name,
                text: `${name}'s gear is from their profile (${age}), which shows skilling gear. ${fix}`,
            });
        }
        return hints;
    }

    /**
     * Which gear a loaded member was built with, for the profile note.
     * @private
     * @param {Object} entry - A profile status entry
     * @param {number} now - Reference time
     * @returns {string} HTML
     */
    _gearSourceLabel(entry, now) {
        if (entry.gearSource === 'loadout') {
            const age = formatProfileAge(profileAgeMs(entry.loadoutCapturedAt, now));
            return ` <span style="color:${ACCENT};">(party loadout, ${age})</span>`;
        }
        return entry.gearSource === 'profile'
            ? ' <span style="color:' + GAME_COLORS.textDim + ';">(worn gear)</span>'
            : '';
    }

    /**
     * The profile age a member's tab tooltip carries.
     * @private
     * @param {string} hrid - Loaded player's hrid
     * @returns {string} Tooltip text, or '' for a player not loaded from a party profile
     */
    _profileTabTitle(hrid) {
        const entry = (this._profileStatus || []).find((status) => status.hrid === hrid && status.found);
        if (!entry) return '';
        const age = formatProfileAge(profileAgeMs(entry.capturedAt));
        if (entry.gearless) return `Profile ${age}, no gear captured`;
        if (entry.gearSource === 'loadout') {
            return `Profile ${age}, gear from party loadout ${formatProfileAge(profileAgeMs(entry.loadoutCapturedAt))}`;
        }
        return entry.gearSource === 'profile' ? `Profile ${age}, gear as worn in profile` : `Profile ${age}`;
    }

    /**
     * Equipment the last import could not place, and therefore left off the loadout.
     *
     * The import fails closed on an item the game's own sheet cannot resolve rather
     * than guessing its slot from the export's raw location string. Without this the
     * only trace is a console warning, and a dropped main hand simply reads as a
     * character who fights unarmed.
     * @private
     * @returns {string} HTML for the note, or '' when everything was placed
     */
    _renderImportSkippedNote() {
        const adjusted = (this._importNotes || []).map((entry) => entry.text);
        const adjustedHtml = adjusted.length
            ? `<div style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">
            Adjusted on import: ${escapeHtml(adjusted.join(' | '))}
        </div>`
            : '';
        const skipped = this._importSkipped || [];
        if (!skipped.length) return adjustedHtml;
        const names = [...new Set(skipped.map((entry) => entry.itemName || entry.itemHrid))];
        return `${adjustedHtml}<div style="color:#c9a227; font-size:11px; margin:-4px 0 8px;">
            Not equipped from the import: ${escapeHtml(names.join(', '))} — this game version's item
            data has no equipment slot for ${names.length === 1 ? 'it' : 'them'}, so the sim runs
            without ${names.length === 1 ? 'it' : 'them'}.
        </div>`;
    }

    /**
     * The last Export click's outcome, shown until the next render clears it.
     *
     * When the clipboard write succeeded this is one confirmation line. When it
     * did not (no `navigator.clipboard`, a denied permission, or a non-secure
     * context), the fallback textarea copy is attempted instead, and if that
     * also fails the export text itself is shown in a read-only box so the user
     * can still select and copy it by hand — an Export button that silently
     * does nothing on failure is worse than no button.
     * @private
     * @returns {string} HTML for the note, or '' when there is nothing to say
     */
    _renderExportNote() {
        if (!this._exportNote) return '';
        let html = `<div style="color:${ACCENT}; font-size:11px; margin:-4px 0 8px;">${escapeHtml(this._exportNote)}</div>`;
        if (this._exportNoteText) {
            html += `<textarea readonly onclick="this.select();" style="
                width:100%; height:60px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:4px; padding:6px; font-size:11px; font-family:monospace; resize:vertical;
                box-sizing:border-box; margin:-4px 0 8px;">${escapeHtml(this._exportNoteText)}</textarea>`;
        }
        return html;
    }

    /**
     * Copy export text to the clipboard, falling back to a hidden textarea's
     * copy command, and finally to showing the text itself for a manual copy
     * when neither works (e.g. an insecure context, or a denied permission).
     * @private
     * @param {string} text - The JSON to copy
     * @returns {Promise<boolean>} True when the clipboard now holds `text`
     */
    async _copyToClipboard(text) {
        try {
            if (navigator?.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch {
            /* fall through to the textarea fallback */
        }
        try {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(textarea);
            return ok;
        } catch {
            return false;
        }
    }

    /**
     * Copy an export string to the clipboard and show a confirmation, or —
     * when copying failed outright — the text itself for a manual copy.
     * @private
     * @param {string} text - The JSON to copy
     * @param {string} confirmedMessage - Shown on a successful copy
     */
    async _exportToClipboard(text, confirmedMessage) {
        clearTimeout(this._exportNoteTimer);
        const copied = await this._copyToClipboard(text);
        this._exportNote = copied ? confirmedMessage : 'Could not copy automatically — copy the text below by hand.';
        this._exportNoteText = copied ? '' : text;
        this.renderEditor();
        this._exportNoteTimer = setTimeout(() => {
            this._exportNote = '';
            this._exportNoteText = '';
            this.renderEditor();
        }, 6000);
    }

    /**
     * One player's export. The own character's carries their Labyrinth shop levels, which no zone sim reads and so no
     * DTO holds; another player's are never known. From the Lab it is what its sims run under, an imported build's included.
     * @private
     */
    _exportedPlayer(hrid, dto, name, clientData) {
        const player = buildShykaiExportPlayer(dto, name, clientData);
        const setup = this._labyrinthSetup?.();
        if (!setup && (!this._selfHrid || hrid !== this._selfHrid)) return player;
        const levels = setup?.levels ?? dataManager.characterData?.characterInfo;
        // An empty block or list says there are none, which is not the same as not knowing
        if (levels) player.labyrinth = buildShykaiLabyrinth(levels) ?? {};
        if (setup) player.labyrinthCrates = setup.crates;
        return player;
    }

    /**
     * Export the active player's build in the same format "+ Import" accepts,
     * so it can be pasted back in (this session, another character, or a
     * teammate's) and land as an identical build.
     * @private
     */
    async _exportActivePlayer() {
        const hrid = this._activeEditPlayer;
        // Not `_editedDTOs` directly: a live house-room or guild-shrine
        // upgrade since the panel opened is only folded in by
        // getEditedDTOs()'s sync (see _syncHouseRoomsFromGame /
        // _syncGuildShrinesFromGame) — simulations already go through it, and
        // an export must show the same numbers a run would use, not a
        // snapshot from whenever the editor last happened to render.
        const dto = this.getEditedDTOs()?.[hrid];
        if (!dto) return;
        const name = this._editedPlayerInfo?.find((p) => p.hrid === hrid)?.name || 'Player';
        const exportObj = this._exportedPlayer(hrid, dto, name, this._simClientData());
        await this._exportToClipboard(JSON.stringify(exportObj), `Copied ${name}'s build to the clipboard.`);
    }

    /**
     * Export every loaded player in the multi-slot format "+ Import" accepts,
     * keyed by the same slot numbers they hold here, so re-importing it lands
     * everyone back in the same seats.
     * @private
     */
    async _exportParty() {
        const info = this._editedPlayerInfo || [];
        if (!info.length) return;
        // Synced the same way _exportActivePlayer is — see its comment.
        const editedDTOs = this.getEditedDTOs() || {};
        // Compacted to 1..N in tab order rather than trusting each player's
        // own hrid numeral: parseShykaiImport's multi-slot loop only ever
        // reads keys "1" through "5", and a slot number here that ever
        // landed outside that range (a stale hrid from before
        // importPlayers started filling gaps, say) would otherwise write a
        // key re-import silently ignores.
        const exportObj = {};
        const clientData = this._simClientData();
        let slot = 1;
        for (const { hrid, name } of info) {
            const dto = editedDTOs[hrid];
            if (!dto) continue;
            exportObj[String(slot)] = JSON.stringify(this._exportedPlayer(hrid, dto, name, clientData));
            slot++;
        }
        await this._exportToClipboard(
            JSON.stringify(exportObj),
            `Copied the ${info.length}-player party to the clipboard.`
        );
    }

    /**
     * @private
     * @param {HTMLElement} editorArea - Container the editor rendered into
     */
    _wireResetControls(editorArea) {
        editorArea.querySelector('[data-fetch-loadout]')?.addEventListener('click', (event) => {
            if (event.currentTarget.disabled) return;
            this.fetchPartyMemberLoadout();
        });
        editorArea.querySelectorAll('[data-reset-players]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (btn.disabled) return;
                if (btn.dataset.resetPlayers === 'party') {
                    await this.resetToParty({ fromButton: true });
                    return;
                }
                if (!this.resetToSelf()) {
                    editorArea.innerHTML =
                        '<div style="color:#f66; font-size:12px; text-align:center; padding:20px 0;">No character data available.</div>';
                }
            });
        });
    }

    /**
     * Render the loadout editor for the active player, then tell the owner
     * (`onRender`) — every roster change (a party load, an import, a removed
     * player) goes through here. A failing listener never breaks the editor.
     */
    renderEditor() {
        this._renderEditorBody();
        this._syncProfileWatch();
        try {
            this._onRender?.();
        } catch (error) {
            console.error('[SimEditor] onRender listener failed:', error);
        }
    }

    /** @private */
    _renderEditorBody() {
        const editorArea = this._editorEl;
        if (!editorArea || !this._editedDTOs) return;

        // Before the HTML is built, not just before a run: the reported bug was
        // about *reading* stale shrine levels in the Configure tab, so syncing
        // only in getEditedDTOs would fix the numbers the sim used and leave the
        // ones on screen wrong. Ability and skill levels likewise.
        this._syncSelfFromGame();

        const playerInfo = this._editedPlayerInfo || [];
        const activePlayer = this._activeEditPlayer;
        const dto = this._editedDTOs[activePlayer];

        if (!dto && playerInfo.length === 0) {
            editorArea.innerHTML = `
                <div style="text-align:center; padding:20px 0;">
                    <div style="color:#888; font-size:12px; margin-bottom:10px;">No players loaded.</div>
                    <div style="display:flex; gap:6px; justify-content:center; margin-bottom:10px; flex-wrap:wrap;">
                        ${this._renderResetControls()}
                    </div>
                    ${this._renderPartyNote()}
                    <button id="mwi-csim-import-btn" style="
                        ${GAME_BTN_CSS}
                        padding:5px 14px; border-radius:5px; font-size:12px; cursor:pointer;
                        font-family:inherit; font-weight:600;">+ Import Player</button>
                    <div id="mwi-csim-import-area" style="display:none; margin-top:10px; text-align:left;">
                        <textarea id="mwi-csim-import-text" placeholder="Paste Combat Sim Export JSON here..." style="
                            width:100%; height:60px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                            border-radius:4px; padding:6px; font-size:11px; font-family:monospace; resize:vertical;
                            box-sizing:border-box;"></textarea>
                        <div style="display:flex; gap:6px; margin-top:4px;">
                            <button id="mwi-csim-import-go" style="
                                ${GAME_BTN_CSS}
                                padding:3px 12px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;
                                font-weight:600;">Import</button>
                            <button id="mwi-csim-import-cancel" style="
                                background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;
                                padding:3px 12px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;">Cancel</button>
                            <span id="mwi-csim-import-error" style="color:#f44; font-size:11px; align-self:center;"></span>
                        </div>
                    </div>
                </div>
            `;

            this._wireResetControls(editorArea);

            const importBtn = editorArea.querySelector('#mwi-csim-import-btn');
            if (importBtn) {
                importBtn.addEventListener('click', () => {
                    const area = editorArea.querySelector('#mwi-csim-import-area');
                    if (area) area.style.display = area.style.display === 'none' ? 'block' : 'none';
                });
            }
            const importGo = editorArea.querySelector('#mwi-csim-import-go');
            if (importGo) {
                importGo.addEventListener('click', () => {
                    const text = editorArea.querySelector('#mwi-csim-import-text')?.value?.trim();
                    const errorEl = editorArea.querySelector('#mwi-csim-import-error');
                    if (!text) {
                        if (errorEl) errorEl.textContent = 'Paste export data first.';
                        return;
                    }
                    const result = parseShykaiImport(text, this._simClientData());
                    if (!result || !result.players.length) {
                        if (errorEl) errorEl.textContent = 'Invalid format. Paste a Combat Sim Export JSON.';
                        return;
                    }
                    if (this.labMode && !this.skillingMode) this._importIntoLab(result);
                    else this.importPlayers(result.players, result.names, result.skipped, result.notes);
                });
            }
            const importCancel = editorArea.querySelector('#mwi-csim-import-cancel');
            if (importCancel) {
                importCancel.addEventListener('click', () => {
                    const area = editorArea.querySelector('#mwi-csim-import-area');
                    if (area) area.style.display = 'none';
                });
            }
            return;
        }

        if (!dto) return;

        const gameData = this._simGameData();
        if (!gameData) return;

        let html = '';

        // Player tabs + import/remove controls
        html += `<div style="display:flex; gap:4px; margin-bottom:10px; flex-wrap:wrap; align-items:center;">`;
        if (playerInfo.length > 1) {
            for (const { hrid, name } of playerInfo) {
                const isActive = hrid === activePlayer;
                const tabStyle = isActive
                    ? `background:${ACCENT_BG}; border:1px solid ${ACCENT_BORDER}; color:${ACCENT}; font-weight:700;`
                    : 'background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa;';
                const tabTitle = this._profileTabTitle(hrid);
                html += `<button data-edit-tab="${hrid}"${tabTitle ? ` title="${escapeHtml(tabTitle)}"` : ''} style="
                    ${tabStyle}
                    padding:3px 8px; border-radius:5px; font-size:12px; cursor:pointer;
                    font-family:inherit; transition:all 0.1s; position:relative;
                ">${escapeHtml(name)}<span data-remove-player="${hrid}" style="margin-left:4px; color:#f44; cursor:pointer; font-size:14px;" title="Remove player">\u00d7</span></button>`;
            }
        } else if (playerInfo.length === 1) {
            const { hrid, name } = playerInfo[0];
            html += `<button data-edit-tab="${hrid}" style="
                background:${ACCENT_BG}; border:1px solid ${ACCENT_BORDER}; color:${ACCENT}; font-weight:700;
                padding:3px 8px; border-radius:5px; font-size:12px; cursor:pointer;
                font-family:inherit; transition:all 0.1s; position:relative;
            ">${escapeHtml(name)}<span data-remove-player="${hrid}" style="margin-left:4px; color:#f44; cursor:pointer; font-size:14px;" title="Remove player">\u00d7</span></button>`;
        }
        html += `<button id="mwi-csim-import-btn" style="
            background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;
            padding:3px 8px; border-radius:5px; font-size:11px; cursor:pointer;
            font-family:inherit;" title="Import players from Shykai export string">+ Import</button>`;
        // Combat-only: the export/import format (buildShykaiExportPlayer /
        // parseShykaiImport) carries only combat fields — skill levels
        // (beyond the 7 combat ones), token upgrades and community buff
        // levels have no place in it. Offering Export here would silently
        // drop them; the skilling editor's own player is exported another
        // way entirely.
        if (!this.skillingMode) {
            html += `<button id="mwi-csim-export-btn" style="
                background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;
                padding:3px 8px; border-radius:5px; font-size:11px; cursor:pointer;
                font-family:inherit;" title="Copy the selected player's build in the same format + Import accepts">Export</button>`;
            if (playerInfo.length > 1) {
                html += `<button id="mwi-csim-export-party-btn" style="
                    background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;
                    padding:3px 8px; border-radius:5px; font-size:11px; cursor:pointer;
                    font-family:inherit;" title="Copy every loaded player as a multi-slot export">Export Party</button>`;
            }
        }
        html += this._renderSavedButtons();
        html += this._renderResetControls();
        // Combat mode only, and only once there is a party to sim solo out of —
        // the lab and skilling editors never load more than one player, so the
        // control would have nothing to do there.
        if (!this.labMode && playerInfo.length > 1) {
            html += `<label style="margin-left:auto; display:flex; align-items:center; gap:4px; color:#aaa;
                font-size:11px; cursor:pointer; flex-shrink:0;"
                title="Simulate only the player selected above, leaving the rest of the loaded party untouched">
                <input type="checkbox" id="mwi-csim-solo-toggle"${this._soloMode ? ' checked' : ''} style="cursor:pointer;">
                Solo
            </label>`;
        }
        html += '</div>';
        html += this._renderSoloNote(playerInfo, activePlayer);
        html += this._renderPartyNote();
        html += this._renderLoadoutNotes();
        html += this._renderMissingMembersNote();
        html += this._renderProfileAgeNote();
        html += this._renderImportSkippedNote();
        html += this._renderExportNote();
        html += this._renderSavedForm();

        // Import paste area (hidden by default). When a player is already
        // selected, importing offers a choice: replace that one slot in place,
        // or add the pasted build as a new member (capped at MAX_PARTY_SIZE).
        const activeName = playerInfo.find((p) => p.hrid === activePlayer)?.name || '';
        // Combat-only: replacing a slot pastes a build parsed by
        // parseShykaiImport, which carries no skilling skill levels, token
        // upgrades or community buff levels for a skilling player to keep —
        // same reason Export/Export Party are hidden in skillingMode, above.
        // The Lab holds one build, so there it is one button that replaces it.
        const canReplace = Boolean(activeName) && !this.skillingMode && !this.labMode;
        const atCap = playerInfo.length >= MAX_PARTY_SIZE;
        html += `<div id="mwi-csim-import-area" style="display:none; margin-bottom:10px;">
            <textarea id="mwi-csim-import-text" placeholder="Paste Shykai export JSON here..." style="
                width:100%; height:60px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:4px; padding:6px; font-size:11px; font-family:monospace; resize:vertical;
                box-sizing:border-box;"></textarea>
            <div style="display:flex; gap:6px; margin-top:4px; flex-wrap:wrap; align-items:center;">
                ${
                    canReplace
                        ? `<button id="mwi-csim-import-replace" style="
                    ${GAME_BTN_CSS}
                    padding:3px 12px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;
                    font-weight:600;" title="Replace ${escapeHtml(activeName)}'s build with the pasted one, keeping their slot">Replace ${escapeHtml(activeName)}</button>`
                        : ''
                }
                <button id="mwi-csim-import-go" style="
                    ${atCap ? 'background:rgba(255,255,255,0.02); border:1px solid #333; color:#555;' : GAME_BTN_CSS}
                    padding:3px 12px; border-radius:4px; font-size:11px; cursor:${atCap ? 'default' : 'pointer'};
                    font-family:inherit; font-weight:600;"${atCap ? ' disabled' : ''}
                    title="${atCap ? `A party has ${MAX_PARTY_SIZE} players already — replace one instead` : 'Add the pasted build as a new member'}"
                    >${canReplace ? 'Add as new member' : 'Import'}</button>
                ${
                    canReplace
                        ? `<button id="mwi-csim-import-replace-party" style="
                    ${GAME_BTN_CSS}
                    padding:3px 12px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;
                    font-weight:600;" title="Replace every loaded player with the pasted players, in the pasted order">Replace party</button>`
                        : ''
                }
                <button id="mwi-csim-import-cancel" style="
                    background:rgba(255,255,255,0.04); border:1px solid #333; color:#888;
                    padding:3px 12px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;">Cancel</button>
                <span id="mwi-csim-import-error" style="color:#f44; font-size:11px; align-self:center;"></span>
            </div>
        </div>`;

        // Loadout dropdown + Reset button (skip in skillingMode — loadouts assigned per-skill)
        if (!this.skillingMode) {
            // Read through the bridge: in the packaged multi-bundle build this
            // file's own copy of the store is never fed by the websocket, so a
            // direct getAllSnapshots() returns [] and the picker never renders.
            const allSnapshots = (loadoutSnapshot() || bundledLoadoutSnapshot).getAllSnapshots();
            // "All Skills" loadouts are skilling only; combat has its own loadouts
            const filteredSnapshots = allSnapshots.filter((s) => s.actionTypeHrid === '/action_types/combat');

            html += `<div style="display:flex; align-items:center; gap:6px; margin-bottom:8px;">`;
            const shownLoadout = this._dropdownLoadoutName();
            // Still drawn with every combat loadout deleted while the DTO wears one, so that build stays visible.
            if (filteredSnapshots.length > 0 || shownLoadout) {
                html += `<label style="color:#888; font-size:11px; flex-shrink:0;">Loadout</label>`;
                html += `<select class="toolasha-select" id="mwi-csim-loadout-select" style="
                    flex:1; min-width:0; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                    border-radius:4px; padding:2px 6px; font-size:12px; font-family:inherit;">`;
                html += `<option value=""${!shownLoadout ? ' selected' : ''}>— Current Gear —</option>`;
                // By id when the worn loadout has one still saved, so the second of two same-named loadouts shows
                // as itself; otherwise the first of that name, never two options marked at once
                const shownId = this._dropdownLoadoutId();
                const byId =
                    shownId && filteredSnapshots.some((snap) => snap.id != null && String(snap.id) === shownId);
                let marked = false;
                for (const snap of filteredSnapshots) {
                    const label = snap.name;
                    const isShown = byId ? String(snap.id) === shownId : shownLoadout === snap.name;
                    const selected = isShown && !marked ? ' selected' : '';
                    if (selected) marked = true;
                    const id = escapeHtml(String(snap.id ?? ''));
                    html += `<option value="${escapeHtml(snap.name)}" data-snapshot-id="${id}"${selected}>${escapeHtml(label)}</option>`;
                }
                // A worn loadout whose snapshot was deleted or renamed matches no option, and the browser
                // would show Current Gear while the DTO still wears that gear.
                // A loadout renamed since it was applied is still found by its id above, and is not "no longer saved"
                if (!marked && shownLoadout && !filteredSnapshots.some((snap) => snap.name === shownLoadout)) {
                    const name = escapeHtml(shownLoadout);
                    html += `<option value="${name}" selected>${name} (no longer saved)</option>`;
                }
                html += `</select>`;
            }
            html += `<button id="mwi-csim-reset" style="
                margin-left:auto; background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa;
                padding:2px 8px; border-radius:4px; font-size:11px; cursor:pointer;
                font-family:inherit; flex-shrink:0;">Reset to Current</button>`;
            html += '</div>';
        }

        if (!this.skillingMode) {
            html += `<div data-level-warnings>${this._levelWarningsHtml(dto, gameData)}</div>`;
            html += this._renderEquipmentSection(dto, gameData);
            html += this._renderAbilitiesSection(dto, gameData);
            // The labyrinth allows no food or drink, and its sims drop both; the crates are picked in the Lab's own row
            if (!this.labMode) html += this._renderConsumablesSection(dto, gameData);
        }
        html += this._renderSkillLevelsSection(dto);
        html += this._renderHouseRoomsSection(dto, gameData);
        html += this._renderGuildShrinesSection(dto);
        html += this._renderScrollsSection(dto);
        html += this._renderAchievementsSection(dto);
        if (this.skillingMode) {
            html += this._renderTokenUpgradesSection(dto);
            html += this._renderCommunityBuffsSection(dto);
        }

        addStyles(EDITOR_ROW_CSS, EDITOR_ROW_STYLE_ID);
        editorArea.innerHTML = html;
        this._wireEditorEvents(editorArea, dto);
    }

    /**
     * The live self follows the slotted talismans like houses and shrines: while the edited set equals the build's
     * own copy, a change in game moves both; once edited it is the user's what-if (Reset to Current brings the live
     * ones). A worn loadout names its own talismans, so it does not follow.
     * @returns {boolean} True when the talismans moved
     * @private
     */
    _syncTalismansFromGame() {
        const targets = this._selfSyncTargets();
        if (!targets || targets.baseline || typeof dataManager.getSlottedTalismans !== 'function') return false;
        const { edited, original } = targets;
        const live = toSimTalismans(dataManager.getSlottedTalismans() || []);
        if (talismanListSignature(live) === talismanListSignature(original.talismans)) return false;
        if (talismanListSignature(edited.talismans) !== talismanListSignature(original.talismans)) return false;
        if (live.length > 0) {
            original.talismans = structuredClone(live);
            edited.talismans = structuredClone(live);
        } else {
            delete original.talismans;
            delete edited.talismans;
        }
        return true;
    }

    /**
     * What the live character wears now, the self row's Reset target; null for any other row or a worn loadout.
     * @private
     */
    _liveTalismansFor(playerHrid) {
        if (playerHrid !== this._selfHrid || this.getLoadoutNameFor(playerHrid)) return null;
        if (typeof dataManager.getSlottedTalismans !== 'function') return null;
        return toSimTalismans(dataManager.getSlottedTalismans() || []);
    }

    /**
     * What the talisman rows offer: the game's grade and line limits, and the combat lines a talisman can roll.
     * @private
     */
    _talismanChoices(gameData) {
        const info = gameData?.talismanInfo ?? dataManager.getInitClientData?.()?.talismanInfo;
        return {
            limits: talismanLimits(info),
            lines: talismanLines(gameData?.talismanModifierDetailMap, COMBAT_TALISMAN_TYPE),
        };
    }

    /**
     * The copy "Reset to Current" restores and the label diffs: the worn loadout's baseline, else the build as loaded.
     * @private
     */
    _talismanReference(playerHrid) {
        const baseline = this.getLoadoutNameFor(playerHrid) ? this._loadoutBaselineDTOs?.[playerHrid] : null;
        return baseline || this._originalDTOs?.[playerHrid] || null;
    }

    /**
     * The belt's talisman rows, editable: per slot the belt has, up to the game's line limit of lines (type and
     * grade), each with its value scaled by this belt. Slots the belt lacks are not drawn (and the engine ignores
     * them); an empty slot offers "+ line". Empty without talisman data or a belt with slots.
     * @param {Object} dto - Player DTO (its `talismans` is what is edited)
     * @param {Object} gameData - The game data payload
     * @param {{hrid: string, enhancementLevel?: number}} belt - The worn belt
     * @returns {string} HTML
     * @private
     */
    _renderTalismanRows(dto, gameData, belt) {
        const modifierDetailMap = gameData?.talismanModifierDetailMap;
        // The payload's own answer, not the host's: under the Combat Sim's test-server rules the overlay has
        // talismans while this client does not (on live data the two agree)
        if (!gameData?.talismansEnabled || !modifierDetailMap || !belt?.hrid) return '';
        const itemDetailMap = gameData.itemDetailMap || {};
        const beltRef = { itemHrid: belt.hrid, enhancementLevel: belt.enhancementLevel || 0 };
        const slots = getBeltSlotCount(beltRef, itemDetailMap);
        if (slots === 0) return '';
        const power = getTalismanPower(beltRef, itemDetailMap, gameData.enhancementLevelTotalBonusMultiplierTable);
        const { limits, lines } = this._talismanChoices(gameData);
        const reference = this._talismanReference(this._activeEditPlayer);
        const live = this._liveTalismansFor(this._activeEditPlayer);
        const unchanged =
            talismanListSignature(dto.talismans) === talismanListSignature(reference?.talismans) &&
            (!live || talismanListSignature(dto.talismans) === talismanListSignature(live));
        // Special lines a higher (or earlier, at equal grade) copy on another talisman makes redundant
        const deadLines = new Set(
            deadSpecialLines(dto.talismans, modifierDetailMap, slots).map((d) => `${d.slotIndex}:${d.lineIndex}`)
        );
        const btn = `background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;`;
        const field = `background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:3px; padding:1px 3px; font-size:12px;`;

        let html = editorRowOpen(0);
        html += `<span style="color:#888; width:70px; flex-shrink:0; padding-left:8px;">Talismans</span>`;
        html += `<span style="flex:1;"></span>`;
        html += `<button data-talisman-reset ${unchanged ? 'disabled' : ''} style="${btn}${unchanged ? ' opacity:0.5; cursor:default;' : ''}">Reset to Current</button>`;
        html += '</div>';

        html += `<div class="mwi-tal-wrap"><div class="mwi-tal-grid" style="--tal-cols:${Math.min(3, Math.max(1, slots))};">`;
        for (let slot = 1; slot <= slots; slot++) {
            const record = talismanInSlot(dto.talismans, slot);
            const worn = Array.isArray(record?.modifiers) ? record.modifiers : [];
            const used = new Set(worn.map((m) => m?.hrid));
            // A skilling talisman (any line that is not a combat one) is not edited in the Combat Sim
            const locked = worn.some((m) => modifierDetailMap[m?.hrid]?.talismanTypeHrid !== COMBAT_TALISMAN_TYPE);
            const lockNote = 'Skilling talismans are not edited in the Combat Sim';
            const canAdd = !locked && worn.length < limits.linesPerTalisman && lines.some((d) => !used.has(d.hrid));
            html += `<div class="mwi-tal-card" data-talisman-card="${slot}">`;
            html += `<div class="mwi-tal-title">Talisman ${slot}</div>`;
            if (!worn.length) {
                html += `<div style="color:#555; font-style:italic; font-size:12px;">${record ? 'No lines' : 'Empty'}</div>`;
            }

            for (const [lineIndex, modifier] of worn.entries()) {
                const key = `${slot}:${lineIndex}`;
                const detail = modifierDetailMap[modifier?.hrid];
                const scaled = scaleTalismanModifier(modifier, modifierDetailMap, power);
                const lineName = detail?.name || talismanLineName(modifier?.hrid, modifierDetailMap) || '?';
                const isDead = deadLines.has(key);
                html += `<div class="mwi-tal-line">`;
                html += `<select data-talisman-type="${key}" title="${locked ? lockNote : escapeHtml(lineName)}"${locked ? ' disabled' : ''} style="${field}">`;
                // The current type is always an option, so a line the combat list does not carry (another talisman
                // type, or one this build does not know) is kept as it is
                const options = lines.filter((d) => d.hrid === modifier?.hrid || !used.has(d.hrid));
                if (!options.some((d) => d.hrid === modifier?.hrid)) {
                    options.unshift({ hrid: modifier?.hrid, name: lineName });
                }
                for (const option of options) {
                    html += `<option value="${escapeHtml(option.hrid)}"${option.hrid === modifier?.hrid ? ' selected' : ''}>${escapeHtml(option.name || option.hrid)}</option>`;
                }
                html += '</select>';
                html += `<select data-talisman-grade="${key}" style="${field}">`;
                const shownGrade = Number.isFinite(Number(modifier?.grade)) ? Math.floor(Number(modifier.grade)) : 1;
                for (let grade = 1; grade <= Math.max(limits.maxGrade, shownGrade); grade++) {
                    html += `<option value="${grade}"${grade === shownGrade ? ' selected' : ''}>G${grade}</option>`;
                }
                html += '</select>';
                html += `<span data-talisman-value="${key}"${
                    isDead
                        ? ' title="A second copy of a Special line adds nothing (measured); the higher grade counts"'
                        : ''
                } style="color:${GAME_COLORS.textDim}; font-size:11px; min-width:3.6em; text-align:right; white-space:nowrap;">${
                    isDead ? 'no effect' : scaled ? escapeHtml(describeScaledValue(scaled)) : ''
                }</span>`;
                html += `<button class="mwi-tal-remove" data-talisman-remove="${key}" title="Remove this line" style="${btn}">&times;</button>`;
                html += '</div>';
            }
            html += `<button data-talisman-add="${slot}" ${locked ? `title="${lockNote}" ` : ''}${canAdd ? '' : 'disabled'} style="${btn} align-self:center; margin-top:auto;${canAdd ? '' : ' opacity:0.5; cursor:default;'}">+ line</button>`;
            html += '</div>';
        }
        html += '</div></div>';
        return html;
    }

    /**
     * Redraw only the talisman rows in place (a line edit, or the belt's level changing their scaling).
     * @private
     */
    _redrawTalismans(box, dto) {
        const belt = dto.equipment?.['/equipment_types/belt'];
        const gameData = this._simGameData();
        if (!gameData) return;
        box.innerHTML = belt ? this._renderTalismanRows(dto, gameData, belt) : '';
    }

    /**
     * Put the active player's talismans back to the reference copy. The live character follows the game (as the
     * house, shrines and gear levels do): its reference is what is slotted now, and the build's own copy moves with it
     * so the label does not read the followed value as an edit.
     * @private
     */
    _resetTalismans(dto) {
        const playerHrid = this._activeEditPlayer;
        const original = this._originalDTOs?.[playerHrid];
        let source = this._talismanReference(playerHrid)?.talismans;
        if (playerHrid === this._selfHrid && original && !this.getLoadoutNameFor(playerHrid)) {
            const live = toSimTalismans(dataManager.getSlottedTalismans?.() || []);
            if (live.length > 0) original.talismans = structuredClone(live);
            else delete original.talismans;
            source = original.talismans;
        }
        if (Array.isArray(source) && source.length > 0) dto.talismans = structuredClone(source);
        else delete dto.talismans;
    }

    /**
     * Wire the talisman rows once per editor render; the rows themselves are redrawn in place.
     * @private
     */
    _wireTalismanEvents(box, dto) {
        const edit = (change) => {
            const gameData = this._simGameData();
            if (!gameData) return;
            const { limits, lines } = this._talismanChoices(gameData);
            const next = change(limits, lines);
            if (next) dto.talismans = next;
            this._redrawTalismans(box, dto);
        };
        const parse = (value) => String(value).split(':').map(Number);
        box.addEventListener('change', (event) => {
            const target = event.target;
            if (target.dataset.talismanType) {
                const [slot, index] = parse(target.dataset.talismanType);
                edit(() => setTalismanLineType(dto.talismans, slot, index, target.value));
            } else if (target.dataset.talismanGrade) {
                const [slot, index] = parse(target.dataset.talismanGrade);
                edit((limits) => setTalismanLineGrade(dto.talismans, slot, index, target.value, limits.maxGrade));
            }
        });
        box.addEventListener('click', (event) => {
            const button = event.target.closest?.('button');
            if (!button || button.disabled) return;
            if (button.dataset.talismanAdd) {
                const slot = Number(button.dataset.talismanAdd);
                edit((limits, lines) => {
                    const used = new Set((talismanInSlot(dto.talismans, slot)?.modifiers || []).map((m) => m?.hrid));
                    const pick = lines.find((d) => !used.has(d.hrid));
                    return pick ? addTalismanLine(dto.talismans, slot, pick.hrid, 3, limits) : null;
                });
            } else if (button.dataset.talismanRemove) {
                const [slot, index] = parse(button.dataset.talismanRemove);
                edit(() => removeTalismanLine(dto.talismans, slot, index));
            } else if (button.dataset.talismanReset !== undefined) {
                this._resetTalismans(dto);
                this._redrawTalismans(box, dto);
            }
        });
    }

    /**
     * The lines for gear above the character's level and an ability in an Intelligence-locked slot. The sim still
     * runs both; the lines only say what the game would not allow.
     * @private
     */
    _levelWarningsHtml(dto, gameData) {
        const warnings = simLevelWarnings(dto, gameData);
        return [warnings.gear, warnings.abilities]
            .filter(Boolean)
            .map(
                (line) =>
                    `<div data-level-warning style="color:#e8c66c; font-size:11px; margin:0 0 8px;">${escapeHtml(line)}</div>`
            )
            .join('');
    }

    /**
     * Redraw the level lines in place after a skill level moved (the editor is not redrawn for it).
     * @private
     */
    _refreshLevelWarnings(dto) {
        const box = this._editorEl?.querySelector('[data-level-warnings]');
        if (box) box.innerHTML = this._levelWarningsHtml(dto, this._simGameData());
    }

    /** @private */
    _renderEquipmentSection(dto, gameData) {
        const BELT_SLOT = '/equipment_types/belt';
        const itemDetailMap = gameData.itemDetailMap || {};
        const allSlots = [
            '/equipment_types/head',
            '/equipment_types/body',
            '/equipment_types/legs',
            '/equipment_types/feet',
            '/equipment_types/belt',
            '/equipment_types/hands',
            '/equipment_types/main_hand',
            '/equipment_types/two_hand',
            '/equipment_types/off_hand',
            '/equipment_types/pouch',
            '/equipment_types/back',
            '/equipment_types/neck',
            '/equipment_types/earrings',
            '/equipment_types/ring',
            '/equipment_types/charm',
        ];
        const slotLabels = {
            '/equipment_types/head': 'Head',
            '/equipment_types/body': 'Body',
            '/equipment_types/legs': 'Legs',
            '/equipment_types/feet': 'Feet',
            '/equipment_types/belt': 'Belt',
            '/equipment_types/hands': 'Hands',
            '/equipment_types/main_hand': 'Main Hand',
            '/equipment_types/two_hand': 'Two Hand',
            '/equipment_types/off_hand': 'Off Hand',
            '/equipment_types/pouch': 'Pouch',
            '/equipment_types/back': 'Back',
            '/equipment_types/neck': 'Neck',
            '/equipment_types/earrings': 'Earrings',
            '/equipment_types/ring': 'Ring',
            '/equipment_types/charm': 'Charm',
        };

        // Belts exist only where the game's data has them; a belt the build already holds still shows
        const hasBelts = Object.values(itemDetailMap).some((i) => i?.equipmentDetail?.type === BELT_SLOT);
        const slotOrder = allSlots.filter((s) => s !== BELT_SLOT || hasBelts || dto.equipment[BELT_SLOT]);

        let equipRow = 0;
        const equippedCount = slotOrder.filter((s) => dto.equipment[s]).length;
        // "Switch weapon" sits beside the weapon worn, or beside the empty main hand when none is
        const weaponSlot = dto.equipment['/equipment_types/two_hand']
            ? '/equipment_types/two_hand'
            : '/equipment_types/main_hand';
        const switchButton = (slotType) =>
            this._onWeaponSwitch && slotType === weaponSlot
                ? `<button data-weapon-switch title="Compare or rank other weapon styles, with the gear, abilities and coffee that switch with them" style="background:rgba(79,195,247,0.08); border:1px solid #4fc3f7; color:#4fc3f7; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit; white-space:nowrap;">Switch weapon ▾</button>`
                : '';
        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="equip-section">`;
        html += `<span data-arrow="equip-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Equipment (${equippedCount} items)`;
        html += '</div>';
        html += `<div id="mwi-csim-equip-section" style="display:none;">`;

        for (const slotType of slotOrder) {
            const equip = dto.equipment[slotType];
            const label = slotLabels[slotType] || slotType.split('/').pop();

            if (!equip) {
                html += editorRowOpen(equipRow++);
                html += `<span style="color:#888; width:70px; flex-shrink:0;">${label}</span>`;
                html += `<span style="color:#555; flex:1; font-style:italic;">Empty</span>`;
                html += `<button data-equipment-slot="${slotType}" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">add</button>`;
                html += switchButton(slotType);
                html += '</div>';
                continue;
            }

            const item = getItemDetailResolved(itemDetailMap, equip.hrid);
            const name = item?.name || equip.hrid.split('/').pop();

            html += editorRowOpen(equipRow++, 'mwi-csim-equip-row');
            html += `<span style="color:#888; width:70px; flex-shrink:0;">${label}</span>`;
            html += `<span class="mwi-csim-equip-name" style="color:#e0e0e0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${simItemLabelHtml(resolveBeltHrid(equip.hrid, itemDetailMap), name)}</span>`;
            html += `<span style="color:${GAME_COLORS.textDim}; font-size:11px;">+</span>`;
            html += `<input type="number" min="0" max="${maxEnhancementLevel()}" value="${equip.enhancementLevel}"
                data-enhance-slot="${slotType}"
                style="width:3.5em; box-sizing:content-box; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            html += `<button data-equipment-slot="${slotType}" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">change</button>`;
            html += switchButton(slotType);
            html += '</div>';

            if (slotType === '/equipment_types/belt') {
                // The talismans the belt wears: editable, scaled by this belt (changing the belt rescales them)
                html += `<div data-talisman-section>${this._renderTalismanRows(dto, gameData, equip)}</div>`;
            }
        }

        html += '</div></div>';
        return html;
    }

    /**
     * What a move button should say right now: whether the move can happen and, when it cannot, why.
     * @private
     * @returns {{moved: boolean, label: string, title: string}}
     */
    _abilityMoveState(dto, gameData, slotIndex, direction, name) {
        const unlocked = abilitySlotUnlocks(dto, gameData);
        const probe = moveAbilitySlot(dto.abilities, slotIndex, direction, unlocked);
        const word = direction < 0 ? 'up' : 'down';
        const requirement = (slot) => gameData?.abilitySlotsLevelRequirementList?.[slot + 1];
        let why = '';
        if (probe.reason === 'limit') why = direction < 0 ? 'Top of the order' : 'Bottom of the order';
        else if (probe.reason === 'special') why = 'The special slot does not move';
        else if (probe.reason === 'locked') {
            why =
                unlocked[slotIndex] === false
                    ? `Slot ${slotIndex} is locked (needs Intelligence ${requirement(slotIndex)})`
                    : `Slot ${slotIndex + direction} needs Intelligence ${requirement(slotIndex + direction)}`;
        }
        return {
            moved: probe.moved,
            label: probe.moved ? `Move ${name} ${word}` : `Cannot move ${name} ${word}: ${why}`,
            title: probe.moved ? `Move ${word} (cast ${direction < 0 ? 'earlier' : 'later'})` : why,
        };
    }

    /**
     * Bring the move buttons up to date after something that opens or shuts ability slots (the Intelligence
     * level) changed without a redraw, so none stays enabled for a move that would be refused, and a newly
     * opened slot's move is offered. Only the buttons change, so the field being typed in keeps focus.
     * @private
     */
    _refreshAbilityMoveButtons(dto) {
        const gameData = this._simGameData();
        if (!gameData || !this._editorEl) return;
        this._editorEl.querySelectorAll('[data-ability-move]').forEach((btn) => {
            const [slot, direction] = btn.dataset.abilityMove.split(':').map(Number);
            const ability = dto.abilities?.[slot];
            if (!ability) return;
            const name = gameData.abilityDetailMap?.[ability.hrid]?.name || ability.hrid.split('/').pop();
            const state = this._abilityMoveState(dto, gameData, slot, direction, name);
            btn.disabled = !state.moved;
            btn.title = state.title;
            btn.setAttribute('aria-label', state.label);
            btn.style.cursor = state.moved ? 'pointer' : 'default';
            btn.style.opacity = state.moved ? '1' : '0.35';
        });
    }

    /** @private */
    _renderAbilitiesSection(dto, gameData) {
        const abilityDetailMap = gameData.abilityDetailMap || {};
        const abilityCount = dto.abilities.filter((a) => a).length;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="ability-section">`;
        html += `<span data-arrow="ability-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Abilities (${abilityCount} equipped)`;
        html += '</div>';
        html += `<div id="mwi-csim-ability-section" style="display:none;">`;

        const maxSlots = 5;
        const slotCount = Math.max(dto.abilities.length, maxSlots);

        const moveButton = (i, direction, name) => {
            const state = this._abilityMoveState(dto, gameData, i, direction, name);
            return `<button type="button" data-ability-move="${i}:${direction}" aria-label="${escapeHtml(state.label)}" title="${escapeHtml(state.title)}" ${state.moved ? '' : 'disabled'} style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; min-width:26px; min-height:24px; padding:0 4px; border-radius:3px; font-size:11px; cursor:${state.moved ? 'pointer' : 'default'}; opacity:${state.moved ? 1 : 0.35}; font-family:inherit;">${direction < 0 ? '▲' : '▼'}</button>`;
        };

        for (let i = 0; i < slotCount; i++) {
            const ability = dto.abilities[i];
            const slotLabel = i === 0 ? 'Special' : `Slot ${i}`;

            if (!ability) {
                html += editorRowOpen(i);
                html += `<span style="color:#888; width:50px; flex-shrink:0;">${slotLabel}</span>`;
                html += `<span style="color:#555; flex:1; font-style:italic;">Empty</span>`;
                html += `<button data-ability-slot="${i}" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">add</button>`;
                html += '</div>';
                continue;
            }

            const detail = abilityDetailMap[ability.hrid];
            const name = detail?.name || ability.hrid.split('/').pop();

            html += editorRowOpen(i, 'mwi-csim-ability-row');
            html += `<span style="color:#888; width:50px; flex-shrink:0;">${slotLabel}</span>`;
            html += `<span class="mwi-csim-ability-name" style="color:#e0e0e0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${simEntityLabelHtml(ability.hrid, name)}</span>`;
            html += `<span style="color:${GAME_COLORS.textDim}; font-size:11px;">Lv</span>`;
            html += `<input type="number" min="1" max="${maxLevel()}" value="${ability.level}"
                data-ability-idx="${i}"
                style="width:4em; box-sizing:content-box; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            if (i > 0) html += moveButton(i, -1, name) + moveButton(i, 1, name);
            html += this._renderTriggerButton('abilities', i, ability, gameData);
            html += `<button data-ability-slot="${i}" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">change</button>`;
            html += '</div>';
        }

        html += '</div></div>';
        return html;
    }

    /** @private */
    _renderConsumablesSection(dto, gameData) {
        const itemDetailMap = gameData?.itemDetailMap || {};
        const foodCount = dto.food.filter((f) => f).length;
        const drinkCount = dto.drinks.filter((d) => d).length;

        let html = '<div style="margin-bottom:10px;">';
        html +=
            '<div style="color:' +
            ACCENT +
            '; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="consumable-section">';
        html +=
            '<span data-arrow="consumable-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Consumables (' +
            foodCount +
            ' food, ' +
            drinkCount +
            ' drinks)';
        html += '</div>';
        html += '<div id="mwi-csim-consumable-section" style="display:none;">';

        html += '<div style="color:#888; font-size:11px; margin-bottom:3px;">Food</div>';
        for (let i = 0; i < 3; i++) {
            const item = dto.food[i];
            const name = item ? itemDetailMap[item.hrid]?.name || item.hrid.split('/').pop() : 'Empty';
            const nameColor = item ? '#e0e0e0' : '#555';
            html += editorRowOpen(i);
            html +=
                '<span style="color:' + GAME_COLORS.textDim + '; width:16px; flex-shrink:0;">' + (i + 1) + '</span>';
            html +=
                '<span style="color:' +
                nameColor +
                '; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' +
                simItemLabelHtml(item?.hrid, name) +
                '</span>';
            if (item) {
                html += this._renderTriggerButton('food', i, item, gameData);
            }
            html +=
                '<button data-consumable-slot="food-' +
                i +
                '" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">change</button>';
            html += '</div>';
        }

        html += '<div style="color:#888; font-size:11px; margin-bottom:3px; margin-top:6px;">Drinks</div>';
        for (let i = 0; i < 3; i++) {
            const item = dto.drinks[i];
            const name = item ? itemDetailMap[item.hrid]?.name || item.hrid.split('/').pop() : 'Empty';
            const nameColor = item ? '#e0e0e0' : '#555';
            html += editorRowOpen(i);
            html +=
                '<span style="color:' + GAME_COLORS.textDim + '; width:16px; flex-shrink:0;">' + (i + 1) + '</span>';
            html +=
                '<span style="color:' +
                nameColor +
                '; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' +
                simItemLabelHtml(item?.hrid, name) +
                '</span>';
            if (item) {
                html += this._renderTriggerButton('drinks', i, item, gameData);
            }
            html +=
                '<button data-consumable-slot="drinks-' +
                i +
                '" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:1px 6px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">change</button>';
            html += '</div>';
        }

        html += '</div></div>';
        return html;
    }

    /** @private */
    _openConsumablePicker(slotType, slotIndex, dto, gameData) {
        document.getElementById('mwi-csim-consumable-picker')?.remove();
        document.getElementById('mwi-csim-consumable-backdrop')?.remove();

        const itemDetailMap = gameData?.itemDetailMap || {};
        const isFood = slotType === 'food';

        const getConsumableType = (hrid) => {
            const detail = itemDetailMap[hrid]?.consumableDetail;
            if (!detail) return null;
            const hp = detail.hitpointRestore || 0;
            const mp = detail.manapointRestore || 0;
            const dur = detail.recoveryDuration || 0;
            if (hp > 0) return dur > 0 ? 'hp_over_time' : 'hp_instant';
            if (mp > 0) return dur > 0 ? 'mp_over_time' : 'mp_instant';
            const buffs = detail.buffs || [];
            if (buffs.length > 0) return 'buff:' + (buffs[0].uniqueHrid || 'unknown');
            return null;
        };

        const usedTypes = new Set();
        const slots = dto[slotType] || [];
        for (let i = 0; i < slots.length; i++) {
            if (i === slotIndex || !slots[i]) continue;
            const t = getConsumableType(slots[i].hrid);
            if (t) usedTypes.add(t);
        }

        const items = [];
        for (const [hrid, item] of Object.entries(itemDetailMap)) {
            if (!item.consumableDetail) continue;
            const cat = item.categoryHrid || '';
            const isFoodItem = cat.includes('food');
            const isDrinkItem =
                (cat.includes('drink') || hrid.includes('coffee')) && item.consumableDetail.cooldownDuration > 0;

            if (isFood ? isFoodItem : isDrinkItem) {
                const cType = getConsumableType(hrid);
                const conflict = cType && usedTypes.has(cType);
                const itemLevel = item.itemLevel || 0;

                let categoryLabel;
                if (isFood) {
                    const hp = item.consumableDetail.hitpointRestore || 0;
                    const mp = item.consumableDetail.manapointRestore || 0;
                    const dur = item.consumableDetail.recoveryDuration || 0;
                    if (hp > 0 && dur > 0) categoryLabel = 'HP Over Time';
                    else if (hp > 0) categoryLabel = 'HP Instant';
                    else if (mp > 0 && dur > 0) categoryLabel = 'MP Over Time';
                    else if (mp > 0) categoryLabel = 'MP Instant';
                    else categoryLabel = 'Other';
                } else {
                    const buffs = item.consumableDetail.buffs || [];
                    if (buffs.length > 0) {
                        const buffName = buffs[0].uniqueHrid?.split('/').pop()?.replace(/_/g, ' ') || 'buff';
                        categoryLabel = buffName.charAt(0).toUpperCase() + buffName.slice(1);
                    } else categoryLabel = 'Other';
                }

                items.push({ hrid, name: item.name || hrid.split('/').pop(), conflict, itemLevel, categoryLabel });
            }
        }

        items.sort((a, b) => {
            const catCmp = a.categoryLabel.localeCompare(b.categoryLabel);
            if (catCmp !== 0) return catCmp;
            return b.itemLevel - a.itemLevel;
        });

        const popup = document.createElement('div');
        popup.id = 'mwi-csim-consumable-picker';
        popup.style.cssText =
            `position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); z-index:${PANEL_Z_CAP + 2};` +
            `background:${GAME_FRAME.background}; border:${GAME_FRAME.border}; border-radius:${GAME_FRAME.borderRadius};` +
            'width:350px; max-width:calc(100vw - 16px); max-height:min(400px, calc(100vh - 16px)); display:flex; flex-direction:column;' +
            `font-family:'Segoe UI',sans-serif; color:${GAME_COLORS.text}; font-size:13px; box-shadow:${GAME_FRAME.boxShadow};`;

        const header = document.createElement('div');
        header.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:8px 14px; border-bottom:1px solid ${GAME_COLORS.border}; flex-shrink:0;`;
        header.innerHTML =
            `<span style="font-weight:700; font-size:13px; color:${GAME_COLORS.text};">Select ` +
            (isFood ? 'Food' : 'Drink') +
            '</span>' +
            `<button id="mwi-csim-picker-close" style="background:none; border:none; color:${GAME_COLORS.text}; font-size:20px; cursor:pointer; padding:0; line-height:1;">\u00d7</button>`;
        popup.appendChild(header);

        const searchDiv = document.createElement('div');
        searchDiv.style.cssText = 'padding:6px 14px; flex-shrink:0;';
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.placeholder = 'Search...';
        searchInput.style.cssText =
            'width:100%; padding:5px 8px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.15);' +
            'border-radius:6px; color:#e0e0e0; font-size:12px; font-family:inherit; outline:none;';
        searchDiv.appendChild(searchInput);
        popup.appendChild(searchDiv);

        const listEl = document.createElement('div');
        listEl.style.cssText = 'flex:1; overflow-y:auto; padding:4px 14px;';
        popup.appendChild(listEl);

        const currentHrid = dto[slotType][slotIndex]?.hrid || '';

        const renderList = (query) => {
            const lower = query.toLowerCase();
            const filtered = query
                ? items.filter(
                      (i) => i.name.toLowerCase().includes(lower) || i.categoryLabel.toLowerCase().includes(lower)
                  )
                : items;

            let html =
                '<div data-pick-hrid="" style="display:flex; align-items:center; gap:8px; padding:4px; cursor:pointer; border-bottom:1px solid ' +
                GAME_COLORS.raised +
                '; color:#888; font-style:italic;"' +
                ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">Empty (clear slot)</div>';

            let lastCategory = '';
            for (const item of filtered.slice(0, 80)) {
                if (item.categoryLabel !== lastCategory) {
                    lastCategory = item.categoryLabel;
                    html +=
                        '<div style="padding:6px 0 2px; font-size:10px; font-weight:700; color:' +
                        ACCENT +
                        '; border-bottom:1px solid ' +
                        GAME_COLORS.border +
                        '; margin-top:4px;">' +
                        item.categoryLabel +
                        '</div>';
                }

                const isCurrent = item.hrid === currentHrid;
                const lvlTag =
                    '<span style="color:' +
                    GAME_COLORS.textDim +
                    '; font-size:10px; margin-left:auto; flex-shrink:0;">Lv ' +
                    item.itemLevel +
                    '</span>';
                if (item.conflict) {
                    html +=
                        '<div style="display:flex; align-items:center; gap:8px; padding:3px 4px; border-bottom:1px solid ' +
                        GAME_COLORS.raised +
                        '; color:#555; cursor:default;">' +
                        simItemLabelHtml(item.hrid, item.name) +
                        ' <span style="font-size:10px; color:#664;">(in use)</span>' +
                        lvlTag +
                        '</div>';
                } else {
                    const color = isCurrent ? '#4a9eff' : '#ccc';
                    const indicator = isCurrent ? ' <span style="color:#4a9eff;">\u25cf</span>' : '';
                    html +=
                        '<div data-pick-hrid="' +
                        item.hrid +
                        '" style="display:flex; align-items:center; gap:8px; padding:3px 4px; cursor:pointer; border-bottom:1px solid ' +
                        GAME_COLORS.raised +
                        '; color:' +
                        color +
                        ';"' +
                        ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">' +
                        simItemLabelHtml(item.hrid, item.name) +
                        indicator +
                        lvlTag +
                        '</div>';
                }
            }
            if (filtered.length > 80) {
                html +=
                    '<div style="color:' +
                    GAME_COLORS.textDim +
                    '; text-align:center; padding:6px;">...' +
                    (filtered.length - 80) +
                    ' more</div>';
            }
            listEl.innerHTML = html;

            listEl.querySelectorAll('[data-pick-hrid]').forEach((row) => {
                row.addEventListener('click', () => {
                    const hrid = row.dataset.pickHrid;
                    if (hrid) {
                        dto[slotType][slotIndex] = { hrid, triggers: null };
                    } else {
                        dto[slotType][slotIndex] = null;
                    }
                    closePicker();
                    this.renderEditor();
                });
            });
        };

        let searchTimeout;
        searchInput.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => renderList(searchInput.value.trim()), 150);
        });

        const closePicker = () => {
            popup.remove();
            document.getElementById('mwi-csim-consumable-backdrop')?.remove();
        };

        popup.querySelector('#mwi-csim-picker-close').addEventListener('click', closePicker);
        applyTouchTarget(popup.querySelector('#mwi-csim-picker-close'));

        const backdrop = document.createElement('div');
        backdrop.id = 'mwi-csim-consumable-backdrop';
        backdrop.style.cssText = `position:fixed; top:0; left:0; right:0; bottom:0; z-index:${PANEL_Z_CAP + 1};`;
        backdrop.addEventListener('click', closePicker);

        document.body.appendChild(backdrop);
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        registerSimIconPopup(popup, this._editorEl);
        renderList('');
        searchInput.focus();
    }

    /** @private */
    _openEquipmentPicker(slotType, dto, gameData) {
        document.getElementById('mwi-csim-equipment-picker')?.remove();
        document.getElementById('mwi-csim-equipment-backdrop')?.remove();

        const itemDetailMap = gameData?.itemDetailMap || {};
        const slotName = slotType.split('/').pop().replace(/_/g, ' ');

        const items = [];
        for (const [hrid, item] of Object.entries(itemDetailMap)) {
            if (item.equipmentDetail?.type !== slotType) continue;
            const levelReqs = item.equipmentDetail.levelRequirements || [];
            const primaryReq = levelReqs[0];
            const reqLevel = primaryReq?.level || 0;
            const reqSkill = primaryReq?.skillHrid?.split('/').pop() || '';

            let categoryLabel;
            if (reqSkill === 'attack') categoryLabel = 'Attack';
            else if (reqSkill === 'defense') categoryLabel = 'Defense';
            else if (reqSkill === 'ranged') categoryLabel = 'Ranged';
            else if (reqSkill === 'magic') categoryLabel = 'Magic';
            else categoryLabel = 'General';

            items.push({
                hrid,
                name: item.name || hrid.split('/').pop(),
                itemLevel: item.itemLevel || 0,
                reqLevel,
                categoryLabel,
            });
        }

        items.sort((a, b) => {
            const catCmp = a.categoryLabel.localeCompare(b.categoryLabel);
            if (catCmp !== 0) return catCmp;
            return b.itemLevel - a.itemLevel;
        });

        const popup = document.createElement('div');
        popup.id = 'mwi-csim-equipment-picker';
        popup.style.cssText =
            `position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); z-index:${PANEL_Z_CAP + 2};` +
            `background:${GAME_FRAME.background}; border:${GAME_FRAME.border}; border-radius:${GAME_FRAME.borderRadius};` +
            'width:350px; max-width:calc(100vw - 16px); max-height:min(400px, calc(100vh - 16px)); display:flex; flex-direction:column;' +
            `font-family:'Segoe UI',sans-serif; color:${GAME_COLORS.text}; font-size:13px; box-shadow:${GAME_FRAME.boxShadow};`;

        const header = document.createElement('div');
        header.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:8px 14px; border-bottom:1px solid ${GAME_COLORS.border}; flex-shrink:0;`;
        header.innerHTML =
            `<span style="font-weight:700; font-size:13px; color:${GAME_COLORS.text};">Select ${slotName}</span>` +
            `<button id="mwi-csim-equip-picker-close" style="background:none; border:none; color:${GAME_COLORS.text}; font-size:20px; cursor:pointer; padding:0; line-height:1;">\u00d7</button>`;
        popup.appendChild(header);

        const searchDiv = document.createElement('div');
        searchDiv.style.cssText = 'padding:6px 14px; flex-shrink:0;';
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.placeholder = 'Search...';
        searchInput.style.cssText =
            'width:100%; padding:5px 8px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.15);' +
            'border-radius:6px; color:#e0e0e0; font-size:12px; font-family:inherit; outline:none;';
        searchDiv.appendChild(searchInput);
        popup.appendChild(searchDiv);

        const listEl = document.createElement('div');
        listEl.style.cssText = 'flex:1; overflow-y:auto; padding:4px 14px;';
        popup.appendChild(listEl);

        const currentHrid = dto.equipment[slotType]?.hrid || '';

        const renderList = (query) => {
            const lower = query.toLowerCase();
            const filtered = query ? items.filter((i) => i.name.toLowerCase().includes(lower)) : items;

            let html =
                '<div data-pick-hrid="" style="display:flex; align-items:center; gap:8px; padding:4px; cursor:pointer; border-bottom:1px solid ' +
                GAME_COLORS.raised +
                '; color:#888; font-style:italic;"' +
                ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">Empty (remove slot)</div>';

            let lastCategory = '';
            for (const item of filtered.slice(0, 100)) {
                if (item.categoryLabel !== lastCategory) {
                    lastCategory = item.categoryLabel;
                    html += `<div style="padding:6px 0 2px; font-size:10px; font-weight:700; color:${ACCENT}; border-bottom:1px solid ${GAME_COLORS.border}; margin-top:4px;">${item.categoryLabel}</div>`;
                }

                const isCurrent = item.hrid === currentHrid;
                const color = isCurrent ? ACCENT : '#ccc';
                const indicator = isCurrent ? ` <span style="color:${ACCENT};">\u25cf</span>` : '';
                const lvlTag = `<span style="color:${GAME_COLORS.textDim}; font-size:10px; margin-left:auto; flex-shrink:0;">Lv ${item.reqLevel}</span>`;

                html +=
                    `<div data-pick-hrid="${item.hrid}" style="display:flex; align-items:center; gap:8px; padding:3px 4px; cursor:pointer; border-bottom:1px solid ${GAME_COLORS.raised}; color:${color};"` +
                    ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">' +
                    simItemLabelHtml(item.hrid, item.name) +
                    indicator +
                    lvlTag +
                    '</div>';
            }
            if (filtered.length > 100) {
                html += `<div style="color:${GAME_COLORS.textDim}; text-align:center; padding:6px;">...${filtered.length - 100} more</div>`;
            }
            listEl.innerHTML = html;

            listEl.querySelectorAll('[data-pick-hrid]').forEach((row) => {
                row.addEventListener('click', () => {
                    const hrid = row.dataset.pickHrid;
                    if (hrid) {
                        // The game wears a two-hand weapon instead of a main hand and an off hand, never beside them
                        if (slotType === '/equipment_types/two_hand') {
                            delete dto.equipment['/equipment_types/main_hand'];
                            delete dto.equipment['/equipment_types/off_hand'];
                        } else if (
                            slotType === '/equipment_types/main_hand' ||
                            slotType === '/equipment_types/off_hand'
                        ) {
                            delete dto.equipment['/equipment_types/two_hand'];
                        }
                        dto.equipment[slotType] = { hrid, enhancementLevel: 0 };
                    } else {
                        delete dto.equipment[slotType];
                    }
                    closePicker();
                    this.renderEditor();
                });
            });
        };

        let searchTimeout;
        searchInput.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => renderList(searchInput.value.trim()), 150);
        });

        const closePicker = () => {
            popup.remove();
            document.getElementById('mwi-csim-equipment-backdrop')?.remove();
        };

        popup.querySelector('#mwi-csim-equip-picker-close').addEventListener('click', closePicker);
        applyTouchTarget(popup.querySelector('#mwi-csim-equip-picker-close'));

        const backdrop = document.createElement('div');
        backdrop.id = 'mwi-csim-equipment-backdrop';
        backdrop.style.cssText = `position:fixed; top:0; left:0; right:0; bottom:0; z-index:${PANEL_Z_CAP + 1};`;
        backdrop.addEventListener('click', closePicker);

        document.body.appendChild(backdrop);
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        registerSimIconPopup(popup, this._editorEl);
        renderList('');
        searchInput.focus();
    }

    /** @private */
    _openAbilityPicker(slotIndex, dto, gameData) {
        document.getElementById('mwi-csim-ability-picker')?.remove();
        document.getElementById('mwi-csim-ability-backdrop')?.remove();

        const abilityDetailMap = gameData?.abilityDetailMap || {};
        const isSpecialSlot = slotIndex === 0;

        const usedHrids = new Set();
        for (let i = 0; i < dto.abilities.length; i++) {
            if (i === slotIndex || !dto.abilities[i]) continue;
            usedHrids.add(dto.abilities[i].hrid);
        }

        const items = [];
        for (const [hrid, ability] of Object.entries(abilityDetailMap)) {
            if (isSpecialSlot && !ability.isSpecialAbility) continue;
            if (!isSpecialSlot && ability.isSpecialAbility) continue;

            const effects = ability.abilityEffects || [];
            const combatStyle = effects[0]?.combatStyleHrid?.split('/').pop() || '';
            let categoryLabel;
            if (combatStyle === 'stab' || combatStyle === 'slash' || combatStyle === 'smash') categoryLabel = 'Melee';
            else if (combatStyle === 'ranged') categoryLabel = 'Ranged';
            else if (combatStyle === 'magic') categoryLabel = 'Magic';
            else categoryLabel = 'Other';

            items.push({
                hrid,
                name: ability.name || hrid.split('/').pop(),
                categoryLabel,
                conflict: usedHrids.has(hrid),
            });
        }

        items.sort((a, b) => {
            const catCmp = a.categoryLabel.localeCompare(b.categoryLabel);
            if (catCmp !== 0) return catCmp;
            return a.name.localeCompare(b.name);
        });

        const popup = document.createElement('div');
        popup.id = 'mwi-csim-ability-picker';
        popup.style.cssText =
            `position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); z-index:${PANEL_Z_CAP + 2};` +
            `background:${GAME_FRAME.background}; border:${GAME_FRAME.border}; border-radius:${GAME_FRAME.borderRadius};` +
            'width:350px; max-width:calc(100vw - 16px); max-height:min(400px, calc(100vh - 16px)); display:flex; flex-direction:column;' +
            `font-family:'Segoe UI',sans-serif; color:${GAME_COLORS.text}; font-size:13px; box-shadow:${GAME_FRAME.boxShadow};`;

        const slotLabel = isSpecialSlot ? 'Special Ability' : `Ability Slot ${slotIndex}`;
        const header = document.createElement('div');
        header.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:8px 14px; border-bottom:1px solid ${GAME_COLORS.border}; flex-shrink:0;`;
        header.innerHTML =
            `<span style="font-weight:700; font-size:13px; color:${GAME_COLORS.text};">Select ${slotLabel}</span>` +
            `<button id="mwi-csim-ability-picker-close" style="background:none; border:none; color:${GAME_COLORS.text}; font-size:20px; cursor:pointer; padding:0; line-height:1;">\u00d7</button>`;
        popup.appendChild(header);

        const searchDiv = document.createElement('div');
        searchDiv.style.cssText = 'padding:6px 14px; flex-shrink:0;';
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.placeholder = 'Search...';
        searchInput.style.cssText =
            'width:100%; padding:5px 8px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.15);' +
            'border-radius:6px; color:#e0e0e0; font-size:12px; font-family:inherit; outline:none;';
        searchDiv.appendChild(searchInput);
        popup.appendChild(searchDiv);

        const listEl = document.createElement('div');
        listEl.style.cssText = 'flex:1; overflow-y:auto; padding:4px 14px;';
        popup.appendChild(listEl);

        const currentHrid = dto.abilities[slotIndex]?.hrid || '';

        const renderList = (query) => {
            const lower = query.toLowerCase();
            const filtered = query ? items.filter((i) => i.name.toLowerCase().includes(lower)) : items;

            let html =
                '<div data-pick-hrid="" style="display:flex; align-items:center; gap:8px; padding:4px; cursor:pointer; border-bottom:1px solid ' +
                GAME_COLORS.raised +
                '; color:#888; font-style:italic;"' +
                ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">Empty (clear slot)</div>';

            let lastCategory = '';
            for (const item of filtered) {
                if (item.categoryLabel !== lastCategory) {
                    lastCategory = item.categoryLabel;
                    html += `<div style="padding:6px 0 2px; font-size:10px; font-weight:700; color:${ACCENT}; border-bottom:1px solid ${GAME_COLORS.border}; margin-top:4px;">${item.categoryLabel}</div>`;
                }

                if (item.conflict) {
                    html +=
                        '<div style="display:flex; align-items:center; gap:8px; padding:3px 4px; border-bottom:1px solid ' +
                        GAME_COLORS.raised +
                        '; color:#555; cursor:default;">' +
                        simEntityLabelHtml(item.hrid, item.name) +
                        ' <span style="font-size:10px; color:#664;">(in use)</span></div>';
                } else {
                    const isCurrent = item.hrid === currentHrid;
                    const color = isCurrent ? ACCENT : '#ccc';
                    const indicator = isCurrent ? ` <span style="color:${ACCENT};">\u25cf</span>` : '';
                    html +=
                        `<div data-pick-hrid="${item.hrid}" style="display:flex; align-items:center; gap:8px; padding:3px 4px; cursor:pointer; border-bottom:1px solid ${GAME_COLORS.raised}; color:${color};"` +
                        ' onmouseover="this.style.background=\'rgba(255,255,255,0.04)\'" onmouseout="this.style.background=\'\'">' +
                        simEntityLabelHtml(item.hrid, item.name) +
                        indicator +
                        '</div>';
                }
            }
            listEl.innerHTML = html;

            listEl.querySelectorAll('[data-pick-hrid]').forEach((row) => {
                row.addEventListener('click', () => {
                    const hrid = row.dataset.pickHrid;
                    const existingLevel = dto.abilities[slotIndex]?.level || 1;
                    if (hrid) {
                        while (dto.abilities.length <= slotIndex) dto.abilities.push(null);
                        dto.abilities[slotIndex] = { hrid, level: existingLevel, triggers: null };
                    } else if (slotIndex < dto.abilities.length) {
                        dto.abilities[slotIndex] = null;
                    }
                    closePicker();
                    this.renderEditor();
                });
            });
        };

        let searchTimeout;
        searchInput.addEventListener('input', () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => renderList(searchInput.value.trim()), 150);
        });

        const closePicker = () => {
            popup.remove();
            document.getElementById('mwi-csim-ability-backdrop')?.remove();
        };

        popup.querySelector('#mwi-csim-ability-picker-close').addEventListener('click', closePicker);
        applyTouchTarget(popup.querySelector('#mwi-csim-ability-picker-close'));

        const backdrop = document.createElement('div');
        backdrop.id = 'mwi-csim-ability-backdrop';
        backdrop.style.cssText = `position:fixed; top:0; left:0; right:0; bottom:0; z-index:${PANEL_Z_CAP + 1};`;
        backdrop.addEventListener('click', closePicker);

        document.body.appendChild(backdrop);
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        registerSimIconPopup(popup, this._editorEl);
        renderList('');
        searchInput.focus();
    }

    /**
     * Resolve the default combat triggers for an ability or consumable.
     * @private
     * @param {string} slotType - 'abilities', 'food', or 'drinks'
     * @param {string} hrid - Ability or item HRID
     * @param {Object} gameData - Game data payload
     * @returns {Array<Object>} Default trigger definitions (possibly empty)
     */
    _getDefaultTriggers(slotType, hrid, gameData) {
        if (slotType === 'abilities') {
            return gameData?.abilityDetailMap?.[hrid]?.defaultCombatTriggers || [];
        }
        return gameData?.itemDetailMap?.[hrid]?.consumableDetail?.defaultCombatTriggers || [];
    }

    /**
     * Build a human-readable summary of a trigger list.
     * @private
     * @param {Array<Object>} triggers - Trigger definitions
     * @param {Object} gameData - Game data payload
     * @returns {string} One line per trigger
     */
    _describeTriggers(triggers, gameData) {
        if (!triggers?.length) return 'Always activates';
        const depMap = gameData?.combatTriggerDependencyDetailMap || {};
        const condMap = gameData?.combatTriggerConditionDetailMap || {};
        const compMap = gameData?.combatTriggerComparatorDetailMap || {};
        const symbols = { greater_than_equal: '≥', less_than_equal: '≤' };

        return triggers
            .map((t) => {
                const dep = depMap[t.dependencyHrid]?.name || t.dependencyHrid?.split('/').pop()?.replace(/_/g, ' ');
                const cond = condMap[t.conditionHrid]?.name || t.conditionHrid?.split('/').pop()?.replace(/_/g, ' ');
                const compKey = t.comparatorHrid?.split('/').pop();
                const comp = symbols[compKey] || compMap[t.comparatorHrid]?.name || compKey?.replace(/_/g, ' ');
                const usesValue = compKey === 'greater_than_equal' || compKey === 'less_than_equal';
                return `${dep}: ${cond} ${comp}${usesValue ? ' ' + (t.value || 0) : ''}`;
            })
            .join('\n');
    }

    /**
     * Render the trigger edit button for an ability/consumable row.
     * @private
     * @param {string} slotType - 'abilities', 'food', or 'drinks'
     * @param {number} slotIndex - Slot index
     * @param {Object} slotItem - DTO slot entry ({hrid, triggers, ...})
     * @param {Object} gameData - Game data payload
     * @returns {string} Button HTML
     */
    _renderTriggerButton(slotType, slotIndex, slotItem, gameData) {
        const hasCustom = Array.isArray(slotItem.triggers);
        const activeTriggers = hasCustom
            ? slotItem.triggers
            : this._getDefaultTriggers(slotType, slotItem.hrid, gameData);
        const summary = this._describeTriggers(activeTriggers, gameData);
        const title = `Triggers (${hasCustom ? 'custom' : 'default'}) — click to edit\n${summary}`
            .replace(/"/g, '&quot;')
            .replace(/\n/g, '&#10;');
        const blocked = activeTriggers.some((t) => neverFiresReason(t));
        const color = blocked ? '#e8c66c' : hasCustom ? ACCENT : '#aaa';
        const border = blocked ? '#6b5a1f' : hasCustom ? ACCENT_BTN_BORDER : '#444';
        const fullTitle = blocked ? `${title}&#10;Warning: a row can never be true, so this is never used` : title;
        return `<button data-trigger-slot="${slotType}-${slotIndex}" data-trigger-blocked="${blocked ? '1' : '0'}" title="${fullTitle}" style="background:rgba(255,255,255,0.06); border:1px solid ${border}; color:${color}; padding:1px 5px; border-radius:3px; font-size:11px; cursor:pointer; font-family:inherit;">${blocked ? '⚠' : '⚡'}</button>`;
    }

    /**
     * Write optimizer-chosen trigger thresholds into the loaded players' slots, so
     * the next Simulate uses them. Only a row's numeric value changes.
     *
     * Each edit names the row it was measured on (dependency, condition,
     * comparator, position) and the value it started from; if that row has been
     * edited since, or the player's build was replaced (`dtoRef`, the DTO object
     * the analysis read), the edit is skipped rather than guessed at. A slot that ends up equal to the game's defaults goes back
     * to `null`, and a list longer than the editor's four-row limit is refused.
     * This only edits the simulator's own setup; nothing reaches the game.
     * @param {Array<Object>} changes - { playerHrid, slotType, itemHrid, rowIndex, dependencyHrid,
     *   conditionHrid, comparatorHrid, from, to, dtoRef }
     * @returns {{applied: number, skipped: Array<{change: Object, reason: string}>}}
     */
    applyTriggerValueChanges(changes) {
        const skipped = [];
        let applied = 0;
        const gameData = this._simGameData();
        const groups = new Map();
        for (const change of changes || []) {
            const id = `${change.playerHrid}|${change.slotType}|${change.itemHrid}`;
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(change);
        }

        for (const group of groups.values()) {
            const { playerHrid, slotType, itemHrid } = group[0];
            const slot = (this._editedDTOs?.[playerHrid]?.[slotType] || []).find((s) => s?.hrid === itemHrid);
            const replaced = group.some((c) => c.dtoRef && c.dtoRef !== this._editedDTOs?.[playerHrid]);
            if (replaced) {
                for (const change of group) skipped.push({ change, reason: 'changed since analysis' });
                continue;
            }
            if (!slot) {
                for (const change of group) skipped.push({ change, reason: 'not equipped any more' });
                continue;
            }
            const defaults = this._getDefaultTriggers(slotType, itemHrid, gameData);
            const rows = (Array.isArray(slot.triggers) ? slot.triggers : defaults).map((t) => ({
                dependencyHrid: t.dependencyHrid,
                conditionHrid: t.conditionHrid,
                comparatorHrid: t.comparatorHrid,
                value: Number(t.value) || 0,
            }));
            if (rows.length > MAX_TRIGGERS) {
                for (const change of group) skipped.push({ change, reason: 'too many trigger rows' });
                continue;
            }
            let touched = 0;
            for (const change of group) {
                const row = rows[change.rowIndex];
                const same =
                    row &&
                    row.dependencyHrid === change.dependencyHrid &&
                    row.conditionHrid === change.conditionHrid &&
                    row.comparatorHrid === change.comparatorHrid &&
                    (change.from === undefined || row.value === change.from);
                if (!same) {
                    skipped.push({ change, reason: 'changed since analysis' });
                    continue;
                }
                row.value = Math.max(0, Math.round(Number(change.to) || 0));
                touched++;
            }
            if (touched > 0) {
                slot.triggers = triggersForStorage(rows, defaults);
                applied += touched;
            }
        }

        if (applied > 0) this.renderEditor();
        return { applied, skipped };
    }

    /**
     * Write a condition search's recommended trigger rows into the loaded players' slots, so the next Simulate
     * uses them. The rows written are the ones the search simulated (`applyTriggerRows` builds them, the same
     * function the search's own sims used), in the same order.
     *
     * Each edit names the slot it was measured on (`slotType`, `slotIndex`, `itemHrid`) and the rows it started
     * from; if the player's build was replaced (`dtoRef`), the slot now holds another item or other rows, or the
     * rows to write do not fit the editor's four, the edit is skipped rather than guessed at. A slot that already
     * holds the rows is reported as applied before, never written twice. A slot that ends up equal to the game's
     * defaults goes back to `null`. Nothing reaches the game.
     * @param {Array<Object>} changes - { playerHrid, slotType, slotIndex, itemHrid, fromRows, toRows, dtoRef }
     * @returns {{applied: number, skipped: Array<{change: Object, reason: string}>, appliedChanges: Array<Object>}}
     */
    applyTriggerRowChanges(changes) {
        const skipped = [];
        const appliedChanges = [];
        const gameData = this._simGameData();
        const rowsKey = (rows) => (rows || []).map(rowSignature).join('&');
        for (const change of changes || []) {
            const dto = this._editedDTOs?.[change.playerHrid];
            if (!dto || (change.dtoRef && change.dtoRef !== dto)) {
                skipped.push({ change, reason: 'changed since analysis' });
                continue;
            }
            const slot = (dto[change.slotType] || [])[change.slotIndex];
            if (!slot || slot.hrid !== change.itemHrid) {
                skipped.push({ change, reason: 'not equipped any more' });
                continue;
            }
            const defaults = this._getDefaultTriggers(change.slotType, change.itemHrid, gameData);
            const current = (Array.isArray(slot.triggers) ? slot.triggers : defaults).map((t) => ({
                dependencyHrid: t.dependencyHrid,
                conditionHrid: t.conditionHrid,
                comparatorHrid: t.comparatorHrid,
                value: Number(t.value) || 0,
            }));
            const toKey = rowsKey(change.toRows);
            if (rowsKey(current) === toKey) {
                skipped.push({ change, reason: 'already applied' });
                continue;
            }
            if (current.length > MAX_TRIGGERS || (change.toRows || []).length > MAX_TRIGGERS) {
                skipped.push({ change, reason: 'too many trigger rows' });
                continue;
            }
            if (rowsKey(current) !== rowsKey(change.fromRows)) {
                skipped.push({ change, reason: 'changed since analysis' });
                continue;
            }
            const written = applyTriggerRows(dto, { [`${change.slotType}|${change.slotIndex}`]: change.toRows });
            slot.triggers = triggersForStorage(written[change.slotType][change.slotIndex].triggers, defaults);
            appliedChanges.push(change);
        }
        if (appliedChanges.length > 0) this.renderEditor();
        return { applied: appliedChanges.length, skipped, appliedChanges };
    }

    /**
     * Put a set of talismans on one player's belt (the Talisman lines ranking's "Use in Configure"): the same edit as
     * the Belt rows make, so roster saves, copy/export and the Upgrade tab read it. The player is named by hrid,
     * never by position. Replaces the talismans in the belt's slots; nothing reaches the game.
     * @param {string} playerHrid
     * @param {Array<Object>} talismans - `{slotIndex, modifiers: [{hrid, grade}]}` records
     * @returns {{ok: boolean, reason?: 'no_player'|'no_belt'|'too_many_slots', slots?: number}}
     */
    applyTalismans(playerHrid, talismans) {
        const dto = this._editedDTOs?.[playerHrid];
        if (!dto) return { ok: false, reason: 'no_player' };
        const belt = dto.equipment?.['/equipment_types/belt'];
        const slots = belt?.hrid
            ? getBeltSlotCount({ itemHrid: belt.hrid }, this._simGameData()?.itemDetailMap || {})
            : 0;
        if (slots === 0) return { ok: false, reason: 'no_belt', slots };
        if ((talismans || []).some((t) => !(t?.slotIndex >= 1 && t.slotIndex <= slots))) {
            return { ok: false, reason: 'too_many_slots', slots };
        }
        dto.talismans = replaceBeltTalismans(dto.talismans, talismans, slots);
        this.renderEditor();
        return { ok: true, slots };
    }

    /**
     * Make one player's build in this editor exactly the given one (the best-build section's "Load into the editor"):
     * every field, so a Simulate afterwards runs the build that was measured. Written in place, like every edit made
     * by hand, so roster saves, copy/export and the Upgrade tab read it. Task progress is not part of a build and is
     * left as it is. Nothing reaches the game.
     * @param {string} playerHrid
     * @param {Object} build - A player DTO
     * @returns {{ok: boolean, reason?: 'no_player'}}
     */
    applyBuild(playerHrid, build) {
        const dto = this._editedDTOs?.[playerHrid];
        if (!dto || !build) return { ok: false, reason: 'no_player' };
        const keep = new Set(['hrid', 'taskMonsterHrids', 'taskMonsterRemaining']);
        for (const field of new Set([...Object.keys(dto), ...Object.keys(build)])) {
            if (keep.has(field)) continue;
            if (field in build) dto[field] = structuredClone(build[field]);
            else delete dto[field];
        }
        this.renderEditor();
        return { ok: true };
    }

    /** @private */
    _openTriggerEditor(slotType, slotIndex, dto, gameData) {
        document.getElementById('mwi-csim-trigger-editor')?.remove();
        document.getElementById('mwi-csim-trigger-backdrop')?.remove();

        const slotItem = dto[slotType]?.[slotIndex];
        if (!slotItem) return;

        const isAbility = slotType === 'abilities';
        const detail = isAbility ? gameData.abilityDetailMap?.[slotItem.hrid] : gameData.itemDetailMap?.[slotItem.hrid];
        const itemName = detail?.name || slotItem.hrid.split('/').pop();
        const defaults = this._getDefaultTriggers(slotType, slotItem.hrid, gameData);

        const depMap = gameData.combatTriggerDependencyDetailMap || {};
        const condMap = gameData.combatTriggerConditionDetailMap || {};
        const compMap = gameData.combatTriggerComparatorDetailMap || {};

        const sortedHrids = (map) =>
            Object.keys(map).sort((a, b) => (map[a]?.sortIndex || 0) - (map[b]?.sortIndex || 0));
        const depHrids = sortedHrids(depMap);
        const condHrids = sortedHrids(condMap);
        const compHrids = sortedHrids(compMap);

        const displayName = (map, hrid) => map[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');

        // Conditions only usable with multi-target dependencies (all allies / all enemies)
        const MULTI_ONLY_CONDITIONS = new Set([
            '/combat_trigger_conditions/number_of_active_units',
            '/combat_trigger_conditions/number_of_dead_units',
            '/combat_trigger_conditions/lowest_hp_percentage',
        ]);
        const conditionAllowed = (condHrid, depHrid) => {
            if (!depMap[depHrid]?.isSingleTarget) return true;
            const cond = condMap[condHrid];
            if (typeof cond?.isSingleTarget === 'boolean') return cond.isSingleTarget;
            return !MULTI_ONLY_CONDITIONS.has(condHrid);
        };
        const comparatorsFor = (condHrid) => {
            const allowed = condMap[condHrid]?.allowedComparatorHrids;
            return Array.isArray(allowed) && allowed.length ? allowed : compHrids;
        };
        const valuelessComparator = (compHrid) =>
            compHrid === '/combat_trigger_comparators/is_active' ||
            compHrid === '/combat_trigger_comparators/is_inactive';

        const toRow = (t) => ({
            dependencyHrid: t.dependencyHrid,
            conditionHrid: t.conditionHrid,
            comparatorHrid: t.comparatorHrid,
            value: t.value || 0,
        });
        const rows = (Array.isArray(slotItem.triggers) ? slotItem.triggers : defaults).map(toRow);

        const newRow = () => {
            const dep = depMap['/combat_trigger_dependencies/self'] ? '/combat_trigger_dependencies/self' : depHrids[0];
            const cond = condHrids.find((c) => conditionAllowed(c, dep)) || condHrids[0];
            const comp = comparatorsFor(cond)[0];
            return { dependencyHrid: dep, conditionHrid: cond, comparatorHrid: comp, value: 0 };
        };

        const popup = document.createElement('div');
        popup.id = 'mwi-csim-trigger-editor';
        popup.style.cssText =
            `position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); z-index:${PANEL_Z_CAP + 2};` +
            `background:${GAME_FRAME.background}; border:${GAME_FRAME.border}; border-radius:${GAME_FRAME.borderRadius};` +
            'width:400px; max-width:calc(100vw - 16px); max-height:min(440px, calc(100vh - 16px)); display:flex; flex-direction:column;' +
            `font-family:'Segoe UI',sans-serif; color:${GAME_COLORS.text}; font-size:13px; box-shadow:${GAME_FRAME.boxShadow};`;

        const header = document.createElement('div');
        header.style.cssText = `display:flex; justify-content:space-between; align-items:center; padding:8px 14px; border-bottom:1px solid ${GAME_COLORS.border}; flex-shrink:0;`;
        header.innerHTML =
            `<span style="font-weight:700; font-size:13px; color:${GAME_COLORS.text};">Triggers — ${simEntityLabelHtml(slotItem.hrid, itemName)}</span>` +
            `<button id="mwi-csim-trigger-close" style="background:none; border:none; color:${GAME_COLORS.text}; font-size:20px; cursor:pointer; padding:0; line-height:1;">×</button>`;
        applyTouchTarget(header.querySelector('#mwi-csim-trigger-close'));
        popup.appendChild(header);

        const listEl = document.createElement('div');
        listEl.style.cssText = 'flex:1; overflow-y:auto; padding:8px 14px;';
        popup.appendChild(listEl);

        const footer = document.createElement('div');
        footer.style.cssText = `display:flex; align-items:center; gap:6px; padding:8px 14px; border-top:1px solid ${GAME_COLORS.border}; flex-shrink:0;`;
        footer.innerHTML =
            `<button id="mwi-csim-trigger-add" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:3px 10px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;">+ Add</button>` +
            `<button id="mwi-csim-trigger-default" style="background:rgba(255,255,255,0.06); border:1px solid #444; color:#aaa; padding:3px 10px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit;">Default</button>` +
            `<button id="mwi-csim-trigger-save" style="margin-left:auto; ${GAME_BTN_CSS} padding:3px 14px; border-radius:4px; font-size:11px; cursor:pointer; font-family:inherit; font-weight:600;">Save</button>`;
        popup.appendChild(footer);

        const selectStyle =
            'flex:1; min-width:0; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:3px; padding:2px 4px; font-size:11px; font-family:inherit;';

        const buildOptions = (hrids, selected, labelFor) =>
            hrids
                .map((h) => `<option value="${h}"${h === selected ? ' selected' : ''}>${labelFor(h)}</option>`)
                .join('');

        // Visible on a row that can never be true; kept in the DOM (hidden) otherwise so a value edit can fill it
        const triggerWarningHtml = (i) => {
            const reason = neverFiresReason(rows[i]);
            return (
                `<div data-trig-warn="${i}" style="${reason ? '' : 'display:none; '}margin-top:4px; font-size:11px; color:#e8c66c;">` +
                `${reason ? '&#9888; ' + reason.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '. This row blocks the whole slot.' : ''}</div>`
            );
        };

        const renderRows = () => {
            if (!rows.length) {
                listEl.innerHTML =
                    '<div style="color:#888; font-style:italic; padding:10px 0; text-align:center;">No triggers — always activates.</div>';
            } else {
                let html = '';
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i];
                    const condOptions = condHrids.filter((c) => conditionAllowed(c, row.dependencyHrid));
                    const compOptions = comparatorsFor(row.conditionHrid);
                    const hideValue = valuelessComparator(row.comparatorHrid);

                    html += `<div style="border:1px solid ${GAME_COLORS.border}; border-radius:5px; padding:6px; margin-bottom:6px;">`;
                    html += `<div style="display:flex; gap:4px; align-items:center; margin-bottom:4px;">`;
                    html += `<select class="toolasha-select" data-trig-dep="${i}" style="${selectStyle}">${buildOptions(depHrids, row.dependencyHrid, (h) => displayName(depMap, h))}</select>`;
                    html += `<select class="toolasha-select" data-trig-cond="${i}" style="${selectStyle}">${buildOptions(condOptions, row.conditionHrid, (h) => displayName(condMap, h))}</select>`;
                    html += `<button data-trig-remove="${i}" title="Remove trigger" style="background:none; border:none; color:#f44; font-size:15px; cursor:pointer; padding:0 2px; line-height:1; flex-shrink:0;">×</button>`;
                    html += `</div>`;
                    html += `<div style="display:flex; gap:4px; align-items:center;">`;
                    html += `<select class="toolasha-select" data-trig-comp="${i}" style="${selectStyle}">${buildOptions(compOptions, row.comparatorHrid, (h) => displayName(compMap, h))}</select>`;
                    html += `<input type="number" data-trig-value="${i}" value="${row.value}" min="0"
                        style="width:70px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:3px;
                        padding:2px 4px; font-size:11px; text-align:center; ${hideValue ? 'visibility:hidden;' : ''}">`;
                    html += `</div>`;
                    html += triggerWarningHtml(i);
                    html += `</div>`;
                }
                listEl.innerHTML = html;
            }

            const addBtn = footer.querySelector('#mwi-csim-trigger-add');
            addBtn.disabled = rows.length >= MAX_TRIGGERS;
            addBtn.style.opacity = addBtn.disabled ? '0.4' : '1';
            addBtn.style.cursor = addBtn.disabled ? 'default' : 'pointer';

            listEl.querySelectorAll('[data-trig-dep]').forEach((sel) => {
                sel.addEventListener('change', () => {
                    const i = parseInt(sel.dataset.trigDep);
                    rows[i].dependencyHrid = sel.value;
                    if (!conditionAllowed(rows[i].conditionHrid, sel.value)) {
                        rows[i].conditionHrid = condHrids.find((c) => conditionAllowed(c, sel.value)) || condHrids[0];
                    }
                    const comps = comparatorsFor(rows[i].conditionHrid);
                    if (!comps.includes(rows[i].comparatorHrid)) {
                        rows[i].comparatorHrid = comps[0];
                    }
                    renderRows();
                });
            });
            listEl.querySelectorAll('[data-trig-cond]').forEach((sel) => {
                sel.addEventListener('change', () => {
                    const i = parseInt(sel.dataset.trigCond);
                    rows[i].conditionHrid = sel.value;
                    const comps = comparatorsFor(sel.value);
                    if (!comps.includes(rows[i].comparatorHrid)) {
                        rows[i].comparatorHrid = comps[0];
                    }
                    renderRows();
                });
            });
            listEl.querySelectorAll('[data-trig-comp]').forEach((sel) => {
                sel.addEventListener('change', () => {
                    const i = parseInt(sel.dataset.trigComp);
                    rows[i].comparatorHrid = sel.value;
                    renderRows();
                });
            });
            listEl.querySelectorAll('[data-trig-value]').forEach((input) => {
                input.addEventListener('change', () => {
                    const i = parseInt(input.dataset.trigValue);
                    const val = Math.max(0, parseInt(input.value) || 0);
                    input.value = val;
                    rows[i].value = val;
                    const warn = listEl.querySelector(`[data-trig-warn="${i}"]`);
                    if (warn) {
                        const holder = document.createElement('div');
                        holder.innerHTML = triggerWarningHtml(i);
                        warn.replaceWith(holder.firstChild);
                    }
                });
            });
            listEl.querySelectorAll('[data-trig-remove]').forEach((btn) => {
                applyTouchTarget(btn);
                btn.addEventListener('click', () => {
                    rows.splice(parseInt(btn.dataset.trigRemove), 1);
                    renderRows();
                });
            });
        };

        const closeEditor = () => {
            popup.remove();
            document.getElementById('mwi-csim-trigger-backdrop')?.remove();
        };

        footer.querySelector('#mwi-csim-trigger-add').addEventListener('click', () => {
            if (rows.length >= MAX_TRIGGERS) return;
            rows.push(newRow());
            renderRows();
        });
        footer.querySelector('#mwi-csim-trigger-default').addEventListener('click', () => {
            rows.length = 0;
            for (const t of defaults) rows.push(toRow(t));
            renderRows();
        });
        footer.querySelector('#mwi-csim-trigger-save').addEventListener('click', () => {
            slotItem.triggers = triggersForStorage(rows, defaults);
            closeEditor();
            this.renderEditor();
        });
        popup.querySelector('#mwi-csim-trigger-close').addEventListener('click', closeEditor);

        const backdrop = document.createElement('div');
        backdrop.id = 'mwi-csim-trigger-backdrop';
        backdrop.style.cssText = `position:fixed; top:0; left:0; right:0; bottom:0; z-index:${PANEL_Z_CAP + 1};`;
        backdrop.addEventListener('click', closeEditor);

        document.body.appendChild(backdrop);
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        registerSimIconPopup(popup, this._editorEl);
        renderRows();
    }

    /** @private */
    _renderSkillLevelsSection(dto) {
        const combatSkills = [
            { key: 'staminaLevel', label: 'Stamina' },
            { key: 'intelligenceLevel', label: 'Intelligence' },
            { key: 'attackLevel', label: 'Attack' },
            { key: 'meleeLevel', label: 'Melee' },
            { key: 'defenseLevel', label: 'Defense' },
            { key: 'rangedLevel', label: 'Ranged' },
            { key: 'magicLevel', label: 'Magic' },
        ];
        const skillingSkills = [
            { key: 'woodcuttingLevel', label: 'Woodcutting' },
            { key: 'foragingLevel', label: 'Foraging' },
            { key: 'milkingLevel', label: 'Milking' },
            { key: 'cookingLevel', label: 'Cooking' },
            { key: 'brewingLevel', label: 'Brewing' },
            { key: 'cheesesmithingLevel', label: 'Cheesesmithing' },
            { key: 'craftingLevel', label: 'Crafting' },
            { key: 'tailoringLevel', label: 'Tailoring' },
            { key: 'alchemyLevel', label: 'Alchemy' },
            { key: 'enhancingLevel', label: 'Enhancing' },
        ];
        const skills = this.skillingMode ? skillingSkills : combatSkills;

        const summary = skills.map((s) => `${s.label.slice(0, 3)} ${dto[s.key]}`).join(' / ');

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="skill-section">`;
        html += `<span data-arrow="skill-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Skill Levels`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${summary}</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-skill-section" style="display:none;">`;
        html += `<div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 12px;">`;

        for (const skill of skills) {
            html += `<div style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
            html += `<span style="color:#888; min-width:0; width:100px;">${simEntityLabelHtml(simSkillHrid(skill.key), skill.label)}</span>`;
            html += `<input type="number" min="1" max="${maxLevel()}" value="${dto[skill.key]}"
                data-skill="${skill.key}"
                style="width:48px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            html += '</div>';
        }

        html += '</div></div></div>';
        return html;
    }

    /** @private */
    _renderHouseRoomsSection(dto, gameData) {
        const houseRoomDetailMap = gameData.houseRoomDetailMap || {};
        const roomHrids = Object.keys(houseRoomDetailMap).sort();
        const activeCount = roomHrids.filter((hrid) => (dto.houseRooms[hrid] || 0) > 0).length;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="house-section">`;
        html += `<span data-arrow="house-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> House Rooms`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-house-section" style="display:none;">`;
        html += `<div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 12px;">`;

        for (const hrid of roomHrids) {
            const room = houseRoomDetailMap[hrid];
            const name = room.name || hrid.split('/').pop();
            const level = dto.houseRooms[hrid] || 0;
            html += `<div style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
            html += `<span style="color:#888; width:100px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(name)}">${simEntityLabelHtml(hrid, name)}</span>`;
            html += `<input type="number" min="0" max="${maxHouseRoomLevel()}" value="${level}"
                data-house-hrid="${hrid}"
                style="width:40px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            html += '</div>';
        }

        html += '</div></div></div>';
        return html;
    }

    /**
     * The guild shrine levels this player has bought, as editable numbers.
     *
     * Only the side of the game being simulated is listed: a combat sim cannot
     * show a change in Force Skilling, and a skilling run cannot show one in
     * Force Combat, so offering the other half would only invite edits that go
     * nowhere.
     *
     * Each level reads "3 / 9": the number in the box is what *this character*
     * has bought, the one after it is the level the *guild* has built the shrine
     * to and therefore the highest they could buy to today. The guild's number
     * is text, not an input — it is not the player's to set here — and the box
     * can still be typed past it, because the guild can build higher and asking
     * what that would be worth is the whole point of the editor. A guild level
     * nobody has heard from shows nothing rather than a made-up ceiling of 0.
     * @param {Object} dto - Player DTO
     * @returns {string} HTML, empty when the client has no guild buff data
     * @private
     */
    _renderGuildShrinesSection(dto) {
        const detailMap = getGuildBuffDetailMap();
        const wantCombat = !this.skillingMode;
        const entries = Object.entries(detailMap)
            .filter(([, detail]) => Boolean(detail.isCombat) === wantCombat)
            .sort((a, b) => (a[1].sortIndex ?? 0) - (b[1].sortIndex ?? 0));
        if (entries.length === 0) return '';

        const levels = dto.guildShrineLevels || {};
        const activeCount = entries.filter(([hrid]) => (levels[hrid] || 0) > 0).length;
        // Only this character's own row may be measured against the guild's
        // buildings — an imported player or a party member belongs to a guild
        // this client knows nothing about
        const isSelf = Boolean(this._selfHrid) && dto.hrid === this._selfHrid;
        const caps = isSelf ? readGuildShrineCaps() : {};

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="guild-section">`;
        html += `<span data-arrow="guild-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Guild Shrines`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-guild-section" style="display:none;">`;
        html += `<div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 12px;">`;

        for (const [buffHrid, detail] of entries) {
            const label = (detail.shrineHrid || buffHrid)
                .split('/')
                .pop()
                .split('_')
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
                .join(' ');
            const maxLevel = guildBuffMaxLevel(detail) || 20;
            const level = Math.max(0, Math.floor(Number(levels[buffHrid]) || 0));
            html += `<div style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
            html += `<span style="color:#888; width:100px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(label)}">${simEntityLabelHtml(detail.shrineHrid, label)}</span>`;
            html += `<input type="number" min="0" max="${maxLevel}" value="${level}"
                data-guild-buff="${buffHrid}"
                style="width:40px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            const cap = caps[buffHrid];
            if (Number.isFinite(cap)) {
                const capTitle =
                    cap > 0
                        ? `Your guild has built ${label} to Lv${cap}, so Lv${cap} is the highest you can buy ` +
                          'right now. Typing higher sims a level the guild would have to build first.'
                        : `Your guild has not built ${label} yet, so there is no level to buy. Typing one sims ` +
                          'a shrine the guild would have to build first.';
                html += `<span style="color:${GAME_COLORS.textDim};" title="${escapeHtml(capTitle)}">/ ${cap}</span>`;
            }
            html += '</div>';
        }

        html += '</div>';
        html += this._renderGuildShrineFreshnessNote(isSelf);
        html += '</div></div>';
        return html;
    }

    /**
     * A line saying the shrine levels came out of storage, not off the wire.
     *
     * Shrine levels ride on guild traffic that may never arrive in a session, so
     * data-manager falls back to the last reading it persisted. Those numbers
     * are worth having and worth labelling: the editor now follows the game for
     * anything unedited, but it can only follow as far as the reading goes, and
     * silently presenting a saved reading as current is how the levels looked
     * trustworthy while being wrong. Says how to get a live one.
     *
     * @param {boolean} isSelf - False for a DTO whose guild this client cannot see
     * @returns {string} HTML, empty when the reading is live
     * @private
     */
    _renderGuildShrineFreshnessNote(isSelf) {
        if (!isSelf) return '';
        let snapshot;
        try {
            snapshot = readGuildShrineSnapshot();
        } catch (error) {
            console.error('[SimEditor] Failed to read the guild shrine snapshot:', error);
            return '';
        }
        if (!snapshot?.hydrated) return '';
        const when = Number(snapshot.capturedAt);
        const asOf = Number.isFinite(when) && when > 0 ? ` from ${new Date(when).toLocaleDateString()}` : '';
        return (
            `<div style="color:#c90; font-size:10px; margin-top:4px;">These are a saved reading${asOf} — ` +
            'the guild has not sent its levels this session. Open the Guild tab once, then Reset to Me.</div>'
        );
    }

    /**
     * The Labyrinth combat scrolls the player can carry into a fight. Each grants
     * a 30-minute buff effective in normal combat (not the Labyrinth or Guild
     * Trials); ticking one folds its buff into the sim. Skilling mode hides the
     * section — its scroll picker lives elsewhere — and so does lab mode, whose sims
     * drop scrolls in the worker.
     * @private
     */
    _renderScrollsSection(dto) {
        if (this.skillingMode || this.labMode) return '';
        const active = new Set(Array.isArray(dto.scrollBuffs) ? dto.scrollBuffs : []);
        const activeCount = COMBAT_SCROLL_BUFF_TYPES.filter((typeHrid) => active.has(typeHrid)).length;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="scroll-section">`;
        html += `<span data-arrow="scroll-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Scrolls`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-scroll-section" style="display:none;">`;

        for (const typeHrid of COMBAT_SCROLL_BUFF_TYPES) {
            const label = COMBAT_SCROLL_LABELS[typeHrid] || typeHrid;
            const checked = active.has(typeHrid) ? ' checked' : '';
            html += `<label style="display:flex; align-items:center; gap:6px; font-size:12px; margin-bottom:3px; cursor:pointer;">`;
            html += `<input type="checkbox" data-scroll-buff="${typeHrid}"${checked} style="cursor:pointer;">`;
            html += `<span style="color:#888;">${simEntityLabelHtml(simScrollItemHrid(typeHrid), label)}</span>`;
            html += '</label>';
        }
        html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:4px;">Each scroll's 30-minute buff, applied to the whole run.</div>`;

        html += '</div></div>';
        return html;
    }

    /**
     * The combat buffs the player's completed achievements grant (e.g. Damage
     * +2%). For your own character these are auto-detected off your own data and
     * applied by default; the section lets you untick one to sim without it. A
     * shared profile carries no resolved field for this, but when it carries
     * `characterAchievements` and the achievement catalog is loaded, an
     * imported/party-member DTO (`achievementBuffsDerived`) instead has the
     * three buffs pre-checked from that player's completed achievement tiers.
     * Older payloads without `characterAchievements` fall back to
     * `achievementBuffsManual` — the same three buffs offered unchecked. Either
     * way the checkboxes stay manually toggleable — the caption below says
     * which situation applies. A player with no achievement combat buffs at
     * all, or the skilling tab, shows nothing.
     * @private
     */
    _renderAchievementsSection(dto) {
        if (this.skillingMode) return '';
        const mode = this.getAchievementMode(dto);
        // Every combat tier is offered, held or not, so a tier the player has not
        // finished can be switched on as a what-if.
        const buffs = achievementScenarioCatalog(dto.achievementCombatBuffs);
        // Active means held and not switched off: a catalog tier the player does not
        // hold is offered unticked, since the engine only applies held buffs.
        const active = new Set(activeAchievementBuffTypes(dto));
        const activeCount = active.size;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="achievement-section">`;
        html += `<span data-arrow="achievement-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Achievements`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-achievement-section" style="display:none;">`;

        html += `<div style="display:flex; gap:4px; margin-bottom:6px;">`;
        for (const [value, label] of [
            ['current', 'Current'],
            ['none', 'None'],
            ['custom', 'Custom'],
        ]) {
            const btnStyle =
                mode === value
                    ? `background:${ACCENT_BG}; border:1px solid ${ACCENT_BORDER}; color:${ACCENT}; font-weight:700;`
                    : 'background:rgba(255,255,255,0.04); border:1px solid #333; color:#aaa;';
            html += `<button data-achievement-mode="${value}" style="${btnStyle} padding:2px 10px; border-radius:5px; font-size:11px; cursor:pointer; font-family:inherit;">${label}</button>`;
        }
        html += '</div>';

        for (const buff of buffs) {
            const typeHrid = buff?.typeHrid;
            if (!typeHrid) continue;
            const checked = active.has(typeHrid) ? ' checked' : '';
            html += `<label style="display:flex; align-items:center; gap:6px; font-size:12px; margin-bottom:3px; cursor:pointer;">`;
            html += `<input type="checkbox" data-achievement-buff="${typeHrid}"${checked} style="cursor:pointer;">`;
            html += `<span style="color:#888;">${achievementBuffLabel(buff)}</span>`;
            html += '</label>';
        }
        const caption =
            mode === 'none'
                ? 'Simulating with no achievement buffs. Simulation only.'
                : mode === 'custom'
                  ? 'Simulating the ticked tiers, finished or not. Simulation only.'
                  : dto.achievementBuffsDerived
                    ? 'Derived from their completed achievements — adjust if needed.'
                    : dto.achievementBuffsManual
                      ? 'Not in shared profiles — set manually.'
                      : 'From your completed achievements. Untick to sim without one.';
        html += `<div style="color:${GAME_COLORS.textDim}; font-size:10px; margin-top:4px;">${caption}</div>`;

        html += '</div></div>';
        return html;
    }

    /**
     * The player's achievement what-if mode ('current' | 'none' | 'custom'). Lives on the
     * edited DTO, so Reset (which re-clones the loaded DTO) returns it to 'current'.
     * @param {Object} dto
     * @returns {string}
     */
    getAchievementMode(dto) {
        const mode = dto?.achievementScenario?.mode;
        return mode === 'none' || mode === 'custom' ? mode : 'current';
    }

    /**
     * Set a player's achievement scenario and resolve it into the DTO's
     * `achievementCombatBuffs` / `achievementBuffsOff`, derived from the loaded player.
     * Custom entered from the mode button starts from what the player has now.
     * @param {Object} dto - The edited player DTO
     * @param {'current'|'none'|'custom'} mode
     * @param {Iterable<string>} [customTypes] - Buff types granted in custom
     */
    setAchievementScenario(dto, mode, customTypes) {
        if (!dto || !['current', 'none', 'custom'].includes(mode)) return;
        // The player's own buffs from before any scenario. With no loaded copy
        // to resolve from, they are kept on the scenario itself: resolving from
        // the DTO would read an earlier scenario's output back as the player's.
        const base = dto.achievementScenario?.base ?? {
            achievementCombatBuffs: structuredClone(
                Array.isArray(dto.achievementCombatBuffs) ? dto.achievementCombatBuffs : []
            ),
            achievementBuffsOff: Array.isArray(dto.achievementBuffsOff) ? [...dto.achievementBuffsOff] : [],
        };
        const original = this._originalDTOs?.[dto.hrid] || base;
        // Custom entered from the mode button picks up the last custom set made for this player, or else
        // what the loaded player has: never the current DTO, which None has already emptied
        const lastCustom = dto.achievementScenario?.lastCustomTypes;
        const types = mode === 'custom' ? [...(customTypes ?? lastCustom ?? activeAchievementBuffTypes(original))] : [];
        Object.assign(dto, resolveAchievementScenario(original, mode, types));
        if (mode === 'current') {
            // Current is the loaded player, so nothing is resolved, but a custom set made earlier is kept
            // for a later return to Custom
            if (lastCustom) dto.achievementScenario = { mode: 'current', lastCustomTypes: lastCustom };
            else delete dto.achievementScenario;
        } else {
            dto.achievementScenario = {
                mode,
                customTypes: types,
                base,
                lastCustomTypes: mode === 'custom' ? types : lastCustom,
            };
        }
    }

    /** @private */
    _renderTokenUpgradesSection(dto) {
        const upgrades = [
            { key: 'speed', label: 'Speed' },
            { key: 'efficiency', label: 'Efficiency' },
            { key: 'success', label: 'Success Rate' },
            { key: 'doubleProgress', label: 'Double Progress' },
            { key: 'experience', label: 'Experience' },
        ];
        const tokens = dto.tokenUpgrades || {};
        const activeCount = upgrades.filter((u) => (tokens[u.key] || 0) > 0).length;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="token-section">`;
        html += `<span data-arrow="token-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Token Upgrades`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-token-section" style="display:none;">`;
        html += `<div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 12px;">`;

        for (const upgrade of upgrades) {
            const val = tokens[upgrade.key] || 0;
            html += `<div style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
            html += `<span style="color:#888; width:100px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${upgrade.label}</span>`;
            html += `<input type="number" min="0" max="12" value="${val}"
                data-token-upgrade="${upgrade.key}"
                style="width:40px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            html += '</div>';
        }

        html += '</div></div></div>';
        return html;
    }

    /** @private */
    _renderCommunityBuffsSection(dto) {
        const buffs = [
            { key: 'productionEfficiency', label: 'Prod. Efficiency' },
            { key: 'enhancingSpeed', label: 'Enhancing Speed' },
            { key: 'gatheringQuantity', label: 'Gathering Qty' },
            { key: 'experience', label: 'Experience' },
        ];
        const levels = dto.communityBuffLevels || {};
        const activeCount = buffs.filter((b) => (levels[b.key] || 0) > 0).length;

        let html = `<div style="margin-bottom:10px;">`;
        html += `<div style="color:${ACCENT}; font-weight:700; font-size:12px; margin-bottom:6px; cursor:pointer; user-select:none;" data-toggle="community-section">`;
        html += `<span data-arrow="community-section" style="display:inline-block; width:14px; font-size:10px;">&#9654;</span> Community Buffs`;
        html += `<span style="color:#888; font-weight:400; font-size:11px; margin-left:6px;">${activeCount} active</span>`;
        html += '</div>';
        html += `<div id="mwi-csim-community-section" style="display:none;">`;
        html += `<div style="display:grid; grid-template-columns:1fr 1fr; gap:4px 12px;">`;

        for (const buff of buffs) {
            const val = levels[buff.key] || 0;
            html += `<div style="display:flex; align-items:center; gap:6px; font-size:12px;">`;
            html += `<span style="color:#888; width:100px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${buff.label}">${buff.label}</span>`;
            html += `<input type="number" min="0" max="${MAX_COMMUNITY_BUFF_LEVEL}" value="${val}"
                data-community-buff="${buff.key}"
                style="width:40px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder};
                border-radius:3px; padding:1px 3px; font-size:12px; text-align:center;">`;
            html += '</div>';
        }

        html += '</div></div></div>';
        return html;
    }

    /** @private */
    _wireEditorEvents(editorArea, dto) {
        editorArea.querySelectorAll('[data-toggle]').forEach((el) => {
            el.addEventListener('click', () => {
                const sectionId = el.dataset.toggle;
                const section = editorArea.querySelector('#mwi-csim-' + sectionId);
                const arrow = editorArea.querySelector('[data-arrow="' + sectionId + '"]');
                if (section) {
                    const isOpen = section.style.display !== 'none';
                    section.style.display = isOpen ? 'none' : 'block';
                    if (arrow) arrow.innerHTML = isOpen ? '&#9654;' : '&#9660;';
                    if (isOpen) {
                        this._openSections.delete(sectionId);
                    } else {
                        this._openSections.add(sectionId);
                    }
                }
            });

            const sectionId = el.dataset.toggle;
            if (this._openSections.has(sectionId)) {
                const section = editorArea.querySelector('#mwi-csim-' + sectionId);
                const arrow = editorArea.querySelector('[data-arrow="' + sectionId + '"]');
                if (section) {
                    section.style.display = 'block';
                    if (arrow) arrow.innerHTML = '&#9660;';
                }
            }
        });

        const talismanBox = editorArea.querySelector('[data-talisman-section]');
        if (talismanBox) this._wireTalismanEvents(talismanBox, dto);

        editorArea.querySelectorAll('[data-enhance-slot]').forEach((input) => {
            input.addEventListener('change', () => {
                const slotType = input.dataset.enhanceSlot;
                const val = Math.min(maxEnhancementLevel(), Math.max(0, parseInt(input.value) || 0));
                input.value = val;
                if (dto.equipment[slotType]) {
                    dto.equipment[slotType].enhancementLevel = val;
                }
                // The belt's level scales the talisman lines
                if (slotType === '/equipment_types/belt' && talismanBox) this._redrawTalismans(talismanBox, dto);
            });
        });

        editorArea.querySelectorAll('[data-ability-idx]').forEach((input) => {
            input.addEventListener('change', () => {
                const idx = parseInt(input.dataset.abilityIdx);
                const val = Math.min(maxLevel(), Math.max(1, parseInt(input.value) || 1));
                input.value = val;
                if (dto.abilities[idx]) {
                    dto.abilities[idx].level = val;
                }
            });
        });

        editorArea.querySelectorAll('[data-skill]').forEach((input) => {
            input.addEventListener('change', () => {
                const key = input.dataset.skill;
                const val = Math.min(maxLevel(), Math.max(1, parseInt(input.value) || 1));
                input.value = val;
                dto[key] = val;
                // A combat level moved, so who in the roster is highest (and every gap debuff) may have too
                if (COMBAT_LEVEL_KEYS.has(key)) this._recomputeLevelGapDebuffs();
                // A typed Intelligence is a known one
                if (key === 'intelligenceLevel') {
                    delete dto.intelligenceUnknown;
                    // Intelligence opens and shuts ability slots, which the move buttons depend on
                    this._refreshAbilityMoveButtons(dto);
                }
                // After the level is marked known, or a slot it locks would still read as open
                this._refreshLevelWarnings(dto);
            });
        });

        editorArea.querySelectorAll('[data-house-hrid]').forEach((input) => {
            input.addEventListener('change', () => {
                const hrid = input.dataset.houseHrid;
                const val = Math.max(0, Math.min(maxHouseRoomLevel(), parseInt(input.value) || 0));
                input.value = val;
                if (val === 0) {
                    delete dto.houseRooms[hrid];
                } else {
                    dto.houseRooms[hrid] = val;
                }
            });
        });

        editorArea.querySelectorAll('[data-token-upgrade]').forEach((input) => {
            input.addEventListener('change', () => {
                const key = input.dataset.tokenUpgrade;
                const val = Math.max(0, Math.min(12, parseInt(input.value) || 0));
                input.value = val;
                if (!dto.tokenUpgrades) dto.tokenUpgrades = {};
                dto.tokenUpgrades[key] = val;
            });
        });

        editorArea.querySelectorAll('[data-guild-buff]').forEach((input) => {
            input.addEventListener('change', () => {
                const buffHrid = input.dataset.guildBuff;
                const detail = getGuildBuffDetailMap()[buffHrid];
                const maxLevel = guildBuffMaxLevel(detail) || 20;
                const val = Math.max(0, Math.min(maxLevel, parseInt(input.value) || 0));
                input.value = val;
                if (!dto.guildShrineLevels) dto.guildShrineLevels = {};
                dto.guildShrineLevels[buffHrid] = val;
                // The combat engine reads the resolved buff array, not the level,
                // so a combat shrine's entries are rebuilt at the level just typed
                if (detail?.isCombat) {
                    dto.guildCombatBuffs = applyGuildBuffLevel(dto.guildCombatBuffs, detail, val);
                }
            });
        });

        editorArea.querySelectorAll('[data-community-buff]').forEach((input) => {
            input.addEventListener('change', () => {
                const key = input.dataset.communityBuff;
                const val = Math.max(0, Math.min(MAX_COMMUNITY_BUFF_LEVEL, parseInt(input.value) || 0));
                input.value = val;
                if (!dto.communityBuffLevels) dto.communityBuffLevels = {};
                dto.communityBuffLevels[key] = val;
            });
        });

        editorArea.querySelectorAll('[data-scroll-buff]').forEach((input) => {
            input.addEventListener('change', () => {
                const typeHrid = input.dataset.scrollBuff;
                const set = new Set(Array.isArray(dto.scrollBuffs) ? dto.scrollBuffs : []);
                if (input.checked) {
                    set.add(typeHrid);
                } else {
                    set.delete(typeHrid);
                }
                dto.scrollBuffs = [...set];
            });
        });

        editorArea.querySelectorAll('[data-achievement-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                this.setAchievementScenario(dto, btn.dataset.achievementMode);
                this.renderEditor();
            });
        });

        editorArea.querySelectorAll('[data-achievement-buff]').forEach((input) => {
            input.addEventListener('change', () => {
                const typeHrid = input.dataset.achievementBuff;
                // Ticking a tier is the Custom scenario: the player's current tiers
                // plus or minus this one, resolved from the loaded player.
                const types = new Set(activeAchievementBuffTypes(dto));
                if (input.checked) {
                    types.add(typeHrid);
                } else {
                    types.delete(typeHrid);
                }
                this.setAchievementScenario(dto, 'custom', types);
                this.renderEditor();
            });
        });

        editorArea.querySelectorAll('[data-consumable-slot]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const [slotType, idx] = btn.dataset.consumableSlot.split('-');
                const gameData = this._simGameData();
                if (gameData) this._openConsumablePicker(slotType, parseInt(idx), dto, gameData);
            });
        });

        editorArea.querySelectorAll('[data-equipment-slot]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const slotType = btn.dataset.equipmentSlot;
                const gameData = this._simGameData();
                if (gameData) this._openEquipmentPicker(slotType, dto, gameData);
            });
        });

        editorArea.querySelectorAll('[data-weapon-switch]').forEach((btn) => {
            btn.addEventListener('click', () => this._onWeaponSwitch?.(this._activeEditPlayer));
        });

        editorArea.querySelectorAll('[data-ability-slot]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const slotIndex = parseInt(btn.dataset.abilitySlot);
                const gameData = this._simGameData();
                if (gameData) this._openAbilityPicker(slotIndex, dto, gameData);
            });
        });

        editorArea.querySelectorAll('[data-ability-move]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const [slot, direction] = btn.dataset.abilityMove.split(':').map(Number);
                if (!this.moveAbility(slot, direction).moved) return;
                // The editor redraws, so keep keyboard focus on the moved row's button
                const same = this._editorEl?.querySelector(`[data-ability-move="${slot + direction}:${direction}"]`);
                const other = this._editorEl?.querySelector(`[data-ability-move="${slot + direction}:${-direction}"]`);
                (same && !same.disabled ? same : other)?.focus();
            });
        });

        editorArea.querySelectorAll('[data-trigger-slot]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const key = btn.dataset.triggerSlot;
                const dashIdx = key.lastIndexOf('-');
                const slotType = key.slice(0, dashIdx);
                const slotIndex = parseInt(key.slice(dashIdx + 1));
                const gameData = this._simGameData();
                if (gameData) this._openTriggerEditor(slotType, slotIndex, dto, gameData);
            });
        });

        const resetBtn = editorArea.querySelector('#mwi-csim-reset');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                this._editedDTOs = structuredClone(this._originalDTOs);
                this._selectedLoadoutName = '';
                this._forgetAppliedLoadouts();
                this.renderEditor();
            });
        }

        this._wireResetControls(editorArea);

        const soloToggle = editorArea.querySelector('#mwi-csim-solo-toggle');
        if (soloToggle) {
            soloToggle.addEventListener('change', () => {
                this._soloMode = soloToggle.checked;
                this._onSoloModeChange?.(this._soloMode);
                // Show or drop the Solo note; the setting echo skips an unchanged value
                this.renderEditor();
            });
        }

        editorArea.querySelectorAll('[data-edit-tab]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                if (e.target.dataset.removePlayer) return;
                this._activeEditPlayer = btn.dataset.editTab;
                this.renderEditor();
            });
        });

        editorArea.querySelectorAll('[data-remove-player]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const hrid = btn.dataset.removePlayer;
                if (!this._editedDTOs) return;
                // Captured before any of this handler's own mutations — see
                // the identical comment and reasoning on replacePlayer's own
                // wasLoadoutTarget: getLoadoutNameFor(hrid) is the real
                // target (whoever `_applyLoadoutToDTO` last applied it to),
                // not just self or the active tab, and removing that player
                // must not leave the dropdown still claiming a build that no
                // longer exists to wear it.
                const wasLoadoutTarget = Boolean(this.getLoadoutNameFor(hrid));
                delete this._editedDTOs[hrid];
                if (this._originalDTOs) delete this._originalDTOs[hrid];
                this._rosterEdited = true;
                this._editedPlayerInfo = this._editedPlayerInfo.filter((p) => p.hrid !== hrid);
                if (this._activeEditPlayer === hrid) {
                    this._activeEditPlayer = this._editedPlayerInfo[0]?.hrid || null;
                }
                // A later import can now land a new, unrelated player on this
                // same hrid (see importPlayers' lowest-vacant-slot
                // allocation) — none of this removed player's own notes or
                // "you" status may survive to be misread as theirs.
                if (this._selfHrid === hrid) this._selfHrid = null;
                this._profileStatus = (this._profileStatus || []).filter((entry) => entry.hrid !== hrid);
                this._importSkipped = (this._importSkipped || []).filter((entry) => entry.hrid !== hrid);
                this._importNotes = (this._importNotes || []).filter((entry) => entry.hrid !== hrid);
                this._forgetAppliedLoadouts(hrid);
                // The panel-wide Loadout selection no longer names anything
                // a loaded player wears — cleared to "Current Gear" rather
                // than left pointing at a build that is gone.
                if (wasLoadoutTarget) this._selectedLoadoutName = '';
                if (Object.keys(this._editedDTOs).length === 0) {
                    this._editedDTOs = {};
                    this._originalDTOs = {};
                    this._editedPlayerInfo = [];
                    this._editorInitialized = true;
                    this._activeEditPlayer = null;
                    this._selfHrid = null;
                    this.renderEditor();
                    return;
                }
                // The remaining roster may no longer have the same highest
                // level (or may have dropped to a solo build entirely) —
                // see _recomputeLevelGapDebuffs.
                this._recomputeLevelGapDebuffs();
                this.renderEditor();
            });
        });

        const importBtn = editorArea.querySelector('#mwi-csim-import-btn');
        if (importBtn) {
            importBtn.addEventListener('click', () => {
                const area = editorArea.querySelector('#mwi-csim-import-area');
                if (area) area.style.display = area.style.display === 'none' ? 'block' : 'none';
            });
        }

        const importGo = editorArea.querySelector('#mwi-csim-import-go');
        if (importGo) {
            importGo.addEventListener('click', () => {
                if (importGo.disabled) return;
                const text = editorArea.querySelector('#mwi-csim-import-text')?.value?.trim();
                const errorEl = editorArea.querySelector('#mwi-csim-import-error');
                if (!text) {
                    if (errorEl) errorEl.textContent = 'Paste export data first.';
                    return;
                }
                const result = parseShykaiImport(text, this._simClientData());
                if (!result || !result.players.length) {
                    if (errorEl) errorEl.textContent = 'Invalid format. Paste a Shykai export JSON.';
                    return;
                }
                if (this.labMode && !this.skillingMode) {
                    this._importIntoLab(result);
                    return;
                }
                if (this.playerCount() + result.players.length > MAX_PARTY_SIZE) {
                    if (errorEl) {
                        errorEl.textContent = `That would bring the party past ${MAX_PARTY_SIZE} players — replace a member instead.`;
                    }
                    return;
                }
                this.importPlayers(result.players, result.names, result.skipped, result.notes);
                const area = editorArea.querySelector('#mwi-csim-import-area');
                if (area) area.style.display = 'none';
            });
        }

        const importReplace = editorArea.querySelector('#mwi-csim-import-replace');
        if (importReplace) {
            importReplace.addEventListener('click', () => {
                const text = editorArea.querySelector('#mwi-csim-import-text')?.value?.trim();
                const errorEl = editorArea.querySelector('#mwi-csim-import-error');
                if (!text) {
                    if (errorEl) errorEl.textContent = 'Paste export data first.';
                    return;
                }
                const result = parseShykaiImport(text, this._simClientData());
                if (!result || !result.players.length) {
                    if (errorEl) errorEl.textContent = 'Invalid format. Paste a Shykai export JSON.';
                    return;
                }
                // A multi-slot paste replaces the selected slot with its first
                // player only — a replace is asked for one slot at a time, and
                // the rest of a pasted party is available as "Add as new member".
                // `result.skipped` is tagged by the *pasted export's own* slot
                // number (1-5), which is not necessarily 1 — a party export
                // can start from any slot — so it is read off the used
                // player's own hrid (still `player<slot>` at this point,
                // before replacePlayer renames it) rather than assumed. Left
                // unfiltered, a skipped item from a slot that was never used
                // here would wrongly show up as "not equipped" on the
                // replaced player.
                const usedSlot = parseInt(result.players[0].hrid?.match(/player(\d+)/)?.[1], 10);
                const skippedForUsed = Array.isArray(result.skipped)
                    ? result.skipped.filter((entry) => entry.slot === usedSlot)
                    : [];
                const notesForUsed = Array.isArray(result.notes)
                    ? result.notes.filter((entry) => entry.damaged || entry.slot === usedSlot)
                    : [];
                this.replacePlayer(
                    this._activeEditPlayer,
                    result.players[0],
                    result.names[0],
                    skippedForUsed,
                    notesForUsed
                );
                const area = editorArea.querySelector('#mwi-csim-import-area');
                if (area) area.style.display = 'none';
            });
        }

        const importReplaceParty = editorArea.querySelector('#mwi-csim-import-replace-party');
        if (importReplaceParty) {
            importReplaceParty.addEventListener('click', () => {
                const text = editorArea.querySelector('#mwi-csim-import-text')?.value?.trim();
                const errorEl = editorArea.querySelector('#mwi-csim-import-error');
                if (!text) {
                    if (errorEl) errorEl.textContent = 'Paste export data first.';
                    return;
                }
                const result = parseShykaiImport(text, this._simClientData());
                if (!result || !result.players.length) {
                    if (errorEl) errorEl.textContent = 'Invalid format. Paste a Shykai export JSON.';
                    return;
                }
                this.replaceParty(result.players, result.names, result.skipped, { notes: result.notes });
                const area = editorArea.querySelector('#mwi-csim-import-area');
                if (area) area.style.display = 'none';
            });
        }

        const importCancel = editorArea.querySelector('#mwi-csim-import-cancel');
        if (importCancel) {
            importCancel.addEventListener('click', () => {
                const area = editorArea.querySelector('#mwi-csim-import-area');
                if (area) area.style.display = 'none';
            });
        }

        const exportBtn = editorArea.querySelector('#mwi-csim-export-btn');
        if (exportBtn) {
            exportBtn.addEventListener('click', () => this._exportActivePlayer());
        }

        const exportPartyBtn = editorArea.querySelector('#mwi-csim-export-party-btn');
        if (exportPartyBtn) {
            exportPartyBtn.addEventListener('click', () => this._exportParty());
        }

        this._bindSavedForm(editorArea);

        const loadoutSelect = editorArea.querySelector('#mwi-csim-loadout-select');
        if (loadoutSelect) {
            loadoutSelect.addEventListener('change', () => {
                const selectedName = loadoutSelect.value;
                if (!selectedName) {
                    this._selectedLoadoutName = '';
                    this._loadoutFromSetting = false;
                    const activePlayer = this._activeEditPlayer;
                    this._forgetAppliedLoadouts(activePlayer);
                    if (this._originalDTOs?.[activePlayer]) {
                        this._editedDTOs[activePlayer] = structuredClone(this._originalDTOs[activePlayer]);
                        // Hand-typed combat levels went with it
                        this._recomputeLevelGapDebuffs();
                    }
                    this._saveLoadoutMemory();
                } else {
                    // The option's own loadout, by id: applied by name, the first snapshot of any kind with that
                    // name was worn (an All Skills loadout sharing it, or the first of two combat loadouts)
                    const selectedId = loadoutSelect.selectedOptions?.[0]?.dataset?.snapshotId || '';
                    const snap = this._combatSnapshotFor(selectedName, selectedId);
                    if (snap && this._applyLoadoutToDTO(snap)) {
                        this._selectedLoadoutName = selectedName;
                        this._selectedLoadoutId = snap.id != null ? String(snap.id) : '';
                        this._loadoutFromSetting = false;
                        this._saveLoadoutMemory();
                    }
                }
                // A failed apply (no game data, no DTO, snapshot gone) leaves the selection and the remembered
                // name alone; the re-render snaps the dropdown back to what the DTO actually wears.
                this.renderEditor();
            });
        }
    }

    /**
     * Generate a descriptive label by diffing edited DTOs against original.
     * @param {string} [playerHrid] - The player the run simulated (a Solo run of
     *   another member); defaults to self
     * @returns {string}
     */
    generateSimLabel(playerHrid) {
        const selfHrid = playerHrid || this._selfHrid || this._activeEditPlayer;
        const loadoutName = this.getLoadoutNameFor(selfHrid);
        // While a loadout is selected, diff against the DTO the loadout itself
        // produced — not against actual current gear, which the loadout is
        // usually meant to differ from. Only edits made after applying it
        // should read as "(edited)".
        const original = loadoutName
            ? this._loadoutBaselineDTOs?.[selfHrid] || this._originalDTOs?.[selfHrid]
            : this._originalDTOs?.[selfHrid];
        const edited = this._editedDTOs?.[selfHrid];
        const achievementMode = this.getAchievementMode(edited);
        const achievementLabel =
            achievementMode === 'none'
                ? 'No Achievements'
                : achievementMode === 'custom'
                  ? 'Custom Achievements'
                  : null;
        if (!original || !edited) {
            if (!achievementLabel) return loadoutName || 'Current Gear';
            return loadoutName ? `${loadoutName}: ${achievementLabel}` : achievementLabel;
        }

        const gameData = this._simGameData();
        const itemDetailMap = gameData?.itemDetailMap || {};
        const abilityDetailMap = gameData?.abilityDetailMap || {};

        const changes = [];

        const slotNames = {
            '/equipment_types/head': 'Head',
            '/equipment_types/body': 'Body',
            '/equipment_types/legs': 'Legs',
            '/equipment_types/feet': 'Feet',
            '/equipment_types/belt': 'Belt',
            '/equipment_types/hands': 'Hands',
            '/equipment_types/main_hand': 'Main Hand',
            '/equipment_types/two_hand': 'Two Hand',
            '/equipment_types/off_hand': 'Off Hand',
            '/equipment_types/pouch': 'Pouch',
            '/equipment_types/back': 'Back',
            '/equipment_types/neck': 'Neck',
            '/equipment_types/earrings': 'Earrings',
            '/equipment_types/ring': 'Ring',
            '/equipment_types/charm': 'Charm',
        };

        for (const slot of Object.keys(slotNames)) {
            const origEquip = original.equipment?.[slot];
            const editEquip = edited.equipment?.[slot];
            if (!origEquip && !editEquip) continue;

            // A belt saved under its old hrid is the same item as its new name: compared and named as the game lists it
            if (resolveBeltHrid(origEquip?.hrid, itemDetailMap) !== resolveBeltHrid(editEquip?.hrid, itemDetailMap)) {
                const nameOf = (equip) =>
                    getItemDetailResolved(itemDetailMap, equip?.hrid)?.name || equip?.hrid?.split('/').pop() || 'Empty';
                const origName = nameOf(origEquip);
                const editName = nameOf(editEquip);
                changes.push(`${origName} \u2192 ${editName}`);
            } else if (origEquip?.enhancementLevel !== editEquip?.enhancementLevel) {
                const label = slotNames[slot];
                changes.push(`${label} +${origEquip.enhancementLevel}\u2192+${editEquip.enhancementLevel}`);
            }
        }

        for (let i = 0; i < 5; i++) {
            const origAb = original.abilities?.[i];
            const editAb = edited.abilities?.[i];
            if (!origAb && !editAb) continue;

            if (origAb?.hrid !== editAb?.hrid) {
                const origName = abilityDetailMap[origAb?.hrid]?.name || origAb?.hrid?.split('/').pop() || 'None';
                const editName = abilityDetailMap[editAb?.hrid]?.name || editAb?.hrid?.split('/').pop() || 'None';
                changes.push(`${origName} \u2192 ${editName}`);
            } else if (origAb && editAb && origAb.level !== editAb.level) {
                const name = abilityDetailMap[editAb.hrid]?.name || editAb.hrid.split('/').pop();
                changes.push(`${name} Lv ${origAb.level}\u2192${editAb.level}`);
            } else if (
                origAb &&
                editAb &&
                JSON.stringify(origAb.triggers ?? null) !== JSON.stringify(editAb.triggers ?? null)
            ) {
                const name = abilityDetailMap[editAb.hrid]?.name || editAb.hrid.split('/').pop();
                changes.push(`${name} triggers`);
            }
        }

        const skillLabels = {
            staminaLevel: 'Stamina',
            intelligenceLevel: 'Intelligence',
            attackLevel: 'Attack',
            meleeLevel: 'Melee',
            defenseLevel: 'Defense',
            rangedLevel: 'Ranged',
            magicLevel: 'Magic',
            woodcuttingLevel: 'Woodcutting',
            foragingLevel: 'Foraging',
            milkingLevel: 'Milking',
            cookingLevel: 'Cooking',
            brewingLevel: 'Brewing',
            cheesesmithingLevel: 'Cheesesmithing',
            craftingLevel: 'Crafting',
            tailoringLevel: 'Tailoring',
            alchemyLevel: 'Alchemy',
            enhancingLevel: 'Enhancing',
        };
        for (const [key, label] of Object.entries(skillLabels)) {
            if (original[key] !== edited[key]) {
                changes.push(`${label} ${original[key]}\u2192${edited[key]}`);
            }
        }

        const slotLabels = { food: 'Food', drinks: 'Drink' };
        for (const [slotType, prefix] of Object.entries(slotLabels)) {
            for (let i = 0; i < 3; i++) {
                const origHrid = original[slotType]?.[i]?.hrid;
                const editHrid = edited[slotType]?.[i]?.hrid;
                if (origHrid !== editHrid) {
                    const origName = origHrid ? itemDetailMap[origHrid]?.name || origHrid.split('/').pop() : 'Empty';
                    const editName = editHrid ? itemDetailMap[editHrid]?.name || editHrid.split('/').pop() : 'Empty';
                    changes.push(`${prefix} ${i + 1}: ${origName}\u2192${editName}`);
                } else if (
                    origHrid &&
                    JSON.stringify(original[slotType][i]?.triggers ?? null) !==
                        JSON.stringify(edited[slotType][i]?.triggers ?? null)
                ) {
                    const name = itemDetailMap[origHrid]?.name || origHrid.split('/').pop();
                    changes.push(`${name} triggers`);
                }
            }
        }

        const tokenLabels = {
            speed: 'Speed',
            efficiency: 'Efficiency',
            success: 'Success',
            doubleProgress: 'DblProg',
            experience: 'Exp',
        };
        for (const [key, label] of Object.entries(tokenLabels)) {
            const origVal = original.tokenUpgrades?.[key] || 0;
            const editVal = edited.tokenUpgrades?.[key] || 0;
            if (origVal !== editVal) {
                changes.push(`Token ${label} ${origVal}\u2192${editVal}`);
            }
        }

        const guildLevels = { ...(original.guildShrineLevels || {}), ...(edited.guildShrineLevels || {}) };
        for (const buffHrid of Object.keys(guildLevels)) {
            const origVal = original.guildShrineLevels?.[buffHrid] || 0;
            const editVal = edited.guildShrineLevels?.[buffHrid] || 0;
            if (origVal === editVal) continue;
            const label = buffHrid.split('/').pop().replace(/_/g, ' ');
            changes.push(`Shrine ${label} ${origVal}→${editVal}`);
        }

        const cbLabels = {
            productionEfficiency: 'ProdEff',
            enhancingSpeed: 'EnhSpd',
            gatheringQuantity: 'GathQty',
            experience: 'Exp',
        };
        for (const [key, label] of Object.entries(cbLabels)) {
            const origVal = original.communityBuffLevels?.[key] || 0;
            const editVal = edited.communityBuffLevels?.[key] || 0;
            if (origVal !== editVal) {
                changes.push(`CB ${label} ${origVal}\u2192${editVal}`);
            }
        }

        if (talismanListSignature(original.talismans) !== talismanListSignature(edited.talismans)) {
            changes.push('Talismans');
        }

        if (achievementLabel) changes.push(achievementLabel);

        const loadoutPrefix = loadoutName || '';
        if (changes.length === 0) return loadoutPrefix || 'Current Gear';
        const changesStr = changes.join(', ');
        return loadoutPrefix ? loadoutPrefix + ': ' + changesStr : changesStr;
    }

    /**
     * @param {string|Object} loadoutName - Snapshot name, or the snapshot itself (applied as given)
     * @returns {boolean} True when a snapshot of that name was found and applied
     * @private
     */
    _applyLoadoutToDTO(loadoutName) {
        const gameData = this._simGameData();
        if (!gameData) return false;
        const dto = this._editedDTOs?.[this._activeEditPlayer];
        if (!dto) return false;
        // The loadouts and the worn gear are this character's: only their own tab keeps worn pieces in blank slots
        const keepWorn = Boolean(this._selfHrid) && this._activeEditPlayer === this._selfHrid;
        const putOn = (build) => applyLoadoutSnapshotToDTO(build, loadoutName, gameData, { keepWorn }) !== false;
        const applied = putOn(dto);
        if (applied) {
            // The baseline is the loadout applied to current gear, not a copy of
            // the edited DTO: a loadout replaces only gear, abilities and
            // consumables, so cloning the edited DTO would absorb earlier
            // what-if edits (levels, house, buffs) and hide them from the label.
            const original = this._originalDTOs?.[this._activeEditPlayer];
            let baseline = structuredClone(dto);
            if (original) {
                const fromOriginal = structuredClone(original);
                if (putOn(fromOriginal)) baseline = fromOriginal;
            }
            if (!this._loadoutBaselineDTOs) this._loadoutBaselineDTOs = {};
            this._loadoutBaselineDTOs[this._activeEditPlayer] = baseline;
            if (!this._loadoutAppliedNames) this._loadoutAppliedNames = {};
            this._loadoutAppliedNames[this._activeEditPlayer] =
                typeof loadoutName === 'object' ? loadoutName.name || '' : loadoutName;
            if (!this._loadoutAppliedIds) this._loadoutAppliedIds = {};
            this._loadoutAppliedIds[this._activeEditPlayer] =
                typeof loadoutName === 'object' && loadoutName.id != null ? String(loadoutName.id) : '';
        }
        return applied;
    }
}
