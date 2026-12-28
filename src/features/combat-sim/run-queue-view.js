/**
 * The queue strip on the Combat Sim's Configure tab, and the state of its Add to queue button.
 *
 * Draws a {@link import('./run-queue.js').RunQueue}; hidden while there is nothing to say. Names from game data and the
 * player's own loadouts are set as text.
 */

import { GAME_COLORS } from '../../utils/game-look.js';

const BUTTON_STYLE =
    `background:${GAME_COLORS.raised}; color:${GAME_COLORS.text}; border:1px solid ${GAME_COLORS.border}; ` +
    'border-radius:4px; padding:2px 8px; font-size:11px; font-family:inherit; cursor:pointer; flex-shrink:0;';
const ROW_STYLE = 'display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px;';

function element(tag, text, style) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (style) node.style.cssText = style;
    return node;
}

function button(action, text, number = null) {
    const node = element('button', text, BUTTON_STYLE);
    node.type = 'button';
    node.dataset.queueAction = action;
    if (number != null) node.dataset.queueNumber = String(number);
    return node;
}

function line(text, style, attribute) {
    const node = element('div', text, style);
    node.dataset[attribute] = '';
    return node;
}

/** What an entry's status column says */
function statusText(entry, kept) {
    if (entry.status === 'running') return `running ${entry.percent}%`;
    if (entry.status === 'failed') return `failed: ${entry.error}`;
    if (entry.status === 'done' && !kept) return 'done, no longer kept';
    return entry.status;
}

export class RunQueueView {
    /**
     * @param {Object} options
     * @param {HTMLElement} options.root - The strip
     * @param {HTMLButtonElement} options.addButton
     * @param {import('./run-queue.js').RunQueue} options.queue
     * @param {(historyId: number) => boolean} options.isKept - Whether Results still holds a run
     * @param {() => number} options.pushedOut - How many older results Run all would push out of Results
     * @param {() => string} options.addRefusal - Why the setup on screen cannot be queued, '' when it can
     * @param {{onRun: Function, onStop: Function, onClear: Function, onRemove: Function, onOpen: Function}} options
     */
    constructor({ root, addButton, queue, isKept, pushedOut, addRefusal, onRun, onStop, onClear, onRemove, onOpen }) {
        this.root = root;
        this.addButton = addButton;
        this.queue = queue;
        this.isKept = isKept;
        this.pushedOut = pushedOut;
        this.addRefusal = addRefusal;
        const actions = { run: onRun, stop: onStop, clear: onClear, remove: onRemove, open: onOpen };
        root.addEventListener('click', (event) => {
            const pressed = event.target.closest?.('[data-queue-action]');
            if (!pressed || pressed.disabled) return;
            actions[pressed.dataset.queueAction]?.(Number(pressed.dataset.queueNumber));
        });
        this.render();
    }

    render() {
        const refusal = this.addRefusal();
        this.addButton.disabled = Boolean(refusal);
        this.addButton.title = refusal || 'Keep this setup as it stands now, to run later with Run all';
        this.addButton.style.opacity = refusal ? '0.5' : '1';
        this.addButton.style.cursor = refusal ? 'not-allowed' : 'pointer';

        // Rebuilt aside and swapped in only when it reads differently: a retry that changes nothing must not replace
        // a button under a finger
        const next = this._draw(refusal);
        this.root.style.display = next.childNodes.length ? 'block' : 'none';
        const holder = element('div');
        holder.appendChild(next.cloneNode(true));
        if (holder.innerHTML !== this.root.innerHTML) this.root.replaceChildren(next);
    }

    /** @private */
    _draw(refusal) {
        const strip = document.createDocumentFragment();
        const { entries, active, blocked, note } = this.queue;
        if (refusal) strip.appendChild(line(refusal, 'color:#e8c66c;', 'queueAddRefusal'));
        if (!entries.length) return strip;

        const head = element('div', null, ROW_STYLE);
        head.appendChild(element('span', `Queue (${entries.length})`, 'font-weight:700; margin-right:auto;'));
        const waiting = entries.some((entry) => entry.status === 'waiting');
        const run = button('run', 'Run all');
        run.disabled = active || !waiting;
        run.style.opacity = run.disabled ? '0.5' : '1';
        head.appendChild(run);
        // While a queued run is going the progress bar's Stop ends it; this one gives up a wait
        if (active && blocked) head.appendChild(button('stop', 'Stop waiting'));
        const clear = button('clear', 'Clear');
        if (entries.every((entry) => entry.status === 'running')) {
            clear.disabled = true;
            clear.style.opacity = '0.5';
            clear.title = 'Only the running entry is left; Stop on the progress bar ends it';
        }
        head.appendChild(clear);
        strip.appendChild(head);

        if (active && blocked) {
            strip.appendChild(
                line(`Waiting: ${blocked} The queue carries on once it ends.`, 'color:#e8c66c;', 'queueBlocked')
            );
        }
        if (note) strip.appendChild(line(note, 'color:#e8c66c;', 'queueNote'));
        const lost = waiting && !entries.some((entry) => entry.status === 'running') ? this.pushedOut() : 0;
        if (lost > 0) {
            const results = lost === 1 ? 'the oldest result' : `the ${lost} oldest results`;
            strip.appendChild(
                line(`Run all will push ${results} out of Results, which keeps 10.`, 'color:#e8c66c;', 'queuePushOut')
            );
        }

        for (const entry of entries) {
            const row = element('div', null, `${ROW_STYLE} padding-top:4px;`);
            row.dataset.queueEntry = String(entry.number);
            const label = element(
                'span',
                `${entry.number}. ${entry.text}`,
                'flex:1 1 160px; min-width:0; overflow-wrap:anywhere;'
            );
            label.title = entry.title || entry.text;
            row.appendChild(label);
            const kept = entry.status === 'done' && this.isKept(entry.historyId);
            const status = element('span', statusText(entry, kept), `color:${GAME_COLORS.textDim}; min-width:0;`);
            status.dataset.queueStatus = '';
            row.appendChild(status);
            if (kept) row.appendChild(button('open', 'Open', entry.number));
            if (entry.status !== 'running') {
                const remove = button('remove', '×', entry.number);
                remove.setAttribute('aria-label', `Remove run ${entry.number} from the queue`);
                row.appendChild(remove);
            }
            if (entry.missing) {
                row.appendChild(element('div', entry.missing, 'flex-basis:100%; color:#e8c66c;'));
            }
            strip.appendChild(row);
        }
        return strip;
    }

    /** One running entry's percent, without rebuilding the buttons under a finger */
    progress(entry) {
        const status = this.root.querySelector(`[data-queue-entry="${entry.number}"] [data-queue-status]`);
        if (status) status.textContent = statusText(entry, false);
    }
}
