/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ registrations: [], mutationWatchers: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getInitClientData: vi.fn(() => ({
            itemDetailMap: { '/items/gator_vest': { itemLevel: 1 } },
        })),
    },
}));

const settings = vi.hoisted(() => ({ autoProtect: false }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn((key) => key === 'enhanceSim_autoProtectFrom' && settings.autoProtect),
        getSettingValue: vi.fn((_key, fallback) => fallback),
        onSettingChange: vi.fn(() => () => {}),
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((_name, classNames, callback) => {
            state.registrations.push({ classNames, callback });
            return vi.fn();
        }),
        onReady: vi.fn(() => vi.fn()),
    },
}));

const ledgerListeners = vi.hoisted(() => []);
vi.mock('../../utils/inventory-reservations.js', async (importOriginal) => ({
    ...(await importOriginal()),
    onReservationsChanged: (listener) => {
        ledgerListeners.push(listener);
        return () => {};
    },
}));
vi.mock('./enhancement-display.js', () => ({
    displayEnhancementStats: vi.fn(),
    getProtectionItemFromUI: vi.fn(),
}));
vi.mock('./enhance-expected-actions-button.js', () => ({
    syncExpectedActionsButton: vi.fn(),
    removeExpectedActionsButton: vi.fn(),
}));
vi.mock('./profit-display.js', () => ({
    displayGatheringProfit: vi.fn(),
    displayProductionProfit: vi.fn(),
}));
vi.mock('../../utils/dom.js', () => ({ getOriginalText: vi.fn() }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: vi.fn((target, callback) => {
        const watcher = { target, callback, unwatch: vi.fn() };
        state.mutationWatchers.push(watcher);
        return watcher.unwatch;
    }),
}));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: vi.fn(() => ({
        clearAll: vi.fn(),
        registerTimeout: vi.fn(),
        scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
        cancelTimeout: (id) => clearTimeout(id),
    })),
}));
vi.mock('./action-filter.js', () => ({ default: { initialize: vi.fn(), cleanup: vi.fn(), registerPanel: vi.fn() } }));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: vi.fn(),
    getItemHridFromName: vi.fn(() => '/items/gator_vest'),
    getActionHridFromFiber: vi.fn(() => null),
    getItemHridFromIconHref: vi.fn(() => null),
    getIconHref: vi.fn(() => null),
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    onActionTile: vi.fn(() => vi.fn()),
    onDetailPanel: vi.fn(() => vi.fn()),
    PANEL_SELECTOR: '[class*="SkillActionDetail_skillActionDetail"]',
    resolveDetailPanel: vi.fn(() => ({})),
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: vi.fn() }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: vi.fn() }));

const { createMutationWatcher } = await import('../../utils/dom-observer-helpers.js');
const { getProtectionItemFromUI, displayEnhancementStats } = await import('./enhancement-display.js');
const { syncExpectedActionsButton } = await import('./enhance-expected-actions-button.js');
const dataManager = (await import('../../core/data-manager.js')).default;
const { getEnhancingParams } = await import('../../utils/enhancement-config.js');
const { getItemHridFromName, getItemHridFromIconHref, getIconHref } = await import('../../utils/game-lookups.js');
const { calculateEnhancementPath } = await import('../enhancement/tooltip-enhancement.js');
const { initActionPanelObserver, disablePanelObserver } = await import('./panel-observer.js');

function buildEnhancingPanel() {
    const panel = document.createElement('div');
    panel.className = 'SkillActionDetail_enhancingComponent__17bOx';

    const output = document.createElement('div');
    output.className = 'SkillActionDetail_enhancingOutput__VPHbY';
    output.appendChild(document.createElement('img'));

    const name = document.createElement('div');
    name.className = 'Item_name__2C42x';
    name.textContent = 'Gator Vest';
    output.appendChild(name);
    panel.appendChild(output);
    return panel;
}

function enhancingCallback() {
    return state.registrations.find(({ classNames }) => classNames === 'SkillActionDetail_enhancingComponent__17bOx')
        .callback;
}

describe('late-rendered enhancement protection slot', () => {
    beforeEach(() => {
        state.registrations = [];
        state.mutationWatchers = [];
        settings.autoProtect = false;
        vi.clearAllMocks();
        initActionPanelObserver();
    });

    afterEach(() => {
        vi.useRealTimers();
        disablePanelObserver();
        document.body.innerHTML = '';
    });

    test('initializes and cleans up equipment output warnings with the action observer', async () => {
        const { onDetailPanel } = await import('../../utils/action-panel-helper.js');
        // The warnings, and the profit redraw of a panel switched to another action
        expect(onDetailPanel).toHaveBeenCalledTimes(2);
        const detached = onDetailPanel.mock.results.map((result) => result.value);
        disablePanelObserver();
        for (const detach of detached) expect(detach).toHaveBeenCalledOnce();
    });

    test('going back to the Enhance tab redraws a calculator left up from the Current Action tab', async () => {
        vi.useFakeTimers();
        const modal = document.createElement('div');
        modal.innerHTML =
            '<button role="tab" aria-selected="true">Enhance</button>' +
            '<button role="tab" aria-selected="false" tabindex="-1">Current Action</button>';
        const panel = buildEnhancingPanel();
        modal.appendChild(panel);
        document.body.appendChild(modal);
        getItemHridFromName.mockReturnValue('/items/gator_vest');
        enhancingCallback()(panel);
        await vi.advanceTimersByTimeAsync(0);
        const stale = document.createElement('div');
        stale.id = 'mwi-enhancement-stats';
        panel.appendChild(stale);
        displayEnhancementStats.mockClear();

        modal.querySelector('button').click();
        await vi.advanceTimersByTimeAsync(100);

        expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
    });

    test('a translated item name resolves through the output icon, not the name', async () => {
        // The Chinese client names the item "鳄鱼皮背心"; only the icon sprite is language-independent
        getItemHridFromName.mockImplementation((name) => (name === 'Gator Vest' ? '/items/gator_vest' : null));
        getIconHref.mockReturnValueOnce('/static/media/items_sprite.0a1b2c.svg#gator_vest');
        getItemHridFromIconHref.mockImplementationOnce((href) =>
            href.endsWith('#gator_vest') ? '/items/gator_vest' : null
        );
        const panel = buildEnhancingPanel();
        panel.querySelector('.Item_name__2C42x').textContent = '鳄鱼皮背心';

        await enhancingCallback()(panel);

        expect(panel.dataset.mwiItemHrid).toBe('/items/gator_vest');
    });

    test('an icon-less item still resolves by its English name', async () => {
        getItemHridFromName.mockImplementation((name) => (name === 'Gator Vest' ? '/items/gator_vest' : null));
        const panel = buildEnhancingPanel();

        await enhancingCallback()(panel);

        expect(getItemHridFromIconHref).toHaveBeenCalledWith(null);
        expect(panel.dataset.mwiItemHrid).toBe('/items/gator_vest');
    });

    test('does not mark observer setup complete before the protection slot exists', async () => {
        const panel = buildEnhancingPanel();

        await enhancingCallback()(panel);

        expect(panel.dataset.mwiProtectObserverAdded).toBeUndefined();
    });

    test('retries on a later panel pass and attaches once the real slot renders', async () => {
        const panel = buildEnhancingPanel();
        const callback = enhancingCallback();
        await callback(panel);

        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);
        await callback(panel);

        expect(panel.dataset.mwiProtectObserverAdded).toBe('true');
        expect(createMutationWatcher.mock.calls.filter(([target]) => target === protectionContainer)).toHaveLength(1);
    });

    test('the panel watcher notices the protection slot when it alone renders late', async () => {
        const panel = buildEnhancingPanel();
        await enhancingCallback()(panel);
        const panelWatcher = state.mutationWatchers.find(({ target }) => target === panel);

        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);
        panelWatcher.callback([{ type: 'childList', addedNodes: [protectionContainer] }]);

        expect(createMutationWatcher.mock.calls.filter(([target]) => target === protectionContainer)).toHaveLength(1);
    });

    test('disabling the observer removes the calculator phone-layout stylesheet', () => {
        const style = document.createElement('style');
        style.id = 'mwi-enhancement-mobile-layout';
        document.head.appendChild(style);

        disablePanelObserver();

        expect(document.getElementById('mwi-enhancement-mobile-layout')).toBeNull();
    });

    test('re-enabling on a reused panel reattaches the panel and protection watchers', async () => {
        const panel = buildEnhancingPanel();
        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);

        await enhancingCallback()(panel);
        disablePanelObserver();
        state.registrations = [];
        initActionPanelObserver();
        await enhancingCallback()(panel);

        expect(createMutationWatcher.mock.calls.filter(([target]) => target === panel)).toHaveLength(2);
        expect(createMutationWatcher.mock.calls.filter(([target]) => target === protectionContainer)).toHaveLength(2);
    });

    test('moves the protection watcher when React replaces the slot in a reused panel', async () => {
        const panel = buildEnhancingPanel();
        const firstContainer = document.createElement('div');
        firstContainer.className = 'SkillActionDetail_protectionItemInputContainer__first';
        panel.appendChild(firstContainer);
        const callback = enhancingCallback();
        await callback(panel);
        const firstWatcher = state.mutationWatchers.find(({ target }) => target === firstContainer);

        const replacement = document.createElement('div');
        replacement.className = 'SkillActionDetail_protectionItemInputContainer__replacement';
        firstContainer.replaceWith(replacement);
        await callback(panel);

        expect(firstWatcher.unwatch).toHaveBeenCalledTimes(1);
        expect(createMutationWatcher.mock.calls.filter(([target]) => target === replacement)).toHaveLength(1);
    });

    test('a protection-slot change uses the item currently selected in a reused panel', async () => {
        vi.useFakeTimers();
        settings.autoProtect = true;
        getProtectionItemFromUI.mockReturnValue('/items/mirror_of_protection');
        getEnhancingParams.mockReturnValue({});
        calculateEnhancementPath.mockReturnValue({ optimalStrategy: { protectFrom: 5 } });
        const panel = buildEnhancingPanel();
        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);
        const targetLabel = document.createElement('label');
        targetLabel.textContent = 'Target Level';
        const targetWrapper = document.createElement('div');
        const targetInput = document.createElement('input');
        targetInput.type = 'number';
        targetInput.value = '10';
        targetWrapper.append(targetLabel, targetInput);
        const protectLabel = document.createElement('label');
        protectLabel.textContent = 'Protect From Level';
        const protectWrapper = document.createElement('div');
        const protectInput = document.createElement('input');
        protectInput.type = 'number';
        protectWrapper.append(protectLabel, protectInput);
        panel.append(targetWrapper, protectWrapper);

        await enhancingCallback()(panel);
        panel.dataset.mwiItemHrid = '/items/griffin_tunic';
        const slotWatcher = state.mutationWatchers.find(({ target }) => target === protectionContainer);
        slotWatcher.callback([]);
        await vi.advanceTimersByTimeAsync(300);

        expect(calculateEnhancementPath).toHaveBeenLastCalledWith('/items/griffin_tunic', 10, {});
        vi.useRealTimers();
    });

    test('a protection-slot change redraws the E button with the autofill setting off', async () => {
        vi.useFakeTimers();
        settings.autoProtect = false;
        const panel = buildEnhancingPanel();
        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);

        await enhancingCallback()(panel);
        syncExpectedActionsButton.mockClear();
        state.mutationWatchers.find(({ target }) => target === protectionContainer).callback([]);
        await vi.advanceTimersByTimeAsync(300);

        expect(syncExpectedActionsButton).toHaveBeenCalledWith(panel, '/items/gator_vest');
        vi.useRealTimers();
    });

    test('emptying the protection slot redraws the Costs table with autofill off', async () => {
        vi.useFakeTimers();
        settings.autoProtect = false;
        const panel = buildEnhancingPanel();
        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);

        await enhancingCallback()(panel);
        displayEnhancementStats.mockClear();
        // The slot is emptied: the autofill reads no protection item and writes nothing
        getProtectionItemFromUI.mockReturnValue(null);
        state.mutationWatchers.find(({ target }) => target === protectionContainer).callback([]);
        await vi.advanceTimersByTimeAsync(300);
        await vi.advanceTimersByTimeAsync(500);

        expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
        vi.useRealTimers();
    });

    test('disable cancels a pending protection-slot retry', async () => {
        vi.useFakeTimers();
        settings.autoProtect = true;
        const panel = buildEnhancingPanel();
        const protectionContainer = document.createElement('div');
        protectionContainer.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
        panel.appendChild(protectionContainer);

        await enhancingCallback()(panel);
        getProtectionItemFromUI.mockClear();
        state.mutationWatchers.find(({ target }) => target === protectionContainer).callback([]);
        disablePanelObserver();
        await vi.advanceTimersByTimeAsync(300);

        expect(getProtectionItemFromUI).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    describe('the calculator follows what the character runs on', () => {
        // The costs table reads Conservation off the gear in force. Starting an enhance on "No Loadout" puts the
        // worn talisman in force with no equipment change, so only the action and talisman messages announce it
        test.each(['actions_updated', 'talismans_updated'])('%s redraws the open calculator', async (event) => {
            vi.useFakeTimers();
            const panel = buildEnhancingPanel();
            panel.dataset.mwiItemHrid = '/items/gator_vest';
            document.body.appendChild(panel);
            displayEnhancementStats.mockClear();

            // Other modules listen to the same message too; fire every listener as the emitter does
            const handlers = dataManager.on.mock.calls.filter(([name]) => name === event).map(([, fn]) => fn);
            expect(handlers.length).toBeGreaterThan(0);
            for (const handler of handlers) handler({});
            await vi.advanceTimersByTimeAsync(1000);

            expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
            vi.useRealTimers();
        });

        const fire = (event) => {
            for (const [name, fn] of dataManager.on.mock.calls) if (name === event) fn({});
        };

        test('a change to the reservations redraws the calculator', async () => {
            vi.useFakeTimers();
            const panel = buildEnhancingPanel();
            document.body.appendChild(panel);
            await enhancingCallback()(panel);
            displayEnhancementStats.mockClear();
            ledgerListeners.at(-1)();
            await vi.advanceTimersByTimeAsync(1000);

            expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
            vi.useRealTimers();
        });

        test('an item taken out of the panel is not drawn again by the next message', async () => {
            vi.useFakeTimers();
            const panel = buildEnhancingPanel();
            document.body.appendChild(panel);
            await enhancingCallback()(panel);
            expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');

            panel.querySelector('.SkillActionDetail_enhancingOutput__VPHbY').replaceChildren();
            await enhancingCallback()(panel);
            displayEnhancementStats.mockClear();
            syncExpectedActionsButton.mockClear();
            fire('items_updated');
            await vi.advanceTimersByTimeAsync(1000);

            expect(displayEnhancementStats).not.toHaveBeenCalled();
            expect(syncExpectedActionsButton).not.toHaveBeenCalledWith(panel, '/items/gator_vest');
        });

        test('nor when the game drops the whole outputs section with the item', async () => {
            vi.useFakeTimers();
            const panel = buildEnhancingPanel();
            document.body.appendChild(panel);
            await enhancingCallback()(panel);

            // As the game does it (read live 2026-12-12), and with no redraw of the panel in between
            panel.querySelector('div.SkillActionDetail_enhancingOutput__VPHbY').remove();
            displayEnhancementStats.mockClear();
            syncExpectedActionsButton.mockClear();
            fire('items_updated');
            await vi.advanceTimersByTimeAsync(1000);

            expect(displayEnhancementStats).not.toHaveBeenCalled();
            expect(syncExpectedActionsButton).not.toHaveBeenCalledWith(panel, '/items/gator_vest');
            expect(panel.dataset.mwiItemHrid).toBeUndefined();
        });

        describe('an item the game has no artwork for (Taurus Slasher on the test server, read live 2026-12-18)', () => {
            const NAMES = { 'Gator Vest': '/items/gator_vest', 'Griffin Tunic': '/items/griffin_tunic' };
            const textOnlyPanel = () => {
                const panel = buildEnhancingPanel();
                panel.querySelector('img').remove();
                const level = document.createElement('div');
                level.className = 'Item_enhancementLevel__19g-e';
                level.textContent = '+10';
                panel.querySelector('.SkillActionDetail_enhancingOutput__VPHbY').appendChild(level);
                document.body.appendChild(panel);
                return panel;
            };
            beforeEach(() => {
                vi.useFakeTimers();
                getItemHridFromName.mockImplementation((name) => NAMES[name] || null);
                dataManager.getInitClientData.mockReturnValue({
                    itemDetailMap: { '/items/gator_vest': {}, '/items/griffin_tunic': {} },
                });
            });

            test('draws the calculator and the E button, and the next message keeps them', async () => {
                const panel = textOnlyPanel();
                await enhancingCallback()(panel);
                expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
                expect(syncExpectedActionsButton).toHaveBeenLastCalledWith(panel, '/items/gator_vest');

                displayEnhancementStats.mockClear();
                fire('items_updated');
                await vi.advanceTimersByTimeAsync(1000);
                expect(displayEnhancementStats).toHaveBeenCalledWith(panel, '/items/gator_vest');
            });

            test('another such item, where only the text of the name changes, replaces it', async () => {
                const panel = textOnlyPanel();
                await enhancingCallback()(panel);
                const { callback } = state.mutationWatchers.find(({ target }) => target === panel);
                const options = createMutationWatcher.mock.calls.find(([target]) => target === panel)[2];
                expect(options.characterData).toBe(true);

                const text = panel.querySelector('.Item_name__2C42x').firstChild;
                text.nodeValue = 'Griffin Tunic';
                displayEnhancementStats.mockClear();
                callback([{ type: 'characterData', target: text }]);
                await vi.advanceTimersByTimeAsync(1000);
                expect(panel.dataset.mwiItemHrid).toBe('/items/griffin_tunic');
                expect(displayEnhancementStats.mock.calls.map(([, hrid]) => hrid)).not.toContain('/items/gator_vest');
            });

            test('the Protection slot redraws for another name, not for its count ticking down', async () => {
                const panel = textOnlyPanel();
                const slot = document.createElement('div');
                slot.className = 'SkillActionDetail_protectionItemInputContainer__abc123';
                slot.innerHTML =
                    '<div class="Item_count__1HVvv">45</div><div class="Item_name__2C42x">Gator Vest</div>' +
                    '<div class="Item_enhancementLevel__19g-e">+9</div>';
                panel.appendChild(slot);
                await enhancingCallback()(panel);
                await vi.advanceTimersByTimeAsync(1000);
                const { callback } = state.mutationWatchers.find(({ target }) => target === slot);
                const redrawnAfter = async (selector) => {
                    displayEnhancementStats.mockClear();
                    callback([{ type: 'characterData', target: slot.querySelector(selector).firstChild }]);
                    await vi.advanceTimersByTimeAsync(1000);
                    return displayEnhancementStats.mock.calls.length > 0;
                };
                expect(await redrawnAfter('[class*="Item_count"]')).toBe(false);
                expect(await redrawnAfter('[class*="Item_name"]')).toBe(true);
                expect(await redrawnAfter('[class*="Item_enhancementLevel"]')).toBe(true);
            });

            test('a name nothing resolves takes the last item down instead of leaving its figures up', async () => {
                const panel = textOnlyPanel();
                await enhancingCallback()(panel);
                panel.querySelector('.Item_name__2C42x').textContent = '金牛座';
                await enhancingCallback()(panel);
                expect(panel.dataset.mwiItemHrid).toBeUndefined();
                expect(syncExpectedActionsButton).toHaveBeenLastCalledWith(panel, null);
            });
        });

        test('a redraw already waiting draws the item chosen since, not the one it was asked for', async () => {
            vi.useFakeTimers();
            const panel = buildEnhancingPanel();
            panel.dataset.mwiItemHrid = '/items/gator_vest';
            document.body.appendChild(panel);
            fire('items_updated');
            await vi.advanceTimersByTimeAsync(400);
            displayEnhancementStats.mockClear();
            panel.dataset.mwiItemHrid = '/items/griffin_tunic';
            await vi.advanceTimersByTimeAsync(1000);

            expect(displayEnhancementStats.mock.calls.map(([, hrid]) => hrid)).toEqual(['/items/griffin_tunic']);
        });

        test('disabling the observer detaches both listeners', () => {
            const added = dataManager.on.mock.calls.filter(
                ([name]) => name === 'actions_updated' || name === 'talismans_updated'
            );
            expect(added.map(([name]) => name)).toContain('actions_updated');
            expect(added.map(([name]) => name)).toContain('talismans_updated');
            disablePanelObserver();
            for (const [name, handler] of added) {
                expect(dataManager.off).toHaveBeenCalledWith(name, handler);
            }
        });
    });
});

describe('buffs_updated redraws the open panel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        initActionPanelObserver();
    });

    afterEach(() => {
        disablePanelObserver();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('an open production panel is priced again, once per burst', async () => {
        const { displayProductionProfit } = await import('./profit-display.js');
        const { getActionHridFromName } = await import('../../utils/game-lookups.js');
        const { getOriginalText } = await import('../../utils/dom.js');
        getOriginalText.mockReturnValue('Plank');
        getActionHridFromName.mockReturnValue('/actions/crafting/plank');
        dataManager.getInitClientData.mockReturnValue({
            actionDetailMap: { '/actions/crafting/plank': { type: '/action_types/crafting' } },
        });
        document.body.innerHTML =
            '<div class="Modal_modalContainer__3B80m"><div class="SkillActionDetail_regularComponent__3oCgr">' +
            '<div class="SkillActionDetail_expGain__F5xHu"></div>' +
            '<div class="SkillActionDetail_name__3erHV">Plank</div></div></div>';

        const handlers = dataManager.on.mock.calls.filter(([event]) => event === 'buffs_updated').map((c) => c[1]);
        expect(handlers).toHaveLength(1);
        handlers[0]({});
        handlers[0]({});
        await vi.advanceTimersByTimeAsync(1000);
        expect(displayProductionProfit).toHaveBeenCalledTimes(1);

        disablePanelObserver();
        expect(dataManager.off).toHaveBeenCalledWith('buffs_updated', handlers[0]);
    });
});
