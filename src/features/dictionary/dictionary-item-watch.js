/**
 * The game keeps the Item Dictionary modal open and rewrites it when another item is opened from it, so no new
 * title node appears for a class watcher to see. This reports that swap by the title's text.
 */

/**
 * @param {Element} titleElem - The dictionary's title, as it reads now
 * @param {(title: Element) => void} onChange - Called with the title once it names another item
 * @returns {() => void} Stops watching
 */
export function watchDictionaryItem(titleElem, onChange) {
    const panel = titleElem.closest('[class*="ItemDictionary_modalContent"]') || titleElem.parentElement;
    if (!panel || typeof MutationObserver === 'undefined') return () => {};
    let shown = titleElem.textContent.trim();
    const observer = new MutationObserver(() => {
        const title = panel.querySelector('[class*="ItemDictionary_title"]');
        const name = title?.textContent.trim();
        if (!name || name === shown) return;
        shown = name;
        onChange(title);
    });
    observer.observe(panel, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
}
