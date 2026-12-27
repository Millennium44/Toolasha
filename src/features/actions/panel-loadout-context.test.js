/** @vitest-environment happy-dom */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ pick: null, enabled: true, asked: [] }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => game.enabled } }));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => 'default',
    resolveLoadoutContext: (type, id) => `${type}:${id}`,
}));
vi.mock('../skilling-optimizer/skilling-setup.js', () => ({
    loadoutStore: () => ({
        getAllSnapshots: () => [{ id: 7 }],
        getSnapshotById: (id) => (id === 7 ? { id: 7, name: 'Cooking' } : null),
    }),
}));
vi.mock('./loadout-gear-warning.js', () => ({
    readPanelLoadoutChoice: () => (game.pick === null ? null : { id: game.pick }),
}));

const { panelActionContext, pickedPanelContext, watchPanelLoadout } = await import('./panel-loadout-context.js');

const COOKING = '/action_types/cooking';
const panel = document.body.appendChild(document.createElement('div'));

beforeEach(() => {
    game.pick = null;
    game.enabled = true;
});

describe("the panel's figures follow its Loadout picker", () => {
    test('a picked loadout, No Loadout, and no readable picker', () => {
        game.pick = 7;
        expect(panelActionContext(panel, COOKING)).toBe(`${COOKING}:7`);
        expect(pickedPanelContext(panel, COOKING).loadoutName).toBe('Cooking');
        game.pick = 0;
        expect(panelActionContext(panel, COOKING)).toBe(`${COOKING}:0`);
        expect(pickedPanelContext(panel, COOKING).loadoutName).toBeNull();
        game.pick = null;
        expect(panelActionContext(panel, COOKING)).toBe('default');
    });

    test('with loadout snapshots off the pick is not followed', () => {
        game.pick = 7;
        game.enabled = false;
        expect(panelActionContext(panel, COOKING)).toBe('default');
    });

    test('a changed pick redraws once, other changes do not, and a released watch is silent', async () => {
        game.pick = 7;
        const redraw = vi.fn();
        const stop = watchPanelLoadout(panel, redraw);
        const poke = async () => {
            panel.appendChild(document.createElement('span'));
            await new Promise((resolve) => setTimeout(resolve, 5));
        };
        await poke();
        expect(redraw).not.toHaveBeenCalled();
        game.pick = 0;
        await poke();
        await poke();
        expect(redraw).toHaveBeenCalledTimes(1);
        stop();
        game.pick = 7;
        await poke();
        expect(redraw).toHaveBeenCalledTimes(1);
    });
});
