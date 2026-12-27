/** @vitest-environment happy-dom */
import { describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ pick: 7 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'loadoutSnapshot',
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../skilling-optimizer/skilling-setup.js', async (importOriginal) => ({
    ...(await importOriginal()),
    loadoutStore: () => ({ getAllSnapshots: () => [{ id: 7 }], getSnapshotById: () => null }),
}));
vi.mock('./panel-loadout-picker.js', () => ({ readPanelLoadoutChoice: () => ({ id: game.pick }) }));

const { watchPanelLoadout } = await import('./panel-loadout-context.js');
const quickInputButtons = (await import('./quick-input-buttons.js')).default;

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('one panel redrawn by its Loadout picker', () => {
    test('each pick redraws once however often the watcher was registered again, and release ends it', async () => {
        const panel = document.body.appendChild(document.createElement('div'));
        const inject = vi.spyOn(quickInputButtons, 'injectButtons').mockImplementation((target) => {
            // What the real injection does at its end
            quickInputButtons._releasePanel(target);
            quickInputButtons._trackPanelRelease(
                target,
                quickInputButtons.cleanupRegistry.registerCleanup(
                    watchPanelLoadout(target, () => quickInputButtons._redrawPanel(target))
                )
            );
            target.appendChild(document.createElement('span'));
        });
        quickInputButtons.injectButtons(panel);
        inject.mockClear();

        for (const pick of [0, 7]) {
            game.pick = pick;
            panel.appendChild(document.createElement('i'));
            await settle();
        }
        expect(inject).toHaveBeenCalledTimes(2);

        quickInputButtons._releasePanel(panel);
        game.pick = 0;
        panel.appendChild(document.createElement('i'));
        await settle();
        expect(inject).toHaveBeenCalledTimes(2);
        inject.mockRestore();
    });
});
