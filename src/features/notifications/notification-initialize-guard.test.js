/** @vitest-environment happy-dom
 *
 * A second initialize() (the registry retries features, a login can re-run them) must not register a
 * second set of listeners: each alert would then fire twice per event.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const bus = vi.hoisted(() => ({ dataOn: 0, wsOn: 0 }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_k, fallback) => fallback, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {
            bus.dataOn += 1;
        },
        off: () => {},
        getCurrentActions: () => [],
        getActionDetails: () => null,
        characterData: { characterInfo: {} },
        isFromActiveSocket: () => true,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: () => {
            bus.wsOn += 1;
        },
        off: () => {},
        onSocketEvent: () => {},
    },
}));
vi.mock('./notification-service.js', () => ({ default: { notify: () => ({ fired: false }) } }));

import taskSlotAlerts from './task-slot-alerts.js';
import labyrinthEntryAlerts from './labyrinth-entry-alerts.js';
import labyrinthRunAlerts from './labyrinth-run-alerts.js';
import enhancementTargetAlerts from './enhancement-target-alerts.js';
import emptyQueueNotification from './empty-queue-notification.js';
import skillLevelUpAlerts from './skill-level-up-alerts.js';

const features = {
    taskSlotAlerts,
    labyrinthEntryAlerts,
    labyrinthRunAlerts,
    enhancementTargetAlerts,
    emptyQueueNotification,
    skillLevelUpAlerts,
};

beforeEach(() => {
    vi.useFakeTimers();
    for (const feature of Object.values(features)) feature.disable();
});

describe.each(Object.entries(features))('%s', (_name, feature) => {
    test('a second initialize adds no listeners, and one after disable wires them again', async () => {
        bus.dataOn = 0;
        bus.wsOn = 0;
        await feature.initialize();
        const first = { dataOn: bus.dataOn, wsOn: bus.wsOn };
        expect(first.dataOn).toBeGreaterThan(0);

        await feature.initialize();
        expect({ dataOn: bus.dataOn, wsOn: bus.wsOn }).toEqual(first);

        feature.disable();
        await feature.initialize();
        expect(bus.dataOn).toBe(first.dataOn * 2);
        feature.disable();
    });
});
