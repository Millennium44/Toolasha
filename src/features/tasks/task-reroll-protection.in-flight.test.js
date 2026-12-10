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

/** Put the card on a cowbell ladder: `count` spent, `cap` the shield popup's cowbell threshold. */
function useCowbells(count, cap) {
    world.quest = { ...world.quest, cowbellRerollCount: count };
    world.options = [{ button, kind: 'cowbell', cost: 2 ** count }];
    protection.cowbellThreshold = cap;
}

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
    protection._awaitingTask?.clear();
    protection._wireRerollInterception(card);
});

afterEach(() => {
    protection.disable();
    vi.useRealTimers();
});

describe('rapid second Pay click', () => {
    test('is judged at the next ladder price, not the stale one', () => {
        // Cowbells: 2 shown at count 1; cap 4. First click passes, the card still says count 1.
        useCowbells(1, 4);
        expect(click()).toBe(false);
        // Next price is 4 = at cap, while the stale button still reads 2.
        expect(click()).toBe(true);
    });

    test('a dropped reply never locks the button: the mark expires', () => {
        expect(click()).toBe(false);
        vi.advanceTimersByTime(3001);
        expect(click()).toBe(false);
    });

    test('the reply (count moved) clears the mark and the card is judged as shown', () => {
        expect(click()).toBe(false);
        world.quest = { ...world.quest, coinRerollCount: 2 };
        world.options = [{ button, kind: 'coin', cost: 40000 }];
        // 40K at a 40K cap blocks on its own merits, not via the mark
        expect(click()).toBe(true);
        expect(protection._inFlight.size).toBe(0);
    });

    test('one reply of two lets the third click be priced past both paid clicks still out', () => {
        // Cap 8 cowbells: two paid clicks (2 at count 1, then 4) both pass.
        useCowbells(1, 8);
        expect(click()).toBe(false);
        expect(click()).toBe(false);
        // First reply lands: card at count 2 (price 4), one click still out -> next is count 3 = 8 = cap.
        world.quest = { ...world.quest, cowbellRerollCount: 2 };
        world.options = [{ button, kind: 'cowbell', cost: 4 }];
        expect(click()).toBe(true);
        expect(protection._inFlight.size).toBe(1);
        // Second reply lands: nothing in flight, the card is judged as shown.
        world.quest = { ...world.quest, cowbellRerollCount: 3 };
        world.options = [{ button, kind: 'cowbell', cost: 8 }];
        expect(click()).toBe(true);
        expect(protection._inFlight.size).toBe(0);
    });

    test('a count that moves backward (new task) clears the mark', () => {
        expect(click()).toBe(false);
        world.quest = { ...world.quest, coinRerollCount: 0 };
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        expect(click()).toBe(false);
        expect(protection._inFlight.size).toBe(1);
    });

    test('an unreadable quest in flight waits for the game', () => {
        world.quest = null;
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        expect(click()).toBe(false);
        expect(click()).toBe(true);
        expect(card.querySelector('.mwi-reroll-warning').textContent).toContain('Waiting for the game');
    });

    test('disable() empties the in-flight state', () => {
        expect(click()).toBe(false);
        expect(protection._inFlight.size).toBe(1);
        protection.disable();
        expect(protection._inFlight.size).toBe(0);
    });
});

describe('a reroll let through replaces the task the card still shows', () => {
    beforeEach(() => {
        world.quest = {
            type: '/quest_type/monster',
            monsterHrid: '/monsters/fly',
            coinRerollCount: 2,
            cowbellRerollCount: 1,
            mooPassRerollCount: 1,
        };
        protection.protectedHrids = new Set(['/monsters/zombie']);
        protection.capProtectionEnabled = false;
    });

    test('the next click is held, whether paid or free', () => {
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        expect(click()).toBe(false);
        expect(click()).toBe(true);
        expect(card.querySelector('.mwi-reroll-warning').textContent).toContain('Waiting for the game');
    });

    test('a free reroll let through marks the card too', () => {
        world.options = [{ button, kind: 'free', cost: null }];
        expect(click()).toBe(false);
        expect(click()).toBe(true);
        // and it did not touch the cap-pricing map
        expect(protection._inFlight.size).toBe(0);
    });

    test('clears when the card shows the reply, or after 3 s', () => {
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        expect(click()).toBe(false);
        world.quest = { ...world.quest, monsterHrid: '/monsters/bat', coinRerollCount: 3 };
        expect(click()).toBe(false);

        protection._awaitingTask.clear();
        world.quest = { ...world.quest, coinRerollCount: 3 };
        expect(click()).toBe(false);
        vi.advanceTimersByTime(3001);
        expect(click()).toBe(false);
    });

    test('nothing changes when no per-task protection is set', () => {
        protection.protectedHrids = new Set();
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        expect(click()).toBe(false);
        expect(click()).toBe(false);
    });

    test('disable() empties it', () => {
        world.options = [{ button, kind: 'coin', cost: 10000 }];
        click();
        protection.disable();
        expect(protection._awaitingTask.size).toBe(0);
    });
});
