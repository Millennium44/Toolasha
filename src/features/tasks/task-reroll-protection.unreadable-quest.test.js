/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ options: [], quest: null }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'alice' } }));
vi.mock('../../core/dom-observer.js', () => ({ default: {} }));
vi.mock('../../core/websocket.js', () => ({ default: {} }));
vi.mock('./task-card-state.js', () => ({
    isCardInConfirmState: () => false,
    armConfirmSettleWatch: () => {},
    onConfirmFlowSettled: () => () => {},
}));
vi.mock('./task-reroll-options.js', () => ({ findRerollOptions: () => world.options }));
vi.mock('./task-card-quest.js', () => ({ questForTaskCard: () => world.quest }));
import feature from './task-reroll-protection.js';

const protection = feature.protection;
let card;
let button;

function click() {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    button.dispatchEvent(event);
    return event.defaultPrevented;
}

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div class="RandomTask_randomTask__x"><button>Pay</button></div>';
    card = document.querySelector('div');
    button = card.querySelector('button');
    world.options = [{ button, kind: 'coin', cost: 20000 }];
    world.quest = { actionHrid: '/actions/milking/cow', coinRerollCount: 1, cowbellRerollCount: 0 };
    protection.protectedHrids = new Set();
    protection.capProtectionEnabled = true;
    protection.coinThreshold = 40000;
    protection.cowbellThreshold = 32;
    protection._inFlight?.clear();
    protection._wireRerollInterception(card);
});

afterEach(() => {
    protection.disable();
    vi.useRealTimers();
});

describe('unreadable quest with per-task protection set', () => {
    test('the click is blocked and the notice says the task could not be read', () => {
        protection.protectedHrids = new Set(['/actions/milking/fish']);
        world.quest = null;
        expect(click()).toBe(true);
        expect(card.querySelector('.mwi-reroll-warning').textContent).toContain('Could not read this task');
    });

    test('with no per-task protection set an unreadable quest is not newly blocked', () => {
        world.quest = null;
        expect(click()).toBe(false);
    });
});

describe('missing reroll counts', () => {
    test('an undefined cowbell count gets the same cap answer as zero', () => {
        protection.cowbellThreshold = 2;
        protection.coinThreshold = 640000;
        world.quest = { actionHrid: '/actions/milking/cow', coinRerollCount: 0, cowbellRerollCount: undefined };
        const missing = protection._cardIsAtCap(card);
        world.quest = { actionHrid: '/actions/milking/cow', coinRerollCount: 0, cowbellRerollCount: 0 };
        expect(missing).toBe(protection._cardIsAtCap(card));
    });
});
