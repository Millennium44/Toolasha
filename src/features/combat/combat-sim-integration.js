/**
 * Combat Simulator Integration Module
 * Injects import button on Shykai Combat Simulator page
 * Adds skill calculator box to simulation results
 *
 * Automatically fills character/party data from game into simulator
 */

import {
    constructExportObject,
    checkBridgeStamp,
    getLastBridgeIssue,
    requestFreshBattle,
    unansweredBattleWarning,
} from './combat-sim-export.js';
import config from '../../core/config.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { gmGetValue } from '../../utils/gm-traffic.js';
import dataManager from '../../core/data-manager.js';
import {
    createCalculatorUI,
    extractExpRates,
    isActivePlayerSimulated,
    showNotSimulatedNote,
} from '../combat-sim-integration/skill-calculator-ui.js';

const timerRegistry = createTimerRegistry();
const IMPORT_CONTAINER_ID = 'toolasha-import-container';
const PROFILE_WARNINGS_ID = 'toolasha-import-profile-warnings';

/**
 * Show, under the import button, the party members whose cached profiles the import could not
 * trust: none cached (left out), no gear (imported naked), or older than a day. Replaced on every
 * import and removed when there is nothing to say, so what is on screen is always this import's.
 * @param {Element} button - The import button, whose container holds the list
 * @param {Array<{level: string, text: string}>} warnings - From `constructExportObject`
 */
function showProfileWarnings(button, warnings) {
    const container = button.closest(`#${IMPORT_CONTAINER_ID}`) || button.parentElement;
    container?.querySelector(`#${PROFILE_WARNINGS_ID}`)?.remove();
    if (!container || !warnings?.length) return;

    const list = document.createElement('div');
    list.id = PROFILE_WARNINGS_ID;
    list.style.cssText = 'margin-top:6px; font-size:12px; line-height:1.4;';
    for (const warning of warnings) {
        const line = document.createElement('div');
        line.style.color = warning.level === 'stale' ? '#c9a227' : '#e0703a';
        line.textContent = `⚠ ${warning.text}`;
        list.appendChild(line);
    }
    container.appendChild(list);
}

// Skill calculator state
let calculatorObserver = null;
let calculatorUIElements = null;
// Bumped by disable(), so a startup poll still waiting from before it gives up
let generation = 0;

/**
 * Initialize combat sim integration (runs on sim page only)
 */
export function initialize() {
    disable();

    // Wait for simulator UI to load
    waitForSimulatorUI();

    // Initialize skill calculator
    initializeSkillCalculator();
}

/**
 * Disable combat sim integration and cleanup injected UI
 */
export function disable() {
    generation++;
    timerRegistry.clearAll();

    const container = document.getElementById(IMPORT_CONTAINER_ID);
    if (container) {
        container.remove();
    }

    // Cleanup skill calculator
    if (calculatorObserver) {
        calculatorObserver.disconnect();
        calculatorObserver = null;
    }

    if (calculatorUIElements?.wrapper) {
        calculatorUIElements.wrapper.remove();
    }

    calculatorUIElements = null;
}

/**
 * Wait for simulator's import/export button to appear
 */
function waitForSimulatorUI() {
    const checkInterval = setInterval(() => {
        const exportButton = document.querySelector('button#buttonImportExport');
        if (exportButton) {
            clearInterval(checkInterval);
            injectImportButton(exportButton);
        }
    }, 200);

    timerRegistry.registerInterval(checkInterval);

    // Stop checking after 10 seconds
    timerRegistry.scheduleTimeout(() => clearInterval(checkInterval), 10000);
}

/**
 * Inject "Import from Toolasha" button
 * @param {Element} exportButton - Reference element to insert after
 */
function injectImportButton(exportButton) {
    // Check if button already exists
    if (document.getElementById('toolasha-import-button')) {
        return;
    }

    // Create container div
    const container = document.createElement('div');
    container.id = IMPORT_CONTAINER_ID;
    container.style.marginTop = '10px';

    // Create import button
    const button = document.createElement('button');
    button.id = 'toolasha-import-button';
    // Include hidden text for JIGS compatibility (JIGS searches for "Import solo/group")
    button.innerHTML = 'Import from Toollennium<span style="display:none;">Import solo/group</span>';
    button.style.backgroundColor = config.COLOR_ACCENT;
    button.style.color = 'white';
    button.style.padding = '10px 20px';
    button.style.border = 'none';
    button.style.borderRadius = '4px';
    button.style.cursor = 'pointer';
    button.style.fontWeight = 'bold';
    button.style.width = '100%';

    // Add hover effect
    button.addEventListener('mouseenter', () => {
        button.style.opacity = '0.8';
    });
    button.addEventListener('mouseleave', () => {
        button.style.opacity = '1';
    });

    // Add click handler
    button.addEventListener('click', () => {
        importDataToSimulator(button);
    });

    container.appendChild(button);

    // Insert after export button's parent container
    exportButton.parentElement.parentElement.insertAdjacentElement('afterend', container);
}

/**
 * Import character/party data into simulator
 * @param {Element} button - Button element to update status
 */
async function importDataToSimulator(button) {
    try {
        // Get export data from storage
        const label = button.innerHTML;
        button.disabled = true;
        button.textContent = 'Waiting for the game tab...';
        let answered = false;
        try {
            answered = await requestFreshBattle();
        } finally {
            button.disabled = false;
            button.innerHTML = label;
        }
        const exportData = await constructExportObject();

        if (!exportData) {
            button.textContent = 'Error: No character data';
            button.style.backgroundColor = '#dc3545'; // Red
            timerRegistry.scheduleTimeout(() => {
                button.innerHTML = 'Import from Toollennium<span style="display:none;">Import solo/group</span>';
                button.style.backgroundColor = config.COLOR_ACCENT;
            }, 3000);
            console.error('[Toolasha Combat Sim] No export data available');
            // A bridge ownership mismatch (the GM storage fallback caught data written by a
            // different character's tab) gets a specific, actionable message; anything else
            // falls back to the generic "refresh the game page" guidance.
            const bridgeIssue = getLastBridgeIssue();
            alert(
                bridgeIssue ||
                    'No character data found. Please:\n1. Refresh the game page\n2. Wait for it to fully load\n3. Try again'
            );
            return;
        }

        const { exportObj, playerIDs, importedPlayerPositions, zone, isZoneDungeon, difficultyTier, isParty } =
            exportData;
        const battleWarning = answered ? null : unansweredBattleWarning();
        showProfileWarnings(button, [...(exportData.profileWarnings || []), ...(battleWarning ? [battleWarning] : [])]);

        // Step 1: Switch to Group Combat tab
        const groupTab = document.querySelector('a#group-combat-tab');
        if (groupTab) {
            groupTab.click();
        } else {
            console.warn('[Toolasha Combat Sim] Group combat tab not found');
        }

        // Small delay to let tab switch complete
        timerRegistry.scheduleTimeout(() => {
            // Step 2: Fill import field with JSON data
            const importInput = document.querySelector('input#inputSetGroupCombatAll');
            const importButton = document.querySelector('button#buttonImportSet');
            // Without both nothing reaches the sim, and it keeps whatever build it held
            if (!importInput || !importButton) {
                console.error('[Toolasha Combat Sim] Import input field or button not found');
                showImportFailed(button);
                return;
            }
            // exportObj already has JSON strings for each slot, just stringify once
            setReactInputValue(importInput, JSON.stringify(exportObj), { focus: false });

            // Step 3: Click import button
            importButton.click();

            // Step 4: Toggle dungeon mode BEFORE setting player names.
            // Toggling from 3-player to 5-player mode causes a re-render that adds
            // fresh "Player 4"/"Player 5" entries and overwrites any names already set.
            // Party play needs dungeon mode enabled to show all 5 player slots even on
            // non-dungeon zones.
            const dungeonToggle = document.querySelector('input#simDungeonToggle');
            if (dungeonToggle) {
                const needDungeon = isParty || isZoneDungeon;
                if (dungeonToggle.checked !== needDungeon) {
                    dungeonToggle.checked = needDungeon;
                    dungeonToggle.dispatchEvent(new Event('change'));
                }
            }

            // Step 5: Set player names in tabs AND labels AFTER dungeon re-render
            for (let i = 0; i < 5; i++) {
                const tab = document.querySelector(`a#player${i + 1}-tab`);
                if (tab) tab.textContent = playerIDs[i];
                const label = document.querySelector(`label[for="player${i + 1}"]`);
                if (label) label.textContent = playerIDs[i];
            }

            // Step 6: Select zone or dungeon dropdown (toggle already handled above)
            if (zone) {
                selectZone(zone, isZoneDungeon);
            }

            // Step 7: Set difficulty tier
            timerRegistry.scheduleTimeout(() => {
                // Try both input and select elements
                const difficultyElement =
                    document.querySelector('input#inputDifficulty') ||
                    document.querySelector('select#inputDifficulty') ||
                    document.querySelector('[id*="ifficulty"]');

                if (difficultyElement) {
                    const tierValue = 'T' + difficultyTier;

                    // Handle select dropdown (set by value)
                    if (difficultyElement.tagName === 'SELECT') {
                        // Try to find option by value or text
                        for (let i = 0; i < difficultyElement.options.length; i++) {
                            const option = difficultyElement.options[i];
                            if (
                                option.value === tierValue ||
                                option.value === String(difficultyTier) ||
                                option.text === tierValue ||
                                option.text.includes('T' + difficultyTier)
                            ) {
                                difficultyElement.selectedIndex = i;
                                break;
                            }
                        }
                    } else {
                        // Handle text input
                        difficultyElement.value = tierValue;
                    }

                    difficultyElement.dispatchEvent(new Event('change'));
                    difficultyElement.dispatchEvent(new Event('input'));
                } else {
                    console.warn('[Toolasha Combat Sim] Difficulty element not found');
                }
            }, 250); // Increased delay to ensure zone loads first

            // Step 8: Enable/disable player checkboxes
            for (let i = 0; i < 5; i++) {
                const checkbox = document.querySelector(`input#player${i + 1}.form-check-input.player-checkbox`);
                if (checkbox) {
                    checkbox.checked = importedPlayerPositions[i];
                    checkbox.dispatchEvent(new Event('change'));
                }
            }

            // Step 9: Set simulation time to 24 hours (standard)
            const simTimeInput = document.querySelector('input#inputSimulationTime');
            if (simTimeInput) {
                setReactInputValue(simTimeInput, '24', { focus: false });
            }

            // Step 10: Get prices (refresh market data)
            const getPriceButton = document.querySelector('button#buttonGetPrices');
            if (getPriceButton) {
                getPriceButton.click();
            }

            // Update button status
            button.textContent = '✓ Imported';
            button.style.backgroundColor = '#28a745'; // Green
            timerRegistry.scheduleTimeout(() => {
                button.innerHTML = 'Import from Toollennium<span style="display:none;">Import solo/group</span>';
                button.style.backgroundColor = config.COLOR_ACCENT;
            }, 3000);
        }, 100);
    } catch (error) {
        console.error('[Toolasha Combat Sim] Import failed:', error);
        showImportFailed(button);
    }
}

/**
 * Say on the import button that nothing was imported, then restore it.
 * @param {Element} button - The import button
 */
function showImportFailed(button) {
    button.textContent = 'Import Failed';
    button.style.backgroundColor = '#dc3545'; // Red
    timerRegistry.scheduleTimeout(() => {
        button.innerHTML = 'Import from Toollennium<span style="display:none;">Import solo/group</span>';
        button.style.backgroundColor = config.COLOR_ACCENT;
    }, 3000);
}

/**
 * Select zone or dungeon dropdown in simulator
 * Dungeon toggle is handled separately before this is called.
 * @param {string} zoneHrid - Zone action HRID
 * @param {boolean} isDungeon - Whether it's a dungeon
 */
function selectZone(zoneHrid, isDungeon) {
    if (isDungeon) {
        timerRegistry.scheduleTimeout(() => {
            const selectDungeon = document.querySelector('select#selectDungeon');
            if (selectDungeon) {
                for (let i = 0; i < selectDungeon.options.length; i++) {
                    if (selectDungeon.options[i].value === zoneHrid) {
                        selectDungeon.options[i].selected = true;
                        selectDungeon.dispatchEvent(new Event('change'));
                        break;
                    }
                }
            }
        }, 100);
    } else {
        timerRegistry.scheduleTimeout(() => {
            const selectZoneEl = document.querySelector('select#selectZone');
            if (selectZoneEl) {
                for (let i = 0; i < selectZoneEl.options.length; i++) {
                    if (selectZoneEl.options[i].value === zoneHrid) {
                        selectZoneEl.options[i].selected = true;
                        selectZoneEl.dispatchEvent(new Event('change'));
                        break;
                    }
                }
            }
        }, 100);
    }
}

/**
 * Initialize skill calculator - waits for results panel and sets up observer
 */
async function initializeSkillCalculator() {
    const started = generation;
    try {
        // Wait for sim results panel to exist
        const resultsPanel = await waitForSimResults(started);
        if (started !== generation) return;
        if (!resultsPanel) {
            console.warn('[Toolasha Combat Sim Calculator] Results panel not found');
            return;
        }

        // Wait for experience gain div to exist
        const expDiv = await waitForExpDiv(started);
        if (started !== generation) return;
        if (!expDiv) {
            console.warn('[Toolasha Combat Sim Calculator] Experience div not found');
            return;
        }

        // Apply result section highlights
        applyResultHighlights();

        // Setup mutation observer to watch for sim results
        setupSkillCalculatorObserver(expDiv, resultsPanel);
    } catch (error) {
        console.error('[Toolasha Combat Sim Calculator] Failed to initialize:', error);
    }
}

/**
 * Wait for sim results panel to appear
 * @param {number} started - The {@link generation} the wait belongs to
 * @returns {Promise<HTMLElement|null>} Results panel element
 */
async function waitForSimResults(started) {
    return new Promise((resolve) => {
        let attempts = 0;
        const maxAttempts = 100; // 10 seconds

        const check = () => {
            attempts++;

            const resultsPanel = document.getElementById('simulationResultExperienceGain')?.closest('.col-md-5');

            if (resultsPanel) {
                resolve(resultsPanel);
            } else if (attempts >= maxAttempts || started !== generation) {
                resolve(null);
            } else {
                setTimeout(check, 100);
            }
        };

        check();
    });
}

/**
 * Wait for experience gain div to appear
 * @param {number} started - The {@link generation} the wait belongs to
 * @returns {Promise<HTMLElement|null>} Experience div element
 */
async function waitForExpDiv(started) {
    return new Promise((resolve) => {
        let attempts = 0;
        const maxAttempts = 100; // 10 seconds

        const check = () => {
            attempts++;
            const expDiv = document.querySelector('#simulationResultExperienceGain');

            if (expDiv) {
                resolve(expDiv);
            } else if (attempts >= maxAttempts || started !== generation) {
                resolve(null);
            } else {
                setTimeout(check, 100);
            }
        };

        check();
    });
}

/**
 * Apply background color highlights to the three key result sections.
 */
function applyResultHighlights() {
    const highlights = [
        { id: 'simulationResultPlayerDeaths', background: '#FFEAE9' },
        { id: 'simulationResultExperienceGain', background: '#CDFFDD' },
        { id: 'simulationResultConsumablesUsed', background: '#F0F8FF' },
    ];

    for (const { id, background } of highlights) {
        const el = document.getElementById(id);
        if (el) {
            el.style.backgroundColor = background;
            el.style.color = 'black';
        }
    }
}

/**
 * Setup mutation observer to watch for sim results
 * @param {HTMLElement} expDiv - Experience gain div
 * @param {HTMLElement} resultsPanel - Results panel container
 */
function setupSkillCalculatorObserver(expDiv, resultsPanel) {
    let debounceTimer = null;

    calculatorObserver = new MutationObserver((mutations) => {
        let hasSignificantChange = false;

        for (const mutation of mutations) {
            // Check if exp div now has content (sim completed)
            if (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) {
                hasSignificantChange = true;
            }
        }

        if (hasSignificantChange) {
            // Check if exp div has actual skill data
            const rows = expDiv.querySelectorAll('.row');

            if (rows.length > 0) {
                // Debounce to avoid multiple rapid calls
                if (debounceTimer) {
                    timerRegistry.cancelTimeout(debounceTimer);
                }

                // Registered, so disable() cancels a redraw already waiting
                debounceTimer = timerRegistry.scheduleTimeout(() => {
                    handleSimResults(resultsPanel);
                }, 100);
            }
        }
    });

    calculatorObserver.observe(expDiv, {
        childList: true,
        subtree: true,
    });
}

/**
 * Extract skill levels from simulator's active player tab
 * @returns {Array|null} Character skills array matching dataManager format, or null if not found
 */
function extractSimulatorSkillLevels() {
    // The player tab structure is complex - find the actual container with the inputs
    // First, find which player tab is active
    const activeTabLink = document.querySelector('.nav-link.active[id*="player"]');

    if (!activeTabLink) {
        return null;
    }

    // Try finding the inputs by exact ID (they should be global/unique)
    const skillLevels = {
        stamina: document.querySelector('input#inputLevel_stamina')?.value,
        intelligence: document.querySelector('input#inputLevel_intelligence')?.value,
        attack: document.querySelector('input#inputLevel_attack')?.value,
        melee: document.querySelector('input#inputLevel_melee')?.value,
        defense: document.querySelector('input#inputLevel_defense')?.value,
        ranged: document.querySelector('input#inputLevel_ranged')?.value,
        magic: document.querySelector('input#inputLevel_magic')?.value,
    };

    // Check if we got valid values
    const hasValidValues = Object.values(skillLevels).some((val) => val !== undefined && val !== null);

    if (!hasValidValues) {
        return null;
    }

    // Convert to characterSkills array format (matching dataManager structure)
    const characterSkills = [
        { skillHrid: '/skills/stamina', level: Number(skillLevels.stamina) || 1, experience: 0 },
        { skillHrid: '/skills/intelligence', level: Number(skillLevels.intelligence) || 1, experience: 0 },
        { skillHrid: '/skills/attack', level: Number(skillLevels.attack) || 1, experience: 0 },
        { skillHrid: '/skills/melee', level: Number(skillLevels.melee) || 1, experience: 0 },
        { skillHrid: '/skills/defense', level: Number(skillLevels.defense) || 1, experience: 0 },
        { skillHrid: '/skills/ranged', level: Number(skillLevels.ranged) || 1, experience: 0 },
        { skillHrid: '/skills/magic', level: Number(skillLevels.magic) || 1, experience: 0 },
    ];

    return characterSkills;
}

/**
 * Handle sim results update - inject or update calculator
 * @param {HTMLElement} resultsPanel - Results panel container
 */
async function handleSimResults(resultsPanel) {
    try {
        // The page shows player 1's results when the open tab was not simulated; mixing those exp
        // rates with this tab's levels would give a time-to-level for nobody
        if (!isActivePlayerSimulated()) {
            showNotSimulatedNote(resultsPanel);
            return;
        }

        // Extract exp rates from sim results
        const expRates = extractExpRates();

        if (!expRates || Object.keys(expRates).length === 0) {
            console.warn('[Toolasha Combat Sim Calculator] No exp rates found');
            return;
        }

        // Extract skill levels from simulator's active player tab
        let characterSkills = extractSimulatorSkillLevels();

        // Fallback to real character data if simulator extraction fails
        if (!characterSkills) {
            const characterData = getCharacterDataFromStorage();

            if (!characterData) {
                console.warn('[Toolasha Combat Sim Calculator] No character data available');
                return;
            }

            characterSkills = characterData.characterSkills;
        }

        if (!characterSkills) {
            console.warn('[Toolasha Combat Sim Calculator] No character skills data');
            return;
        }

        // Get level exp table from storage (cross-domain)
        const clientData = getClientDataFromStorage();

        if (!clientData) {
            console.warn('[Toolasha Combat Sim Calculator] No client data available');
            return;
        }

        const levelExpTable = clientData.levelExperienceTable;

        if (!levelExpTable) {
            console.warn('[Toolasha Combat Sim Calculator] No level exp table');
            return;
        }

        // Convert simulator-extracted levels to experience values
        // (simulator extraction sets experience: 0, but we need actual exp for projections)
        characterSkills = characterSkills.map((skill) => {
            if (skill.experience === 0 && skill.level > 1) {
                return {
                    ...skill,
                    experience: levelExpTable[skill.level] || 0,
                };
            }
            return skill;
        });

        // Remove existing calculator if present
        const previousState = calculatorUIElements?.getState?.() ?? null;
        const existing = document.getElementById('mwi-skill-calculator');
        if (existing) {
            existing.remove();
        }

        // Create new calculator UI
        calculatorUIElements = createCalculatorUI(
            resultsPanel,
            characterSkills,
            expRates,
            levelExpTable,
            previousState
        );
    } catch (error) {
        console.error('[Toolasha Combat Sim Calculator] Failed to handle sim results:', error);
    }
}

/**
 * Get character data from dataManager (in-memory, always current).
 * Falls back to GM storage when running on the Shykai page (dataManager is empty cross-domain).
 * The GM fallback is ownership-checked (see checkBridgeStamp in combat-sim-export.js): a value
 * written by a different character's tab is refused rather than silently used for the calculator.
 * @returns {Object|null}
 */
export function getCharacterDataFromStorage() {
    const data = dataManager.characterData;
    if (data) return data;
    if (typeof GM_getValue !== 'undefined') {
        try {
            const raw = gmGetValue('toolasha_init_character_data', null);
            if (raw && checkBridgeStamp('toolasha_init_character_data', 'Character data', { enforceOwner: true })) {
                return JSON.parse(raw);
            }
            if (raw) {
                console.warn(`[Toolasha Combat Sim Calculator] ${getLastBridgeIssue()}`);
            }
        } catch {
            /* ignore */
        }
    }
    console.error('[Toolasha Combat Sim Calculator] No character data. Please refresh game page.');
    return null;
}

/**
 * Get init_client_data from dataManager (in-memory, always current).
 * Falls back to GM storage when running on the Shykai page (dataManager is empty cross-domain).
 * Client data is static game reference data shared by every character, so a writer mismatch is
 * not refused here — only staleness is checked (see checkBridgeStamp in combat-sim-export.js).
 * @returns {Object|null}
 */
export function getClientDataFromStorage() {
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
