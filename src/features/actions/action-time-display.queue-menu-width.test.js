/**
 * Width contract for the native QueuedActions edit menu.
 *
 * The game's `QueuedActions_queuedActionsEditMenu` popper declares no width, so it sizes to its
 * intrinsic content — and the widest content in it is Toolasha's own injected
 * `.mwi-queue-action-time` / `.mwi-queue-action-profit` rows, whose text ranges from `[∞]` to
 * `[1d 4h 30m · mat: 1,234] Complete at 9/6/2026, 4:15:22 PM`. Measured in a real engine the popup
 * went from 164px to 338px purely from that suffix, so the popup jumped width as the queue
 * progressed. The fix marks the menu and pins its width in CSS; these tests assert the contract
 * (the stylesheet's rules, the marker, idempotence, teardown) since happy-dom performs no layout.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null, unregistered: 0 }));
const settings = vi.hoisted(() => ({ actionQueue: true }));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {
                observerState.unregistered += 1;
            };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [],
        getActionDetails: () => null,
        getInventory: () => [],
        getInitClientData: () => ({ itemDetailMap: {} }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [],
        getEquipment: () => [],
        on: () => () => {},
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => Boolean(settings[key]),
        getSettingValue: (key, fallback) => settings[key] ?? fallback,
        COLOR_TEXT_SECONDARY: '#999',
        COLOR_TOOLTIP_INFO: '#abc',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const STYLE_ID = 'toolasha-queue-edit-menu-width-styles';
const MARKER_CLASS = 'toolasha-queue-edit-menu-enhanced';
const COMPACT_CLASS = 'toolasha-queue-edit-menu-compact';

/** The native edit-menu popper with a single queued-action row. */
function editMenu() {
    const el = document.createElement('div');
    el.className = 'QueuedActions_queuedActionsEditMenu__a';
    el.innerHTML = `
        <div class="QueuedActions_action__b">
            <div class="QueuedActions_actionText__c">
                <div class="QueuedActions_text__d">#1Chop Redwood Tree</div>
            </div>
        </div>
    `;
    document.body.appendChild(el);
    return el;
}

const styleText = () => document.getElementById(STYLE_ID)?.textContent ?? '';

describe('QueuedActions edit-menu width contract', () => {
    beforeEach(() => {
        settings.actionQueue = true;
        observerState.handler = null;
        observerState.unregistered = 0;
        document.body.innerHTML = '';
        document.head.querySelectorAll('style').forEach((el) => el.remove());
    });

    afterEach(() => {
        actionTimeDisplay.cleanupRegistry.cleanupAll();
    });

    test('one pinned preferred width replaces the intrinsic sizing that caused the 164px/338px flip', () => {
        actionTimeDisplay.initializeQueueObserver();

        expect(styleText()).toContain(`.${MARKER_CLASS} {`);
        expect(styleText()).toContain('width: min(414px, calc(100vw - 64px));');
        expect(styleText()).toContain('max-width: min(414px, 100%);');
    });

    test('the 280px native floor survives, giving way only when the box around the menu cannot fit it', () => {
        actionTimeDisplay.initializeQueueObserver();

        expect(styleText()).toContain('min-width: min(280px, 100%);');
    });

    test('constrained viewports shrink continuously via dvw with a vw fallback, not a JS measurement', () => {
        actionTimeDisplay.initializeQueueObserver();

        expect(styleText()).toContain('@supports (width: 100dvw)');
        expect(styleText()).toContain('width: min(414px, calc(100dvw - 64px));');
    });

    test('injected rows wrap inside the popup instead of widening it', () => {
        actionTimeDisplay.initializeQueueObserver();
        const css = styleText();

        expect(css).toContain(`.${MARKER_CLASS} .mwi-queue-action-time`);
        expect(css).toContain(`.${MARKER_CLASS} .mwi-queue-action-profit`);
        expect(css).toContain('white-space: normal;');
        expect(css).toContain('overflow-wrap: anywhere;');
        expect(css).toContain('min-width: 0;');
    });

    test('native queue rows can wrap and shrink before the delete button is pushed off-screen', () => {
        actionTimeDisplay.initializeQueueObserver();
        const css = styleText();

        expect(css).toContain('overflow-x: hidden;');
        expect(css).toContain(`.${MARKER_CLASS} [class*="QueuedActions_action__"]`);
        expect(css).toContain('flex-wrap: wrap;');
        expect(css).toContain(`.${MARKER_CLASS} [class*="QueuedActions_actionText"]`);
        expect(css).toContain('max-width: 100%;');
    });

    test('the text column has a zero flex-basis and the delete button stays right-aligned on wrap', () => {
        actionTimeDisplay.initializeQueueObserver();
        const css = styleText();
        const textRule = css.match(/\[class\*="QueuedActions_actionText"\] \{[^}]*\}/)?.[0] ?? '';

        expect(textRule).toContain('flex: 1 1 0%;');
        const buttonRule =
            css.match(/\[class\*="QueuedActions_action__"\] \[class\*="Button_warning__"\] \{[^}]*\}/)?.[0] ?? '';
        expect(buttonRule).toContain('margin-left: auto;');
    });

    test('the contract applies with no injected rows present at all', () => {
        actionTimeDisplay.initializeQueueObserver();
        const menu = editMenu();
        // No queued actions are matchable here, so injectQueueTimes adds nothing.
        observerState.handler(menu);

        expect(menu.classList.contains(MARKER_CLASS)).toBe(true);
        expect(menu.querySelectorAll('.mwi-queue-action-time').length).toBe(0);
    });

    test('with the queue annotations off the menu keeps its native size', () => {
        // The action bar display alone keeps this module running
        settings.actionQueue = false;
        actionTimeDisplay.initializeQueueObserver();
        const menu = editMenu();
        menu.classList.add(MARKER_CLASS);

        observerState.handler(menu);

        expect(menu.classList.contains(MARKER_CLASS)).toBe(false);
    });

    test('the marker is not duplicated when the same menu is delivered again', () => {
        actionTimeDisplay.initializeQueueObserver();
        const menu = editMenu();

        observerState.handler(menu);
        observerState.handler(menu);

        expect(menu.className.split(/\s+/).filter((c) => c === MARKER_CLASS)).toHaveLength(1);
    });

    test('the contract is scoped to the enhanced menu, never to unrelated poppers', () => {
        actionTimeDisplay.initializeQueueObserver();
        const other = document.createElement('div');
        other.className = 'MuiTooltip-popper';
        document.body.appendChild(other);

        expect(other.classList.contains(MARKER_CLASS)).toBe(false);
        // Only the box holding the marked menu may be named
        expect(styleText().replaceAll('.MuiTooltip-tooltip:has(> .', '')).not.toContain('MuiTooltip');
    });

    test('re-initializing never appends a duplicate stylesheet', () => {
        actionTimeDisplay.initializeQueueObserver();
        actionTimeDisplay.initializeQueueObserver();

        expect(document.querySelectorAll(`#${STYLE_ID}`)).toHaveLength(1);
    });

    test('teardown removes the stylesheet and unregisters the observer', () => {
        actionTimeDisplay.initializeQueueObserver();
        expect(document.getElementById(STYLE_ID)).not.toBeNull();

        actionTimeDisplay.cleanupRegistry.cleanupAll();

        expect(document.getElementById(STYLE_ID)).toBeNull();
        expect(observerState.unregistered).toBe(1);
    });

    describe('compact rows', () => {
        afterEach(() => {
            delete settings.actionQueue_compactRows;
        });

        test('are on by default and off with their setting', () => {
            actionTimeDisplay.initializeQueueObserver();
            const menu = editMenu();
            observerState.handler(menu);
            expect(menu.classList.contains(COMPACT_CLASS)).toBe(true);

            settings.actionQueue_compactRows = false;
            const plain = editMenu();
            observerState.handler(plain);
            expect(plain.classList.contains(MARKER_CLASS)).toBe(true);
            expect(plain.classList.contains(COMPACT_CLASS)).toBe(false);
        });

        test('never apply while the queue annotations are off', () => {
            settings.actionQueue = false;
            actionTimeDisplay.initializeQueueObserver();
            const menu = editMenu();
            observerState.handler(menu);
            expect(menu.classList.contains(COMPACT_CLASS)).toBe(false);
        });

        test('disabling the module takes the class off an open menu', () => {
            actionTimeDisplay.initializeQueueObserver();
            const menu = editMenu();
            observerState.handler(menu);
            actionTimeDisplay.disable();
            expect(menu.classList.contains(COMPACT_CLASS)).toBe(false);
        });

        test('put every appended figure after a full-width break, below the name and count', () => {
            actionTimeDisplay.initializeQueueObserver();
            const css = styleText();
            const scope = `.${MARKER_CLASS}.${COMPACT_CLASS}`;
            expect(css).toContain('max-width: min(540px, 100%);');
            // The game caps the tooltip box at 480px; the wider menu lifts it for this menu alone
            expect(css).toContain(`.MuiTooltip-tooltip:has(> ${scope}) {`);
            // An enhancing row's target and protection levels go below the break and are never shortened
            expect(css).toMatch(/#enhancing"\]\)[^{]*\{[^}]*order: 3;[^}]*white-space: normal;/);
            expect(css).toMatch(/QueuedActions_actionText"\]::after \{[^}]*order: 2;[^}]*flex: 0 0 100%;/);
            expect(css).toMatch(/> \[class\*="mwi-queue-"\] \{[^}]*order: 3;/);
        });
    });
});

describe('compact rows on a phone', () => {
    afterEach(() => actionTimeDisplay.cleanupRegistry.cleanupAll());

    test('keeps each figure whole, moves catalysts up and widens the delete hit area', () => {
        document.head.querySelectorAll('style').forEach((el) => el.remove());
        actionTimeDisplay.initializeQueueObserver();
        const css = styleText();

        expect(css).toContain('@media (pointer: coarse) and (max-width: 600px)');
        expect(css).toMatch(/\.mwi-queue-action-catalysts \{\s*order: 1;/);
        expect(css).toMatch(/\.mwi-queue-value-label \{\s*display: none;/);
        expect(css).toMatch(/Button_warning__"\]::after \{[^}]*inset: -6px;/);
    });

    test('puts Cash on the profit line, keeps the count by an ellipsized name and unclips the delete button', () => {
        document.head.querySelectorAll('style').forEach((el) => el.remove());
        actionTimeDisplay.initializeQueueObserver();
        const css = styleText();

        expect(css).toMatch(/\.mwi-queue-action-profit br \{\s*display: none;/);
        // On the name's own span: the game keeps the box around it a flex row, where text-overflow does nothing
        expect(css).toMatch(/\[class\*="QueuedActions_text__"\] > span:last-of-type \{[^}]*text-overflow: ellipsis;/);
        expect(css).toMatch(/:has\(> \.mwi-queue-action-profit br\) > \[class\*="mwi-queue-"\] \{\s*font-size: /);
        expect(css).toMatch(/Button_warning__"\] \{[^}]*overflow: visible !important;/);
    });

    test('each compact row name carries its full text as a title, taken off with compact rows', () => {
        settings.actionQueue = true;
        const menu = editMenu();
        const name = menu.querySelector('[class*="QueuedActions_text__"]');
        actionTimeDisplay.syncQueueMenuClasses(menu);
        expect(name.title).toBe('#1Chop Redwood Tree');

        settings.actionQueue_compactRows = false;
        actionTimeDisplay.syncQueueMenuClasses(menu);
        expect(name.hasAttribute('title')).toBe(false);
        delete settings.actionQueue_compactRows;
    });
});
