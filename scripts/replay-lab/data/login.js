/**
 * A made-up `init_character_data`. Built, never recorded: no account field, no chat, no socket address.
 *
 * Where each shape comes from: login = the key sets of a test-server login recorded 2026-12-28; captured =
 * src/__fixtures__/wire; client = the game's login handler; reader = only the code in src that reads it.
 *
 * A second read (2026-12-28, names and types only) gave the keys of the other fields, from a character with a party of
 * three, a guild and an idle labyrinth. UNCONFIRMED still: the rows of myMarketListings (captured in market.js),
 * characterItemMarks and characterTaskTypeBlocks (both were empty); a running labyrinth and the text inside its
 * pathData and lootedItemsData; a slotted talisman; characterGuildBuffMap (not seen in that read); offlineItems,
 * offlineSkills and the chat fields outside the first recording; every map of an empty character.
 *
 * Left out on purpose: the account fields (user, userInfo, email, guestPassword, both platform ids), friend data and
 * the two whisper settings.
 */
import { assertSize, CHARACTER_ID, DAY_MS, GUILD_ID, iso, NAMES, PARTY_ID, SCENE_NOW } from './scene.js';
import { GEAR, stackedItems, UNPRICED } from './items.js';

const INVENTORY = '/item_locations/inventory';
const COMBAT = '/action_types/combat';
const LOCATION = (name) => `/item_locations/${name}`;
/** Login: the action types a buff or drink map has a key for */
const ACTION_TYPES = [
    'alchemy',
    'brewing',
    'cheesesmithing',
    'combat',
    'cooking',
    'crafting',
    'enhancing',
    'foraging',
    'labyrinth',
    'milking',
    'special',
    'tailoring',
    'woodcutting',
].map((name) => `/action_types/${name}`);
/** Login: a loadout names every worn location, `''` for a blank one */
const WEARABLE_LOCATIONS = [
    'alchemy_tool',
    'back',
    'belt',
    'body',
    'brewing_tool',
    'charm',
    'cheesesmithing_tool',
    'cooking_tool',
    'crafting_tool',
    'earrings',
    'enhancing_tool',
    'feet',
    'foraging_tool',
    'hands',
    'head',
    'legs',
    'main_hand',
    'milking_tool',
    'neck',
    'off_hand',
    'pouch',
    'ring',
    'tailoring_tool',
    'trinket',
    'two_hand',
    'woodcutting_tool',
].map((name) => `/item_locations/${name}`);
/** Login: the achievement map has no key for these */
const NO_ACHIEVEMENT_BUFFS = ['/action_types/labyrinth', '/action_types/special'];
/** Login: the consumable map holds null, not an empty list, for these */
const NO_CONSUMABLE_BUFFS = [COMBAT, '/action_types/labyrinth', '/action_types/special'];
const SKILLS = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
    'alchemy',
    'enhancing',
    'stamina',
    'intelligence',
    'attack',
    'melee',
    'defense',
    'ranged',
    'magic',
];

/** Captured: one inventory or equipment row, with the client's key for it */
const stamps = () => ({ createdAt: iso(SCENE_NOW - 90 * DAY_MS), updatedAt: iso(SCENE_NOW - DAY_MS) });

/** Login: one buff, with every key it has */
function buff(name, flatBoost) {
    return {
        uniqueHrid: `/buff_uniques/replay_${name}`,
        typeHrid: `/buff_types/${name}`,
        ratioBoost: 0,
        ratioBoostLevelBonus: 0,
        flatBoost,
        flatBoostLevelBonus: 0,
        startTime: '0001-01-01T00:00:00Z',
        duration: 0,
    };
}

/** Captured: one inventory or equipment row, with the client's key for it. Login: the same keys */
function itemRow(id, itemHrid, enhancementLevel, count, location = null) {
    const itemLocationHrid = location ? LOCATION(location) : INVENTORY;
    return {
        id,
        characterID: CHARACTER_ID,
        itemLocationHrid,
        itemHrid,
        enhancementLevel,
        count,
        offlineCount: 0,
        hash: `${CHARACTER_ID}::${itemLocationHrid}::${itemHrid}::${enhancementLevel}`,
        createdAt: iso(SCENE_NOW - 90 * DAY_MS),
        updatedAt: iso(SCENE_NOW - DAY_MS),
    };
}

function items(size, gameData) {
    if (size === 'empty') return [];
    const huge = size === 'huge';
    let id = 900100;
    const rows = [itemRow(id++, '/items/coin', 0, huge ? 1e13 : 12_345_678)];
    stackedItems(gameData).forEach((hrid, i) => {
        // 1, 3, 40, 1,200 and so on: single copies as well as stacks
        const count = huge ? 1e13 - i : [1, 3, 40, 1200, 98765][i % 5];
        rows.push(itemRow(id++, hrid, 0, count));
    });
    for (const [hrid, level, count, worn] of GEAR) rows.push(itemRow(id++, hrid, level, count, worn));
    return rows;
}

/** Longest real action name in the data handed in, for `long` */
function currentActionHrid(size, gameData) {
    const map = size === 'long' ? gameData?.actionDetailMap : null;
    if (!map) return '/actions/cheesesmithing/cheese';
    return Object.keys(map)
        .filter((hrid) => map[hrid].type !== COMBAT)
        .sort((a, b) => (map[b].name?.length ?? 0) - (map[a].name?.length ?? 0) || a.localeCompare(b))[0];
}

const NEVER = '0001-01-01T00:00:00Z';

/** Login: the avatar and chat fields a character carries wherever it is shown */
const looks = () => ({
    specialChatIconHrid: '',
    chatIconHrid: '',
    nameColorHrid: '',
    avatarHrid: '/avatars/person_default',
    avatarOutfitHrid: '/avatar_outfits/tshirt_default',
    avatarBackgroundHrid: '',
    avatarBorderHrid: '',
});

/** Login: `character` */
function characterRow(name, away) {
    return {
        id: CHARACTER_ID,
        userID: CHARACTER_ID - 1,
        gameMode: 'standard',
        name,
        previousName: '',
        ...looks(),
        isOnline: true,
        lastOfflineTime: iso(SCENE_NOW - away),
        inactiveTime: iso(SCENE_NOW + DAY_MS),
        isDeleted: false,
        createdAt: iso(SCENE_NOW - Math.max(away, 200 * DAY_MS)),
        updatedAt: iso(SCENE_NOW),
    };
}

/** Login: a member as the guild and the party show one */
const sharableRow = (name, isOnline) => ({
    name,
    gameMode: 'standard',
    ...looks(),
    hasMooPass: true,
    actionType: COMBAT,
    hideOnlineStatus: false,
    isOnline,
    createdAt: iso(SCENE_NOW - 999 * DAY_MS),
    inactiveTime: iso(SCENE_NOW + DAY_MS),
});

/** Captured: queue entries */
function actions(size, gameData) {
    if (size === 'empty') return [];
    const huge = size === 'huge';
    const entry = (ordinal, actionHrid, extra = {}) => ({
        id: 900200 + ordinal,
        characterID: CHARACTER_ID,
        partyID: 0,
        actionHrid,
        difficultyTier: 0,
        hasMaxCount: false,
        maxCount: 0,
        currentCount: 0,
        wave: 0,
        primaryItemHash: '',
        secondaryItemHash: '',
        enhancingMaxLevel: 0,
        enhancingProtectionMinLevel: 0,
        characterLoadoutID: 0,
        ordinal,
        isDone: false,
        createdAt: iso(SCENE_NOW - DAY_MS),
        updatedAt: iso(SCENE_NOW),
        ...extra,
    });
    return [
        entry(1, currentActionHrid(size, gameData), {
            hasMaxCount: true,
            maxCount: huge ? 1e13 : 500,
            currentCount: huge ? 999_999_999 : 120,
        }),
        entry(2, '/actions/milking/cow', { characterLoadoutID: 900302 }),
        entry(3, '/actions/combat/fly', { difficultyTier: 2, hasMaxCount: true, maxCount: 3 }),
    ];
}

function skills(size) {
    const level = size === 'empty' ? 1 : size === 'huge' ? 200 : 100;
    const experience = size === 'empty' ? 0 : size === 'huge' ? 1e11 : 10_000_000;
    const row = (name, rowLevel, rowExperience) => ({
        characterID: CHARACTER_ID,
        skillHrid: `/skills/${name}`,
        level: rowLevel,
        experience: rowExperience,
        offlineExperience: 0,
        ...stamps(),
    });
    return [...SKILLS.map((name) => row(name, level, experience)), row('total_level', level * SKILLS.length, 0)];
}

/** Reader: `slotNumber` 0 is owned but not equipped. Slot 3 is left empty */
function abilities(size) {
    if (size === 'empty') return [];
    return [
        ['critical_aura', 1],
        ['poke', 2],
        ['berserk', 4],
        ['frenzy', 5],
        ['heal', 0],
    ].map(([name, slotNumber]) => ({
        characterID: CHARACTER_ID,
        abilityHrid: `/abilities/${name}`,
        level: size === 'huge' ? 200 : 60 + slotNumber,
        experience: size === 'huge' ? 1e11 : 1_000_000,
        slotNumber,
        ...stamps(),
    }));
}

const trigger = (value) => ({
    dependencyHrid: '/combat_trigger_dependencies/self',
    conditionHrid: '/combat_trigger_conditions/current_hp',
    comparatorHrid: '/combat_trigger_comparators/less_than_equal',
    value,
});

/** Client: loadout fields; `''` in `wearableMap` is a blank slot, which keeps the worn piece */
function loadouts(size, rows) {
    if (size === 'empty') return {};
    const hashOf = (hrid, level) => rows.find((r) => r.itemHrid === hrid && r.enhancementLevel === level)?.hash ?? '';
    const wearable = (worn) =>
        Object.fromEntries(WEARABLE_LOCATIONS.map((at) => [at, worn[at.split('/').pop()] ?? '']));
    const loadout = (id, ordinal, name, actionTypeHrid, extra = {}) => ({
        id,
        characterID: CHARACTER_ID,
        name,
        actionTypeHrid,
        isDefault: false,
        useExactEnhancement: true,
        ordinal,
        suppressValidation: false,
        wearableMap: wearable({
            main_hand: hashOf('/items/cheese_sword', 10),
            head: hashOf('/items/cheese_helmet', 7),
            milking_tool: hashOf(UNPRICED.absent, 4),
        }),
        foodItemHrids: ['/items/donut', '/items/cupcake', ''],
        drinkItemHrids: ['/items/stamina_coffee', '', ''],
        abilityMap: { 1: '/abilities/critical_aura', 2: '/abilities/poke', 3: '', 4: '/abilities/berserk', 5: '' },
        abilityCombatTriggersMap: { '/abilities/berserk': [trigger(500)] },
        consumableCombatTriggersMap: { '/items/donut': [trigger(400)] },
        talismanIdMap: { 1: 900601, 2: 0, 3: 0 },
        ...extra,
    });
    const long = size === 'long';
    return {
        900301: loadout(900301, 1, long ? NAMES.longLoadout : NAMES.loadout, COMBAT, { isDefault: true }),
        900302: loadout(900302, 2, NAMES.twinLoadout, '/action_types/milking', { wearableMap: wearable({}) }),
        900303: loadout(900303, 3, NAMES.twinLoadout, '/action_types/brewing', { useExactEnhancement: false }),
        900304: loadout(900304, 4, NAMES.longLoadout, ''),
    };
}

/** Login: every action type has a key, with an empty list where nothing applies */
function buffMap(size, actionTypeHrid = '', name = '', flatBoost = 0, types = ACTION_TYPES, none = []) {
    return Object.fromEntries(
        types.map((type) => {
            if (none.includes(type)) return [type, null];
            return [type, size !== 'empty' && type === actionTypeHrid ? [buff(name, flatBoost)] : []];
        })
    );
}

/** Login: four slots a type, `slotIndex` from 0, null for an empty one */
function consumableSlots(size, kind, types, filled) {
    return Object.fromEntries(
        types.map((actionTypeHrid) => {
            const hrids = size === 'empty' ? [] : (filled[actionTypeHrid] ?? []);
            const row = (slotIndex) => ({
                characterID: CHARACTER_ID,
                actionTypeHrid,
                consumableSlotTypeHrid: `/consumable_slot_types/${kind}`,
                slotIndex,
                itemHrid: hrids[slotIndex],
                isActive: true,
                duration: 0,
            });
            return [actionTypeHrid, [0, 1, 2, 3].map((i) => (hrids[i] ? row(i) : null))];
        })
    );
}

/** Login: every key of `combatDetails.combatStats` */
const COMBAT_STATS = {
    attackInterval: 3_000_000_000,
    autoAttackDamage: 0.1,
    castSpeed: 0.18,
    criticalRate: 0.24,
    maxHitpoints: 500,
    maxManapoints: 500,
    drinkConcentration: 0.2,
    combatRareFind: 0.96,
    combatExperience: 0.18,
    defenseExperience: 0.1,
    taskDamage: 0.9,
    hpRegenPer10: 0.034,
    mpRegenPer10: 0.034,
    talismanPower: 0.2,
    talismanSlots: 1,
    tenacity: 100,
    threat: 100,
    weaken: 0.02,
    armor: 72,
    waterResistance: 72,
    natureResistance: 72,
    fireResistance: 72,
    ...Object.fromEntries(
        ['stab', 'slash', 'smash', 'ranged', 'magic'].flatMap((style) => [
            [`${style}Accuracy`, 0.24],
            [`${style}Damage`, 0.24],
            [`${style}Evasion`, 0.1],
        ])
    ),
    defensiveDamage: 0.24,
};

/** Login: every key of `noncombatStats` */
function noncombatStats() {
    const skilling = SKILLS.slice(0, 10);
    const perSkill = (suffix, value) => skilling.map((skill) => [`${skill}${suffix}`, value]);
    return Object.fromEntries([
        ...perSkill('Experience', 0.08),
        ...perSkill('RareFind', 0.3),
        ...perSkill('Speed', 2.1),
        // Enhancing has a success stat where the others have an efficiency
        ...perSkill('Efficiency', 0.2).filter(([key]) => key !== 'enhancingEfficiency'),
        ...perSkill('ChallengeSuccess', 0.05),
        ['enhancingSuccess', 0.084],
        ['gatheringQuantity', 0.24],
        ['drinkConcentration', 0.2],
        ['skillingEfficiency', 0.12],
        ['skillingEssenceFind', 1.8],
        ['skillingExperience', 0.18],
        ['skillingRareFind', 0.96],
        ['skillingSpeed', 0.24],
        ['taskSpeed', 0.9],
    ]);
}

/** Login: the unit the server describes the character as */
function combatUnit(size, name, owned, rows) {
    const empty = size === 'empty';
    const points = 2100 * (size === 'huge' ? 1e10 : 1);
    const level = empty ? 1 : 150;
    const styles = ['stab', 'slash', 'smash', 'ranged', 'magic'];
    return {
        isActive: false,
        leftCombat: false,
        isPlayer: true,
        isBoss: false,
        character: characterRow(name, DAY_MS),
        hrid: '',
        experience: 0,
        difficultyTier: 0,
        isEnraged: false,
        enrageTimerDuration: 0,
        spawnTime: NEVER,
        name,
        currentHitpoints: 0,
        maxHitpoints: 0,
        currentManapoints: 0,
        maxManapoints: 0,
        deathCount: 0,
        respawnTime: NEVER,
        combatAbilities: owned
            .filter((ability) => ability.slotNumber > 0)
            .sort((a, b) => a.slotNumber - b.slotNumber)
            .map(({ abilityHrid, level: abilityLevel, experience }) => ({
                abilityHrid,
                level: abilityLevel,
                experience,
                availableTime: iso(SCENE_NOW),
            })),
        combatConsumables: rows
            .filter((row) => ['/items/donut', '/items/cupcake', '/items/stamina_coffee'].includes(row.itemHrid))
            .map((row) => ({
                itemHash: row.hash,
                itemHrid: row.itemHrid,
                enhancementLevel: row.enhancementLevel,
                count: row.count,
                availableTime: iso(SCENE_NOW),
            })),
        combatBuffMap: {},
        totalAbilityExperienceMap: {},
        totalSkillExperienceMap: {},
        totalLootMap: {},
        isBlinded: false,
        isSilenced: false,
        isStunned: false,
        attackAttemptCounter: 0,
        isPreparingAutoAttack: false,
        attackOrCastInterval: 0,
        damageSplatCounter: 0,
        criticalDamageSplatCounter: 0,
        combatDetails: {
            currentHitpoints: points,
            maxHitpoints: points,
            currentManapoints: points,
            maxManapoints: points,
            attackInterval: 2_757_881_630,
            totalCastSpeed: 0.25,
            ...Object.fromEntries(
                styles.flatMap((style) => [
                    [`${style}AccuracyRating`, 199.64],
                    [`${style}EvasionRating`, 161],
                    [`${style}MaxDamage`, 204.6],
                ])
            ),
            defensiveMaxDamage: 199.64,
            totalArmor: 102.2,
            totalWaterResistance: 102.2,
            totalNatureResistance: 102.2,
            totalFireResistance: 102.2,
            totalThreat: 100,
            combatLevel: empty ? 1 : 153.8,
            staminaLevel: level,
            intelligenceLevel: level,
            attackLevel: level,
            meleeLevel: level,
            defenseLevel: level,
            rangedLevel: level,
            magicLevel: level,
            combatStats: {
                combatStyleHrids: ['/combat_styles/stab'],
                damageType: '/damage_types/physical',
                primaryTraining: '/skills/melee',
                focusTraining: '/skills/attack',
                foodSlots: empty ? 0 : 2,
                drinkSlots: empty ? 0 : 2,
                ...COMBAT_STATS,
            },
        },
        preparingAbilityHrid: '',
    };
}

/** Client and reader: category, type and reward fields */
function quests(size) {
    if (size === 'empty') return [];
    const huge = size === 'huge';
    const quest = (n, extra) => ({
        id: 900400 + n,
        characterID: CHARACTER_ID,
        category: '/quest_category/random_task',
        tutorialQuestHrid: '',
        type: '/quest_type/action',
        status: '/quest_status/in_progress',
        ...stamps(),
        actionHrid: '/actions/milking/cow',
        monsterHrid: '',
        goalCount: huge ? 1e13 : 300,
        currentCount: 0,
        coinRerollCount: 0,
        cowbellRerollCount: 0,
        mooPassRerollCount: 0,
        itemRewardsJSON: JSON.stringify([
            { itemHrid: '/items/coin', count: huge ? 1e13 : 3787 },
            { itemHrid: '/items/task_token', count: 4 },
        ]),
        ...extra,
    });
    return [
        quest(1, { currentCount: 120 }),
        quest(2, { type: '/quest_type/monster', actionHrid: '', monsterHrid: '/monsters/fly', coinRerollCount: 3 }),
        quest(3, { status: '/quest_status/completed', currentCount: huge ? 1e13 : 300 }),
    ];
}

/** Captured (market.js): a sell, a partly filled buy, one filled and unclaimed, and one of an unpriced item */
function listings(size) {
    if (size === 'empty') return [];
    const huge = size === 'huge';
    const price = huge ? 1e13 : 584;
    const listing = (n, extra) => ({
        id: 900500 + n,
        characterID: CHARACTER_ID,
        status: '/market_listing_status/active',
        isSell: true,
        itemHrid: '/items/cheese',
        enhancementLevel: 0,
        orderQuantity: huge ? 1e13 : 10,
        filledQuantity: 0,
        price,
        coinsAvailable: 0,
        taxTaken: 0,
        unclaimedItemCount: 0,
        unclaimedCoinCount: 0,
        createdTimestamp: iso(SCENE_NOW - n * DAY_MS),
        expirationTimestamp: iso(SCENE_NOW + 20 * DAY_MS),
        ...extra,
    });
    return [
        listing(1, {}),
        listing(2, { isSell: false, filledQuantity: 4, coinsAvailable: 6 * price, unclaimedItemCount: 4 }),
        listing(3, {
            status: '/market_listing_status/filled',
            itemHrid: '/items/cheese_sword',
            enhancementLevel: 10,
            orderQuantity: 3,
            filledQuantity: 3,
            unclaimedCoinCount: 3 * price,
        }),
        listing(4, { itemHrid: UNPRICED.absent, enhancementLevel: 4, orderQuantity: 1 }),
    ];
}

/** Guild member `i` is character `CHARACTER_ID + i`, in the guild and in the party */
const memberName = (size, i) =>
    i === 0 ? (size === 'long' ? NAMES.longCharacter : NAMES.character) : NAMES.members[i - 1];

/** Captured (guild.js) member maps and the client's guild row */
function guildFields(size) {
    const trials = {
        guildWeeklyTrialSet: {
            skillHrids: ['/guild_skilling/cooking', '/guild_skilling/foraging'],
            combatHrids: ['/guild_combat/chameleon', '/guild_combat/badger'],
        },
        guildTrialScheduleHourOffset: 4,
    };
    if (size === 'empty') {
        return {
            ...trials,
            guild: null,
            guildBuildingLevelMap: {},
            characterGuildBuffMap: {},
            guildCharacterMap: {},
            guildSharableCharacterMap: {},
            guildTrialSignupLevelMap: {},
        };
    }
    const huge = size === 'huge';
    const names = [0, 1, 2, 3].map((i) => memberName(size, i));
    const guildCharacterMap = {};
    const guildSharableCharacterMap = {};
    const guildTrialSignupLevelMap = {};
    names.forEach((name, i) => {
        const characterID = CHARACTER_ID + i;
        guildCharacterMap[characterID] = {
            guildID: GUILD_ID,
            characterID,
            inviterCharacterID: CHARACTER_ID,
            role: i === 0 ? 'leader' : 'member',
            status: 'joined',
            guildExperience: huge ? 1e13 : 1_000_000 * i,
            weeklyGuildExperience: huge ? 1e12 : 5000 * i,
            joinTime: iso(SCENE_NOW - 200 * DAY_MS),
            leaveTime: '0001-01-01T00:00:00Z',
            signedUpSkillingTrialHrid: i === 3 ? '' : '/guild_skilling/foraging',
            signedUpSkillingLoadoutID: 0,
            signedUpCombatTrialHrid: i === 3 ? '' : '/guild_combat/badger',
            signedUpCombatLoadoutID: i === 0 ? 900301 : 0,
            signedUpCombatRoleHrid: i === 3 ? '' : 'damage_dealer',
            signupWeekStartAt: iso(SCENE_NOW - 6 * DAY_MS),
            trialLoadoutPrefs: '{}',
            trialRolePrefs: '{}',
            lifetimeSkillingTrialTiersBeaten: huge ? 1e9 : 3 * i,
            lifetimeCombatTrialTiersBeaten: huge ? 1e9 : 2 * i,
            weeklyGuildExperienceWeekStartAt: iso(SCENE_NOW - 6 * DAY_MS),
        };
        guildTrialSignupLevelMap[characterID] = { combatLevel: 100 + i };
        guildSharableCharacterMap[characterID] = sharableRow(name, i < 2);
    });
    return {
        ...trials,
        guild: {
            id: GUILD_ID,
            name: size === 'long' ? NAMES.longGuild : NAMES.guild,
            guildIconItemHrid: '',
            guildIconTier: 0,
            guildType: 'casual',
            level: huge ? 200 : 40,
            experience: huge ? 1e13 : 250_000_000,
            noticeMessage: '',
            noticeMessageTranslations: '',
            publicMessage: '',
            publicMessageTranslations: '',
            pinnedMessage: '',
            pinnedMessageAuthorName: '',
            pinnedMessageUpdatedAt: 0,
            pinnedMessageTranslations: '',
            applicationsMinTotalLevel: 0,
            applicationsAutoAccept: false,
            isDisbanded: false,
            applicationsOpen: false,
            guildPoints: huge ? 1e13 : 1200,
            lifetimeGuildPoints: huge ? 1e13 : 9000,
            currentWeekStartAt: iso(SCENE_NOW - 6 * DAY_MS),
            currentTrialsData: '{}',
            trialScheduleHourOffset: -1,
            trialMinLevelsData: '{}',
            createdAt: iso(SCENE_NOW - 999 * DAY_MS),
            updatedAt: iso(SCENE_NOW),
        },
        guildBuildingLevelMap: { '/guild_buildings/garden': 15 },
        characterGuildBuffMap: {},
        guildCharacterMap,
        guildSharableCharacterMap,
        guildTrialSignupLevelMap,
    };
}

/** Login: a party of three, slots keyed by their own id and members by character id */
function partyInfo(size) {
    if (size === 'empty') return null;
    const partySlotMap = {};
    const sharableCharacterMap = {};
    [0, 2, 3].forEach((member, slot) => {
        const characterID = CHARACTER_ID + member;
        const id = PARTY_ID + 1 + slot;
        sharableCharacterMap[characterID] = sharableRow(memberName(size, member), true);
        partySlotMap[id] = {
            id,
            partyID: PARTY_ID,
            characterID,
            characterLoadoutID: slot === 0 ? 900301 : 0,
            isReady: slot !== 2,
            isLeader: slot === 0,
            role: 'damage_dealer',
            minCombatLevel: 1,
            maxCombatLevel: 200,
        };
    });
    return {
        party: {
            id: PARTY_ID,
            gameMode: 'standard',
            actionHrid: '/actions/combat/fly',
            difficultyTier: 0,
            status: 'recruiting',
            isPrivate: true,
            entryCode: '',
            hasRepeatLimit: true,
            repeatLimit: size === 'huge' ? 1e9 : 100,
            autoKickUnready: false,
            ...stamps(),
        },
        partySlotMap,
        sharableCharacterMap,
    };
}

/** Login: an idle labyrinth is still an object */
function labyrinth() {
    return {
        characterID: CHARACTER_ID,
        isActive: false,
        currentFloor: 0,
        roomData: [],
        pathData: '[]',
        torchItemHrid: '/items/basic_torch',
        torchCount: 0,
        shroudItemHrid: '/items/basic_shroud',
        shroudCount: 0,
        beaconItemHrid: '/items/basic_beacon',
        beaconCount: 0,
        teaCrateItemHrid: '',
        coffeeCrateItemHrid: '',
        foodCrateItemHrid: '',
        lootedItemsData: '{}',
        startedAt: iso(SCENE_NOW - DAY_MS),
        updatedAt: iso(SCENE_NOW - DAY_MS),
        totalTreasureRooms: 0,
        remainingTreasureRooms: 0,
        isFirstTravelOfAction: false,
    };
}

/** Login: every key of `characterInfo` */
function characterInfo(size) {
    const empty = size === 'empty';
    const huge = size === 'huge';
    const big = (normal) => (empty ? 0 : huge ? 1e9 : normal);
    const upgrades = [
        'FullAuto',
        'SkillActionSpeed',
        'SkillingEfficiency',
        'SkillingSuccess',
        'SkillingDoubleProgress',
        'CombatDamage',
        'AttackSpeed',
        'CastSpeed',
        'CriticalRate',
        'Experience',
    ];
    return {
        characterID: CHARACTER_ID,
        offlineHourCap: 20,
        actionQueueCap: empty ? 1 : 5,
        loadoutSlotCap: 8,
        marketListingCap: empty ? 3 : 20,
        taskSlotCap: empty ? 2 : 8,
        isTutorialCompleted: true,
        taskCooldownHours: 8,
        lastTaskTimestamp: iso(SCENE_NOW - 60 * 60 * 1000),
        unreadTaskCount: huge ? 999 : 0,
        totalTaskPoints: big(300),
        redeemedTaskPoints: big(200),
        isCombatTaskBlockUnlocked: !empty,
        labyrinthPathCap: 10,
        labyrinthTorchCap: 100,
        labyrinthShroudCap: 10,
        labyrinthBeaconCap: 10,
        labyrinthCooldownHours: 24,
        ...Object.fromEntries(upgrades.map((name) => [`labyrinth${name}Level`, empty ? 0 : 3])),
        lastLabyrinthTimestamp: iso(SCENE_NOW - DAY_MS),
        labyrinthEntries: 1,
        labyrinthPoints: big(500),
        labyrinthHighestFloor: big(12),
        labyrinthHighestFloorRooms: big(8),
        collectionPoints: big(120),
        claimedCollectionPoints: big(100),
        bestiaryPoints: big(40),
        claimedBestiaryPoints: big(20),
        famePoints: big(10),
        fameLeaderboardOptOut: false,
        isFreeMooPassClaimed: !empty,
        mooPassExpireTime: iso(SCENE_NOW + (empty ? -DAY_MS : (huge ? 999 : 20) * DAY_MS)),
    };
}

/** Login: every key of `characterSetting` but the two about whispers */
function characterSetting() {
    const rooms = [
        ...SKILLS.slice(0, 10).map((skill) => skill[0].toUpperCase() + skill.slice(1)),
        'ShadowArcher',
        'PyreHunter',
        'FrostSniper',
        'Siren',
        'Salamander',
        'Dryad',
        'GiantScorpion',
        'GiantMantis',
        'Cyclops',
        'Mimic',
    ];
    const flags = (value, keys) => Object.fromEntries(keys.map((key) => [key, value]));
    return {
        characterID: CHARACTER_ID,
        newsReadTime: iso(SCENE_NOW),
        patchNotesReadTime: iso(SCENE_NOW),
        ...flags(true, [
            'hideGlobalChatTip',
            'hideChineseChatTip',
            'hideTradeChatTip',
            'hideRecruitChatTip',
            'hideBeginnerChatTip',
            'hideHelpChatTip',
            'showGlobalChat',
            'isLanguageChannelSet',
            'showIroncowChat',
            'showTradeChat',
            'showRecruitChat',
            'showBeginnerChat',
            'showHelpChat',
            'hasAcceptedTradingRules',
        ]),
        ...flags(false, [
            'insertToFrontOnStartNow',
            'useActionQueueArrowControls',
            'disableProfanityFilter',
            'disableChatURLWarning',
            'hideProfileEquipment',
            'labyrinthManualPathIgnoreSkip',
            'labyrinthAutoStartNextRun',
        ]),
        languageChannelHrid: '/chat_channel_types/english',
        languageChannel2Hrid: '',
        chatTranslationLanguage: 'en',
        chatKnownLanguages: '',
        chatTranslationExcludedChannels: '',
        minCommunityBuffMessage: 0,
        onlineStatusPreference: 'online',
        labyrinthTorchHrid: '/items/basic_torch',
        labyrinthShroudHrid: '',
        labyrinthBeaconHrid: '/items/basic_beacon',
        labyrinthTeaCrateHrid: '',
        labyrinthCoffeeCrateHrid: '',
        labyrinthFoodCrateHrid: '',
        ...Object.fromEntries(rooms.map((room) => [`labyrinthLoadout${room}`, 0])),
        ...Object.fromEntries(rooms.map((room) => [`labyrinthSkip${room}`, 100])),
        labyrinthMaxAttemptsPerRoom: 3,
        labyrinthFullAutoFloor: 0,
        labyrinthRushForExitFloor: 0,
        labyrinthShroudAutoUse: 'never',
    };
}

/** Login: owned looks, one row each, keyed by what is owned */
function owned(size, field, hrid) {
    if (size === 'empty') return {};
    return { [hrid]: { userID: CHARACTER_ID - 1, [field]: hrid, unlockedTime: iso(SCENE_NOW - 90 * DAY_MS) } };
}

/**
 * @param {string} size - One of SIZES
 * @param {Object} [options]
 * @param {Object|null} [options.gameData] - `init_client_data`, for 250 item kinds and the longest real names
 * @returns {Object} An `init_character_data` message, the same for the same inputs
 */
export function buildLogin(size, { gameData = null } = {}) {
    assertSize(size);
    const empty = size === 'empty';
    const huge = size === 'huge';
    const name = size === 'long' ? NAMES.longCharacter : NAMES.character;
    const characterItems = items(size, gameData);
    const characterAbilities = abilities(size);
    const characterSkills = skills(size);
    const house = (room, level) => ({
        characterID: CHARACTER_ID,
        houseRoomHrid: `/house_rooms/${room}`,
        level,
        ...stamps(),
    });
    const talisman = (id, slotIndex, modifiers) => ({
        id,
        characterID: CHARACTER_ID,
        talismanTypeHrid: '/talisman_types/combat',
        groupNumber: 0,
        iconHrid: '',
        modifiers: modifiers.map(([hrid, grade]) => ({ hrid: `/talisman_modifiers/${hrid}`, grade })),
        pendingModifiers: null,
        lockedModifierHrid: '',
        slotIndex,
    });

    return {
        type: 'init_character_data',
        currentTimestamp: iso(SCENE_NOW),
        announcementMessage: '',
        character: characterRow(name, huge ? 999 * DAY_MS : 3 * 60 * 60 * 1000),
        characterInfo: characterInfo(size),
        characterSetting: characterSetting(),
        characterSkills,
        characterAbilities,
        characterItems,
        characterActions: actions(size, gameData),
        characterQuests: quests(size),
        characterHouseRoomMap: empty
            ? {}
            : {
                  '/house_rooms/dairy_barn': house('dairy_barn', 8),
                  '/house_rooms/brewery': house('brewery', 6),
                  '/house_rooms/dojo': house('dojo', 4),
              },
        characterAchievements: empty
            ? []
            : [
                  ['bestiary_points_20', 20, true],
                  ['bestiary_points_100', 40, false],
              ].map(([achievement, progress, isCompleted]) => ({
                  characterID: CHARACTER_ID,
                  achievementHrid: `/achievements/${achievement}`,
                  progress,
                  isCompleted,
                  isSteamGranted: false,
              })),
        characterItemMarks: empty
            ? []
            : ['favorite', 'lock'].map((kind) => ({
                  characterID: CHARACTER_ID,
                  itemHrid: '/items/cheese_sword',
                  kind,
                  minEnhancementLevel: 3,
                  maxEnhancementLevel: 20,
              })),
        characterTalismans: empty
            ? []
            : [
                  talisman(900601, 1, [
                      ['armor', 1],
                      ['smite', 3],
                  ]),
                  talisman(900602, 0, [['damage_taken', 2]]),
              ],
        characterLoadoutMap: loadouts(size, characterItems),
        actionTypeFoodSlotsMap: consumableSlots(size, 'food', [COMBAT], {
            [COMBAT]: ['/items/donut', '/items/cupcake', '/items/apple_gummy'],
        }),
        actionTypeDrinkSlotsMap: consumableSlots(size, 'drink', ACTION_TYPES, {
            [COMBAT]: ['/items/stamina_coffee'],
            '/action_types/milking': ['/items/milking_tea', '/items/efficiency_tea'],
        }),
        abilityCombatTriggersMap: empty ? {} : { '/abilities/berserk': [trigger(500)] },
        consumableCombatTriggersMap: empty ? {} : { '/items/donut': [trigger(400)] },
        combatUnit: combatUnit(size, name, characterAbilities, characterItems),
        // Login: the server leaves a stat of zero out
        noncombatStats: empty ? {} : noncombatStats(),
        mooPassActionTypeBuffsMap: buffMap(size, '/action_types/milking', 'wisdom', 0.05),
        communityActionTypeBuffsMap: buffMap(size, '/action_types/milking', 'gathering', 0.295),
        houseActionTypeBuffsMap: buffMap(size, '/action_types/milking', 'efficiency', 0.12),
        guildActionTypeBuffsMap: buffMap(size, '/action_types/milking', 'action_speed', 0.07),
        achievementActionTypeBuffsMap: buffMap(
            size,
            '/action_types/foraging',
            'gathering',
            0.02,
            ACTION_TYPES.filter((type) => !NO_ACHIEVEMENT_BUFFS.includes(type))
        ),
        consumableActionTypeBuffsMap: buffMap(
            size,
            '/action_types/brewing',
            'efficiency',
            0.192,
            ACTION_TYPES,
            NO_CONSUMABLE_BUFFS
        ),
        equipmentActionTypeBuffsMap: buffMap(size, '/action_types/woodcutting', 'rare_find', 1.56),
        personalActionTypeBuffsMap: buffMap(size),
        equipmentTaskActionBuffs: empty ? [] : [buff('action_speed', 0.1)],
        communityBuffs: empty
            ? []
            : [
                  {
                      id: 900901,
                      hrid: '/community_buff_types/experience',
                      level: 20,
                      experience: 1000,
                      startTime: iso(SCENE_NOW - DAY_MS),
                      expireTime: iso(SCENE_NOW + DAY_MS),
                      isDone: false,
                      // Login: JSON text holding an object; what is in it was not copied
                      contributorsMetadata: '{}',
                  },
              ],
        // Login: null without a moo pass
        mooPassBuffs: empty ? null : [buff('wisdom', 0.05)],
        characterBuffs: [],
        ...guildFields(size),
        partyInfo: partyInfo(size),
        myMarketListings: listings(size),
        labyrinth: labyrinth(),
        giftNotices: [],
        userReferralBonuses: [],
        characterUpgradeMap: empty
            ? {}
            : {
                  '/buyable_upgrades/action_queue_cap_1': {
                      characterID: CHARACTER_ID,
                      upgradeHrid: '/buyable_upgrades/action_queue_cap_1',
                      count: 1,
                  },
              },
        userNameColorMap: owned(size, 'nameColorHrid', '/name_colors/blue'),
        userAvatarMap: owned(size, 'avatarHrid', '/avatars/person_default'),
        userAvatarOutfitMap: owned(size, 'avatarOutfitHrid', '/avatar_outfits/tshirt_default'),
        userAvatarBackgroundMap: owned(size, 'avatarBackgroundHrid', '/avatar_backgrounds/lightning'),
        userAvatarBorderMap: owned(size, 'avatarBorderHrid', '/avatar_borders/cherry_blossom'),
        enableAutomod: true,
        enableFullAutomod: false,
        enableGifting: true,
        serverSetting: null,
        guildInviteMap: {},
        guildInviterSharableCharacterMap: {},
        guildInviteGuildNameMap: {},
        announcementTimestamp: NEVER,
        offlineItems: empty ? [] : [{ ...itemRow(900999, '/items/log', 0, 40), offlineCount: 40 }],
        offlineSkills: empty ? [] : [{ ...characterSkills[0], offlineExperience: 5000 }],
        characterTaskTypeBlocks: [],
        blockedCharacterMap: {},
        chatHistoryByChannelMap: {},
        guildChatHistory: [],
        partyChatHistory: [],
    };
}
