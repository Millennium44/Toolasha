/**
 * The "Plan" buttons on the game's own pages: a production action (that many more of what it makes, by its count box)
 * and the house room window (the next level). A press only hands the Craft Planner what to plan; what it names is read
 * at the press, since the game reuses both windows for another action or room.
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { findActionInput, onDetailPanel, PANEL_SELECTOR, resolveDetailPanel } from '../../utils/action-panel-helper.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { styleGameButton } from '../../utils/game-look.js';
import { hasCoarsePointer, isMobileMode } from '../../utils/mobile.js';
import { PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { fiberFor } from '../../utils/react-click.js';

const ATTRIBUTE = 'data-craft-plan';
const HOUSE_MODAL = '[class*="HousePanel_modalContent"]';

/** @returns {{itemHrid: string, count: number}|null} What one craft of a production action makes */
function productOf(actionHrid) {
    const action = actionHrid ? dataManager.getActionDetails(actionHrid) : null;
    return action && PRODUCTION_TYPES.includes(action.type) ? action.outputItems?.[0] || null : null;
}

/** @returns {number|null} The count box's number; 1 when it is empty or endless, null when it cannot be read */
function typedCount(panel) {
    const text = (findActionInput(panel)?.value ?? '').trim();
    if (text === '' || text === '∞') return 1;
    return /^\d+$/.test(text) && Number(text) >= 1 ? Number(text) : null;
}

function planButton(kind, onPress) {
    const node = document.createElement('button');
    node.type = 'button';
    node.setAttribute(ATTRIBUTE, kind);
    styleGameButton(node, 'quiet', true);
    Object.assign(node.style, { alignSelf: 'center', flex: '0 0 auto', margin: '2px 4px' });
    if (hasCoarsePointer() || isMobileMode()) Object.assign(node.style, { minWidth: '32px', minHeight: '32px' });
    node.addEventListener('click', onPress);
    return node;
}

/** What never belongs between the count box and the button: other features' sections, and the game's own buttons */
const SECTIONS =
    '.mwi-collapsible-section, .mwi-quick-input-rows, .mwi-quick-input-btn, ' +
    '[class*="SkillActionDetail_buttonsContainer"]';

/** Whether the button still follows the count box with none of those in between */
function underBox(box, node) {
    for (let next = box.nextElementSibling; next; next = next.nextElementSibling) {
        if (next === node) return true;
        if (next.matches(SECTIONS) || next.querySelector('.mwi-quick-input-btn')) return false;
    }
    return false;
}

/** Written only when it changes: both pages are watched for changes */
function label(node, text, title) {
    if (node.textContent !== text) node.textContent = text;
    if (node.title !== title) node.title = title;
}

/**
 * Put the buttons on the game's pages until the returned function is called.
 * @param {(ask: Object) => void} onPlan - `{type: 'item', itemHrid, count}` or `{type: 'house', roomHrid, targetLevel}`
 * @returns {() => void} Takes every button and listener away again
 */
export function startPlanButtons(onPlan) {
    /** Panel or house window -> releases its listeners */
    const watched = new Map();

    const prune = () => {
        for (const [host, release] of watched) {
            if (host.isConnected) continue;
            release();
            watched.delete(host);
        }
    };

    // ---- production action page

    const drawAction = (panel) => {
        let node = panel.querySelector(`[${ATTRIBUTE}="action"]`);
        const product = productOf(resolveDetailPanel(panel).actionHrid);
        const box = panel.querySelector('[class*="maxActionCountInput"]');
        if (!product || !box) {
            node?.remove();
            return;
        }
        if (!node) {
            node = planButton('action', () => {
                const made = productOf(resolveDetailPanel(panel).actionHrid);
                const crafts = typedCount(panel);
                if (made && crafts) onPlan({ type: 'item', itemHrid: made.itemHrid, count: crafts * made.count });
            });
        }
        // Sections drawn after the button go in above it, so it is put back under the box
        if (!underBox(box, node)) box.insertAdjacentElement('afterend', node);
        const crafts = typedCount(panel);
        node.disabled = !crafts;
        label(
            node,
            crafts ? `Plan ${formatWithSeparator(crafts * product.count)} more` : 'Plan',
            'Add to the Craft Planner and open it'
        );
    };

    const attachPanel = (panel) => {
        prune();
        if (!watched.has(panel)) {
            let timer = null;
            const now = () => drawAction(panel);
            // The game's quick buttons change the box after their click
            const later = () => {
                clearTimeout(timer);
                timer = setTimeout(now, 50);
            };
            panel.addEventListener('input', now);
            panel.addEventListener('keyup', now);
            panel.addEventListener('click', later);
            const unwatch = createMutationWatcher(panel, now, { childList: true, subtree: true });
            watched.set(panel, () => {
                unwatch();
                clearTimeout(timer);
                panel.removeEventListener('input', now);
                panel.removeEventListener('keyup', now);
                panel.removeEventListener('click', later);
            });
        }
        drawAction(panel);
    };

    // ---- house room window

    /** Header element -> the room last read for its text: the state lookup walks the whole React tree */
    const known = new WeakMap();

    /**
     * The open room by the House panel's own state, else by the English name in the header.
     * @param {HTMLElement} modal
     * @param {{fresh?: boolean}} [options] - `fresh` reads it again, for a press
     * @returns {string|null}
     */
    const roomOf = (modal, { fresh = false } = {}) => {
        const rooms = dataManager.getInitClientData()?.houseRoomDetailMap || {};
        const header = modal.querySelector('[class*="HousePanel_header"]');
        // The House Buffs dialog shares the classes and shows no costs
        if (!header || !modal.querySelector('[class*="HousePanel_costs"]')) return null;
        const name = header.textContent.trim();
        const cached = known.get(header);
        if (!fresh && cached?.name === name) return cached.roomHrid;
        let roomHrid = null;
        for (let fiber = fiberFor(header); fiber && !roomHrid; fiber = fiber.return) {
            const hrid = fiber.stateNode?.state?.selectedHouseRoomHrid;
            if (rooms[hrid]) roomHrid = hrid;
        }
        roomHrid ||= Object.keys(rooms).find((hrid) => rooms[hrid].name === name) || null;
        // A miss is kept too, or an unnamed window is searched again on each change in it
        if (Object.keys(rooms).length) known.set(header, { name, roomHrid });
        return roomHrid;
    };

    const nextLevel = (roomHrid) => {
        const room = dataManager.getInitClientData()?.houseRoomDetailMap?.[roomHrid];
        const level = (dataManager.getHouseRoomLevel(roomHrid) || 0) + 1;
        return room?.upgradeCostsMap?.[level] ? level : null;
    };

    const drawHouse = (modal) => {
        let node = modal.querySelector(`[${ATTRIBUTE}="house"]`);
        const roomHrid = roomOf(modal);
        const level = roomHrid ? nextLevel(roomHrid) : null;
        if (!level) {
            node?.remove();
            return;
        }
        if (!node) {
            node = planButton('house', () => {
                const room = roomOf(modal, { fresh: true });
                const target = room ? nextLevel(room) : null;
                if (target) onPlan({ type: 'house', roomHrid: room, targetLevel: target });
            });
            modal.querySelector('[class*="HousePanel_costs"]').insertAdjacentElement('afterend', node);
        }
        label(node, `Plan level ${level}`, 'Add to the Craft Planner and open it');
    };

    const attachHouse = (modal) => {
        prune();
        if (!watched.has(modal)) {
            const unwatch = createMutationWatcher(modal, () => drawHouse(modal), {
                childList: true,
                subtree: true,
                characterData: true,
            });
            watched.set(modal, unwatch);
        }
        drawHouse(modal);
    };

    const offPanels = onDetailPanel(({ panel }) => attachPanel(panel));
    const offHouse = domObserver.onClass('CraftPlanner-House', 'HousePanel_modalContent', attachHouse);
    const onRooms = () => document.querySelectorAll(HOUSE_MODAL).forEach(drawHouse);
    dataManager.on('house_rooms_updated', onRooms);
    document.querySelectorAll(PANEL_SELECTOR).forEach(attachPanel);
    document.querySelectorAll(HOUSE_MODAL).forEach(attachHouse);

    return () => {
        offPanels();
        offHouse();
        dataManager.off('house_rooms_updated', onRooms);
        for (const release of watched.values()) release();
        watched.clear();
        document.querySelectorAll(`[${ATTRIBUTE}]`).forEach((node) => node.remove());
    };
}
