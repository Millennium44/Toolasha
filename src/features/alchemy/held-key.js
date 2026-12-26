/** A keyboard click this soon after the last one is Enter still held down (auto-repeat), not a second press */
const KEY_REPEAT_MS = 1000;

/**
 * Whether a press is the key of the held one, still down.
 * @param {{lastHeldAt: number}} pending - The held press; its time moves on with each repeat
 * @param {MouseEvent} event - A keyboard's click has `detail` 0, a mouse's or a tap's its click count
 * @returns {boolean} True when it should be held too
 */
export function isHeldKey(pending, event) {
    const now = Date.now();
    if (event?.detail !== 0 || now - pending.lastHeldAt >= KEY_REPEAT_MS) return false;
    pending.lastHeldAt = now;
    return true;
}
