/**
 * Combat Simulator Export Module
 * Constructs player data in Shykai Combat Simulator format
 *
 * Exports character data for solo or party simulation testing
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { readLiveTokenLevels } from '../combat-sim/lab-token-buffs.js';
import { runningCombatAction } from '../../utils/combat-actions.js';
import { BATTLE_BRIDGE_KEY, BATTLE_BRIDGE_REQUEST_KEY, battleBridgeKeyFor } from '../../utils/battle-bridge-keys.js';
import { gmGetValue, gmSetValue } from '../../utils/gm-traffic.js';
import { slottedCombatTalismansForSim } from '../../utils/talisman-bonuses.js';
import { COMBAT_SCROLL_BUFF_TYPES } from '../../utils/combat-scroll-buffs.js';
import { sharedProfileStatus, sharedProfileWarning } from '../../utils/shared-profile-status.js';

/**
 * Warn (not block) when a GM-bridged value is older than this. No user-facing setting — a
 * constant is enough for a "may be stale" hint.
 */
const BRIDGE_STALE_MS = 60 * 60 * 1000; // 1 hour

/** How long an import waits for the game tab's battle, how often it looks, and how long after the first answer */
const BATTLE_REQUEST_TIMEOUT_MS = 5000;
const BATTLE_REQUEST_POLL_MS = 100;
/** A second tab of the same character may answer with a later battle */
const BATTLE_REQUEST_SETTLE_MS = 300;
/** An unanswered import says so when its battle is older than this */
const UNANSWERED_BATTLE_AGE_MS = 2 * 60 * 1000;

/**
 * Reason the most recent ownership-checked GM-bridged read was refused, for callers that want
 * to surface a specific message (e.g. the "Import from Toolasha" button's alert). Reset at the
 * start of every checkBridgeStamp() call.
 * @type {string|null}
 */
let lastBridgeIssue = null;

function sameCharacterId(left, right) {
    return left != null && right != null && String(left) === String(right);
}

/**
 * Whether `characterObj` is the character this game page is logged in as, by id. Bridged data on a
 * simulator page has no current character, so it is never live there.
 * @param {Object} characterObj - Character data object
 * @returns {boolean}
 */
function isLiveCharacter(characterObj) {
    return (
        !!dataManager.characterData &&
        sameCharacterId(dataManager.getCurrentCharacterId?.(), characterObj?.character?.id)
    );
}

/**
 * The party roster to export. The game freezes `partyInfo.partySlotMap` at login and empties it for
 * a whole battle, so the live character reads the roster the data manager captured from `new_battle`;
 * bridged data keeps its own slot map. Only `characterID` and `characterName` are read from a member.
 * A one-member roster is a solo fight, not a party.
 * @param {Object} characterObj - Character data object
 * @returns {Array<{characterID: string, characterName?: string}>|null} Members, or null when not in a party
 */
function getExportPartyMembers(characterObj) {
    if (isLiveCharacter(characterObj)) {
        const members = dataManager.getPartyMembers?.().members || [];
        return members.length > 1 ? members : null;
    }
    const slots = characterObj.partyInfo?.partySlotMap;
    if (!slots) return null;
    // A disbanded party names nobody, whatever its slot map still holds (the same rule as `getPartyMembers`)
    const disbanded = characterObj.partyInfo.party?.status === 'disbanded';
    const members = disbanded ? [] : Object.values(slots).filter((member) => member?.characterID);
    // The game empties the map for a whole battle, and the bridge has no roster until a wave names one. You are
    // still there, and `partyInfo.party` still says which zone.
    return members.length ? members : [{ characterID: characterObj.character?.id }];
}

/**
 * Reason the most recent ownership-checked GM-bridged read was refused, or null if the last
 * checked read was clean (matched owner, legacy/unstamped, or merely stale).
 * @returns {string|null}
 */
export function getLastBridgeIssue() {
    return lastBridgeIssue;
}

/**
 * Validate a GM-bridged payload's ownership stamp before it is trusted.
 *
 * Reads the namespaced `${key}_meta` sibling key written by websocket.js's saveCombatSimData
 * (kept separate from the payload so the external Shykai sim page, which reads the raw payload
 * key directly, is unaffected by this check). A value with no stamp at all is a legacy write
 * from before this feature existed — it is accepted, just noted as unverified. A present but
 * malformed stamp cannot prove ownership and is refused for character-specific reads. A value whose
 * `writtenAt` is older than BRIDGE_STALE_MS only gets a console warning. A value stamped for a
 * different character than the one active on this tab is refused when `enforceOwner` is true.
 * @param {string} key - Base GM key, e.g. 'toolasha_init_character_data'
 * @param {string} label - Human-friendly label for console/user messages, e.g. 'Character data'
 * @param {{enforceOwner: boolean, expectedCharacterId?: string|number|null}} options - Whether an owner mismatch
 *   should refuse the read; `expectedCharacterId` is the character to match when this page has none of its own
 *   (a simulator page has no active character, so without it nothing could ever mismatch there)
 * @returns {boolean} true if the payload is safe to use, false if it must be refused
 */
export function checkBridgeStamp(key, label, { enforceOwner, expectedCharacterId = null }) {
    lastBridgeIssue = null;

    if (typeof GM_getValue === 'undefined') return true;

    let raw = null;
    try {
        raw = gmGetValue(`${key}_meta`, null);
    } catch {
        raw = null;
    }

    if (!raw) {
        console.warn(`[Combat Sim Export] ${label} has no ownership stamp (legacy, unverified) — using it as-is.`);
        return true;
    }

    let meta = null;
    try {
        meta = JSON.parse(raw);
    } catch {
        // Handled below with other malformed stamp shapes.
    }

    if (!meta || typeof meta !== 'object' || !meta.characterId) {
        const issue = `${label} has a corrupt ownership stamp — re-focus the game tab so Toollennium can refresh it.`;
        console.warn(`[Combat Sim Export] ${issue}`);
        if (!enforceOwner) return true;
        lastBridgeIssue = issue;
        return false;
    }

    if (typeof meta.writtenAt === 'number' && Date.now() - meta.writtenAt > BRIDGE_STALE_MS) {
        const ageMin = Math.round((Date.now() - meta.writtenAt) / 60000);
        console.warn(
            `[Combat Sim Export] ${label} was written ${ageMin} min ago by "${meta.characterName || meta.characterId}" — may be stale.`
        );
    }

    if (!enforceOwner) return true;

    const currentCharacterId = expectedCharacterId ?? dataManager.getCurrentCharacterId();
    if (currentCharacterId && !sameCharacterId(meta.characterId, currentCharacterId)) {
        lastBridgeIssue = `${label} is from character "${
            meta.characterName || meta.characterId
        }" in another tab — open the sim from that tab, or re-focus this one so it re-syncs.`;
        console.warn(`[Combat Sim Export] Refusing ${label}: ${lastBridgeIssue}`);
        return false;
    }

    return true;
}

/**
 * Get character data from dataManager (in-memory, always current).
 * Falls back to GM storage when running on the Shykai page (dataManager is empty cross-domain).
 * The GM fallback is ownership-checked: a value written by a different character's tab is
 * refused rather than silently exporting the wrong gear (see checkBridgeStamp above). The game
 * tab rewrites that value with its current inventory and abilities whenever it opens a
 * simulator (DataManager.saveSimulatorSnapshot), so it is only login-old if the simulator was
 * opened some other way.
 * @returns {Object|null}
 */
export function getCharacterData() {
    const data = dataManager.characterData;
    if (data) return data;
    // Cross-domain fallback: read from GM storage (saved by game page)
    if (typeof GM_getValue !== 'undefined') {
        try {
            const raw = gmGetValue('toolasha_init_character_data', null);
            if (raw && checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true })) {
                return JSON.parse(raw);
            }
        } catch {
            /* ignore */
        }
    }
    console.error('[Combat Sim Export] No character data found. Please refresh game page.');
    return null;
}

/**
 * The character a simulator page was opened for, from the character snapshot the game tab writes
 * only when it opens a simulator. The payload's own id comes first: the owner stamp is a separate
 * write that can fail and leave the previous character's stamp beside a new payload.
 * @returns {string|number|null}
 */
function bridgedSimCharacterId() {
    try {
        const raw = gmGetValue('toolasha_init_character_data', null);
        const payloadId = (raw && JSON.parse(raw)?.character?.id) || null;
        if (payloadId) return payloadId;
        const meta = JSON.parse(gmGetValue('toolasha_init_character_data_meta', null) || 'null');
        return meta?.characterId || null;
    } catch {
        return null;
    }
}

/**
 * Get battle data from dataManager (null if not in combat).
 * Falls back to GM storage when running on the Shykai page. Battle data is character-specific
 * (consumables/triggers), so the bridged battle for the character the simulator was opened for is
 * read from that character's own slot (another game tab's fight cannot replace it), then from the
 * legacy shared slot only if its owner is that character. An ownership mismatch is refused —
 * callers already treat a null battle as "not in combat" and fall back to profile-derived data.
 * @returns {Object|null}
 */
export function getBattleData() {
    if (dataManager.battleData) return dataManager.battleData;
    if (typeof GM_getValue !== 'undefined') {
        try {
            const simCharacterId = bridgedSimCharacterId();
            if (simCharacterId != null) {
                const slot = battleBridgeKeyFor(simCharacterId);
                const own = gmGetValue(slot, null);
                if (
                    own &&
                    checkBridgeStamp(slot, 'Battle data', { enforceOwner: true, expectedCharacterId: simCharacterId })
                ) {
                    return withBridgeReceipt(JSON.parse(own), slot);
                }
            }
            const raw = gmGetValue(BATTLE_BRIDGE_KEY, null);
            if (
                raw &&
                checkBridgeStamp(BATTLE_BRIDGE_KEY, 'Battle data', {
                    enforceOwner: true,
                    expectedCharacterId: simCharacterId,
                })
            ) {
                return withBridgeReceipt(JSON.parse(raw), BATTLE_BRIDGE_KEY);
            }
        } catch {
            /* ignore */
        }
    }
    return null;
}

/**
 * On a simulator page, ask the game tab playing the character for its newest battle and wait for it to
 * land, before an import reads it. The game tab does not write battles on its own. Gives up after
 * {@link BATTLE_REQUEST_TIMEOUT_MS} (no game tab open for the character, or one that has seen no fight),
 * and the import then reads what is stored.
 * @param {string|number|null} [characterId] - Character to import; by default the one the simulator was opened for
 * @returns {Promise<boolean>} True if the game tab answered
 */
export async function requestFreshBattle(characterId = null) {
    if (dataManager.battleData || typeof GM_setValue === 'undefined' || typeof GM_getValue === 'undefined') {
        return false;
    }
    try {
        const id = characterId ?? bridgedSimCharacterId();
        if (id == null) return false;
        const metaKey = `${battleBridgeKeyFor(id)}_meta`;
        const requestedAt = Date.now();
        gmSetValue(BATTLE_BRIDGE_REQUEST_KEY, JSON.stringify({ characterId: id, requestedAt, nonce: Math.random() }));
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        while (Date.now() - requestedAt < BATTLE_REQUEST_TIMEOUT_MS) {
            await wait(BATTLE_REQUEST_POLL_MS);
            const meta = JSON.parse(gmGetValue(metaKey, null) || 'null');
            if (meta?.writtenAt >= requestedAt) {
                await wait(BATTLE_REQUEST_SETTLE_MS);
                return true;
            }
        }
    } catch (error) {
        console.warn('[Combat Sim Export] Asking the game tab for its battle failed:', error);
    }
    return false;
}

/** When the game tab received each bridged battle {@link getBattleData} handed out (ms), from its stamp */
const bridgedBattleReceipts = new WeakMap();

/**
 * Note when a bridged battle was received, from its stamp's `battleReceivedAt`, and hand the battle back.
 *
 * Never from `writtenAt`: opening a simulator rewrites the newest battle, so its write time would make an
 * old fight look new. A stamp without the field (written by an older build) leaves the time unknown.
 * @param {Object} battle - Parsed battle payload
 * @param {string} key - The GM slot it came from; the stamp is `${key}_meta`
 * @returns {Object} The battle
 */
function withBridgeReceipt(battle, key) {
    try {
        const meta = JSON.parse(gmGetValue(`${key}_meta`, null) || 'null');
        if (battle && typeof battle === 'object' && Number.isFinite(meta?.battleReceivedAt)) {
            bridgedBattleReceipts.set(battle, meta.battleReceivedAt);
        }
    } catch {
        /* no time: the battle keeps its kit, as before */
    }
    return battle;
}

/**
 * When a battle from {@link getBattleData} reached the game tab (ms), or null when that is unknown.
 * @param {Object|null} battleObj - Battle data
 * @returns {number|null}
 */
function battleReceivedAt(battleObj) {
    if (!battleObj || typeof battleObj !== 'object') return null;
    if (battleObj === dataManager.battleData) {
        const at = dataManager.battleDataReceivedAt;
        return Number.isFinite(at) ? at : null;
    }
    return bridgedBattleReceipts.get(battleObj) ?? null;
}

/**
 * Whether a teammate's shared profile was received after the battle, so its food, drinks and
 * triggers are newer than the battle's. Unknown on either side keeps the battle first, as before, and
 * so does a profile that lists no kit: neither a `combatConsumables` list (an empty one is a kit: none
 * set) nor a consumable trigger map, whose keys stand in for one. Taking such a profile would export
 * them with nothing where the battle knew what they carry.
 * @param {Object|null} battleObj - Battle data
 * @param {Object} profile - A `profile_list` entry (`timestamp` is its receipt time)
 * @returns {boolean}
 */
function profileNewerThanBattle(battleObj, profile) {
    const battleAt = battleReceivedAt(battleObj);
    const profileAt = profile?.timestamp;
    const list = profile?.profile?.combatConsumables;
    // An empty list beside hidden gear may be the kit hidden with it, not a kit of nothing
    const listed = Array.isArray(list) && (list.length > 0 || !profile.profile.hideWearableItems);
    const kit = profile?.profile?.consumableCombatTriggersMap;
    // An empty map lists no kit either
    if (!listed && (!kit || typeof kit !== 'object' || Object.keys(kit).length === 0)) return false;
    return Number.isFinite(battleAt) && Number.isFinite(profileAt) && profileAt > battleAt;
}

/**
 * What to tell the player after an import no game tab answered ({@link requestFreshBattle} returned
 * false): the stored battle it used may be an old fight.
 * @returns {{level: 'stale', text: string}|null} A warning for the import's list, or null when there is no
 *   battle or it was received in the last two minutes
 */
export function unansweredBattleWarning() {
    const battle = getBattleData();
    if (!battle) return null;
    const at = battleReceivedAt(battle);
    const age = at === null ? null : Date.now() - at;
    if (age !== null && age <= UNANSWERED_BATTLE_AGE_MS) return null;
    const old = age === null ? 'of unknown age' : `${Math.round(age / 60000)} min old`;
    return { level: 'stale', text: `Imported, but the fight is ${old} (game tab did not answer)` };
}

/**
 * Get init_client_data from dataManager (in-memory, always current).
 * Falls back to GM storage when running on the Shykai page. Client data is static game
 * reference data (item/action/ability definitions) shared by every character, so a writer
 * mismatch here is not refused — only staleness is checked.
 * @returns {Object|null}
 */
export function getClientData() {
    const data = dataManager.getInitClientData();
    if (data) return data;
    if (typeof GM_getValue !== 'undefined') {
        try {
            const raw = gmGetValue('toolasha_init_client_data', null);
            if (raw) {
                checkBridgeStamp('toolasha_init_client_data', 'Client data', { enforceOwner: false });
                return JSON.parse(raw);
            }
        } catch {
            /* ignore */
        }
    }
    return null;
}

/**
 * Get profile list from IndexedDB (cross-session) with GM storage fallback (cross-domain for Shykai).
 * The list legitimately mixes profiles captured by whichever character viewed them, so a writer
 * mismatch is not refused — only staleness is checked.
 * @returns {Promise<Array>}
 */
export async function getProfileList() {
    if (storage.available) {
        try {
            const list = await storage.getJSON('profile_list', 'combatExport', null);
            if (list && list.length > 0) return list;
        } catch (error) {
            console.error('[Combat Sim Export] Failed to get profile list from IndexedDB:', error);
        }
    }
    // Cross-domain fallback: read from GM storage (saved by game page)
    if (typeof GM_getValue !== 'undefined') {
        try {
            const raw = gmGetValue('toolasha_profile_list', null);
            if (raw) {
                checkBridgeStamp('toolasha_profile_list', 'Profile list', { enforceOwner: false });
                return JSON.parse(raw);
            }
        } catch {
            /* ignore */
        }
    }
    return [];
}

/**
 * The five combat guild shrine buffs, in the order external simulators that read this
 * export list them. Skilling shrines are deliberately absent — a combat sim has no use
 * for them, and the consumer ignores keys it does not recognize.
 * @type {string[]}
 */
const GUILD_COMBAT_BUFF_HRIDS = [
    '/guild_buffs/force_combat',
    '/guild_buffs/tempo_combat',
    '/guild_buffs/spirit_combat',
    '/guild_buffs/rarity_combat',
    '/guild_buffs/scholar_combat',
];

/**
 * Short key an external simulator expects for a guild combat buff hrid
 * ('/guild_buffs/force_combat' → 'force'). Derived rather than tabulated so a shrine
 * added later needs no second list to edit.
 * @param {string} buffHrid - Guild buff HRID
 * @returns {string} Short key
 */
function guildCombatBuffKey(buffHrid) {
    return buffHrid
        .split('/')
        .pop()
        .replace(/_combat$/, '');
}

/**
 * Level out of a guild buff map entry, which is a bare number on a shared profile and
 * a `{level}` object on your own character data.
 * @param {number|Object|undefined} entry - Map entry
 * @returns {number} Level, or 0 when the entry says nothing
 */
function guildBuffEntryLevel(entry) {
    return Number(typeof entry === 'number' ? entry : entry?.level) || 0;
}

/**
 * Combat shrine hrids present in a level source but outside the canonical five.
 * @param {Object} levelMap - buffHrid → anything
 * @returns {Array<string>} Extra combat buff hrids
 */
function extraCombatBuffHrids(levelMap) {
    if (!levelMap || typeof levelMap !== 'object') return [];
    return Object.keys(levelMap).filter(
        (hrid) => /^\/guild_buffs\/.+_combat$/.test(hrid) && !GUILD_COMBAT_BUFF_HRIDS.includes(hrid)
    );
}

/**
 * Turn a buffHrid → level source into the `guildCombatBuffLevels` block the export carries.
 *
 * Every combat shrine is emitted, zeros included, because a level known to be zero is real
 * information. Callers decide whether the levels are knowable at all: a source that never
 * arrived must produce no block rather than an authoritative-looking row of zeros, which
 * would silently strip the character's shrine buffs in the consumer.
 *
 * @param {function(string): number} levelOf - Level for a buff hrid
 * @param {Array<string>} extraHrids - Combat buff hrids present in the source but not canonical
 * @returns {Object} Short key → non-negative integer level
 */
function buildGuildCombatBuffLevels(levelOf, extraHrids = []) {
    const levels = {};
    for (const buffHrid of [...GUILD_COMBAT_BUFF_HRIDS, ...extraHrids]) {
        levels[guildCombatBuffKey(buffHrid)] = Math.max(0, Math.floor(Number(levelOf(buffHrid)) || 0));
    }
    return levels;
}

/**
 * The `guildBuffs` block Shykai's simulator reads: full buff hrid → level.
 *
 * Shykai throws on a hrid it does not know and applies every buff it is given regardless of
 * `isCombat`, so only the canonical five combat shrines go in (never the `extra` ones the
 * short-key block carries) and zeros are left out, which it reads as no buff.
 * @param {Object} levels - The `guildCombatBuffLevels` block
 * @returns {Object|null} buffHrid → level, or null when no shrine is above zero
 */
function buildShykaiGuildBuffs(levels) {
    const buffs = {};
    for (const buffHrid of GUILD_COMBAT_BUFF_HRIDS) {
        const level = Math.floor(Number(levels?.[guildCombatBuffKey(buffHrid)]) || 0);
        if (level > 0) buffs[buffHrid] = level;
    }
    return Object.keys(buffs).length > 0 ? buffs : null;
}

/**
 * Labyrinth token keys Shykai's `labyrinth` block takes. It applies them in labyrinth sims
 * only; they are the game's own characterInfo key names.
 * @type {string[]}
 */
const SHYKAI_LABYRINTH_KEYS = [
    'labyrinthCombatDamageLevel',
    'labyrinthAttackSpeedLevel',
    'labyrinthCastSpeedLevel',
    'labyrinthCriticalRateLevel',
    'labyrinthExperienceLevel',
];

/**
 * The `labyrinth` block for Shykai, from a character's characterInfo.
 * @param {Object} [characterInfo] - characterData.characterInfo
 * @returns {Object|null} key → level 1…12, or null when no token is owned
 */
function buildShykaiLabyrinth(characterInfo) {
    const live = readLiveTokenLevels(characterInfo);
    const block = {};
    for (const key of SHYKAI_LABYRINTH_KEYS) {
        if (live[key] > 0) block[key] = live[key];
    }
    return Object.keys(block).length > 0 ? block : null;
}

/**
 * Construct player export object from own character data
 * @param {Object} characterObj - Character data from init_character_data
 * @param {Object} clientObj - Client data (optional)
 * @returns {Object} Player export object
 */
export function constructSelfPlayer(characterObj, clientObj) {
    const playerObj = {
        player: {
            attackLevel: 1,
            magicLevel: 1,
            meleeLevel: 1,
            rangedLevel: 1,
            defenseLevel: 1,
            staminaLevel: 1,
            intelligenceLevel: 1,
            equipment: [],
        },
        food: { '/action_types/combat': [] },
        drinks: { '/action_types/combat': [] },
        abilities: [],
        triggerMap: {},
        houseRooms: {},
    };

    // Extract combat skill levels
    for (const skill of characterObj.characterSkills || []) {
        const skillName = skill.skillHrid.split('/').pop();
        if (skillName && playerObj.player[skillName + 'Level'] !== undefined) {
            playerObj.player[skillName + 'Level'] = skill.level;
        }
    }

    // Extract equipped items — prefer the always-current characterEquipment Map
    // (updated on every items_updated WS message) over the characterItems array
    // which can lose enhancementLevel when items are swapped mid-session.
    const equipmentMap = dataManager.characterEquipment;
    if (equipmentMap && equipmentMap.size > 0) {
        for (const [locationHrid, item] of equipmentMap) {
            playerObj.player.equipment.push({
                itemLocationHrid: locationHrid,
                itemHrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            });
        }
    } else if (Array.isArray(characterObj.characterItems)) {
        // Fallback: array format (cross-domain or Map not yet populated)
        for (const item of characterObj.characterItems) {
            if (item.itemLocationHrid && !item.itemLocationHrid.includes('/item_locations/inventory')) {
                playerObj.player.equipment.push({
                    itemLocationHrid: item.itemLocationHrid,
                    itemHrid: item.itemHrid,
                    enhancementLevel: item.enhancementLevel || 0,
                });
            }
        }
    } else if (characterObj.characterEquipment) {
        // Fallback: object format (cross-domain Shykai page)
        for (const key in characterObj.characterEquipment) {
            const item = characterObj.characterEquipment[key];
            playerObj.player.equipment.push({
                itemLocationHrid: item.itemLocationHrid,
                itemHrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            });
        }
    }

    // Initialize food and drink slots
    for (let i = 0; i < 3; i++) {
        playerObj.food['/action_types/combat'][i] = { itemHrid: '' };
        playerObj.drinks['/action_types/combat'][i] = { itemHrid: '' };
    }

    // Extract food slots
    const foodSlots = characterObj.actionTypeFoodSlotsMap?.['/action_types/combat'];
    if (Array.isArray(foodSlots)) {
        foodSlots.forEach((item, i) => {
            if (i < 3 && item?.itemHrid) {
                playerObj.food['/action_types/combat'][i] = { itemHrid: item.itemHrid };
            }
        });
    }

    // Extract drink slots
    const drinkSlots = characterObj.actionTypeDrinkSlotsMap?.['/action_types/combat'];
    if (Array.isArray(drinkSlots)) {
        drinkSlots.forEach((item, i) => {
            if (i < 3 && item?.itemHrid) {
                playerObj.drinks['/action_types/combat'][i] = { itemHrid: item.itemHrid };
            }
        });
    }

    // Initialize abilities (5 slots)
    for (let i = 0; i < 5; i++) {
        playerObj.abilities[i] = { abilityHrid: '', level: 1 };
    }

    // Extract equipped abilities from combatUnit.combatAbilities (the live equipped state).
    // When abilityDetailMap is available (game page), use isSpecialAbility for precise detection.
    // On Shykai (cross-domain, no clientObj), fall back to the convention that combatAbilities[0]
    // is the special/aura ability when 4 or more abilities are present.
    // combatUnit.combatAbilities carries no slotNumber and its order is the server's to choose, so
    // normal slots are ordered by characterAbilities' slotNumber. The sort is stable and an ability
    // with no slot (absent, or 0 for unequipped) sorts after every slotted one, so a payload without
    // slot numbers keeps its order.
    const slotNumberByHrid = {};
    for (const ability of characterObj.characterAbilities || []) {
        if (ability?.abilityHrid) slotNumberByHrid[ability.abilityHrid] = ability.slotNumber;
    }
    const combatAbilities = [...(characterObj.combatUnit?.combatAbilities || [])].sort((a, b) => {
        const slotA = slotNumberByHrid[a?.abilityHrid];
        const slotB = slotNumberByHrid[b?.abilityHrid];
        const knownA = Number(slotA) > 0;
        const knownB = Number(slotB) > 0;
        if (knownA && knownB) return Number(slotA) - Number(slotB);
        if (knownA !== knownB) return knownA ? -1 : 1;
        return 0;
    });
    const hasDetailMap = !!clientObj?.abilityDetailMap;
    let normalAbilityIndex = 1;

    for (let i = 0; i < combatAbilities.length; i++) {
        const ability = combatAbilities[i];
        if (!ability?.abilityHrid) continue;

        let isSpecial;
        if (hasDetailMap) {
            isSpecial = clientObj.abilityDetailMap[ability.abilityHrid]?.isSpecialAbility || false;
        } else {
            // Cross-domain fallback: treat first entry as special when kit is full-sized
            isSpecial = i === 0 && combatAbilities.length >= 4;
        }

        if (isSpecial) {
            playerObj.abilities[0] = { abilityHrid: ability.abilityHrid, level: ability.level || 1 };
        } else if (normalAbilityIndex < 5) {
            playerObj.abilities[normalAbilityIndex++] = {
                abilityHrid: ability.abilityHrid,
                level: ability.level || 1,
            };
        }
    }

    // Extract trigger maps
    playerObj.triggerMap = {
        ...(characterObj.abilityCombatTriggersMap || {}),
        ...(characterObj.consumableCombatTriggersMap || {}),
    };

    // Extract house room levels
    for (const house of Object.values(characterObj.characterHouseRoomMap || {})) {
        playerObj.houseRooms[house.houseRoomHrid] = house.level;
    }

    // Slotted combat talismans, read from the character data passed in (on a simulator page that is the
    // bridged snapshot; dataManager is empty there). Omitted when the list was never delivered.
    const selfTalismans = slottedCombatTalismansForSim(characterObj.characterTalismans);
    if (selfTalismans) playerObj.player.slottedTalismans = selfTalismans;

    // Your own Moo Pass: its wisdom is in the sim's XP rate (a shared profile says nothing about a teammate's)
    if (characterObj.mooPassBuffs?.length > 0) playerObj.mooPass = true;

    // Active labyrinth scrolls (their wisdom and rare find are in the sim's figures), as the editor's export carries
    const personal = characterObj.personalActionTypeBuffsMap?.['/action_types/combat'];
    const active = new Set((Array.isArray(personal) ? personal : []).map((buff) => buff?.typeHrid));
    const scrollBuffs = COMBAT_SCROLL_BUFF_TYPES.filter((typeHrid) => active.has(typeHrid));
    if (scrollBuffs.length > 0) playerObj.scrollBuffs = scrollBuffs;

    // Extract completed achievements
    playerObj.achievements = {};
    if (characterObj.characterAchievements) {
        for (const achievement of characterObj.characterAchievements) {
            if (achievement.achievementHrid && achievement.isCompleted) {
                playerObj.achievements[achievement.achievementHrid] = true;
            }
        }
    }

    // Guild shrine levels. The login snapshot carries `characterGuildBuffMap`
    // ({buffHrid: {level}}); on the game page dataManager keeps a fresher copy that also
    // survives a session where no guild traffic arrived, so a live level outranks the
    // snapshot's. Either source counts as knowing the levels — an empty map is not a reading
    // (it is what a character looks like before guild traffic arrives), and without a
    // reading the block is omitted rather than zeroed.
    // On the game page the live map replaces login's whole, an empty one included: it starts as login's and only
    // a message empties it, when the character left the guild.
    const liveBuffMap = isLiveCharacter(characterObj) ? dataManager.characterGuildBuffMap : null;
    const ownBuffMap = liveBuffMap ?? characterObj.characterGuildBuffMap;
    const liveLevel = (buffHrid) => dataManager.getCharacterGuildBuffLevel?.(buffHrid) || 0;
    const hasOwnMap = !!ownBuffMap && typeof ownBuffMap === 'object' && Object.keys(ownBuffMap).length > 0;
    if (hasOwnMap || GUILD_COMBAT_BUFF_HRIDS.some((hrid) => liveLevel(hrid) > 0)) {
        playerObj.guildCombatBuffLevels = buildGuildCombatBuffLevels(
            (buffHrid) => liveLevel(buffHrid) || guildBuffEntryLevel(ownBuffMap?.[buffHrid]),
            extraCombatBuffHrids(ownBuffMap)
        );
    }
    const ownGuildBuffs = buildShykaiGuildBuffs(playerObj.guildCombatBuffLevels);
    if (ownGuildBuffs) playerObj.guildBuffs = ownGuildBuffs;

    // Labyrinth tokens. The party path has none: a shared profile carries no labyrinth levels.
    const labyrinth = buildShykaiLabyrinth(characterObj.characterInfo);
    if (labyrinth) playerObj.labyrinth = labyrinth;

    return playerObj;
}

/**
 * Construct party member data from profile share
 * @param {Object} profile - Profile data from profile_shared message
 * @param {Object} clientObj - Client data (optional)
 * @param {Object} battleObj - Battle data (optional, for consumables)
 * @returns {Object} Player export object
 */
export function constructPartyPlayer(profile, clientObj, battleObj) {
    const playerObj = {
        player: {
            attackLevel: 1,
            magicLevel: 1,
            meleeLevel: 1,
            rangedLevel: 1,
            defenseLevel: 1,
            staminaLevel: 1,
            intelligenceLevel: 1,
            equipment: [],
        },
        food: { '/action_types/combat': [] },
        drinks: { '/action_types/combat': [] },
        abilities: [],
        triggerMap: {},
        houseRooms: {},
    };

    // Extract skill levels from profile
    for (const skill of profile.profile?.characterSkills || []) {
        const skillName = skill.skillHrid?.split('/').pop();
        if (skillName && playerObj.player[skillName + 'Level'] !== undefined) {
            playerObj.player[skillName + 'Level'] = skill.level || 1;
        }
    }

    // Extract equipment from profile
    if (profile.profile?.wearableItemMap) {
        for (const key in profile.profile.wearableItemMap) {
            const item = profile.profile.wearableItemMap[key];
            playerObj.player.equipment.push({
                itemLocationHrid: item.itemLocationHrid,
                itemHrid: item.itemHrid,
                enhancementLevel: item.enhancementLevel || 0,
            });
        }
    }

    // Initialize food and drink slots
    for (let i = 0; i < 3; i++) {
        playerObj.food['/action_types/combat'][i] = { itemHrid: '' };
        playerObj.drinks['/action_types/combat'][i] = { itemHrid: '' };
    }

    // Get consumables from battle data if available
    // The last fight's kit unless the teammate shared their profile since: then the profile's is newer
    let battlePlayer = null;
    if (battleObj?.players && !profileNewerThanBattle(battleObj, profile)) {
        battlePlayer = battleObj.players.find((p) => sameCharacterId(p.character?.id, profile.characterID));
    }

    // The battle's kit, else the profile's own list, where an empty one means none set
    const listed = battlePlayer?.combatConsumables || profile.profile?.combatConsumables;
    // Without either, the keys of consumableCombatTriggersMap stand in for the equipped consumables
    const consumableHrids = Array.isArray(listed)
        ? listed.map((consumable) => consumable?.itemHrid).filter(Boolean)
        : Object.keys(profile.profile?.consumableCombatTriggersMap || {});

    // Intelligently separate food and drinks
    let foodIndex = 0;
    let drinkIndex = 0;
    for (const itemHrid of consumableHrids) {
        const isDrink =
            itemHrid.includes('/drinks/') ||
            itemHrid.includes('coffee') ||
            clientObj?.itemDetailMap?.[itemHrid]?.categoryHrid === '/item_categories/drink';

        if (isDrink && drinkIndex < 3) {
            playerObj.drinks['/action_types/combat'][drinkIndex++] = { itemHrid };
        } else if (!isDrink && foodIndex < 3) {
            playerObj.food['/action_types/combat'][foodIndex++] = { itemHrid };
        }
    }

    // Initialize abilities (5 slots)
    for (let i = 0; i < 5; i++) {
        playerObj.abilities[i] = { abilityHrid: '', level: 1 };
    }

    // Extract equipped abilities from profile.
    // When abilityDetailMap is available (game page), use isSpecialAbility for precise detection.
    // On Shykai (cross-domain, no clientObj), fall back to the convention that equippedAbilities[0]
    // is the special/aura ability when 4 or more abilities are present.
    // The sim casts in slot order, so rows are put in `slotNumber` order as the in-house sim adapter and the View
    // Loadout path do. Every row here is equipped, so any number is a slot (0 included); the sort is stable and a
    // row with no slot number keeps its place after the slotted ones.
    const slotOf = (row) => (Number.isFinite(row?.slotNumber) ? row.slotNumber : Number.MAX_SAFE_INTEGER);
    const equippedAbilities = [...(profile.profile?.equippedAbilities || [])].sort((a, b) => slotOf(a) - slotOf(b));
    const hasProfileDetailMap = !!clientObj?.abilityDetailMap;
    let profileNormalIndex = 1;

    for (let i = 0; i < equippedAbilities.length; i++) {
        const ability = equippedAbilities[i];
        if (!ability?.abilityHrid) continue;

        let isSpecial;
        if (hasProfileDetailMap) {
            isSpecial = clientObj.abilityDetailMap[ability.abilityHrid]?.isSpecialAbility || false;
        } else {
            isSpecial = i === 0 && equippedAbilities.length >= 4;
        }

        if (isSpecial) {
            playerObj.abilities[0] = { abilityHrid: ability.abilityHrid, level: ability.level || 1 };
        } else if (profileNormalIndex < 5) {
            playerObj.abilities[profileNormalIndex++] = {
                abilityHrid: ability.abilityHrid,
                level: ability.level || 1,
            };
        }
    }

    // Extract trigger maps (prefer battle data, fallback to profile)
    playerObj.triggerMap = {
        ...(battlePlayer?.abilityCombatTriggersMap || profile.profile?.abilityCombatTriggersMap || {}),
        ...(battlePlayer?.consumableCombatTriggersMap || profile.profile?.consumableCombatTriggersMap || {}),
    };

    // Extract house room levels from profile
    if (profile.profile?.characterHouseRoomMap) {
        for (const house of Object.values(profile.profile.characterHouseRoomMap)) {
            playerObj.houseRooms[house.houseRoomHrid] = house.level;
        }
    }

    // Slotted combat talismans the member shared; omitted when the profile carries none
    const sharedTalismans = slottedCombatTalismansForSim(profile.profile?.slottedTalismans);
    if (sharedTalismans) playerObj.player.slottedTalismans = sharedTalismans;

    // Extract completed achievements from profile
    playerObj.achievements = {};
    if (profile.profile?.characterAchievements) {
        for (const achievement of profile.profile.characterAchievements) {
            if (achievement.achievementHrid && achievement.isCompleted) {
                playerObj.achievements[achievement.achievementHrid] = true;
            }
        }
    }

    // Guild shrine levels from the shared profile. A shared capture carries
    // `guildBuffLevelMap` (bare numbers); a capture of your own profile carries
    // `characterGuildBuffMap` ({level}) instead, and guildBuffEntryLevel reads either.
    // An older capture that predates both cannot know the levels, so it gets no block at
    // all — zeros would read as "this character has no shrines".
    const profileOwnMap = profile.profile?.characterGuildBuffMap;
    const profileBuffLevels =
        profileOwnMap && Object.keys(profileOwnMap).length > 0 ? profileOwnMap : profile.profile?.guildBuffLevelMap;
    if (profileBuffLevels && typeof profileBuffLevels === 'object' && Object.keys(profileBuffLevels).length > 0) {
        playerObj.guildCombatBuffLevels = buildGuildCombatBuffLevels(
            (buffHrid) => guildBuffEntryLevel(profileBuffLevels[buffHrid]),
            extraCombatBuffHrids(profileBuffLevels)
        );
    }
    const partyGuildBuffs = buildShykaiGuildBuffs(playerObj.guildCombatBuffLevels);
    if (partyGuildBuffs) playerObj.guildBuffs = partyGuildBuffs;

    return playerObj;
}

/**
 * The warning, if any, a cached party profile should carry into an export.
 *
 * A gearless member is exported anyway, at their real levels, rather than dropped: party size
 * decides how monsters spread their attacks, how the level-gap debuff and the loot split fall,
 * and which zones a party can enter, so a missing body changes the whole fight while a naked one
 * changes only their own share of it — and the warning tells the reader to fix that share.
 *
 * @param {string} name - Member's display name
 * @param {Object|null} profile - Their `profile_list` entry, or null when none is cached
 * @param {Array<{name: string, level: string, text: string}>} warnings - Collector to append to
 */
function noteProfileWarning(name, profile, warnings) {
    const warning = sharedProfileWarning(name, sharedProfileStatus(profile));
    if (warning) warnings.push({ name, ...warning });
}

/**
 * Whether the character an export started from is still the one this tab plays.
 *
 * Only meaningful on the game page: the export reads the character before awaiting the cached
 * profiles, and a switch landing inside that await would hand the sim the departing character's
 * party. On an external simulator page there is no live character, so nothing can move.
 * @param {string|number|null|undefined} characterId - Id read before the await
 * @param {boolean} startedLive - Whether this page had a live character when the export began
 * @returns {boolean}
 */
function stillSameCharacter(characterId, startedLive) {
    const live = dataManager.characterData;
    // A switch empties the character data until the next character's arrives; an export that began on the
    // game page must not read that gap as the no-character state of a simulator page
    if (!live) return !startedLive;
    return sameCharacterId(live.character?.id, characterId);
}

/**
 * Construct full export object (solo or party)
 * @param {string|null} externalProfileId - Optional profile ID (for viewing other players' profiles)
 * @param {boolean} singlePlayerFormat - If true, returns player object instead of multi-player format
 * @returns {Object} Export object with player data, IDs, positions, and zone info, plus
 *   `profileWarnings` ({name, level, text} per party member whose cached profile is missing,
 *   gearless or old); null when the character changed while cached profiles were read
 */
export async function constructExportObject(externalProfileId = null, singlePlayerFormat = false) {
    const characterObj = getCharacterData();
    if (!characterObj) {
        return null;
    }
    const ownerId = characterObj.character?.id;
    const startedLive = !!dataManager.characterData;

    const clientObj = getClientData();
    const battleObj = getBattleData();
    const profileList = await getProfileList();
    if (!stillSameCharacter(ownerId, startedLive)) return null;
    const profileWarnings = [];

    // Blank player template (as string, like MCS)
    const BLANK =
        '{"player":{"attackLevel":1,"magicLevel":1,"meleeLevel":1,"rangedLevel":1,"defenseLevel":1,"staminaLevel":1,"intelligenceLevel":1,"equipment":[]},"food":{"/action_types/combat":[{"itemHrid":""},{"itemHrid":""},{"itemHrid":""}]},"drinks":{"/action_types/combat":[{"itemHrid":""},{"itemHrid":""},{"itemHrid":""}]},"abilities":[{"abilityHrid":"","level":1},{"abilityHrid":"","level":1},{"abilityHrid":"","level":1},{"abilityHrid":"","level":1},{"abilityHrid":"","level":1}],"triggerMap":{},"zone":"/actions/combat/fly","houseRooms":{"/house_rooms/dairy_barn":0,"/house_rooms/garden":0,"/house_rooms/log_shed":0,"/house_rooms/forge":0,"/house_rooms/workshop":0,"/house_rooms/sewing_parlor":0,"/house_rooms/kitchen":0,"/house_rooms/brewery":0,"/house_rooms/laboratory":0,"/house_rooms/observatory":0,"/house_rooms/dining_room":0,"/house_rooms/library":0,"/house_rooms/dojo":0,"/house_rooms/gym":0,"/house_rooms/armory":0,"/house_rooms/archery_range":0,"/house_rooms/mystical_study":0},"achievements":{}}';

    // Check if exporting another player's profile
    if (externalProfileId && !sameCharacterId(externalProfileId, characterObj.character.id)) {
        const profile = profileList.find((p) => sameCharacterId(p.characterID, externalProfileId));

        if (!profile) {
            console.error('[Combat Sim Export] Profile not found for:', externalProfileId);
            return null; // Profile not in cache
        }

        // Construct the player object
        const playerObj = constructPartyPlayer(profile, clientObj, battleObj);
        noteProfileWarning(profile.characterName, profile, profileWarnings);

        // If single-player format requested, return player object directly
        if (singlePlayerFormat) {
            // Add required fields for solo format
            playerObj.name = profile.characterName;
            playerObj.zone = '/actions/combat/fly';

            return {
                exportObj: playerObj,
                playerIDs: [profile.characterName, 'Player 2', 'Player 3', 'Player 4', 'Player 5'],
                importedPlayerPositions: [true, false, false, false, false],
                zone: '/actions/combat/fly',
                isZoneDungeon: false,
                difficultyTier: 0,
                isParty: false,
                profileWarnings,
            };
        }

        // Multi-player format (for auto-import storage)
        const exportObj = {};
        exportObj[1] = JSON.stringify(playerObj);

        // Fill other slots with blanks
        for (let i = 2; i <= 5; i++) {
            exportObj[i] = BLANK;
        }

        return {
            exportObj,
            playerIDs: [profile.characterName, 'Player 2', 'Player 3', 'Player 4', 'Player 5'],
            importedPlayerPositions: [true, false, false, false, false],
            zone: '/actions/combat/fly',
            isZoneDungeon: false,
            difficultyTier: 0,
            isParty: false,
            profileWarnings,
        };
    }

    // Export YOUR data (solo or party) - existing logic below
    const exportObj = {};
    for (let i = 1; i <= 5; i++) {
        exportObj[i] = BLANK;
    }

    const playerIDs = ['Player 1', 'Player 2', 'Player 3', 'Player 4', 'Player 5'];
    const importedPlayerPositions = [false, false, false, false, false];
    let zone = '/actions/combat/fly';
    let isZoneDungeon = false;
    let difficultyTier = 0;
    let isParty = false;
    let yourSlotIndex = 1; // Track which slot contains YOUR data (for party mode)
    // Whether the roster actually seated you; yourSlotIndex stays 1 when it did not
    let selfSeated = false;

    // Check if in party
    const partyMembers = getExportPartyMembers(characterObj);

    if (!partyMembers) {
        exportObj[1] = JSON.stringify(constructSelfPlayer(characterObj, clientObj));
        playerIDs[0] = characterObj.character?.name || 'Player 1';
        importedPlayerPositions[0] = true;
        selfSeated = true;

        // Get current combat zone and tier
        // The zone being fought, by execution order: the first combat entry in
        // array order can be one queued behind it. A finished entry still names
        // a zone for an export taken the instant combat ends, as before.
        // On the game page the live queue leads — `characterActions` on the
        // character object is the login snapshot, which queue messages never
        // update. The snapshot is still the answer on the sim page (no live
        // queue there) and whenever the live queue has no combat action.
        const liveActions = isLiveCharacter(characterObj) ? dataManager.getCurrentActions?.() : null;
        const action =
            runningCombatAction(liveActions, { includeFinished: true }) ||
            runningCombatAction(characterObj.characterActions, { includeFinished: true });
        if (action) {
            zone = action.actionHrid;
            difficultyTier = action.difficultyTier || 0;
            isZoneDungeon = clientObj?.actionDetailMap?.[action.actionHrid]?.combatZoneInfo?.isDungeon || false;
        }
    } else {
        let slotIndex = 1;
        for (const member of partyMembers) {
            if (member.characterID) {
                if (sameCharacterId(member.characterID, characterObj.character.id)) {
                    // This is you
                    yourSlotIndex = slotIndex; // Remember your slot
                    selfSeated = true;
                    exportObj[slotIndex] = JSON.stringify(constructSelfPlayer(characterObj, clientObj));
                    playerIDs[slotIndex - 1] = characterObj.character.name;
                    importedPlayerPositions[slotIndex - 1] = true;
                } else {
                    // Party member - try to get from profile list
                    const profile = profileList.find((p) => sameCharacterId(p.characterID, member.characterID));
                    noteProfileWarning(
                        profile?.characterName || member.characterName || 'Unknown',
                        profile || null,
                        profileWarnings
                    );
                    if (profile) {
                        exportObj[slotIndex] = JSON.stringify(constructPartyPlayer(profile, clientObj, battleObj));
                        playerIDs[slotIndex - 1] = profile.characterName;
                        importedPlayerPositions[slotIndex - 1] = true;
                    } else {
                        console.warn(
                            '[Combat Sim Export] No profile found for party member',
                            member.characterID,
                            '- profiles have:',
                            profileList.map((p) => p.characterID)
                        );
                        playerIDs[slotIndex - 1] = 'Open profile in game';
                    }
                }
                slotIndex++;
            }
        }

        // Only enable party (5-slot) mode in the sim when the party is full (5 players).
        // Smaller parties fit within the sim's default 3-slot mode without needing dungeon toggle.
        isParty = slotIndex - 1 === 5;

        // Get party zone and tier. The login-time `party` is as stale as the slot map: for the live
        // character the running combat action wins, and `party` is only the fallback (and all a bridged
        // export has)
        const running = isLiveCharacter(characterObj)
            ? runningCombatAction(dataManager.getCurrentActions?.(), { includeFinished: true })
            : null;
        const loginParty = characterObj.partyInfo?.party;
        zone = running?.actionHrid || loginParty?.actionHrid || '/actions/combat/fly';
        difficultyTier = running ? running.difficultyTier || 0 : loginParty?.difficultyTier || 0;
        isZoneDungeon = clientObj?.actionDetailMap?.[zone]?.combatZoneInfo?.isDungeon || false;
    }

    // If single-player format requested, return just the player object
    if (singlePlayerFormat && exportObj[yourSlotIndex]) {
        // Your own slot when the roster seated you. When it did not, slot 1 is a teammate (or blank), so you are
        // built directly, the rule the group format keeps by reporting no slot as yours.
        const playerObj = selfSeated
            ? JSON.parse(exportObj[yourSlotIndex])
            : constructSelfPlayer(characterObj, clientObj);

        // Add required fields for solo format
        playerObj.name = selfSeated ? playerIDs[yourSlotIndex - 1] : characterObj.character?.name || 'Player 1';
        playerObj.zone = zone;

        return {
            exportObj: playerObj, // Single player object instead of multi-player format
            playerIDs,
            importedPlayerPositions,
            zone,
            isZoneDungeon,
            difficultyTier,
            isParty: false, // Single player export is never party format
            profileWarnings: [],
        };
    }

    return {
        exportObj,
        playerIDs,
        importedPlayerPositions,
        zone,
        isZoneDungeon,
        difficultyTier,
        isParty,
        profileWarnings,
        // Null when the roster did not seat you, so a caller cannot mistake slot 1 for yours
        yourSlotIndex: selfSeated ? yourSlotIndex : null,
    };
}
