/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { state } = vi.hoisted(() => ({ state: { enabled: true } }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => state.enabled) },
}));

const { default: dataManager } = await import('../../core/data-manager.js');
const { default: hideGatheringPrompts, NAV_CSS } = await import('./hide-gathering-prompts.js');

const NAV_ID = 'mwi-hide-gathering-prompts-nav';
const TUTORIAL_ID = 'mwi-hide-gathering-prompts-tutorial';

// happy-dom cannot parse the `*|href` namespace wildcard (browsers match href and xlink:href with it), so
// matching below reads it as plain `href`, which is what the nav skill icons carry
function navLink(skill) {
    return `
        <div class="NavigationBar_navigationLink__3eAHA">
            <div class="NavigationBar_nav__3uuUl">
                <svg><use href="/static/media/skills_sprite.3bb4d936.svg#${skill}"></use></svg>
                <div class="NavigationBar_contentContainer__1x6WS">
                    <div class="NavigationBar_textContainer__7TdaI">
                        <span class="NavigationBar_label__1uH-y">${skill}</span>
                        <span class="mwi-exp-percentage">94.8%</span>
                        <span class="NavigationBar_level__3C7eR">100</span>
                    </div>
                    <div class="NavigationBar_experienceBar__2fo3Q">
                        <div class="NavigationBar_currentExperience__3GDeX"></div>
                        <span class="mwi-remaining-xp">72.57K XP left</span>
                    </div>
                </div>
            </div>
        </div>`;
}

// The declarations of every NAV_CSS rule whose selector list matches the element
function declarationsFor(element) {
    return NAV_CSS.split('}')
        .filter((rule) => rule.includes('{'))
        .filter((rule) =>
            rule
                .split('{')[0]
                .split(',')
                .some((selector) => element.matches(selector.trim().replaceAll('*|href', 'href')))
        )
        .map((rule) => rule.split('{')[1].replace(/\s+/g, ' ').trim())
        .join(' ');
}

const quest = (category, status) => [{ id: 1, category, status: `/quest_status/${status}` }];
const TUTORIAL = '/quest_category/tutorial';

/** Deliver quests_updated the way the game does: the state changes, then the deferred event fires */
function questsUpdated(characterQuests) {
    dataManager.characterQuests = characterQuests;
    dataManager.emit('quests_updated', {});
    vi.runAllTimers();
}

const tutorialStyle = () => document.getElementById(TUTORIAL_ID);

describe('hideGatheringPrompts', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        state.enabled = true;
        dataManager.characterQuests = [];
        document.head.innerHTML = '';
        // The game wraps every link in a "NavigationBar_navigationLinks" container
        document.body.innerHTML = `<div class="NavigationBar_navigationLinks__1XSSb">${[
            navLink('milking'),
            navLink('foraging'),
            navLink('woodcutting'),
            navLink('cheesesmithing'),
        ].join('')}</div>`;
    });

    afterEach(() => {
        hideGatheringPrompts.disable();
        vi.useRealTimers();
    });

    const links = () => document.querySelectorAll('[class*="NavigationBar_navigationLink__"]');

    test('adds nothing while the setting is off', () => {
        state.enabled = false;
        dataManager.characterQuests = quest(TUTORIAL, 'new');
        hideGatheringPrompts.initialize();

        expect(document.head.querySelectorAll('style')).toHaveLength(0);
        expect(dataManager.eventListeners.get('quests_updated') || []).toHaveLength(0);
    });

    test('hides the XP readouts of the gathering skills only', () => {
        hideGatheringPrompts.initialize();
        const hidden = (selector) =>
            [...links()].map((link) => declarationsFor(link.querySelector(selector)).includes('display: none'));

        expect(hidden('[class*="NavigationBar_experienceBar"]')).toEqual([true, true, true, false]);
        expect(hidden('.mwi-exp-percentage')).toEqual([true, true, true, false]);
        // The level number and label stay
        expect(hidden('[class*="NavigationBar_level"]')).toEqual([false, false, false, false]);
        expect(hidden('[class*="NavigationBar_label"]')).toEqual([false, false, false, false]);
        expect(document.getElementById(NAV_ID)).not.toBeNull();
    });

    test('blocks clicks on the gathering skill links only', () => {
        hideGatheringPrompts.initialize();

        expect([...links()].map((link) => declarationsFor(link).includes('pointer-events: none'))).toEqual([
            true,
            true,
            true,
            false,
        ]);
    });

    test('never blocks or restyles the container that holds all the links', () => {
        hideGatheringPrompts.initialize();
        const container = document.querySelector('[class*="NavigationBar_navigationLinks"]');

        expect(declarationsFor(container)).toBe('');
        expect(NAV_CSS).not.toMatch(/navigationLink"\]/);
    });

    test('removes the tutorial glow from the gathering skill links only', () => {
        hideGatheringPrompts.initialize();
        links().forEach((link) => link.classList.add('glowing'));
        const inner = links()[0].querySelector('[class*="NavigationBar_label"]');
        inner.classList.add('glowing');

        expect([...links()].map((link) => declarationsFor(link).includes('animation: none'))).toEqual([
            true,
            true,
            true,
            false,
        ]);
        expect(declarationsFor(inner)).toContain('animation: none');
    });

    test.each(['new', 'in_progress', 'completed'])('hides the tutorial quest at login while it is %s', (status) => {
        dataManager.characterQuests = quest(TUTORIAL, status);
        hideGatheringPrompts.initialize();
        expect(tutorialStyle()).not.toBeNull();
    });

    test.each(['claimed', 'discarded'])('does not hide the tutorial quest at login once it is %s', (status) => {
        dataManager.characterQuests = quest(TUTORIAL, status);
        hideGatheringPrompts.initialize();
        expect(tutorialStyle()).toBeNull();
    });

    test('does not hide a task quest, or anything for a character past the tutorial', () => {
        dataManager.characterQuests = quest('/quest_category/random_task', 'in_progress');
        hideGatheringPrompts.initialize();
        expect(tutorialStyle()).toBeNull();
    });

    test('shows the quest again when the tutorial is finished mid-session, once, however many updates', () => {
        dataManager.characterQuests = quest(TUTORIAL, 'in_progress');
        hideGatheringPrompts.initialize();
        questsUpdated(quest(TUTORIAL, 'completed'));
        questsUpdated(quest(TUTORIAL, 'completed'));
        expect(document.querySelectorAll(`#${TUTORIAL_ID}`)).toHaveLength(1);

        questsUpdated([]);
        expect(tutorialStyle()).toBeNull();
        // The nav rules stay: the setting is still on
        expect(document.getElementById(NAV_ID)).not.toBeNull();
    });

    test('disable removes the styles and the listener; a later quests_updated changes nothing', () => {
        dataManager.characterQuests = quest(TUTORIAL, 'new');
        hideGatheringPrompts.initialize();
        hideGatheringPrompts.disable();

        expect(document.head.querySelectorAll('style')).toHaveLength(0);
        expect(dataManager.eventListeners.get('quests_updated') || []).toHaveLength(0);
        questsUpdated(quest(TUTORIAL, 'new'));
        expect(document.head.querySelectorAll('style')).toHaveLength(0);
    });

    test('a character switch (disable, then initialize) re-reads the new character quests', () => {
        dataManager.characterQuests = quest(TUTORIAL, 'new');
        hideGatheringPrompts.initialize();
        expect(tutorialStyle()).not.toBeNull();

        hideGatheringPrompts.disable();
        dataManager.characterQuests = [];
        hideGatheringPrompts.initialize();
        expect(tutorialStyle()).toBeNull();
        expect(dataManager.eventListeners.get('quests_updated')).toHaveLength(1);
    });

    test('initializing twice does not stack listeners or styles', () => {
        dataManager.characterQuests = quest(TUTORIAL, 'new');
        hideGatheringPrompts.initialize();
        hideGatheringPrompts.initialize();

        expect(dataManager.eventListeners.get('quests_updated')).toHaveLength(1);
        expect(document.querySelectorAll(`#${NAV_ID}`)).toHaveLength(1);
        expect(document.querySelectorAll(`#${TUTORIAL_ID}`)).toHaveLength(1);
    });
});
