/**
 * Character Card Button
 * Provides View Card functionality that opens character sheet in new tab.
 * The button itself is rendered in the combat score panel template (combat-score.js).
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { buildCharacterSheetLink } from './character-sheet.js';
import { calculateCombatScore } from './score-calculator.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import { resolveLoadoutTalismans } from '../../utils/talisman-bonuses.js';
import { BUTTON_LOOK } from '../../utils/game-look.js';

const PROFILE_MODAL_SELECTOR = '.SharableProfile_modal__2OmCQ';

/**
 * Convert combatConsumables array to actionTypeFoodSlotsMap/actionTypeDrinkSlotsMap format
 * @param {Array} combatConsumables - Array of consumable items from profile data
 * @param {Object} clientData - Init client data for item type lookups
 * @returns {Object} Object with actionTypeFoodSlotsMap and actionTypeDrinkSlotsMap
 */
function convertCombatConsumablesToSlots(combatConsumables, clientData) {
    const foodSlots = [];
    const drinkSlots = [];

    // Separate food and drinks (matching combat sim logic)
    combatConsumables.forEach((consumable) => {
        const itemHrid = consumable.itemHrid;

        // Check if it's a drink
        const isDrink =
            itemHrid.includes('coffee') ||
            itemHrid.includes('tea') ||
            clientData?.itemDetailMap?.[itemHrid]?.tags?.includes('drink');

        if (isDrink && drinkSlots.length < 3) {
            drinkSlots.push({ itemHrid });
        } else if (!isDrink && foodSlots.length < 3) {
            foodSlots.push({ itemHrid });
        }
    });

    // Pad to 4 slots (3 used + 1 null)
    while (foodSlots.length < 4) foodSlots.push(null);
    while (drinkSlots.length < 4) drinkSlots.push(null);

    return {
        actionTypeFoodSlotsMap: {
            '/action_types/combat': foodSlots,
        },
        actionTypeDrinkSlotsMap: {
            '/action_types/combat': drinkSlots,
        },
    };
}

/**
 * The character name the native profile modal currently shows. The game may keep the same modal
 * root while another profile is opened into it, so root identity alone cannot tell profiles apart.
 * @param {Element|null} modal - Profile modal root
 * @returns {string} Trimmed displayed name ('' when there is no name node)
 */
function readDisplayedProfileName(modal) {
    const nameEl = modal?.querySelector?.('[class*="CharacterName_characterName"]');
    return (nameEl?.textContent || '').trim();
}

/**
 * The current character's guild shrine levels as held now. `characterData.characterGuildBuffMap` is the
 * login snapshot; later guild messages and the stored copy update `dataManager.characterGuildBuffMap`
 * only, which is what the Build Score tile scores (see build-score-row.js `ownProfileData`).
 * @param {Object} characterData - The current character's data
 * @returns {Object|undefined}
 */
function liveGuildBuffMap(characterData) {
    const live = dataManager.characterGuildBuffMap;
    return live && Object.keys(live).length > 0 ? live : characterData?.characterGuildBuffMap;
}

/**
 * Handle View Card button click - opens character sheet in new tab
 * @param {Object} profileData - Profile data from WebSocket (profile_shared event)
 * @param {Object} [options]
 * @param {boolean} [options.open=true] - false builds the link without opening a tab (console live checks)
 * @returns {Promise<string|undefined>} The card link, or undefined when none was built
 */
export async function handleViewCardClick(profileData, { open = true } = {}) {
    try {
        const clientData = dataManager.getInitClientData();

        // Determine if viewing own profile or someone else's
        let characterData = null;

        // If we have profile data from profile_shared event, use it (other player)
        if (profileData?.profile) {
            characterData = profileData.profile;
        }
        // Otherwise use own character data from dataManager
        else if (dataManager.characterData) {
            characterData = {
                ...dataManager.characterData,
                characterGuildBuffMap: liveGuildBuffMap(dataManager.characterData),
            };
        }

        if (!characterData) {
            console.error('[CharacterCardButton] No character data available');
            return;
        }

        // Determine consumables data source
        let consumablesData = null;

        // If viewing own profile, use own character data (has actionTypeFoodSlotsMap/actionTypeDrinkSlotsMap)
        if (!profileData?.profile) {
            consumablesData = dataManager.characterData;
        }
        // If viewing other player, check if they have combatConsumables (only visible in party)
        else if (characterData.combatConsumables && characterData.combatConsumables.length > 0) {
            // Convert combatConsumables array to expected format
            consumablesData = convertCombatConsumablesToSlots(characterData.combatConsumables, clientData);
        }
        // Otherwise leave consumables empty (can't see other player's consumables outside party)

        // Find the profile modal for fallback. Identity is captured before the score await so a
        // closed modal, another profile, or a character swap during it drops the result.
        const _modal = document.querySelector(PROFILE_MODAL_SELECTOR);
        const startCharacterId = dataManager.getCurrentCharacterId?.() ?? null;
        const startDisplayedName = readDisplayedProfileName(_modal);

        // Calculate combat score
        let combatScore = null;
        try {
            // Another player's payload lists its own slotted talismans; your own build's are read here
            const scoreResult = await calculateCombatScore(
                profileData || {
                    profile: {
                        ...characterData,
                        slottedTalismans: dataManager.hasTalismansLoaded?.()
                            ? dataManager.getSlottedTalismans()
                            : undefined,
                    },
                }
            );
            combatScore = scoreResult?.total || null;
        } catch (error) {
            console.warn('[CharacterCardButton] Failed to calculate combat score:', error);
        }

        // The profile this click was for is gone: the modal closed, a different profile's modal
        // replaced it, or the player switched characters. Opening a tab now would show the wrong card.
        if (
            (_modal && document.querySelector(PROFILE_MODAL_SELECTOR) !== _modal) ||
            (_modal && readDisplayedProfileName(_modal) !== startDisplayedName) ||
            (dataManager.getCurrentCharacterId?.() ?? null) !== startCharacterId
        ) {
            return;
        }

        // A shared profile omits the learned list/loadouts even when it is ours.
        // Enrich only on a verified id match, never on the displayed name. Keep
        // this export-only data out of the build score and equipped ability list.
        const profileCharacterId =
            characterData.sharableCharacter?.id ||
            characterData.character?.id ||
            characterData.characterSkills?.[0]?.characterID;
        const ownCharacter = dataManager.characterData;
        const isOwnProfile =
            profileData?.profile &&
            startCharacterId != null &&
            profileCharacterId != null &&
            String(profileCharacterId) === String(startCharacterId) &&
            String(ownCharacter?.character?.id) === String(startCharacterId);
        const cardCharacterData = isOwnProfile
            ? {
                  ...characterData,
                  characterAbilities: ownCharacter.characterAbilities,
                  characterLoadoutMap: ownCharacter.characterLoadoutMap,
              }
            : characterData;

        // Own talismans only for the worn build or a verified own profile; another player's card carries what
        // their profile lists and nothing otherwise. A live card is a combat card.
        const useOwnTalismans = (!profileData?.profile || isOwnProfile) && dataManager.hasTalismansLoaded();
        const talismans = useOwnTalismans ? dataManager.getCharacterTalismans() : characterData.slottedTalismans;

        // Build character sheet link using cached data (preferred) or DOM fallback
        const url = buildCharacterSheetLink(
            _modal,
            'https://tib-san.gitlab.io/mwi-character-sheet/',
            cardCharacterData,
            clientData,
            consumablesData,
            combatScore,
            { includeLoadoutAuras: config.getSetting('characterCard_extraAuras') === true, talismans }
        );

        // Open in new tab
        if (open) window.open(url, '_blank', 'noopener');
        return url;
    } catch (error) {
        console.error('[CharacterCardButton] Failed to open character card:', error);
    }
}

/**
 * Handle View Card click using a saved loadout snapshot for equipment/abilities/food.
 * Skills, housing, achievements, and cosmetics are always taken from live character data.
 * @param {string} snapshotName - Name of the loadout snapshot to use (fallback when no id is given)
 * @param {string|number} [snapshotId] - Stable snapshot id; duplicate names are allowed, so the id wins
 * @param {Object} [options]
 * @param {boolean} [options.open=true] - false builds the link without opening a tab (console live checks)
 * @returns {Promise<string|undefined>} The card link, or undefined when none was built
 */
export async function handleViewCardFromSnapshot(snapshotName, snapshotId, { open = true } = {}) {
    try {
        const clientData = dataManager.getInitClientData();
        const characterData = dataManager.characterData;

        if (!characterData) {
            console.error('[CharacterCardButton] No character data available');
            return;
        }

        const startCharacterId = dataManager.getCurrentCharacterId?.() ?? null;
        const allSnapshots = loadoutSnapshot.getAllSnapshots();
        const hasId = snapshotId !== undefined && snapshotId !== null && snapshotId !== '';
        const snapshot =
            (hasId ? allSnapshots.find((s) => String(s.id) === String(snapshotId)) : null) ||
            allSnapshots.find((s) => s.name === snapshotName);
        if (!snapshot) {
            console.error('[CharacterCardButton] Snapshot not found:', snapshotName);
            return;
        }

        // Build wearableItemMap: cosmetic slots from characterItems + combat equipment from snapshot
        const wearableItemMap = {};
        const COSMETIC_LOCATIONS = new Set([
            '/item_locations/avatar',
            '/item_locations/outfit',
            '/item_locations/chat_icon',
        ]);
        for (const item of characterData.characterItems || []) {
            if (COSMETIC_LOCATIONS.has(item.itemLocationHrid)) {
                wearableItemMap[item.itemLocationHrid] = {
                    itemLocationHrid: item.itemLocationHrid,
                    itemHrid: item.itemHrid,
                    enhancementLevel: item.enhancementLevel || 0,
                };
            }
        }
        // Resolved rather than stored: a loadout in "highest owned" mode wears
        // the best copy owned now, and the card would otherwise show the level
        // the loadout happened to be saved at
        for (const equip of loadoutSnapshot.resolveEquipment(snapshot)) {
            wearableItemMap[equip.itemLocationHrid] = {
                itemLocationHrid: equip.itemLocationHrid,
                itemHrid: equip.itemHrid,
                enhancementLevel: equip.enhancementLevel || 0,
            };
        }

        // Build ability level lookup from current character data (levels are
        // character-scoped, not loadout-scoped). characterAbilities holds every
        // learned ability; combatUnit.combatAbilities only the equipped ones —
        // using only the latter showed level 1 for any unequipped ability
        const abilityLevelMap = {};
        for (const ab of characterData.characterAbilities || []) {
            if (ab.abilityHrid) abilityLevelMap[ab.abilityHrid] = ab.level || 1;
        }
        for (const ab of characterData.combatUnit?.combatAbilities || []) {
            if (ab.abilityHrid) abilityLevelMap[ab.abilityHrid] = ab.level || abilityLevelMap[ab.abilityHrid] || 1;
        }

        // Map snapshot abilities to the format buildSegmentsFromCharacterData expects
        const equippedAbilities = snapshot.abilities.map((ab) => ({
            abilityHrid: ab.abilityHrid,
            level: abilityLevelMap[ab.abilityHrid] || 1,
        }));

        // Build food/drink consumables in the format formatFoodData expects
        const consumablesData = {
            actionTypeFoodSlotsMap: {
                '/action_types/combat': snapshot.food.map((f) => (f.itemHrid ? { itemHrid: f.itemHrid } : null)),
            },
            actionTypeDrinkSlotsMap: {
                '/action_types/combat': snapshot.drinks.map((d) => (d.itemHrid ? { itemHrid: d.itemHrid } : null)),
            },
        };

        // Synthetic character data: base character with snapshot overrides for equipment and abilities.
        // Setting characterItems to undefined forces buildSegmentsFromCharacterData to use wearableItemMap.
        const syntheticCharacterData = {
            ...characterData,
            characterGuildBuffMap: liveGuildBuffMap(characterData),
            wearableItemMap,
            equippedAbilities,
            characterItems: undefined,
        };

        // Calculate combat score using snapshot equipment
        let combatScore = null;
        try {
            // The loadout's talismans, as the card itself shows, not the ones slotted now
            const scoreResult = await calculateCombatScore({
                profile: {
                    ...syntheticCharacterData,
                    slottedTalismans: dataManager.hasTalismansLoaded?.()
                        ? resolveLoadoutTalismans(snapshot.talismanIdMap, dataManager.getCharacterTalismans())
                        : undefined,
                },
            });
            combatScore = scoreResult?.total || null;
        } catch (error) {
            console.warn('[CharacterCardButton] Failed to calculate combat score for snapshot:', error);
        }

        // Character swapped during the score await: the snapshot belongs to the previous character
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== startCharacterId) return;

        const url = buildCharacterSheetLink(
            null,
            'https://tib-san.gitlab.io/mwi-character-sheet/',
            syntheticCharacterData,
            clientData,
            consumablesData,
            combatScore,
            // Skilling (including All Skills) loadouts have no abilities; extra combat auras there would read
            // as part of a gathering or crafting build. Only a combat loadout's card gets them.
            {
                includeLoadoutAuras:
                    config.getSetting('characterCard_extraAuras') === true &&
                    snapshot.actionTypeHrid === '/action_types/combat',
                // The loadout's own talismans, to go with its own belt, never the ones slotted now. A skilling
                // loadout's card shows the skilling ones it names.
                talismans: resolveLoadoutTalismans(snapshot.talismanIdMap, dataManager.getCharacterTalismans()),
                combatTalismansOnly: snapshot.actionTypeHrid === '/action_types/combat',
            }
        );

        if (open) window.open(url, '_blank', 'noopener');
        return url;
    } catch (error) {
        console.error('[CharacterCardButton] Failed to open character card from snapshot:', error);
    }
}

/**
 * CharacterCardButton class - minimal feature registry interface.
 * The View Card button is now rendered directly in the combat score panel template.
 */
class CharacterCardButton {
    constructor() {
        this.isActive = false;
        this.isInitialized = false;
    }

    /**
     * Setup settings listeners for color changes
     */
    setupSettingListener() {
        config.onSettingChange('characterCard', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });
    }

    /**
     * The card link for the current character, or for one of its saved loadouts, without opening a tab.
     * For console live checks (`Toolasha.debug.cardLink`); builds exactly what the buttons would open.
     * @param {string|number} [loadout] - A saved loadout's id or name; omitted = the character as worn
     * @returns {Promise<string|null>}
     */
    async cardLink(loadout) {
        const url =
            loadout === undefined || loadout === null || loadout === ''
                ? await handleViewCardClick(undefined, { open: false })
                : await handleViewCardFromSnapshot(String(loadout), loadout, { open: false });
        return url ?? null;
    }

    /**
     * Initialize character card button feature
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('characterCard')) {
            return;
        }

        this.isInitialized = true;
        this.isActive = true;
    }

    /**
     * Put the existing button back to the game's blue. The accent color no longer paints it, but a
     * change of accent still lands here, and must not leave the button in a color it never had.
     */
    refresh() {
        const button = document.getElementById('mwi-character-card-btn');
        if (button) {
            button.style.background = BUTTON_LOOK.primary.rest;
        }
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            // Remove button from DOM if present
            const button = document.getElementById('mwi-character-card-btn');
            if (button) {
                button.remove();
            }

            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Character Card Button] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const characterCardButton = new CharacterCardButton();
characterCardButton.setupSettingListener();

export default characterCardButton;
