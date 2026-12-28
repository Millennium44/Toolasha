/**
 * Account state
 *
 * One character's account as plain JSON: coins, skills, everything owned, the gear each action type puts on, house
 * rooms, and the buffs running when it was read. A plan is a chain of these states, each made from the one before by
 * {@link applyPurchase} or {@link withLevel}. Nothing here writes to `dataManager`, so a made-up state cannot reach a
 * live panel: a calculator gets its gear, level and rooms as arguments.
 *
 * A state read here is frozen all the way down, and a derived state shares the parts it did not change with the one it
 * came from, so writing into one throws. For a changed coin count, `{ ...state, coins }`. A state built by hand works
 * too, frozen or not: it is neither written to nor frozen.
 *
 * What a plan may change: `coins`, `skills`, `items`, `kits`, `houseRooms`. `ambient` was read once and stays: the
 * calculators read those buffs from the live character, on every call. {@link ambientKey} tells a long run that they
 * moved under it. Keys this module does not know are carried along untouched.
 *
 * `combat` holds what a fighter needs and the rest of the state does not have. It comes from the default combat loadout,
 * or from what is worn and slotted when there is none or a fight is running. Gear, levels, rooms and buffs are not
 * repeated in it: the fighter takes those from the combat kit, `skills`, `houseRooms` and `ambient`, so a purchase or a
 * level reaches it. `playerDtoFromState` (features/combat-sim/state-player-dto.js) turns a state into the sim's player.
 * No plan step writes `combat`.
 *
 * @typedef {{itemHrid: string, enhancementLevel: number}} Piece
 *
 * @typedef {Object} AccountState
 * @property {1} v
 * @property {number} takenAt - Epoch ms
 * @property {'live'|'fixture'|'snapshot'} source
 * @property {number} characterId
 * @property {string|null} gameMode - 'standard', 'ironcow' or 'legacy_ironcow'
 * @property {number} coins
 * @property {Object<string, {level: number, experience: number}>} skills - Every skill, `/skills/total_level` too
 * @property {Array<{itemHrid: string, enhancementLevel: number, count: number, sellable?: false}>} items - Everything
 *   owned, worn and held together, without the coins. `sellable: false` marks a piece the game will not sell
 *   (untradable, or locked by the player); the key is absent on every other row
 * @property {Object<string, {equipment: Object<string, Piece>, drinks: Array<string|null>, from: string,
 *   missing?: Array<{slot: string, itemHrid: string, enhancementLevel: number}>, missingDrinks?: string[]}>} kits - By
 *   action type. Each piece refers to a row of `items`. `missing`: pieces the loadout names that are not owned; what is
 *   worn in that slot stands in for them. `missingDrinks`: teas named but out of stock, so not in `drinks`. A slot left
 *   blank keeps the worn piece, so one skill's tool sits in every kit: it counts as worn in that skill's kit alone
 * @property {Array<{itemHrid: string, enhancementLevel: number|null, from: string}>} loadoutPieces - What the saved
 *   loadouts no kit came from put on, owned or not: a plan does not sell or use these up. Level null: the best copy
 *   owned, which is what the game puts on
 * @property {Object<string, number>} houseRooms - Every room, 0 included
 * @property {Object} ambient
 * @property {Array<{what: string, endsAt: number|null, actionTypes: string[]|null, buffs: Array<Object>}>}
 *   ambient.expiring - Counted buffs that will end. `endsAt` null: the end was not stated, NOT "never".
 *   `actionTypes` null: all of them. `buffs`: what it adds, `{typeHrid, flatBoost, ratioBoost?}`
 * @property {{hoursPerDay: number, shares: Object<string, number>}} schedule - No shares until a plan sets them
 * @property {{value: number, low: number, high: number, from: string}} otherIncomePerDay
 * @property {Combat} [combat] - Absent on a state built by hand
 *
 * @typedef {{hrid: string, triggers: Array<Object>|null}} Slotted - `triggers` null: none set, the game's default
 *
 * @typedef {Object} Combat
 * @property {string} from - 'loadout:12' or 'worn'
 * @property {Array<(Slotted & {level: number})|null>} abilities - Five slots: the special first, then the rest in order
 * @property {Array<Slotted|null>} food - Three slots, by position
 * @property {Array<Slotted|null>} drinks - Three slots, by position, in stock or not
 * @property {Array<Object>} talismans - The slotted talisman records, as sent
 * @property {Object<string, number>} tokenUpgrades - Labyrinth token upgrades
 * @property {Object<string, number>} shrineLevels - Every guild shrine buff bought, 0 included
 * @property {boolean} mooPass
 * @property {string[]} taskMonsterHrids - What the combat tasks at `takenAt` name
 * @property {Object<string, number>} taskMonsterRemaining - Kills each still asked for
 *
 * @typedef {Object} Purchase
 * @property {string} id
 * @property {'gear'|'room'} kind
 * @property {string} [itemHrid]
 * @property {number} [enhancementLevel]
 * @property {string} [slot] - `/item_locations/…`
 * @property {string[]} [wearers] - Action types whose kit puts it on
 * @property {string} [roomHrid]
 * @property {number} [toLevel]
 * @property {Array<{skillHrid: string, level: number}>} [requires]
 * @property {{coins: number, known: boolean, lines: Array<{itemHrid: string, enhancementLevel?: number, count: number,
 *   unitPrice: number, side?: string}>}} cost - The whole bill, as if nothing were held: `coins` is what the lines add up
 *   to. What is held of a line is taken from `items` here and only the rest is paid, and the resale of the old piece is
 *   credited here, so neither may be taken off already. A line without a level is +0, or the bought piece itself
 * @property {Array<{itemHrid: string, enhancementLevel: number, sellPrice: number|null}>} [replaces] - What one unit
 *   of each piece this could push out sells for, BEFORE tax. List every piece the slot may hold by then, other
 *   candidates included. A piece pushed out with no price here stays owned, and pays nothing
 */

import dataManager from '../core/data-manager.js';
import { localTimeOf } from '../core/server-clock.js';
import bundledLoadoutSnapshot from '../features/combat/loadout-snapshot.js';
import { loadoutSnapshot } from './bundle-bridge.js';
import { describeActionContextSource, resolveActionContext } from './action-context.js';
import { runningAction } from './combat-actions.js';
import {
    highestOwnedEnhancements,
    overlayLoadoutOnWorn,
    parseWearable,
    resolveEnhancementLevel,
} from './loadout-equipment.js';
import { floorPriceAfterTax } from './profit-constants.js';
import { getItemDetailResolved, resolveBeltHrid } from './talisman-belt-aliases.js';
import {
    attachTalismanBonuses,
    BELT_LOCATION,
    computeLoadoutTalismanBonuses,
    isEmptyTalismanBonuses,
    resolveLoadoutTalismans,
    talismanBonusesOf,
    talismanIdsAfterLoadout,
} from './talisman-bonuses.js';

const COIN = '/items/coin';
const INVENTORY = '/item_locations/inventory';
const COMBAT = '/action_types/combat';
const TOTAL_LEVEL = '/skills/total_level';
const COMBAT_SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const DRINK_SLOTS = 3;
const FOOD_SLOTS = 3;
/** The special's slot and four more */
const ABILITY_SLOTS = 5;
const HOUR_MS = 3_600_000;
/** Coins earned hour by hour carry floating-point dust; a shortfall this small is not one */
const COIN_DUST = 1e-6;

const pieceKey = (piece) => `${piece.itemHrid}|${piece.enhancementLevel || 0}`;
const isIronCow = (state) => String(state.gameMode || '').includes('ironcow');

/**
 * Freeze a value and everything under it. Stops at what is already frozen, which is a part shared with another state.
 * @param {*} value
 * @returns {*} The same value
 */
function deepFreeze(value) {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
    return value;
}

// --- Reading a character -------------------------------------------------------------------------------------------

/**
 * Everything owned, one row a piece and level, coins apart.
 * @param {Array<Object>} rows - Wire item rows; a worn piece is a row whose location is a slot
 * @param {Map<string, Object>} worn
 * @param {Array<Object>|undefined} marks - `characterItemMarks`
 * @param {Object} itemDetailMap
 * @returns {{coins: number, items: Array<Object>}}
 */
function readItems(rows, worn, marks, itemDetailMap) {
    let coins = 0;
    const owned = new Map();
    const add = (row) => {
        // A worn row does not reliably carry a count
        const count = row?.count ?? 1;
        if (!row?.itemHrid || !(count > 0)) return;
        if (row.itemHrid === COIN) {
            coins += count;
            return;
        }
        const piece = pieceOf(row, itemDetailMap);
        const held = owned.get(pieceKey(piece));
        if (held) {
            held.count += count;
            return;
        }
        const locked = (marks || []).some(
            (mark) =>
                mark?.kind === 'lock' &&
                mark.itemHrid === row.itemHrid &&
                piece.enhancementLevel >= (mark.minEnhancementLevel ?? 0) &&
                piece.enhancementLevel <= (mark.maxEnhancementLevel ?? 0)
        );
        // The game leaves `isTradable` off what cannot be traded
        const tradable = getItemDetailResolved(itemDetailMap, piece.itemHrid)?.isTradable === true;
        owned.set(pieceKey(piece), { ...piece, count, ...(tradable && !locked ? {} : { sellable: false }) });
    };
    rows.forEach(add);
    for (const item of worn.values()) {
        if (item?.itemHrid && !owned.has(pieceKey(pieceOf(item, itemDetailMap)))) add({ ...item, count: 1 });
    }
    return { coins, items: [...owned.values()] };
}

/** A piece's own two fields, off whatever row carries them, under the name the game data knows a renamed belt by */
function pieceOf(item, itemDetailMap) {
    return {
        itemHrid: resolveBeltHrid(item.itemHrid, itemDetailMap),
        enhancementLevel: item.enhancementLevel || 0,
    };
}

/**
 * The kit of one action type, holding only owned pieces.
 * @param {{equipment: Map<string, Object>, drinks: Array<Object>, named: Array<Object|null>, from: string}} context -
 *   `named`: the drinks before those out of stock were left out
 * @param {Map<string, Object>} worn - The gear worn now, with its talisman bonuses
 * @param {Set<string>} owned - `pieceKey`s
 * @param {Object} itemDetailMap
 * @returns {{kit: Object, talismans: Object}}
 */
function readKit({ equipment, drinks, named, from }, worn, owned, itemDetailMap) {
    const missing = [];
    const pieces = [];
    for (const [slot, item] of equipment) {
        if (!item?.itemHrid) continue;
        const piece = pieceOf(item, itemDetailMap);
        if (owned.has(pieceKey(piece))) pieces.push({ ...piece, itemLocationHrid: slot });
        else missing.push({ slot, ...piece });
    }
    const gear = missing.length
        ? overlayLoadoutOnWorn(worn, pieces, itemDetailMap)
        : new Map(pieces.map((piece) => [piece.itemLocationHrid, piece]));
    // The bonuses are scaled by the belt they were worked out with, so a belt that is not owned takes them with it
    const bonuses = talismanBonusesOf(missing.some(({ slot }) => slot === BELT_LOCATION) ? worn : equipment);
    const active = drinks.map((drink) => drink.itemHrid);
    const missingDrinks = named.map((drink) => drink?.itemHrid).filter((hrid) => hrid && !active.includes(hrid));
    while (active.length < DRINK_SLOTS) active.push(null);
    return {
        kit: {
            equipment: Object.fromEntries([...gear].map(([slot, item]) => [slot, pieceOf(item, itemDetailMap)])),
            drinks: active,
            from,
            ...(missing.length ? { missing } : {}),
            ...(missingDrinks.length ? { missingDrinks } : {}),
        },
        talismans: isEmptyTalismanBonuses(bonuses)
            ? {}
            : { noncombat: { ...bonuses.noncombat }, buffs: { ...bonuses.buffs }, combat: { ...bonuses.combat } },
    };
}

/** The one action type a tool slot does anything for; null for a slot that serves them all */
const toolType = (slot) =>
    slot.endsWith('_tool') ? slot.replace('/item_locations/', '/action_types/').slice(0, -'_tool'.length) : null;

/** Whether a piece in this slot does anything in this action type's kit */
const countsIn = (actionType, slot) => (toolType(slot) ?? actionType) === actionType;

/**
 * What the saved loadouts put on, less what a kit already stands for: replacing a piece in a kit replaces it in the
 * loadout the kit came from.
 * @param {Object<string, Object>|null|undefined} loadouts - A wire `characterLoadoutMap`
 * @param {number} characterId
 * @param {Object} kits
 * @param {Object} itemDetailMap
 * @returns {Array<Object>}
 */
function readLoadoutPieces(loadouts, characterId, kits, itemDetailMap) {
    const out = [];
    for (const [id, loadout] of Object.entries(loadouts || {})) {
        if (!loadout || !ownedBy(loadout, characterId)) continue;
        const from = `loadout:${id}`;
        for (const [slot, hash] of Object.entries(loadout.wearableMap || {})) {
            const named = parseWearable(slot, hash);
            if (!named || Object.entries(kits).some(([type, kit]) => kit.from === from && countsIn(type, slot)))
                continue;
            const { itemHrid, enhancementLevel } = pieceOf(named, itemDetailMap);
            out.push({ itemHrid, enhancementLevel: loadout.useExactEnhancement ? enhancementLevel : null, from });
        }
    }
    return out;
}

/** The combat loadout the game's Start picker takes, as `[id, loadout]`; an All Skills one never fights */
const defaultCombatLoadout = (loadouts, characterId) =>
    Object.entries(loadouts || {}).findLast(
        ([, loadout]) =>
            loadout?.name && loadout.isDefault && loadout.actionTypeHrid === COMBAT && ownedBy(loadout, characterId)
    );

/** Whether a wire loadout is this character's; one that does not say is */
const ownedBy = (loadout, characterId) => !loadout.characterID || String(loadout.characterID) === String(characterId);

/** A buff's kind and size */
const buffSize = ({ typeHrid, flatBoost, ratioBoost }) => ({
    typeHrid,
    flatBoost: flatBoost || 0,
    ...(ratioBoost ? { ratioBoost } : {}),
});

/** An action type's buff rows, copied, for each type that has any */
function copyBuffMap(map, copy = (buff) => structuredClone(buff)) {
    const out = {};
    for (const [actionType, buffs] of Object.entries(map || {})) {
        if (Array.isArray(buffs) && buffs.length) out[actionType] = buffs.filter(Boolean).map(copy);
    }
    return out;
}

const usableIn = (detail) =>
    Object.keys(detail?.usableInActionTypeMap || {}).filter((t) => detail.usableInActionTypeMap[t]);

/**
 * The scrolls running, one row a scroll. The per-action-type map says what is counted but not when it ends; the
 * character's own buff list says when.
 * @param {Object} input
 * @param {Object} clientData
 * @returns {Map<string, Object>} Buff type to its expiring row
 */
function readScrolls({ personalBuffs, characterBuffs, characterId, toLocal }, clientData) {
    const scrolls = new Map();
    for (const [actionType, buffs] of Object.entries(personalBuffs || {})) {
        for (const buff of Array.isArray(buffs) ? buffs : []) {
            if (!buff?.typeHrid) continue;
            const row = scrolls.get(buff.typeHrid);
            if (row) row.actionTypes.push(actionType);
            else
                scrolls.set(buff.typeHrid, {
                    what: '',
                    endsAt: null,
                    actionTypes: [actionType],
                    buffs: [buffSize(buff)],
                });
        }
    }
    for (const [typeHrid, row] of scrolls) {
        const detail = Object.values(clientData.personalBuffTypeDetailMap || {}).find(
            (d) => d?.buff?.typeHrid === typeHrid
        );
        const ends = (characterBuffs || [])
            .filter((buff) => buff && (buff.hrid === detail?.hrid || buff.hrid === typeHrid))
            // After a character switch the list can still be the last character's
            .filter((buff) => buff.characterID == null || String(buff.characterID) === String(characterId))
            .map((buff) => toLocal(Date.parse(buff.expiresAt)))
            .filter(Number.isFinite);
        if (ends.length) row.endsAt = Math.max(...ends);
        const scroll = Object.values(clientData.itemDetailMap).find(
            (item) => detail && item.scrollDetail?.personalBuffTypeHrid === detail.hrid
        );
        row.what = scroll?.name || detail?.name || typeHrid.split('/').pop();
    }
    return scrolls;
}

/**
 * @param {Object} input - See {@link buildState}
 * @param {Object} clientData
 * @returns {Object} `ambient` without its talisman bonuses
 */
function readAmbient(input, clientData) {
    const { takenAt, toLocal } = input;
    const scrolls = readScrolls(input, clientData);
    const expiring = [...scrolls.values()];
    const communityBuffs = (input.communityBuffs || []).filter((buff) => buff?.hrid && buff.level > 0);
    for (const buff of communityBuffs) {
        if (buff.isDone) continue;
        const detail = clientData.communityBuffTypeDetailMap?.[buff.hrid];
        const endsAt = toLocal(Date.parse(buff.expireTime));
        const { flatBoost = 0, flatBoostLevelBonus = 0 } = detail?.buff || {};
        expiring.push({
            what: detail?.name || buff.hrid.split('/').pop(),
            endsAt: Number.isFinite(endsAt) ? endsAt : null,
            actionTypes: detail ? usableIn(detail) : null,
            buffs: detail?.buff
                ? [{ typeHrid: detail.buff.typeHrid, flatBoost: flatBoost + (buff.level - 1) * flatBoostLevelBonus }]
                : [],
        });
    }
    const passEnd = input.mooPassExpireTime;
    const mooPassEndsAt = toLocal(typeof passEnd === 'number' ? passEnd : Date.parse(passEnd));
    const hasPass = mooPassEndsAt > takenAt;
    if (hasPass) {
        const buffs = (input.mooPassBuffs || []).filter((buff) => buff?.typeHrid).map(buffSize);
        expiring.push({ what: 'MooPass', endsAt: mooPassEndsAt, actionTypes: null, buffs });
    }
    return {
        communityBuffs: communityBuffs.map(({ hrid, level }) => ({ hrid, level })),
        personalBuffs: copyBuffMap(input.personalBuffs, (buff) => ({
            ...buffSize(buff),
            endsAt: scrolls.get(buff.typeHrid)?.endsAt ?? null,
        })),
        achievementBuffs: copyBuffMap(input.achievementBuffs),
        guildBuffs: copyBuffMap(input.guildBuffs),
        mooPassEndsAt: hasPass ? mooPassEndsAt : null,
        expiring,
    };
}

/**
 * The `combat` block. The rules are the Combat Sim's own (`buildPlayerDTO`, `applyLoadoutSnapshotToDTO`): a loadout's
 * abilities, food, drinks and triggers replace the slotted ones whole, blanks included.
 * @param {Object} input - See {@link buildState}; `fight` is `[id, wire loadout]`, or nothing for what is slotted
 * @param {Object} clientData
 * @returns {Object} Holds nothing of `input` by reference
 */
function readCombat(input, clientData) {
    const [id, loadout] = input.fight ?? [];
    const triggers = loadout
        ? { ...loadout.abilityCombatTriggersMap, ...loadout.consumableCombatTriggersMap }
        : { ...input.abilityTriggers, ...input.consumableTriggers };
    const triggersOf = (hrid) =>
        Array.isArray(triggers[hrid])
            ? triggers[hrid].map(({ dependencyHrid, conditionHrid, comparatorHrid, value }) => ({
                  dependencyHrid,
                  conditionHrid,
                  comparatorHrid,
                  value: value || 0,
              }))
            : null;
    const slots = (count, hridAt) =>
        Array.from({ length: count }, (_, index) => {
            const hrid = hridAt(index);
            return hrid ? { hrid, triggers: triggersOf(hrid) } : null;
        });

    // A loadout names its abilities; their levels are the ones learned now
    const learned = new Map((input.learned || []).map((row) => [row?.abilityHrid, row?.level]));
    const equipped = loadout
        ? Object.values(loadout.abilityMap || {}).map((abilityHrid) => ({
              abilityHrid,
              level: learned.get(abilityHrid),
          }))
        : input.equipped || [];
    const abilities = Array(ABILITY_SLOTS).fill(null);
    let next = 1;
    for (const ability of equipped) {
        const hrid = ability?.abilityHrid;
        if (!hrid) continue;
        const entry = { hrid, level: ability.level || 1, triggers: triggersOf(hrid) };
        if (clientData.abilityDetailMap?.[hrid]?.isSpecialAbility) abilities[0] = entry;
        else if (next < ABILITY_SLOTS) abilities[next++] = entry;
    }

    const owned = input.talismans || [];
    const slotted = owned
        .filter((row) => Number.isInteger(row?.slotIndex) && row.slotIndex >= 1)
        .sort((a, b) => a.slotIndex - b.slotIndex);
    const talismans = loadout
        ? resolveLoadoutTalismans(talismanIdsAfterLoadout(loadout.talismanIdMap, slotted), owned)
        : slotted;

    const info = input.characterInfo || {};
    const token = (field) => Math.max(0, Math.floor(Number(info[field]) || 0));

    return {
        from: loadout ? `loadout:${id}` : 'worn',
        abilities,
        food: slots(FOOD_SLOTS, (i) => (loadout ? loadout.foodItemHrids?.[i] : input.foodSlots?.[i]?.itemHrid)),
        drinks: slots(DRINK_SLOTS, (i) => (loadout ? loadout.drinkItemHrids?.[i] : input.drinkSlots?.[i]?.itemHrid)),
        talismans: structuredClone(talismans),
        tokenUpgrades: {
            speed: token('labyrinthSkillActionSpeedLevel'),
            efficiency: token('labyrinthSkillingEfficiencyLevel'),
            success: token('labyrinthSkillingSuccessLevel'),
            doubleProgress: token('labyrinthSkillingDoubleProgressLevel'),
            experience: token('labyrinthExperienceLevel'),
        },
        shrineLevels: Object.fromEntries(
            Object.keys(clientData.guildBuffDetailMap || {}).map((hrid) => [hrid, input.shrineLevel(hrid) || 0])
        ),
        mooPass: Array.isArray(input.mooPassBuffs) && input.mooPassBuffs.length > 0,
        taskMonsterHrids: [...(input.taskMonsterHrids || [])],
        taskMonsterRemaining: { ...input.taskMonsterRemaining },
    };
}

/**
 * The state, from what either reader found. Copies every value out of `input`.
 * @param {Object} input
 * @param {Object} clientData - `initClientData`
 * @returns {AccountState}
 */
function buildState(input, clientData) {
    const { itemDetailMap } = clientData;
    const { coins, items } = readItems(input.items, input.worn, input.marks, itemDetailMap);
    const owned = new Set(items.map(pieceKey));

    const kits = {};
    const talismanBonuses = {};
    for (const actionType of Object.keys(clientData.actionTypeDetailMap || {})) {
        // The rest (labyrinth, special) are no skill of their own and have no kit
        const isSkill = Boolean(clientData.skillDetailMap?.[skillOf(actionType)]);
        if (!isSkill && actionType !== COMBAT) continue;
        const { kit, talismans } = readKit(input.contextOf(actionType), input.worn, owned, itemDetailMap);
        kits[actionType] = kit;
        talismanBonuses[actionType] = talismans;
    }

    const houseRooms = Object.fromEntries(Object.keys(clientData.houseRoomDetailMap || {}).map((hrid) => [hrid, 0]));
    for (const room of input.houseRooms) if (room?.houseRoomHrid) houseRooms[room.houseRoomHrid] = room.level || 0;

    return deepFreeze({
        v: 1,
        takenAt: input.takenAt,
        source: input.source,
        characterId: input.characterId,
        gameMode: input.gameMode ?? null,
        coins,
        skills: Object.fromEntries(
            input.skills
                .filter((row) => row?.skillHrid)
                .map((row) => [row.skillHrid, { level: row.level ?? 1, experience: row.experience || 0 }])
        ),
        items,
        kits,
        loadoutPieces: readLoadoutPieces(input.loadouts, input.characterId, kits, itemDetailMap),
        houseRooms,
        ambient: { ...readAmbient(input, clientData), talismanBonuses },
        schedule: { hoursPerDay: 24, shares: {} },
        otherIncomePerDay: { value: 0, low: 0, high: 0, from: 'none' },
        combat: readCombat(input, clientData),
    });
}

const skillOf = (actionType) => actionType.replace('/action_types/', '/skills/');

/**
 * The character being played, now. One synchronous read, so it cannot mix two characters.
 *
 * Saved loadouts load after login, and until then every skill reads as wearing what is on now: a caller that can run
 * that early waits for the loadout store's `whenReady()` first.
 *
 * @returns {AccountState|null} Null while no character (or no game data) is loaded, or during a character switch
 */
export function captureAccountState() {
    const clientData = dataManager.getInitClientData();
    const data = dataManager.characterData;
    const characterId = dataManager.getCurrentCharacterId();
    const skills = dataManager.getSkills();
    const items = dataManager.getInventory();
    if (dataManager.getIsCharacterSwitching() || characterId == null) return null;
    if (!clientData?.itemDetailMap || !data || !skills || !items) return null;
    // The records and the id change at different moments of a login
    if (data.character?.id != null && String(data.character.id) !== String(characterId)) return null;

    const store = loadoutSnapshot() || bundledLoadoutSnapshot;
    // A running fight is on what is worn and slotted now; with loadouts turned off the store has none
    const fights =
        !describeActionContextSource(COMBAT).key.startsWith('running:') && store.getSnapshotInfoForSkill?.(COMBAT);
    return buildState(
        {
            takenAt: Date.now(),
            source: 'live',
            characterId,
            gameMode: dataManager.getCurrentCharacterGameMode(),
            skills,
            items,
            worn: dataManager.getEquipment(),
            marks: data.characterItemMarks,
            houseRooms: [...dataManager.getHouseRooms().values()],
            // The message's own, not the store's, which is empty while the loadout setting is off
            loadouts: data.characterLoadoutMap,
            contextOf: (actionType) => {
                const { key } = describeActionContextSource(actionType);
                const id = key.startsWith('skill:') ? store.findSnapshotForSkill(actionType)?.id : null;
                const saved = key.startsWith('running:') ? null : store.getSnapshotDrinksForSkill(actionType);
                return {
                    ...resolveActionContext(actionType),
                    named: saved ?? dataManager.getActionDrinkSlots(actionType) ?? [],
                    from: id == null ? 'worn' : `loadout:${id}`,
                };
            },
            communityBuffs: data.communityBuffs,
            personalBuffs: dataManager.personalActionTypeBuffsMap,
            characterBuffs: data.characterBuffs,
            achievementBuffs: data.achievementActionTypeBuffsMap,
            guildBuffs: data.guildActionTypeBuffsMap,
            mooPassExpireTime: data.characterInfo?.mooPassExpireTime,
            mooPassBuffs: data.mooPassBuffs,
            // The server's clock onto this device's, which `takenAt` is on
            toLocal: localTimeOf,
            fight: fights ? defaultCombatLoadout(data.characterLoadoutMap, characterId) : undefined,
            foodSlots: data.actionTypeFoodSlotsMap?.[COMBAT],
            drinkSlots: data.actionTypeDrinkSlotsMap?.[COMBAT],
            equipped: dataManager.getEquippedAbilities(),
            learned: data.characterAbilities,
            abilityTriggers: data.abilityCombatTriggersMap,
            consumableTriggers: data.consumableCombatTriggersMap,
            talismans: dataManager.getCharacterTalismans(),
            characterInfo: data.characterInfo,
            shrineLevel: (hrid) => dataManager.getCharacterGuildBuffLevel(hrid),
            taskMonsterHrids: dataManager.getActiveTaskMonsterHrids(),
            taskMonsterRemaining: dataManager.getActiveTaskMonsterRemaining(),
        },
        clientData
    );
}

/**
 * The same state from a login message, reading nothing of the character being played. Kits follow the game's Start
 * picker as {@link resolveActionContext} does, with saved loadouts always counted (no setting is read).
 *
 * @param {Object} initCharacterData - An `init_character_data` payload
 * @param {Object<string, Object>|null} [loadouts] - A wire `characterLoadoutMap`; the payload's own when left out
 * @param {Object} [options]
 * @param {Object} [options.clientData] - Game data; the loaded one when left out
 * @param {number} [options.takenAt] - Epoch ms; the payload's own time when left out
 * @param {'snapshot'|'fixture'} [options.source]
 * @returns {AccountState|null} Null when the payload names no character or carries no skills or items, or there is no
 *   game data
 */
export function stateFromWire(
    initCharacterData,
    loadouts = initCharacterData?.characterLoadoutMap,
    { clientData = dataManager.getInitClientData(), takenAt, source = 'snapshot' } = {}
) {
    const data = initCharacterData;
    const characterId = data?.character?.id;
    if (characterId == null || !Array.isArray(data.characterSkills) || !Array.isArray(data.characterItems)) return null;
    if (!clientData?.itemDetailMap) return null;

    const items = data.characterItems.filter(Boolean);
    const loginAt = Date.parse(data.currentTimestamp);
    const worn = new Map();
    for (const item of items) {
        if (item.itemLocationHrid !== INVENTORY && item.count !== 0) worn.set(item.itemLocationHrid, item);
    }
    const slotted = (data.characterTalismans || []).filter((row) => row.slotIndex >= 1);
    const withTalismans = (gear, talismanIdMap) =>
        attachTalismanBonuses(
            gear,
            computeLoadoutTalismanBonuses({
                talismanIdMap: talismanIdsAfterLoadout(talismanIdMap, slotted),
                equipment: [...gear].map(([slot, item]) => ({ ...item, itemLocationHrid: slot })),
                ownedTalismans: data.characterTalismans || [],
                itemDetailMap: clientData.itemDetailMap,
                modifierDetailMap: clientData.talismanModifierDetailMap,
                enhancementTable: clientData.enhancementLevelTotalBonusMultiplierTable,
            })
        );
    withTalismans(worn, null);

    const saved = Object.entries(loadouts || {}).filter(
        ([, loadout]) => loadout?.name && ownedBy(loadout, characterId)
    );
    const highest = highestOwnedEnhancements(items);
    const running = runningAction(data.characterActions);
    const runningType = Number.isFinite(running?.characterLoadoutID)
        ? clientData.actionDetailMap?.[running.actionHrid]?.type
        : null;

    const contextOf = (actionType) => {
        const defaultFor = (type) => saved.findLast(([, l]) => l.isDefault && (l.actionTypeHrid || '') === type);
        // A running action is on the gear and drinks worn now; an All Skills loadout is for skilling only
        const [id, loadout] =
            (actionType !== runningType && (defaultFor(actionType) || (actionType !== COMBAT && defaultFor('')))) || [];
        const pieces = Object.entries(loadout?.wearableMap || {})
            .map(([slot, hash]) => parseWearable(slot, hash))
            .filter(Boolean)
            .map((piece) => ({ ...piece, enhancementLevel: resolveEnhancementLevel(loadout, piece, highest) }));
        const named = (loadout?.drinkItemHrids || []).filter(Boolean).map((itemHrid) => ({ itemHrid }));
        const drinks = named.length ? named : data.actionTypeDrinkSlotsMap?.[actionType] || [];
        return {
            fight: actionType === COMBAT && loadout ? [id, loadout] : undefined,
            equipment: pieces.length
                ? withTalismans(overlayLoadoutOnWorn(worn, pieces, clientData.itemDetailMap), loadout.talismanIdMap)
                : worn,
            // In stock, or the last cup still running: any other slot brews nothing
            drinks: drinks.filter(
                (drink) =>
                    drink?.itemHrid &&
                    ((drink.isActive === true && drink.duration > 0) ||
                        items.some((item) => item.itemHrid === drink.itemHrid && item.count > 0))
            ),
            named: drinks,
            from: pieces.length ? `loadout:${id}` : 'worn',
        };
    };

    // Data manager's own two task readers, over this message's rows
    const tasks = { characterQuests: data.characterQuests };

    return buildState(
        {
            takenAt: takenAt ?? (Number.isFinite(loginAt) ? loginAt : Date.now()),
            source,
            characterId,
            gameMode: data.character.gameMode,
            skills: data.characterSkills,
            items,
            worn,
            marks: data.characterItemMarks,
            houseRooms: Object.values(data.characterHouseRoomMap || {}),
            loadouts,
            contextOf,
            communityBuffs: data.communityBuffs,
            personalBuffs: data.personalActionTypeBuffsMap,
            characterBuffs: data.characterBuffs,
            achievementBuffs: data.achievementActionTypeBuffsMap,
            guildBuffs: data.guildActionTypeBuffsMap,
            mooPassExpireTime: data.characterInfo?.mooPassExpireTime,
            mooPassBuffs: data.mooPassBuffs,
            toLocal: (ms) => ms,
            fight: contextOf(COMBAT).fight,
            foodSlots: data.actionTypeFoodSlotsMap?.[COMBAT],
            drinkSlots: data.actionTypeDrinkSlotsMap?.[COMBAT],
            equipped: data.combatUnit?.combatAbilities,
            learned: data.characterAbilities,
            abilityTriggers: data.abilityCombatTriggersMap,
            consumableTriggers: data.consumableCombatTriggersMap,
            talismans: data.characterTalismans,
            characterInfo: data.characterInfo,
            shrineLevel: (hrid) => data.characterGuildBuffMap?.[hrid]?.level,
            taskMonsterHrids: dataManager.getActiveTaskMonsterHrids.call(tasks),
            taskMonsterRemaining: dataManager.getActiveTaskMonsterRemaining.call(tasks),
        },
        clientData
    );
}

// --- Changing a state ----------------------------------------------------------------------------------------------
// Only what is new is frozen here, a level at a time: the rest is the caller's own state.

/**
 * A piece put on in the kits of its wearers, and every piece that pushed out.
 * @param {AccountState} state
 * @param {Piece} piece
 * @param {string} slot
 * @param {string[]} wearers
 * @returns {{kits: Object, displaced: Map<string, Piece>}} `displaced` holds a piece once however many kits wore it
 */
function putOn(state, { itemHrid, enhancementLevel }, slot, wearers) {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    const piece = Object.freeze({ itemHrid, enhancementLevel: enhancementLevel || 0 });
    const kits = { ...state.kits };
    const displaced = new Map();
    for (const actionType of new Set(wearers)) {
        const before = Object.entries(kits[actionType].equipment);
        const after = overlayLoadoutOnWorn(new Map(before), [{ ...piece, itemLocationHrid: slot }], itemDetailMap);
        after.set(slot, piece);
        for (const [held, old] of before) if (after.get(held) !== old) displaced.set(pieceKey(old), old);
        const { missing, ...kit } = kits[actionType];
        const stillMissing = (missing || []).filter((row) => row.slot !== slot);
        kits[actionType] = Object.freeze({
            ...kit,
            equipment: Object.freeze(Object.fromEntries(after)),
            ...(stillMissing.length ? { missing: Object.freeze(stillMissing) } : {}),
        });
    }
    return { kits: Object.freeze(kits), displaced };
}

/**
 * The pieces one copy of which has to stay: those a kit gets something from, and those a saved loadout puts on.
 * @param {AccountState} state
 * @param {Object} kits - After the purchase
 * @param {Piece|null} bought
 * @returns {Map<string, 'worn'|'loadout'>}
 */
function piecesInUse(state, kits, bought) {
    const best = new Map();
    for (const { itemHrid, enhancementLevel } of [...state.items, ...(bought ? [bought] : [])]) {
        best.set(itemHrid, Math.max(best.get(itemHrid) ?? 0, enhancementLevel || 0));
    }
    const inUse = new Map();
    for (const { itemHrid, enhancementLevel } of state.loadoutPieces || []) {
        inUse.set(pieceKey({ itemHrid, enhancementLevel: enhancementLevel ?? best.get(itemHrid) }), 'loadout');
    }
    for (const [actionType, kit] of Object.entries(kits)) {
        for (const [slot, piece] of Object.entries(kit.equipment)) {
            if (countsIn(actionType, slot)) inUse.set(pieceKey(piece), 'worn');
        }
    }
    return inUse;
}

/**
 * The bill, line by line: what is held of each goes from the stock, and the rest is paid. A locked piece is used like
 * any other: a lock stops a sale, nothing else.
 * @param {AccountState} state
 * @param {Purchase} purchase
 * @param {Map<string, string>} inUse
 * @returns {{coins: number, used: Map<string, Piece & {count: number}>, market: boolean}} `market`: some of what is paid
 *   for can only come from other players
 */
function payBill(state, purchase, inUse) {
    const stock = new Map(
        state.items.map((item) => [pieceKey(item), item.count - (inUse.has(pieceKey(item)) ? 1 : 0)])
    );
    const used = new Map();
    let coins = 0;
    let market = false;
    for (const line of purchase.cost.lines) {
        if (line.itemHrid === COIN) {
            coins += line.count;
            continue;
        }
        const itself = purchase.kind === 'gear' && line.itemHrid === purchase.itemHrid;
        const enhancementLevel = line.enhancementLevel ?? (itself ? purchase.enhancementLevel || 0 : 0);
        const piece = { itemHrid: line.itemHrid, enhancementLevel };
        const key = pieceKey(piece);
        const held = Math.min(line.count, Math.max(0, stock.get(key) ?? 0));
        if (held > 0) {
            stock.set(key, stock.get(key) - held);
            used.set(key, { ...piece, count: held + (used.get(key)?.count ?? 0) });
        }
        coins += (line.count - held) * line.unitPrice;
        if (line.count > held && line.side !== 'shop') market = true;
    }
    return { coins, used, market };
}

/**
 * Which displaced pieces are sold, and why the others are kept. One the bill used up is neither.
 * @returns {{sold: Array<Piece & {coins: number}>, kept: Array<Piece & {why: string}>}}
 */
function settleDisplaced(state, purchase, displaced, inUse, used) {
    const prices = new Map([purchase.replaces ?? []].flat().map((row) => [pieceKey(row), row.sellPrice]));
    const sold = [];
    const kept = [];
    for (const [key, { itemHrid, enhancementLevel }] of displaced) {
        if (used.has(key)) continue;
        const piece = { itemHrid, enhancementLevel: enhancementLevel || 0 };
        const row = state.items.find((item) => pieceKey(item) === key);
        const price = prices.get(key);
        let why = null;
        if (inUse.has(key)) why = inUse.get(key);
        else if (!row) why = 'not-owned';
        else if (isIronCow(state)) why = 'ironcow';
        else if (row.sellable === false) why = 'unsellable';
        else if (!Number.isFinite(price) || price < 0) why = 'unpriced';
        if (why) kept.push({ ...piece, why });
        else sold.push({ ...piece, coins: floorPriceAfterTax(price) });
    }
    return { sold, kept };
}

/** Whether the lines are a whole bill that adds up to its total, which a price with a resale taken off does not */
function isWholeBill({ lines, coins }) {
    if (!Array.isArray(lines) || !lines.length) return false;
    const priceOf = (line) => (line?.itemHrid === COIN ? 1 : line?.unitPrice);
    // Not just `>= 0`: null, a price nobody knows, would pass for free
    const isAmount = (value) => Number.isFinite(value) && value >= 0;
    if (lines.some((line) => !line?.itemHrid || !isAmount(line.count) || !isAmount(priceOf(line)))) return false;
    return Math.abs(lines.reduce((sum, line) => sum + line.count * priceOf(line), 0) - coins) <= 0.5;
}

/** Why a piece cannot go in that slot of those kits; null when it can */
function slotFault(state, itemHrid, slot, wearers) {
    if (!itemHrid || !slot) return 'slot';
    // The talisman bonuses in `ambient` are scaled by the belt worn at the start and would go on being so
    if (slot === BELT_LOCATION) return 'belt';
    return !wearers?.length || wearers.some((type) => !state.kits[type]) ? 'wearer' : null;
}

/** Why the purchase makes no sense for this state, whatever its coins and levels; null when it does */
function purchaseFault(state, purchase) {
    const { cost } = purchase;
    if (purchase.kind !== 'gear' && purchase.kind !== 'room') return 'kind';
    if (cost?.known !== true || !Number.isFinite(cost.coins) || cost.coins < 0) return 'unpriced';
    if (!isWholeBill(cost)) return 'cost';
    if (purchase.kind === 'room') {
        if (!purchase.roomHrid || !Number.isInteger(purchase.toLevel)) return 'room';
        const level = state.houseRooms[purchase.roomHrid] || 0;
        if (level >= purchase.toLevel) return 'owned';
        return level === purchase.toLevel - 1 ? null : 'room';
    }
    const fault = slotFault(state, purchase.itemHrid, purchase.slot, purchase.wearers);
    if (fault) return fault;
    // One copy serves every kit, since one kit is worn at a time
    return holds(state, purchase) ? 'owned' : null;
}

const holds = (state, piece) => state.items.some((item) => pieceKey(item) === pieceKey(piece));

/** Whether a skill is short of a requirement */
const isLocked = (state, requires) =>
    (requires || []).some((req) => (state.skills[req.skillHrid]?.level ?? 1) < req.level);

/** The error a refused change throws */
function refused(what, problem) {
    const error = new Error(`[AccountState] ${what} refused: ${problem}`);
    error.problem = problem;
    return error;
}

/**
 * What a purchase would do, without doing it.
 *
 * `problem` is null when {@link applyPurchase} will take it. `'level'` and `'coins'` pass with time, and `netCost` is
 * then what to save up for. The rest do not:
 * - `'owned'`: that piece, or that room level, is already there (the same purchase applied twice ends here). To put on
 *   a piece already owned, {@link wearOwned}
 * - `'unpriced'`: the cost is not known
 * - `'cost'`: the bill has no lines, or they do not add up to `coins`, as when a resale was taken off
 * - `'ironcow'`: an Iron Cow cannot buy it. Coins, what it holds, and lines marked `side: 'shop'` pass
 * - `'room'`: a room level was skipped; `'belt'`: a belt would leave the talisman bonuses wrong
 * - `'kind'`, `'slot'`, `'wearer'`: the purchase is malformed, or names an action type with no kit
 *
 * @param {AccountState} state
 * @param {Purchase} purchase
 * @returns {{problem: string|null, netCost: number|null, used: Array<Piece & {count: number}>,
 *   sold: Array<Piece & {coins: number}>, kept: Array<Piece & {why: string}>}} `netCost`: what is paid, less what the
 *   pushed-out pieces sell for; negative when they sell for more. `used`: held pieces and materials the bill takes.
 *   `kept`: pushed-out pieces that stay owned, `why` one of 'worn', 'loadout', 'not-owned', 'ironcow', 'unsellable',
 *   'unpriced'
 */
export function purchaseOutcome(state, purchase) {
    const { problem, netCost, used, sold, kept } = workOut(state, purchase);
    return { problem, netCost, used, sold, kept };
}

function workOut(state, purchase) {
    const none = { netCost: null, used: [], sold: [], kept: [], kits: state.kits };
    const fault = purchaseFault(state, purchase);
    if (fault) return { problem: fault, ...none };
    const isGear = purchase.kind === 'gear';
    const { kits, displaced } = isGear
        ? putOn(state, purchase, purchase.slot, purchase.wearers)
        : { kits: state.kits, displaced: new Map() };
    const inUse = piecesInUse(state, kits, isGear ? purchase : null);
    const { coins, used, market } = payBill(state, purchase, inUse);
    if (market && isIronCow(state)) return { problem: 'ironcow', ...none };
    const { sold, kept } = settleDisplaced(state, purchase, displaced, inUse, used);
    const netCost = coins - sold.reduce((sum, piece) => sum + piece.coins, 0);
    let problem = null;
    if (isLocked(state, purchase.requires)) problem = 'level';
    else if (state.coins + COIN_DUST < netCost) problem = 'coins';
    return { problem, netCost, used: [...used.values()], sold, kept, kits };
}

/**
 * The items and kits after some pieces are gone. The tool of one skill sits idle in the kits of the others; one that is
 * gone leaves those too.
 * @param {AccountState} state
 * @param {Object} kits
 * @param {Array<Piece & {count: number}>} gone
 * @returns {{items: Array<Object>, kits: Object}} The given ones where nothing changed
 */
function takeAway(state, kits, gone) {
    if (!gone.length) return { items: state.items, kits };
    const taken = new Map(gone.map((piece) => [pieceKey(piece), piece.count]));
    const finished = new Set();
    const items = [];
    for (const item of state.items) {
        const key = pieceKey(item);
        const count = item.count - (taken.get(key) ?? 0);
        if (count > 0) items.push(taken.has(key) ? Object.freeze({ ...item, count }) : item);
        else finished.add(key);
    }
    const left = Object.entries(kits).map(([actionType, kit]) => {
        const worn = Object.entries(kit.equipment);
        const still = worn.filter(([, piece]) => !finished.has(pieceKey(piece)));
        if (still.length === worn.length) return [actionType, kit];
        return [actionType, Object.freeze({ ...kit, equipment: Object.freeze(Object.fromEntries(still)) })];
    });
    return { items: Object.freeze(items), kits: Object.freeze(Object.fromEntries(left)) };
}

/**
 * The state after a purchase: what is held of its bill used up and the rest paid once, the piece owned once and worn by
 * every wearer (or the room a level up), and one copy of each pushed-out piece sold, after tax, when no kit gets
 * anything from it any more, no other saved loadout puts it on and the game would sell it.
 *
 * Of the loaded game data this reads only which items are two-handed and which can be traded; without any, a slot
 * alone decides the first, and nothing marks a bought piece as unsellable.
 *
 * @param {AccountState} state - Not changed
 * @param {Purchase} purchase
 * @returns {AccountState}
 * @throws {Error} When {@link purchaseOutcome} finds a problem, named in `error.problem`: a purchase that did not
 *   happen must not pass for one that did
 */
export function applyPurchase(state, purchase) {
    const outcome = workOut(state, purchase);
    if (outcome.problem) throw refused(`Purchase ${purchase.id}`, outcome.problem);
    const coins = state.coins - outcome.netCost;
    const gone = [...outcome.used, ...outcome.sold.map((piece) => ({ ...piece, count: 1 }))];
    const { items, kits } = takeAway(state, outcome.kits, gone);
    if (purchase.kind === 'room') {
        const houseRooms = Object.freeze({ ...state.houseRooms, [purchase.roomHrid]: purchase.toLevel });
        return Object.freeze({ ...state, coins, items, kits, houseRooms });
    }
    const detail = dataManager.getInitClientData?.()?.itemDetailMap?.[purchase.itemHrid];
    const bought = {
        itemHrid: purchase.itemHrid,
        enhancementLevel: purchase.enhancementLevel || 0,
        count: 1,
        ...(detail && detail.isTradable !== true ? { sellable: false } : {}),
    };
    return Object.freeze({ ...state, coins, items: Object.freeze([...items, Object.freeze(bought)]), kits });
}

/**
 * The state with a piece already owned put on, free. What it pushes out stays owned. For a plan's baseline: the best
 * gear in the bag goes on before anything is bought. One copy serves every wearer.
 *
 * @param {AccountState} state - Not changed
 * @param {Piece} piece
 * @param {string} slot - `/item_locations/…`
 * @param {string[]} wearers - Action types whose kit puts it on
 * @returns {AccountState} The same state when every wearer has it on already
 * @throws {Error} With `error.problem`: 'not-owned'; 'level' when a skill is short of what the game data asks;
 *   'unknown' when the game data does not have the piece, so its level cannot be checked; 'slot' (also for a piece that
 *   goes in another slot), 'belt' or 'wearer' as in {@link purchaseOutcome}
 */
export function wearOwned(state, piece, slot, wearers) {
    const detail = getItemDetailResolved(dataManager.getInitClientData?.()?.itemDetailMap, piece?.itemHrid);
    let problem = slotFault(state, piece?.itemHrid, slot, wearers);
    if (!problem && !holds(state, piece)) problem = 'not-owned';
    if (!problem && !detail) problem = 'unknown';
    if (!problem && detail.equipmentDetail?.type?.replace('/equipment_types/', '/item_locations/') !== slot)
        problem = 'slot';
    if (!problem && isLocked(state, detail.equipmentDetail.levelRequirements)) problem = 'level';
    if (problem) throw refused(`Wearing ${piece?.itemHrid}`, problem);

    const key = pieceKey(piece);
    const hasOn = (type) => state.kits[type].equipment[slot] && pieceKey(state.kits[type].equipment[slot]) === key;
    if (wearers.every(hasOn)) return state;
    return Object.freeze({ ...state, kits: putOn(state, piece, slot, wearers).kits });
}

/**
 * The state with one skill at another level and XP. The total level moves with it, since gear can ask for that.
 * @param {AccountState} state - Not changed
 * @param {string} skillHrid
 * @param {number} level
 * @param {number} experience - Total XP, as the game counts it
 * @returns {AccountState}
 * @throws {RangeError} For a skill the state does not have, or a level or XP that is not a number
 */
export function withLevel(state, skillHrid, level, experience) {
    const before = state.skills[skillHrid];
    if (!before || !Number.isFinite(level) || !Number.isFinite(experience)) {
        throw new RangeError(`[AccountState] Cannot set ${skillHrid} to level ${level} with ${experience} XP`);
    }
    const skills = { ...state.skills, [skillHrid]: Object.freeze({ ...before, level, experience }) };
    const total = state.skills[TOTAL_LEVEL];
    if (total && skillHrid !== TOTAL_LEVEL && level !== before.level) {
        skills[TOTAL_LEVEL] = Object.freeze({ ...total, level: total.level + level - before.level });
    }
    return Object.freeze({ ...state, skills: Object.freeze(skills) });
}

// --- Reading a state -----------------------------------------------------------------------------------------------

/** The action types the schedule gives time to */
const plannedTypes = (state) =>
    Object.entries(state.schedule?.shares || {})
        .filter(([, share]) => share > 0)
        .map(([actionType]) => actionType);

/**
 * What a rate depends on that a plan can change, as text: two states with the same key earn the same. Holds the levels
 * and kits of the action types asked about, every house room, since each one adds to every skill's XP, and the whole
 * `combat` block, which every state read off a character has. Coins, the XP inside a level and a tool in another skill's
 * kit are not in it. The character and the time of reading are, because `ambient` is not. A fight's rate needs
 * `[/action_types/combat]` among the types, for the seven levels and the gear.
 *
 * @param {AccountState} state
 * @param {string[]} [actionTypes] - The scheduled ones when left out, or every one when nothing is scheduled
 * @returns {string}
 */
export function stateKey(state, actionTypes = plannedTypes(state)) {
    const types = [...(actionTypes.length ? actionTypes : Object.keys(state.kits))].sort();
    const parts = types.map((actionType) => {
        const skills = actionType === COMBAT ? COMBAT_SKILLS.map((name) => `/skills/${name}`) : [skillOf(actionType)];
        const { equipment = {}, drinks = [] } = state.kits[actionType] || {};
        const gear = Object.entries(equipment)
            .filter(([slot]) => countsIn(actionType, slot))
            .map(([slot, piece]) => `${slot}=${pieceKey(piece)}`);
        return [
            actionType,
            skills.map((hrid) => state.skills[hrid]?.level ?? 0).join('/'),
            gear.sort().join(','),
            drinks.filter(Boolean).join(','),
        ].join(';');
    });
    const rooms = Object.entries(state.houseRooms)
        .filter(([, level]) => level > 0)
        .map(([hrid, level]) => `${hrid}=${level}`);
    const combat = state.combat === undefined ? '' : inKeyOrder(state.combat);
    return [`${state.characterId}@${state.takenAt}`, ...parts, rooms.sort().join(','), combat].join('\n');
}

/** JSON that does not depend on the order an object's keys were written in */
function inKeyOrder(value) {
    return JSON.stringify(value, (_key, inner) =>
        inner && typeof inner === 'object' && !Array.isArray(inner)
            ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
            : inner
    );
}

/**
 * What the calculators read off the live character whatever state they are given, as text: personal, community,
 * achievement, guild and MooPass buffs, by kind and size, and the levels of the live rooms. A run that takes this in the
 * same tick as {@link captureAccountState} and finds another one later has mixed two sets of buffs, and starts over. A
 * buff renewed at the same size leaves it alone, and so do coins, items, levels and gear.
 *
 * @returns {string|null} Null while no character is loaded, or during a character switch
 */
export function ambientKey() {
    const data = dataManager.characterData;
    const characterId = dataManager.getCurrentCharacterId();
    if (!data || characterId == null || dataManager.getIsCharacterSwitching()) return null;
    const sizes = (buffs, actionType = '') =>
        (Array.isArray(buffs) ? buffs : [])
            .filter((buff) => buff?.typeHrid)
            .map((buff) => [actionType, buff.typeHrid, buff.flatBoost || 0, buff.ratioBoost || 0].join('|'));
    const byType = (map) => Object.entries(map || {}).flatMap(([type, buffs]) => sizes(buffs, type));
    const levels = (rows, id) => rows.filter((row) => row?.level > 0).map((row) => `${row[id]}|${row.level}`);
    return JSON.stringify([
        characterId,
        ...[
            byType(dataManager.personalActionTypeBuffsMap),
            levels(data.communityBuffs || [], 'hrid'),
            byType(data.achievementActionTypeBuffsMap),
            byType(data.guildActionTypeBuffsMap),
            sizes(data.mooPassBuffs),
            byType(data.mooPassActionTypeBuffsMap),
            levels([...dataManager.getHouseRooms().values()], 'houseRoomHrid'),
        ].map((rows) => rows.sort()),
    ]);
}

/**
 * The counted buffs that end before `hours` have passed since the state was read, soonest first. With a schedule, only
 * those on a scheduled action type.
 *
 * @param {AccountState} state
 * @param {number} hours
 * @returns {Array<Object>} Rows of `ambient.expiring`. One whose end was not stated is in it, last, `endsAt` null
 */
export function expiringWithin(state, hours) {
    const end = state.takenAt + hours * HOUR_MS;
    const planned = plannedTypes(state);
    const touches = ({ actionTypes }) =>
        !actionTypes || !planned.length || actionTypes.some((actionType) => planned.includes(actionType));
    return (state.ambient?.expiring || [])
        .filter((row) => (row.endsAt == null || row.endsAt < end) && touches(row))
        .sort((a, b) => (a.endsAt ?? Infinity) - (b.endsAt ?? Infinity) || 0);
}
