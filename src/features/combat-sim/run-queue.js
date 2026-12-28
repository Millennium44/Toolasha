/**
 * The Combat Sim's queue of single-zone runs: setups frozen when they were added, run one after another.
 *
 * Holds no DOM and imports nothing: the panel says whether a run may start, runs one entry, and draws. The queue
 * lives for the session only and is never saved.
 *
 * - Every entry starts through the panel's own "may a run start" check. Refused, the entry stays waiting, the reason
 *   is kept in `blocked` and the check is asked again every {@link RETRY_MS}: the other searches announce no end.
 *   That timer exists only while the queue is armed and refused.
 * - A cancelled run goes back to waiting and disarms the queue; if something else cancelled it, `note` says so. A
 *   failed one is marked and the next one starts.
 * - `reset()` (teardown, character switch) bumps `generation`, so a run still out changes nothing when it lands.
 */

/** Entries the queue holds at once, finished ones included: no more than the Results history keeps */
export const QUEUE_CAP = 10;
/** How often a refused queue asks again */
export const RETRY_MS = 2000;

export class RunQueue {
    /**
     * @param {Object} host
     * @param {() => string|null} host.blockedReason - Why no run may start now, null when one may
     * @param {(entry: Object, onPercent: (percent: number) => void) => Promise<{status: 'done'|'failed'|'cancelled'
     *   |'stale', historyId?: number, message?: string}>} host.runEntry - Runs one entry
     * @param {() => boolean} host.isStale - The entries belong to someone no longer logged in
     * @param {() => void} host.onChange - Redraw
     * @param {(entry: Object) => void} host.onProgress - One entry's percent moved
     */
    constructor(host) {
        this.host = host;
        this.entries = [];
        /** Never reused before a reset, so removing an entry renames no other */
        this._seq = 0;
        this.generation = 0;
        /** Run all was pressed and nothing has stopped it since */
        this.active = false;
        /** Why the next entry has not started */
        this.blocked = '';
        /** Why the queue stopped, when it was not the player who stopped it */
        this.note = '';
        this._pumping = false;
        this._timer = null;
    }

    get isFull() {
        return this.entries.length >= QUEUE_CAP;
    }

    /**
     * @param {Object} item - What the entry carries (`inputs`, `text`, `title`, `ownerId`)
     * @returns {Object|null} The entry, or null when the queue is full
     */
    add(item) {
        if (this.isFull) return null;
        const entry = { ...item, number: ++this._seq, status: 'waiting', percent: 0, historyId: null, error: '' };
        this.entries.push(entry);
        this.host.onChange();
        return entry;
    }

    /** Drop one entry that is not running */
    remove(number) {
        const index = this.entries.findIndex((entry) => entry.number === number);
        if (index < 0) return;
        if (this.entries[index].status === 'running') return;
        this.entries.splice(index, 1);
        this._disarmIfNothingWaits();
        this.host.onChange();
    }

    /** Drop everything but the entry that is running */
    clear() {
        this.entries = this.entries.filter((entry) => entry.status === 'running');
        this.note = '';
        this._disarmIfNothingWaits();
        this.host.onChange();
    }

    /** Arm the queue. A second press while armed does nothing */
    async runAll() {
        if (this.active || !this.entries.some((entry) => entry.status === 'waiting')) return;
        this.active = true;
        this.note = '';
        this.host.onChange();
        await this._pump();
    }

    /** Start nothing more. A run in flight is the panel's to cancel */
    stop() {
        this.active = false;
        this.blocked = '';
        this._clearTimer();
        this.host.onChange();
    }

    /** Forget every entry, and whatever is still out */
    reset() {
        this.generation++;
        this.entries = [];
        // The history these numbers label goes with the entries
        this._seq = 0;
        this.active = false;
        this.blocked = '';
        this.note = '';
        this._pumping = false;
        this._clearTimer();
        this.host.onChange();
    }

    /** With nothing to run and nothing running there is nothing to stay armed for */
    _disarmIfNothingWaits() {
        if (this.entries.some((entry) => entry.status === 'waiting' || entry.status === 'running')) return;
        this.active = false;
        this.blocked = '';
        this._clearTimer();
    }

    _clearTimer() {
        clearTimeout(this._timer);
        this._timer = null;
    }

    /** Run waiting entries until there are none, one is refused, or one is cancelled */
    async _pump() {
        if (this._pumping) return;
        this._pumping = true;
        const generation = this.generation;
        this._clearTimer();
        while (this.active) {
            if (this.host.isStale()) {
                this.reset();
                return;
            }
            const entry = this.entries.find((candidate) => candidate.status === 'waiting');
            if (!entry) {
                this.active = false;
                this.blocked = '';
                break;
            }
            const reason = this.host.blockedReason();
            if (reason) {
                this.blocked = reason;
                this._timer = setTimeout(() => {
                    this._timer = null;
                    this._pump();
                }, RETRY_MS);
                break;
            }
            this.blocked = '';
            entry.status = 'running';
            entry.percent = 0;
            entry.error = '';
            this.host.onChange();

            let outcome;
            try {
                outcome = await this.host.runEntry(entry, (percent) => {
                    if (generation !== this.generation) return;
                    entry.percent = percent;
                    this.host.onProgress(entry);
                });
            } catch (error) {
                console.error('[CombatSimUI] A queued run failed:', error);
                outcome = { status: 'failed', message: error?.message };
            }
            if (generation !== this.generation) return;

            if (outcome.status === 'done') {
                entry.status = 'done';
                entry.historyId = outcome.historyId;
                // The result is in the history now: twenty frozen parties need not be kept
                entry.inputs = null;
            } else if (outcome.status === 'failed') {
                entry.status = 'failed';
                entry.error = outcome.message || 'Unknown error';
                entry.inputs = null;
            } else if (outcome.status === 'cancelled') {
                entry.status = 'waiting';
                // `stop()` disarms before it cancels, so a queue still armed was stopped by something else
                if (this.active) {
                    this.note = `Another simulation stopped run ${entry.number}. Run all continues.`;
                }
                this.active = false;
            } else {
                this.reset();
                return;
            }
            this.host.onChange();
        }
        this._pumping = false;
        this.host.onChange();
    }
}
