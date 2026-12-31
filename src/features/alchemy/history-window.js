/**
 * The parts a history window is made of: the frame, the tab that opens it, the filter popups, the item
 * icons and the pager. Alchemy History and Enhancing History both build from these, so they look and behave
 * alike. Stateless: everything a window keeps is on the viewer or elements passed in.
 */

import dataManager from '../../core/data-manager.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';
import { formatDateTime } from '../../utils/formatters.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { HISTORY_TYPE_SCALE } from './history-totals-table.js';

/**
 * The window: a dimmed overlay holding a box with a title and a close button. It starts hidden; the caller
 * appends its parts to `content` and the overlay to the page.
 * @param {Object} options
 * @param {string} options.prefix - Class prefix, giving `<prefix>-modal`, `-content` and `-title`
 * @param {Function} options.onClose - Close button or backdrop press
 * @returns {{modal: HTMLDivElement, content: HTMLDivElement, header: HTMLDivElement}}
 */
export function createHistoryWindow({ prefix, onClose }) {
    const modal = document.createElement('div');
    modal.className = `${prefix}-modal`;
    modal.style.cssText = `
        position: fixed;
        top: 0; left: 0;
        width: 100%; height: 100%;
        background: rgba(0,0,0,0.8);
        display: none;
        justify-content: center;
        align-items: center;
        z-index: 10000;
    `;

    const content = document.createElement('div');
    content.className = `${prefix}-content`;
    // Width bounds leave room for the 20px padding and an 8px gutter a side. A bare
    // min-width: 500px beat max-width: 95vw on a phone, and the overlay's
    // align-items: center hung the dialog off both edges (left edge -75px at 390px
    // wide), where nothing can scroll to the clipped part. Desktop still gets 500px.
    content.style.cssText = `
        background: ${GAME_FRAME.background};
        border: ${GAME_FRAME.border};
        border-radius: ${GAME_FRAME.borderRadius};
        padding: 20px;
        width: fit-content;
        min-width: min(500px, calc(100% - 56px));
        max-width: min(95vw, calc(100% - 56px));
        max-height: 90%;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        box-shadow: ${GAME_FRAME.boxShadow};
    `;

    const header = document.createElement('div');
    header.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 20px;
        flex: 0 0 auto;
    `;

    const title = document.createElement('h2');
    title.className = `${prefix}-title`;
    title.style.cssText = `margin: 0; color: ${GAME_COLORS.text};`;

    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = `
        background: none; border: none; color: #fff;
        font-size: 24px; cursor: pointer; padding: 0;
        width: 30px; height: 30px;
    `;
    closeBtn.addEventListener('click', onClose);

    header.appendChild(title);
    header.appendChild(closeBtn);
    content.appendChild(header);
    modal.appendChild(content);
    modal.addEventListener('click', (e) => {
        if (e.target === modal) onClose();
    });
    return { modal, content, header };
}

/**
 * A tab for a game tab bar, cloned from one of the game's own so it takes its look.
 * @param {HTMLElement} referenceTab
 * @param {Object} options
 * @param {string} options.attribute - Data attribute marking the tab
 * @param {string} options.label
 * @param {Function} options.onClick
 * @returns {HTMLElement}
 */
export function createHistoryTab(referenceTab, { attribute, label, onClick }) {
    const tab = referenceTab.cloneNode(true);
    tab.setAttribute(attribute, 'true');
    tab.classList.remove('Mui-selected');
    tab.setAttribute('aria-selected', 'false');
    tab.setAttribute('tabindex', '-1');

    const badge = tab.querySelector('.TabsComponent_badge__1Du26');
    if (badge) {
        // Replace first text node (the label) while keeping badge span
        const badgeSpan = badge.querySelector('.MuiBadge-badge');
        badge.textContent = '';
        badge.appendChild(document.createTextNode(label));
        if (badgeSpan) badge.appendChild(badgeSpan);
    } else {
        tab.textContent = label;
    }

    tab.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
    });
    return tab;
}

/**
 * Let a game tab bar scroll sideways, so an added tab does not wrap it.
 * @param {HTMLElement} tablist
 * @param {{el: HTMLElement, overflowX: string, flexWrap: string}|null} kept - What an earlier call returned
 * @returns {{el: HTMLElement, overflowX: string, flexWrap: string}} The styles to put back
 */
export function scrollTablist(tablist, kept) {
    const record =
        kept?.el === tablist
            ? kept
            : { el: tablist, overflowX: tablist.style.overflowX, flexWrap: tablist.style.flexWrap };
    tablist.style.overflowX = 'auto';
    tablist.style.flexWrap = 'nowrap';
    return record;
}

/** A filter popup: the game frame with a title. */
export function createPopupBase(titleText) {
    const popup = document.createElement('div');
    popup.style.cssText = `
        background: ${GAME_FRAME.background}; border: ${GAME_FRAME.border};
        border-radius: ${GAME_FRAME.borderRadius}; padding: 12px; min-width: 200px;
        box-shadow: ${GAME_FRAME.boxShadow};
    `;

    const title = document.createElement('div');
    title.textContent = titleText;
    title.style.cssText = 'color: #fff; font-weight: bold; margin-bottom: 10px;';
    popup.appendChild(title);

    return popup;
}

/** A labeled date input. */
export function createDateInput(labelText, value, minDate, maxDate) {
    const label = document.createElement('label');
    label.textContent = labelText;
    label.style.cssText = `display: block; color: #aaa; margin-bottom: 4px; font-size: ${HISTORY_TYPE_SCALE.note};`;

    const input = document.createElement('input');
    input.type = 'date';
    input.value = value;
    if (minDate) input.min = formatLocalDateValue(minDate);
    if (maxDate) input.max = formatLocalDateValue(maxDate);
    input.style.cssText = `
        width: 100%; padding: 6px; background: #1a1a1a;
        border: 1px solid #555; border-radius: 3px; color: #fff; margin-bottom: 10px;
    `;

    return { label, input };
}

/** A date input's value as local midnight: `new Date('YYYY-MM-DD')` is UTC midnight. */
export function parseLocalDate(value) {
    if (!value) return null;
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d);
}

/** A Date as a date input value, on local calendar fields. */
export function formatLocalDateValue(date) {
    if (!date) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A filter popup's Apply and Clear buttons. */
export function createPopupButtonRow(onApply, onClear) {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; gap: 8px; margin-top: 10px;';

    const applyBtn = document.createElement('button');
    applyBtn.textContent = 'Apply';
    styleGameButton(applyBtn, 'primary', true);
    applyBtn.style.flex = '1';
    applyBtn.addEventListener('click', onApply);

    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'Clear';
    styleGameButton(clearBtn, 'quiet', true);
    clearBtn.style.flex = '1';
    clearBtn.addEventListener('click', onClear);

    row.appendChild(applyBtn);
    row.appendChild(clearBtn);
    return row;
}

/** How far a filter popup stays from each edge of the window, in px */
const POPUP_MARGIN = 8;

/**
 * Hold a filter popup under its button and inside the window: it is moved back from the right and left, goes above a
 * button near the bottom when there is room, and is placed again when its own size, the window or the page's scroll
 * changes. Call after the popup is on the page and after {@link followAnchorOnScroll}.
 * @param {HTMLElement} popup - A fixed popup
 * @param {() => HTMLElement|null} findAnchor - Its button, found again after a redraw
 * @returns {() => void} Stop
 */
export function keepPopupInWindow(popup, findAnchor) {
    const place = () => {
        const anchor = findAnchor();
        if (!anchor?.isConnected) return;
        // A popup inside a zoomed panel has its left, top and limits multiplied by the zoom
        const zoom = popup.currentCSSZoom || 1;
        popup.style.boxSizing = 'border-box';
        popup.style.maxWidth = `${(window.innerWidth - 2 * POPUP_MARGIN) / zoom}px`;
        popup.style.maxHeight = `${(window.innerHeight - 2 * POPUP_MARGIN) / zoom}px`;
        popup.style.overflowY = 'auto';
        const button = anchor.getBoundingClientRect();
        const { width, height } = popup.getBoundingClientRect();
        const within = (value, size, limit) => Math.max(POPUP_MARGIN, Math.min(value, limit - POPUP_MARGIN - size));
        const below = button.bottom + 5;
        const above = button.top - 5 - height;
        const top = below + height > window.innerHeight - POPUP_MARGIN && above >= POPUP_MARGIN ? above : below;
        popup.style.left = `${within(button.left, width, window.innerWidth) / zoom}px`;
        popup.style.top = `${within(top, height, window.innerHeight) / zoom}px`;
    };
    const onScroll = (event) => {
        if (!popup.contains(event.target)) place();
    };
    place();
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    sizes?.observe(popup);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
        sizes?.disconnect();
        window.removeEventListener('resize', place);
        document.removeEventListener('scroll', onScroll, { capture: true });
    };
}

/** The date range popup, over `viewer.sessions[].startTime` and `viewer.filters`. */
export function createDateFilterPopup(viewer) {
    const popup = viewer.createPopupBase('Filter by Date');

    // Compute available range
    if (!viewer.cachedDateRange) {
        const timestamps = viewer.sessions.map((s) => s.startTime).filter(Boolean);
        if (timestamps.length > 0) {
            viewer.cachedDateRange = {
                minDate: new Date(Math.min(...timestamps)),
                maxDate: new Date(Math.max(...timestamps)),
            };
        } else {
            viewer.cachedDateRange = { minDate: null, maxDate: null };
        }
    }

    const { minDate, maxDate } = viewer.cachedDateRange;

    if (minDate && maxDate) {
        const rangeInfo = document.createElement('div');
        rangeInfo.style.cssText = `
            color: #aaa; font-size: ${HISTORY_TYPE_SCALE.note}; margin-bottom: 10px;
            padding: 6px; background: #1a1a1a; border-radius: 3px;
        `;
        rangeInfo.textContent = `Available: ${formatDateTime(minDate, { includeTime: false })} - ${formatDateTime(maxDate, { includeTime: false })}`;
        popup.appendChild(rangeInfo);
    }

    const fromInput = viewer.createDateInput(
        'From:',
        viewer.formatLocalDateValue(viewer.filters.dateFrom),
        minDate,
        maxDate
    );
    const toInput = viewer.createDateInput('To:', viewer.formatLocalDateValue(viewer.filters.dateTo), minDate, maxDate);

    popup.appendChild(fromInput.label);
    popup.appendChild(fromInput.input);
    popup.appendChild(toInput.label);
    popup.appendChild(toInput.input);

    const btnRow = viewer.createPopupButtonRow(
        () => {
            viewer.filters.dateFrom = viewer.parseLocalDate(fromInput.input.value);
            viewer.filters.dateTo = viewer.parseLocalDate(toInput.input.value);
            viewer.applyFilters();
            viewer.renderTable();
            viewer.closeActiveFilterPopup();
        },
        () => {
            viewer.filters.dateFrom = null;
            viewer.filters.dateTo = null;
            viewer.applyFilters();
            viewer.renderTable();
            viewer.closeActiveFilterPopup();
        }
    );
    popup.appendChild(btnRow);

    return popup;
}

/** The item checklist popup, over `viewer.sessions[].inputItemHrid`. */
export function createInputItemFilterPopup(viewer) {
    const popup = viewer.createPopupBase(viewer.itemFilterTitle || 'Filter by Input Item');
    popup.style.minWidth = '220px';

    // Gather unique input items from all sessions
    const itemSet = new Map();
    viewer.sessions.forEach((s) => {
        if (!itemSet.has(s.inputItemHrid)) {
            itemSet.set(s.inputItemHrid, viewer.getItemName(s.inputItemHrid));
        }
    });
    const allItems = Array.from(itemSet.entries()).sort((a, b) => a[1].localeCompare(b[1]));

    // Track pending selection (local to this popup)
    const pending = new Set(viewer.filters.selectedInputItems);

    // Search box
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.placeholder = 'Search items...';
    searchInput.style.cssText = `
        width: 100%; padding: 6px; margin-bottom: 8px;
        background: #1a1a1a; border: 1px solid #555;
        border-radius: 3px; color: #fff; box-sizing: border-box;
    `;

    const listContainer = document.createElement('div');
    listContainer.style.cssText = 'max-height: 200px; overflow-y: auto;';

    const renderList = (filterText) => {
        while (listContainer.firstChild) listContainer.removeChild(listContainer.firstChild);
        const term = filterText.toLowerCase();
        const visible = term ? allItems.filter(([, name]) => name.toLowerCase().includes(term)) : allItems;

        visible.forEach(([hrid, name]) => {
            const row = document.createElement('label');
            row.style.cssText = `
                display: flex; align-items: center; gap: 8px;
                padding: 4px 2px; cursor: pointer; color: #ddd;
            `;

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = pending.has(hrid);
            cb.style.cursor = 'pointer';
            cb.addEventListener('change', () => {
                if (cb.checked) pending.add(hrid);
                else pending.delete(hrid);
            });

            viewer.appendItemIcon(row, hrid, 16);

            const nameSpan = document.createElement('span');
            nameSpan.textContent = name;

            row.appendChild(cb);
            row.appendChild(nameSpan);
            listContainer.appendChild(row);
        });
        if (!visible.length) {
            const none = document.createElement('div');
            none.textContent = 'No items match';
            none.style.cssText = 'color: #888; padding: 4px 2px;';
            listContainer.appendChild(none);
        }
    };

    searchInput.addEventListener('input', () => renderList(searchInput.value));
    renderList('');

    popup.appendChild(searchInput);
    popup.appendChild(listContainer);

    const btnRow = viewer.createPopupButtonRow(
        () => {
            viewer.filters.selectedInputItems = Array.from(pending);
            viewer.applyFilters();
            viewer.renderTable();
            viewer.closeActiveFilterPopup();
        },
        () => {
            viewer.filters.selectedInputItems = [];
            viewer.applyFilters();
            viewer.renderTable();
            viewer.closeActiveFilterPopup();
        }
    );
    popup.appendChild(btnRow);

    return popup;
}

/** Open a column's filter popup under its button; a second press closes it. */
export function showFilterPopup(viewer, columnKey, buttonElement) {
    // Toggle behavior
    if (viewer.activeFilterPopup && viewer.activeFilterButton === buttonElement) {
        viewer.closeActiveFilterPopup();
        return;
    }

    viewer.closeActiveFilterPopup();

    let popup;
    switch (columnKey) {
        case 'startTime':
            popup = viewer.createDateFilterPopup();
            break;
        case 'historyType':
            popup = viewer.createTypeFilterPopup();
            break;
        case 'inputItemHrid':
            popup = viewer.createInputItemFilterPopup();
            break;
        case 'results':
            popup = viewer.createResultsFilterPopup();
            break;
        default:
            return;
    }

    const rect = buttonElement.getBoundingClientRect();
    popup.style.position = 'fixed';
    popup.style.top = `${rect.bottom + 5}px`;
    popup.style.left = `${rect.left}px`;
    popup.style.zIndex = '10002';

    markToolashaSurface(popup, 'popover');
    document.body.appendChild(popup);
    viewer.activeFilterPopup = popup;
    viewer.activeFilterButton = buttonElement;
    // The table redraws its header buttons, so the button is found again by its column
    const findButton = () =>
        buttonElement.isConnected ? buttonElement : viewer.modal?.querySelector(`[data-filter-column="${columnKey}"]`);
    const stopFollow = followAnchorOnScroll(popup, findButton);
    const stopKeeping = keepPopupInWindow(popup, findButton);
    viewer.stopPopupFollow = () => {
        stopKeeping();
        stopFollow();
    };

    viewer.popupCloseHandler = (e) => {
        if (e.target.type === 'date' || e.target.closest?.('input[type="date"]')) return;
        if (!popup.contains(e.target) && e.target !== buttonElement) {
            viewer.closeActiveFilterPopup();
        }
    };
    viewer.timerRegistry.scheduleTimeout(() => document.addEventListener('click', viewer.popupCloseHandler), 10);
}

/** Close and clean up the open filter popup. */
export function closeFilterPopup(viewer) {
    viewer.stopPopupFollow?.();
    viewer.stopPopupFollow = null;
    if (viewer.activeFilterPopup) {
        viewer.activeFilterPopup.remove();
        viewer.activeFilterPopup = null;
    }
    if (viewer.popupCloseHandler) {
        document.removeEventListener('click', viewer.popupCloseHandler);
        viewer.popupCloseHandler = null;
    }
    viewer.activeFilterButton = null;
}

/** Append an item icon from the game sprite. */
export function appendItemIcon(viewer, parent, itemHrid, size = 20) {
    const spriteUrl = viewer.getItemsSpriteUrl();
    if (!spriteUrl) return;

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.style.flexShrink = '0';

    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `${spriteUrl}#${itemHrid.split('/').pop()}`);
    svg.appendChild(use);
    parent.appendChild(svg);
}

/** The items sprite URL, read from the page once per viewer. */
export function getItemsSpriteUrl(viewer) {
    if (!viewer.itemsSpriteUrl) {
        const el = document.querySelector('use[href*="items_sprite"]');
        if (el) {
            const href = el.getAttribute('href');
            viewer.itemsSpriteUrl = href ? href.split('#')[0] : null;
        }
    }
    return viewer.itemsSpriteUrl;
}

/** An item name, cached on `viewer.itemNameCache`. */
export function getItemName(viewer, itemHrid) {
    if (viewer.itemNameCache.has(itemHrid)) {
        return viewer.itemNameCache.get(itemHrid);
    }
    const details = dataManager.getItemDetails(itemHrid);
    const name = details?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
    viewer.itemNameCache.set(itemHrid, name);
    return name;
}

/** Rows per page, Show All and the page arrows into `pagination`. */
export function renderHistoryPagination(viewer, pagination) {
    while (pagination.firstChild) pagination.removeChild(pagination.firstChild);

    const leftSide = document.createElement('div');
    leftSide.style.cssText = 'display: flex; gap: 8px; align-items: center; color: #aaa;';

    const label = document.createElement('span');
    label.textContent = 'Rows per page:';

    const rowsInput = document.createElement('input');
    rowsInput.type = 'number';
    rowsInput.value = viewer.rowsPerPage;
    rowsInput.min = '1';
    rowsInput.disabled = viewer.showAll;
    rowsInput.style.cssText = `
        width: 60px; padding: 4px 8px;
        border: 1px solid #555; border-radius: 4px;
        background: ${viewer.showAll ? '#333' : '#1a1a1a'};
        color: ${viewer.showAll ? '#666' : '#fff'};
    `;
    rowsInput.addEventListener('change', (e) => {
        viewer.rowsPerPage = Math.max(1, parseInt(e.target.value) || 50);
        viewer.currentPage = 1;
        viewer.renderTable();
    });

    const showAllLabel = document.createElement('label');
    showAllLabel.style.cssText = 'cursor: pointer; color: #aaa; display: flex; align-items: center; gap: 4px;';

    const showAllCheckbox = document.createElement('input');
    showAllCheckbox.type = 'checkbox';
    showAllCheckbox.checked = viewer.showAll;
    showAllCheckbox.style.cursor = 'pointer';
    showAllCheckbox.addEventListener('change', (e) => {
        viewer.showAll = e.target.checked;
        rowsInput.disabled = viewer.showAll;
        rowsInput.style.background = viewer.showAll ? '#333' : '#1a1a1a';
        rowsInput.style.color = viewer.showAll ? '#666' : '#fff';
        viewer.currentPage = 1;
        viewer.renderTable();
    });

    showAllLabel.appendChild(showAllCheckbox);
    showAllLabel.appendChild(document.createTextNode('Show All'));

    leftSide.appendChild(label);
    leftSide.appendChild(rowsInput);
    leftSide.appendChild(showAllLabel);

    const rightSide = document.createElement('div');
    rightSide.style.cssText = 'display: flex; gap: 8px; align-items: center; color: #aaa;';

    if (!viewer.showAll) {
        const totalPages = viewer.getTotalPages();

        const prevBtn = document.createElement('button');
        prevBtn.textContent = '\u25C0';
        prevBtn.disabled = viewer.currentPage === 1;
        styleGameButton(prevBtn, 'primary', true);
        prevBtn.style.padding = '4px 12px';
        if (viewer.currentPage === 1) Object.assign(prevBtn.style, { opacity: '0.5', cursor: 'default' });
        prevBtn.addEventListener('click', () => {
            if (viewer.currentPage > 1) {
                viewer.currentPage--;
                viewer.renderTable();
            }
        });

        const pageInfo = document.createElement('span');
        pageInfo.textContent = `Page ${viewer.currentPage} of ${totalPages || 1}`;

        const nextBtn = document.createElement('button');
        nextBtn.textContent = '\u25B6';
        nextBtn.disabled = viewer.currentPage >= totalPages;
        styleGameButton(nextBtn, 'primary', true);
        nextBtn.style.padding = '4px 12px';
        if (viewer.currentPage >= totalPages) Object.assign(nextBtn.style, { opacity: '0.5', cursor: 'default' });
        nextBtn.addEventListener('click', () => {
            if (viewer.currentPage < totalPages) {
                viewer.currentPage++;
                viewer.renderTable();
            }
        });

        rightSide.appendChild(prevBtn);
        rightSide.appendChild(pageInfo);
        rightSide.appendChild(nextBtn);
    } else {
        const info = document.createElement('span');
        info.textContent = `Showing all ${viewer.filteredSessions.length} ${viewer.paginationNoun || 'sessions'}`;
        rightSide.appendChild(info);
    }

    pagination.appendChild(leftSide);
    pagination.appendChild(rightSide);
}
