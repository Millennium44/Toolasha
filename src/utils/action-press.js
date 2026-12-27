/**
 * A held Enter is one press, on every Toolasha button that leads to a game action.
 *
 * It clicks the focused button on every key repeat, and only the first of those is a decision. Separate clicks, however
 * quick, are each a press of their own. Buttons that only change the page keep repeating: they do not use this.
 */

/**
 * Stop a held Enter clicking the button again. Space clicks once, on release, and is left alone.
 * @param {Element} button
 * @returns {void}
 */
export function blockHeldKey(button) {
    button.addEventListener('keydown', (event) => {
        if (event.repeat && event.key === 'Enter') event.preventDefault();
    });
}
