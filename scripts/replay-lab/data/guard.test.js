/**
 * Guard over the lab's made-up data: walks every value the data modules export, at every size, and refuses account
 * fields, chat, socket addresses and names that are not on the made-up list. Imports nothing from src.
 */
import { describe, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHARACTER_ID, MADE_UP_NAMES, NAME_LIMITS, NAMES, SCENE_NOW, SIZES } from './scene.js';
import { GEAR, LONGEST_KNOWN_ITEM, NOT_ON_MARKET, UNPRICED } from './items.js';
import { buildLogin } from './login.js';
import { buildPrices } from './prices.js';
import { seeds } from './history.js';
import { loadGameData } from './game-data.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Exported functions that are called with each size, and those that hand back no fixture value */
const BUILDERS = new Set(['buildLogin', 'buildPrices', 'seeds']);
const NOT_BUILDERS = new Set(['assertSize', 'iso', 'stackedItems', 'loadGameData']);

const FORBIDDEN_KEY = /^(email|guestPassword|user|userInfo|steamUserId|kongregateUserId|sessionHash)$|whisper|friend/i;
const FORBIDDEN_TEXT = /wss?:\/\/|\?hash=|[\w.+-]+@[\w-]+\.\w+/i;
const NAME_KEY = /^(name|previousName|characterName|guildName)$/;
const TEXT_KEY = /message$/i;

/** A `hash` is the client's key for one item row and nothing else */
const isItemHash = (value, row) =>
    value === `${row.characterID}::${row.itemLocationHrid}::${row.itemHrid}::${row.enhancementLevel}` &&
    row.characterID === CHARACTER_ID;

/**
 * @param {*} value
 * @returns {string[]} Every refused thing found, with where it is
 */
function problems(value, path = '$', row = null, key = '') {
    const found = [];
    if (value instanceof Map || value instanceof Set) return problems([...value], path);
    if (typeof value === 'string') {
        if (FORBIDDEN_TEXT.test(value)) found.push(`${path}: address or email`);
        if (NAME_KEY.test(key) && value && !MADE_UP_NAMES.has(value)) found.push(`${path}: name not on the list`);
        if (TEXT_KEY.test(key) && value && !MADE_UP_NAMES.has(value)) found.push(`${path}: free text`);
        // JSON kept as text (trial prefs, task rewards) is walked too
        if (/^\s*[[{]/.test(value)) {
            try {
                found.push(...problems(JSON.parse(value), `${path}(json)`));
            } catch {
                // Not JSON: the checks above have seen it
            }
        }
        return found;
    }
    if (!value || typeof value !== 'object') return found;
    for (const [name, child] of Object.entries(value)) {
        const at = `${path}.${name}`;
        if (FORBIDDEN_KEY.test(name)) found.push(`${at}: forbidden field`);
        if (name === 'hash' && !isItemHash(child, value)) found.push(`${at}: hash that is not an item row's`);
        if (FORBIDDEN_TEXT.test(name)) found.push(`${at}: address or email`);
        found.push(...problems(child, at, value, name));
    }
    return found;
}

describe('the guard itself', () => {
    const deep = (leaf) => ({ a: [{ b: new Map([['c', leaf]]) }] });

    test.each([
        ['email', { email: 'x' }],
        ['guestPassword', { guestPassword: 'x' }],
        ['user', { user: {} }],
        ['userInfo', { userInfo: {} }],
        ['steamUserId', { steamUserId: 1 }],
        ['kongregateUserId', { kongregateUserId: 1 }],
        ['session hash', { hash: 'abc123' }],
        ['whisper', { whisperChatHistory: [] }],
        ['friend', { characterFriendMap: {} }],
        ['socket address', { at: 'wss://example.test/ws?hash=1' }],
        ['email address', { note: 'someone@example.com' }],
        ['unlisted name', { name: 'SomebodyReal' }],
        ['name inside JSON text', { prefs: '{"name":"SomebodyReal"}' }],
        ['free text', { noticeMessage: 'hello there' }],
    ])('refuses %s however deep it is', (_, leaf) => {
        expect(problems(deep(leaf))).not.toEqual([]);
    });

    test('lets the near misses through', () => {
        const hash = `${CHARACTER_ID}::/item_locations/inventory::/items/log::0`;
        const row = {
            hash,
            characterID: CHARACTER_ID,
            itemLocationHrid: '/item_locations/inventory',
            itemHrid: '/items/log',
            enhancementLevel: 0,
        };
        expect(problems(deep({ userID: 1, name: NAMES.guild, row, message: '' }))).toEqual([]);
    });
});

describe('every exported value', () => {
    const files = readdirSync(HERE).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'));

    test.each(files)('%s', async (file) => {
        const exports = await import(/* @vite-ignore */ `./${file}`);
        for (const [name, value] of Object.entries(exports)) {
            if (typeof value !== 'function') {
                expect(problems(value, name)).toEqual([]);
                continue;
            }
            expect(BUILDERS.has(name) || NOT_BUILDERS.has(name), `say what ${name} is`).toBe(true);
            if (!BUILDERS.has(name)) continue;
            for (const size of SIZES) expect(problems(value(size), `${name}(${size})`)).toEqual([]);
        }
    });
});

/** A small made-up table in the game's shape */
const GAME_DATA = {
    itemDetailMap: {
        '/items/made_up_very_long': { name: 'Made Up Item With A Very Long Name Indeed', isTradable: true },
        '/items/made_up_plain': { name: 'Plain', isTradable: true },
        '/items/made_up_kept': { name: 'Kept', isTradable: false },
    },
    actionDetailMap: {
        '/actions/milking/made_up': { name: 'A Very Long Made Up Action', type: '/action_types/milking' },
        '/actions/combat/made_up': { name: 'A Longer Made Up Combat Action Name', type: '/action_types/combat' },
    },
};

describe('the built character', () => {
    const login = buildLogin('normal');
    const rows = login.characterItems;

    test('is the same every time and refuses an unknown size', () => {
        expect(buildLogin('normal')).toEqual(login);
        expect(buildPrices('huge')).toEqual(buildPrices('huge'));
        for (const build of [buildLogin, buildPrices, seeds]) expect(() => build('big')).toThrow('unknown size');
    });

    test('holds the hard cases', () => {
        expect(rows.some((r) => r.count >= 3)).toBe(true);
        const swords = rows.filter((r) => r.itemHrid === '/items/cheese_sword');
        expect(swords.map((r) => r.enhancementLevel).sort((a, b) => a - b)).toEqual([0, 3, 10]);
        expect(rows.some((r) => r.itemHrid === LONGEST_KNOWN_ITEM)).toBe(true);
        expect(new Set(rows.map((r) => r.hash)).size).toBe(rows.length);
        const loadouts = Object.values(login.characterLoadoutMap);
        expect(loadouts.filter((l) => l.name === NAMES.twinLoadout)).toHaveLength(2);
        expect(Object.values(loadouts[0].wearableMap)).toContain('');
        expect(Object.keys(loadouts[1].wearableMap)).toHaveLength(26);
        expect(login.actionTypeFoodSlotsMap['/action_types/combat']).toContain(null);
        expect(Object.keys(login.personalActionTypeBuffsMap)).toHaveLength(13);
        expect(login.consumableActionTypeBuffsMap['/action_types/combat']).toBeNull();
    });

    test('keys every row and every saved piece to the one character and to rows it holds', () => {
        const owned = new Set(rows.map((r) => r.hash));
        for (const loadout of Object.values(login.characterLoadoutMap)) {
            expect(loadout.characterID).toBe(login.character.id);
            for (const hash of Object.values(loadout.wearableMap)) if (hash) expect(owned).toContain(hash);
        }
        for (const list of [rows, login.characterActions, login.myMarketListings, login.characterAbilities]) {
            expect(list.every((r) => r.characterID === login.character.id)).toBe(true);
        }
    });

    test('gives one id one name, and fills the unit from the character', () => {
        const party = login.partyInfo.sharableCharacterMap;
        for (const [id, { name }] of Object.entries(party)) expect(login.guildSharableCharacterMap[id].name).toBe(name);
        expect(login.combatUnit.combatAbilities.map((a) => a.abilityHrid)[0]).toBe('/abilities/critical_aura');
        expect(login.combatUnit.combatAbilities).toHaveLength(4);
        expect(login.combatUnit.combatConsumables).toHaveLength(3);
        expect(buildLogin('empty').combatUnit.combatAbilities).toEqual([]);
        expect(buildLogin('empty').combatUnit.combatConsumables).toEqual([]);
    });

    test('prices nothing the market does not list', () => {
        const gameData = { itemDetailMap: { ...GAME_DATA.itemDetailMap, '/items/task_token': { name: 'Token' } } };
        for (const options of [{}, { gameData }]) {
            const { marketData } = buildPrices('normal', options);
            for (const hrid of NOT_ON_MARKET) expect(marketData[hrid]).toBeUndefined();
        }
        expect(buildPrices('normal', { gameData }).marketData['/items/made_up_kept']).toBeUndefined();
    });

    test('holds unpriced items in all three ways, and a level nobody trades', () => {
        const { marketData, timestamp } = buildPrices('normal');
        const held = new Set(rows.map((r) => r.itemHrid));
        for (const hrid of Object.values(UNPRICED)) expect(held).toContain(hrid);
        expect(marketData[UNPRICED.absent]).toBeUndefined();
        expect(marketData[UNPRICED.noOffers][0]).toEqual({ a: -1, b: -1 });
        expect(marketData[UNPRICED.askOnly][0].b).toBe(-1);
        expect(GEAR.some(([hrid, level]) => hrid === '/items/cheese_sword' && level === 10)).toBe(true);
        expect(marketData['/items/cheese_sword'][10]).toBeUndefined();
        expect(SCENE_NOW / 1000 - timestamp).toBeLessThan(3600);
    });

    test('empty has every map and list, with nothing in them', () => {
        const empty = buildLogin('empty');
        expect(Object.keys(empty).sort()).toEqual(Object.keys(login).sort());
        for (const key of ['characterItems', 'characterActions', 'myMarketListings', 'characterQuests']) {
            expect(empty[key]).toEqual([]);
        }
        expect(empty.characterLoadoutMap).toEqual({});
        expect(empty.guild).toBeNull();
        expect(empty.mooPassBuffs).toBeNull();
        expect(empty.labyrinth.isActive).toBe(false);
        expect(empty.combatUnit.combatDetails.combatStats).toBeDefined();
        expect(seeds('empty')).toEqual([]);
    });

    test('huge reaches 10^13 both ways, and long reaches the name limits', () => {
        const huge = buildLogin('huge');
        expect(Math.max(...huge.characterItems.map((r) => r.count))).toBe(1e13);
        const market = buildPrices('huge').marketData;
        expect(market['/items/milk'][0].a).toBe(1e13);
        expect(market['/items/cheese'][0].a).toBeLessThan(10);
        const long = buildLogin('long');
        expect(long.character.name).toHaveLength(NAME_LIMITS.character);
        expect(long.guild.name).toHaveLength(NAME_LIMITS.guild);
        expect(NAMES.longLoadout).toHaveLength(NAME_LIMITS.loadout);
    });

    test('takes more kinds and the longest names from game data handed in', () => {
        const long = buildLogin('long', { gameData: GAME_DATA });
        expect(long.characterItems.map((r) => r.itemHrid)).toContain('/items/made_up_very_long');
        expect(long.characterActions[0].actionHrid).toBe('/actions/milking/made_up');
        const market = buildPrices('normal', { gameData: GAME_DATA }).marketData;
        expect(market['/items/made_up_plain']).toBeDefined();
        expect(problems(long)).toEqual([]);
    });
});

/** Every key of each shape, as plain lists, from a recorded login and a read of a live one */
const BUFF = 'duration flatBoost flatBoostLevelBonus ratioBoost ratioBoostLevelBonus startTime typeHrid uniqueHrid';
const ITEM = 'characterID count createdAt enhancementLevel hash id itemHrid itemLocationHrid offlineCount updatedAt';
const SLOT = 'actionTypeHrid characterID consumableSlotTypeHrid duration isActive itemHrid slotIndex';
const SKILL = 'characterID createdAt experience level offlineExperience skillHrid updatedAt';
const KEY_SETS = [
    ['characterItems', (l) => l.characterItems[0], ITEM],
    ['offlineItems', (l) => l.offlineItems[0], ITEM],
    ['characterSkills', (l) => l.characterSkills[0], SKILL],
    ['offlineSkills', (l) => l.offlineSkills[0], SKILL],
    [
        'characterAbilities',
        (l) => l.characterAbilities[0],
        'abilityHrid characterID createdAt experience level slotNumber updatedAt',
    ],
    [
        'characterActions',
        (l) => l.characterActions[0],
        'actionHrid characterID characterLoadoutID createdAt currentCount difficultyTier enhancingMaxLevel ' +
            'enhancingProtectionMinLevel hasMaxCount id isDone maxCount ordinal partyID primaryItemHash ' +
            'secondaryItemHash updatedAt wave',
    ],
    [
        'characterHouseRoomMap',
        (l) => Object.values(l.characterHouseRoomMap)[0],
        'characterID createdAt houseRoomHrid level updatedAt',
    ],
    [
        'characterTalismans',
        (l) => l.characterTalismans[0],
        'characterID groupNumber iconHrid id lockedModifierHrid modifiers pendingModifiers slotIndex ' +
            'talismanTypeHrid',
    ],
    ['food slot', (l) => l.actionTypeFoodSlotsMap['/action_types/combat'][0], SLOT],
    ['drink slot', (l) => l.actionTypeDrinkSlotsMap['/action_types/combat'][0], SLOT],
    ['buff', (l) => l.houseActionTypeBuffsMap['/action_types/milking'][0], BUFF],
    ['mooPassBuffs', (l) => l.mooPassBuffs[0], BUFF],
    ['equipmentTaskActionBuffs', (l) => l.equipmentTaskActionBuffs[0], BUFF],
    [
        'communityBuffs',
        (l) => l.communityBuffs[0],
        'contributorsMetadata experience expireTime hrid id isDone level startTime',
    ],
    [
        'combatUnit',
        (l) => l.combatUnit,
        'attackAttemptCounter attackOrCastInterval character combatAbilities combatBuffMap combatConsumables ' +
            'combatDetails criticalDamageSplatCounter currentHitpoints currentManapoints damageSplatCounter ' +
            'deathCount difficultyTier enrageTimerDuration experience hrid isActive isBlinded isBoss isEnraged ' +
            'isPlayer isPreparingAutoAttack isSilenced isStunned leftCombat maxHitpoints maxManapoints name ' +
            'preparingAbilityHrid respawnTime spawnTime totalAbilityExperienceMap totalLootMap ' +
            'totalSkillExperienceMap',
    ],
    [
        'combatUnit.character',
        (l) => l.combatUnit.character,
        'avatarBackgroundHrid avatarBorderHrid avatarHrid avatarOutfitHrid chatIconHrid createdAt gameMode id ' +
            'inactiveTime isDeleted isOnline lastOfflineTime name nameColorHrid previousName specialChatIconHrid ' +
            'updatedAt userID',
    ],
    [
        'combatDetails',
        (l) => l.combatUnit.combatDetails,
        'attackInterval attackLevel combatLevel combatStats currentHitpoints currentManapoints defenseLevel ' +
            'defensiveMaxDamage intelligenceLevel magicAccuracyRating magicEvasionRating magicLevel magicMaxDamage ' +
            'maxHitpoints maxManapoints meleeLevel rangedAccuracyRating rangedEvasionRating rangedLevel ' +
            'rangedMaxDamage slashAccuracyRating slashEvasionRating slashMaxDamage smashAccuracyRating ' +
            'smashEvasionRating smashMaxDamage stabAccuracyRating stabEvasionRating stabMaxDamage staminaLevel ' +
            'totalArmor totalCastSpeed totalFireResistance totalNatureResistance totalThreat totalWaterResistance',
    ],
    [
        'combatStats',
        (l) => l.combatUnit.combatDetails.combatStats,
        'armor attackInterval autoAttackDamage castSpeed combatExperience combatRareFind combatStyleHrids ' +
            'criticalRate damageType defenseExperience defensiveDamage drinkConcentration drinkSlots ' +
            'fireResistance focusTraining foodSlots hpRegenPer10 magicAccuracy magicDamage magicEvasion ' +
            'maxHitpoints maxManapoints mpRegenPer10 natureResistance primaryTraining rangedAccuracy rangedDamage ' +
            'rangedEvasion slashAccuracy slashDamage slashEvasion smashAccuracy smashDamage smashEvasion ' +
            'stabAccuracy stabDamage stabEvasion talismanPower talismanSlots taskDamage tenacity threat ' +
            'waterResistance weaken',
    ],
    [
        'noncombatStats',
        (l) => l.noncombatStats,
        'alchemyChallengeSuccess alchemyExperience alchemyRareFind alchemySpeed brewingChallengeSuccess ' +
            'brewingExperience brewingRareFind brewingSpeed cheesesmithingChallengeSuccess ' +
            'cheesesmithingExperience cheesesmithingRareFind cheesesmithingSpeed cookingChallengeSuccess ' +
            'cookingExperience cookingRareFind cookingSpeed craftingChallengeSuccess craftingExperience ' +
            'craftingRareFind craftingSpeed drinkConcentration enhancingChallengeSuccess enhancingExperience ' +
            'enhancingRareFind enhancingSuccess foragingChallengeSuccess foragingExperience foragingRareFind ' +
            'foragingSpeed gatheringQuantity milkingChallengeSuccess milkingExperience milkingRareFind ' +
            'milkingSpeed skillingEfficiency skillingEssenceFind skillingExperience skillingRareFind ' +
            'skillingSpeed tailoringChallengeSuccess tailoringExperience tailoringRareFind tailoringSpeed ' +
            'enhancingSpeed milkingEfficiency foragingEfficiency woodcuttingEfficiency ' +
            'cheesesmithingEfficiency craftingEfficiency tailoringEfficiency cookingEfficiency brewingEfficiency ' +
            'alchemyEfficiency ' +
            'taskSpeed woodcuttingChallengeSuccess woodcuttingExperience woodcuttingRareFind woodcuttingSpeed',
    ],
    [
        'character',
        (l) => l.character,
        'avatarBackgroundHrid avatarBorderHrid avatarHrid avatarOutfitHrid chatIconHrid nameColorHrid ' +
            'specialChatIconHrid createdAt gameMode id inactiveTime isDeleted isOnline lastOfflineTime name ' +
            'previousName updatedAt userID',
    ],
    [
        'characterInfo',
        (l) => l.characterInfo,
        'characterID offlineHourCap actionQueueCap loadoutSlotCap marketListingCap taskSlotCap ' +
            'isTutorialCompleted taskCooldownHours lastTaskTimestamp unreadTaskCount totalTaskPoints ' +
            'redeemedTaskPoints isCombatTaskBlockUnlocked labyrinthPathCap labyrinthTorchCap ' +
            'labyrinthShroudCap labyrinthBeaconCap labyrinthCooldownHours labyrinthFullAutoLevel ' +
            'labyrinthSkillActionSpeedLevel labyrinthSkillingEfficiencyLevel labyrinthSkillingSuccessLevel ' +
            'labyrinthSkillingDoubleProgressLevel labyrinthCombatDamageLevel labyrinthAttackSpeedLevel ' +
            'labyrinthCastSpeedLevel labyrinthCriticalRateLevel labyrinthExperienceLevel ' +
            'lastLabyrinthTimestamp labyrinthEntries labyrinthPoints labyrinthHighestFloor ' +
            'labyrinthHighestFloorRooms collectionPoints claimedCollectionPoints bestiaryPoints ' +
            'claimedBestiaryPoints famePoints fameLeaderboardOptOut isFreeMooPassClaimed mooPassExpireTime',
    ],
    [
        'characterSetting',
        (l) => l.characterSetting,
        'characterID newsReadTime patchNotesReadTime hideGlobalChatTip hideChineseChatTip ' +
            'hideTradeChatTip hideRecruitChatTip hideBeginnerChatTip hideHelpChatTip insertToFrontOnStartNow ' +
            'useActionQueueArrowControls showGlobalChat isLanguageChannelSet languageChannelHrid ' +
            'languageChannel2Hrid chatTranslationLanguage chatKnownLanguages chatTranslationExcludedChannels ' +
            'showIroncowChat showTradeChat showRecruitChat showBeginnerChat showHelpChat ' +
            'minCommunityBuffMessage disableProfanityFilter disableChatURLWarning onlineStatusPreference ' +
            'hideProfileEquipment hasAcceptedTradingRules labyrinthTorchHrid labyrinthShroudHrid ' +
            'labyrinthBeaconHrid labyrinthTeaCrateHrid labyrinthCoffeeCrateHrid labyrinthFoodCrateHrid ' +
            'labyrinthMaxAttemptsPerRoom labyrinthManualPathIgnoreSkip labyrinthFullAutoFloor ' +
            'labyrinthRushForExitFloor labyrinthShroudAutoUse labyrinthAutoStartNextRun ' +
            'labyrinthLoadoutMilking labyrinthSkipMilking labyrinthLoadoutForaging labyrinthSkipForaging ' +
            'labyrinthLoadoutWoodcutting labyrinthSkipWoodcutting labyrinthLoadoutCheesesmithing ' +
            'labyrinthSkipCheesesmithing labyrinthLoadoutCrafting labyrinthSkipCrafting ' +
            'labyrinthLoadoutTailoring labyrinthSkipTailoring labyrinthLoadoutCooking labyrinthSkipCooking ' +
            'labyrinthLoadoutBrewing labyrinthSkipBrewing labyrinthLoadoutAlchemy labyrinthSkipAlchemy ' +
            'labyrinthLoadoutEnhancing labyrinthSkipEnhancing labyrinthLoadoutShadowArcher ' +
            'labyrinthSkipShadowArcher labyrinthLoadoutPyreHunter labyrinthSkipPyreHunter ' +
            'labyrinthLoadoutFrostSniper labyrinthSkipFrostSniper labyrinthLoadoutSiren labyrinthSkipSiren ' +
            'labyrinthLoadoutSalamander labyrinthSkipSalamander labyrinthLoadoutDryad labyrinthSkipDryad ' +
            'labyrinthLoadoutGiantScorpion labyrinthSkipGiantScorpion labyrinthLoadoutGiantMantis ' +
            'labyrinthSkipGiantMantis labyrinthLoadoutCyclops labyrinthSkipCyclops labyrinthLoadoutMimic ' +
            'labyrinthSkipMimic',
    ],
    [
        'characterQuests',
        (l) => l.characterQuests[0],
        'id characterID category tutorialQuestHrid type actionHrid monsterHrid goalCount currentCount ' +
            'itemRewardsJSON status coinRerollCount cowbellRerollCount mooPassRerollCount createdAt ' +
            'updatedAt',
    ],
    [
        'characterLoadoutMap',
        (l) => Object.values(l.characterLoadoutMap)[0],
        'id characterID actionTypeHrid name isDefault suppressValidation useExactEnhancement ordinal ' +
            'wearableMap foodItemHrids drinkItemHrids abilityMap talismanIdMap consumableCombatTriggersMap ' +
            'abilityCombatTriggersMap',
    ],
    [
        'trigger',
        (l) => Object.values(l.abilityCombatTriggersMap)[0][0],
        'dependencyHrid conditionHrid comparatorHrid value',
    ],
    [
        'characterAchievements',
        (l) => l.characterAchievements[0],
        'characterID achievementHrid progress isCompleted isSteamGranted',
    ],
    ['characterUpgradeMap', (l) => Object.values(l.characterUpgradeMap)[0], 'characterID upgradeHrid count'],
    ['userAvatarMap', (l) => Object.values(l.userAvatarMap)[0], 'userID avatarHrid unlockedTime'],
    [
        'guild',
        (l) => l.guild,
        'id name guildIconItemHrid guildIconTier guildType experience level noticeMessage ' +
            'noticeMessageTranslations publicMessage publicMessageTranslations pinnedMessage ' +
            'pinnedMessageAuthorName pinnedMessageUpdatedAt pinnedMessageTranslations isDisbanded ' +
            'applicationsOpen applicationsMinTotalLevel applicationsAutoAccept guildPoints ' +
            'lifetimeGuildPoints currentWeekStartAt currentTrialsData trialScheduleHourOffset ' +
            'trialMinLevelsData createdAt updatedAt',
    ],
    ['guildWeeklyTrialSet', (l) => l.guildWeeklyTrialSet, 'skillHrids combatHrids'],
    [
        'guildCharacterMap',
        (l) => Object.values(l.guildCharacterMap)[0],
        'guildID characterID inviterCharacterID role status guildExperience joinTime leaveTime ' +
            'signedUpSkillingTrialHrid signedUpSkillingLoadoutID signedUpCombatTrialHrid ' +
            'signedUpCombatLoadoutID signedUpCombatRoleHrid signupWeekStartAt trialLoadoutPrefs ' +
            'trialRolePrefs lifetimeSkillingTrialTiersBeaten lifetimeCombatTrialTiersBeaten ' +
            'weeklyGuildExperience weeklyGuildExperienceWeekStartAt',
    ],
    [
        'guildSharableCharacterMap',
        (l) => Object.values(l.guildSharableCharacterMap)[0],
        'avatarBackgroundHrid avatarBorderHrid avatarHrid avatarOutfitHrid chatIconHrid nameColorHrid ' +
            'specialChatIconHrid actionType createdAt gameMode hasMooPass hideOnlineStatus inactiveTime ' +
            'isOnline name',
    ],
    ['guildTrialSignupLevelMap', (l) => Object.values(l.guildTrialSignupLevelMap)[0], 'combatLevel'],
    [
        'partyInfo.party',
        (l) => l.partyInfo.party,
        'id gameMode actionHrid difficultyTier status isPrivate entryCode hasRepeatLimit repeatLimit ' +
            'autoKickUnready createdAt updatedAt',
    ],
    [
        'partySlotMap',
        (l) => Object.values(l.partyInfo.partySlotMap)[0],
        'id partyID characterID characterLoadoutID isReady isLeader role minCombatLevel maxCombatLevel',
    ],
    [
        'party sharableCharacterMap',
        (l) => Object.values(l.partyInfo.sharableCharacterMap)[0],
        'avatarBackgroundHrid avatarBorderHrid avatarHrid avatarOutfitHrid chatIconHrid nameColorHrid ' +
            'specialChatIconHrid actionType createdAt gameMode hasMooPass hideOnlineStatus inactiveTime ' +
            'isOnline name',
    ],
    [
        'labyrinth',
        (l) => l.labyrinth,
        'characterID isActive currentFloor roomData pathData torchItemHrid torchCount shroudItemHrid ' +
            'shroudCount beaconItemHrid beaconCount teaCrateItemHrid coffeeCrateItemHrid foodCrateItemHrid ' +
            'lootedItemsData startedAt updatedAt totalTreasureRooms remainingTreasureRooms ' +
            'isFirstTravelOfAction',
    ],
    // Pins what is built: the account, friend and whisper fields of a real login are left out
    [
        'top level',
        (l) => l,
        'abilityCombatTriggersMap achievementActionTypeBuffsMap actionTypeDrinkSlotsMap ' +
            'actionTypeFoodSlotsMap announcementMessage blockedCharacterMap character characterAbilities ' +
            'characterAchievements characterActions characterBuffs characterGuildBuffMap ' +
            'characterHouseRoomMap characterInfo characterItemMarks characterItems characterLoadoutMap ' +
            'characterQuests characterSetting characterSkills characterTalismans characterTaskTypeBlocks ' +
            'chatHistoryByChannelMap combatUnit communityActionTypeBuffsMap communityBuffs ' +
            'consumableActionTypeBuffsMap consumableCombatTriggersMap currentTimestamp ' +
            'equipmentActionTypeBuffsMap equipmentTaskActionBuffs guild guildActionTypeBuffsMap ' +
            'guildBuildingLevelMap guildCharacterMap guildChatHistory guildSharableCharacterMap ' +
            'guildTrialScheduleHourOffset guildTrialSignupLevelMap guildWeeklyTrialSet ' +
            'houseActionTypeBuffsMap labyrinth mooPassActionTypeBuffsMap mooPassBuffs myMarketListings ' +
            'noncombatStats offlineItems offlineSkills partyChatHistory partyInfo personalActionTypeBuffsMap ' +
            'type giftNotices userReferralBonuses characterUpgradeMap userNameColorMap userAvatarMap ' +
            'userAvatarOutfitMap userAvatarBackgroundMap userAvatarBorderMap enableAutomod enableFullAutomod ' +
            'enableGifting serverSetting guildInviteMap guildInviterSharableCharacterMap ' +
            'guildInviteGuildNameMap announcementTimestamp',
    ],
];

test.each(KEY_SETS)('%s has its keys', (_, pick, keys) => {
    expect(Object.keys(pick(buildLogin('normal'))).sort()).toEqual(keys.split(' ').sort());
});

describe('the seeded history', () => {
    test.each(['normal', 'huge', 'long'])('%s is one array a month, in time order, none in the future', (size) => {
        const rows = seeds(size);
        const all = [];
        for (const { store, key, value } of rows) {
            expect(store).toBe('networthHistory');
            const month = key.match(new RegExp(`^networthSeries_${CHARACTER_ID}_(\\d{4}-\\d{2})$`))[1];
            for (const point of value) expect(new Date(point.t).toISOString().slice(0, 7)).toBe(month);
            all.push(...value);
        }
        expect(all.every((p, i) => p.t < SCENE_NOW && (i === 0 || p.t > all[i - 1].t))).toBe(true);
        expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
        const ratios = all.slice(1).map((p, i) => p.total / all[i].total);
        expect(Math.max(...ratios)).toBeLessThan(2);
        expect(Math.min(...ratios)).toBeGreaterThan(0.5);
    });

    test('huge spans 999 days', () => {
        const all = seeds('huge').flatMap((row) => row.value);
        expect(Math.round((SCENE_NOW - all[0].t) / 86_400_000)).toBe(999);
    });
});

describe('loadGameData', () => {
    test('answers null with no file, and reads the first one there is', () => {
        const root = mkdtempSync(join(tmpdir(), 'replay-data-'));
        try {
            expect(loadGameData(root)).toBeNull();
            mkdirSync(join(root, 'dist'));
            writeFileSync(join(root, 'dist/live-icd.json'), '{"from":"dist"}');
            expect(loadGameData(root)).toEqual({ data: { from: 'dist' }, path: 'dist/live-icd.json' });
            mkdirSync(join(root, '.cache/game-data'), { recursive: true });
            writeFileSync(join(root, '.cache/game-data/init_client_data.json'), '{"from":"cache"}');
            expect(loadGameData(root).data).toEqual({ from: 'cache' });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
