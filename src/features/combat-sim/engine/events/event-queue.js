// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
/**
 * EventQueue — simple binary min-heap with linear scan queries.
 *
 * Optimized for the combat sim's access pattern: frequent add/remove (every tick)
 * with rare queries (a few per encounter). The heap typically holds 10-30 events,
 * making linear scans trivially fast and eliminating the overhead of maintaining
 * secondary indexes on every mutation.
 */

/**
 * Binary min-heap with O(log n) removal via position tracking.
 */
class IndexedMinHeap {
    constructor() {
        this.data = [];
    }

    get size() {
        return this.data.length;
    }

    push(event) {
        event._heapIndex = this.data.length;
        this.data.push(event);
        this._siftUp(this.data.length - 1);
    }

    pop() {
        if (this.data.length === 0) return undefined;
        const top = this.data[0];
        const last = this.data.pop();
        if (this.data.length > 0) {
            last._heapIndex = 0;
            this.data[0] = last;
            this._siftDown(0);
        }
        top._heapIndex = -1;
        return top;
    }

    remove(event) {
        const idx = event._heapIndex;
        if (idx === undefined || idx < 0 || idx >= this.data.length || this.data[idx] !== event) {
            return false;
        }

        if (idx === this.data.length - 1) {
            this.data.pop();
            event._heapIndex = -1;
            return true;
        }

        const last = this.data.pop();
        last._heapIndex = idx;
        this.data[idx] = last;
        event._heapIndex = -1;

        this._siftUp(idx);
        this._siftDown(idx);
        return true;
    }

    _siftUp(idx) {
        const data = this.data;
        while (idx > 0) {
            const parent = (idx - 1) >> 1;
            if (!this._comesBefore(data[idx], data[parent])) break;
            const tmp = data[parent];
            data[parent] = data[idx];
            data[idx] = tmp;
            data[parent]._heapIndex = parent;
            data[idx]._heapIndex = idx;
            idx = parent;
        }
    }

    _siftDown(idx) {
        const data = this.data;
        const len = data.length;
        while (true) {
            let smallest = idx;
            const left = 2 * idx + 1;
            const right = 2 * idx + 2;

            if (left < len && this._comesBefore(data[left], data[smallest])) smallest = left;
            if (right < len && this._comesBefore(data[right], data[smallest])) smallest = right;

            if (smallest === idx) break;

            const tmp = data[smallest];
            data[smallest] = data[idx];
            data[idx] = tmp;
            data[smallest]._heapIndex = smallest;
            data[idx]._heapIndex = idx;
            idx = smallest;
        }
    }

    /**
     * Heap order: earlier time first, and insertion order between events that
     * share a nanosecond.
     *
     * The tie-break is a CONVENTION, not a measured mechanic. What the server
     * does with two simultaneous events is not observable from the client: the
     * stream batches a tick, our arrival timestamps carry about 20 ms of
     * jitter, and same-timestamp events cannot be separated at all. What this
     * buys is that the order stops depending on heap topology, so it no longer
     * shifts when unrelated scheduling changes move a sift around. Do not read
     * FIFO here as something the game was observed to do.
     */
    _comesBefore(left, right) {
        return left.time < right.time || (left.time === right.time && left._queueSequence < right._queueSequence);
    }
}

/**
 * EventQueue with O(log n) add/remove and linear scan queries.
 */
class EventQueue {
    constructor() {
        this.minHeap = new IndexedMinHeap();
        this.nextSequence = 0;
    }

    /**
     * Add event to the queue.
     * @param {Object} event
     */
    addEvent(event) {
        // A binary heap does not otherwise preserve insertion order among equal
        // timestamps. Combat frequently schedules simultaneous expirations,
        // attacks, and ticks, so use a queue-local sequence as a stable tie-break.
        event._queueSequence = this.nextSequence++;
        this.minHeap.push(event);
    }

    /**
     * Pop the earliest event.
     * @returns {Object|undefined}
     */
    getNextEvent() {
        return this.minHeap.pop();
    }

    /**
     * Check if any event of the given type exists.
     * @param {string} type
     * @returns {boolean}
     */
    containsEventOfType(type) {
        const data = this.minHeap.data;
        for (let i = 0; i < data.length; i++) {
            if (data[i].type === type) return true;
        }
        return false;
    }

    /**
     * Check if an event of the given type and hrid exists.
     * @param {string} type
     * @param {string} hrid
     * @returns {boolean}
     */
    containsEventOfTypeAndHrid(type, hrid) {
        const data = this.minHeap.data;
        for (let i = 0; i < data.length; i++) {
            if (data[i].type === type && data[i].hrid === hrid) return true;
        }
        return false;
    }

    /**
     * Get an event matching type + source.
     * @param {string} type
     * @param {Object} source
     * @returns {Object|null}
     */
    getByTypeAndSource(type, source) {
        const data = this.minHeap.data;
        for (let i = 0; i < data.length; i++) {
            if (data[i].type === type && data[i].source === source) return data[i];
        }
        return null;
    }

    /**
     * Clear all events matching type + source.
     * @param {string} type
     * @param {Object} source
     * @returns {boolean} true if any events were cleared
     */
    clearByTypeAndSource(type, source) {
        // Snapshot matches first: removing during index iteration can skip events displaced by heap sifts
        const matches = this.minHeap.data.filter((event) => event.type === type && event.source === source);
        for (const event of matches) {
            this.minHeap.remove(event);
        }
        return matches.length > 0;
    }

    /**
     * Clear all events matching type + hrid.
     * @param {string} type
     * @param {string} hrid
     * @returns {boolean}
     */
    clearByTypeAndHrid(type, hrid) {
        const matches = this.minHeap.data.filter((event) => event.type === type && event.hrid === hrid);
        for (const event of matches) {
            this.minHeap.remove(event);
        }
        return matches.length > 0;
    }

    /**
     * Clear all events for a unit (as source OR target).
     * @param {Object} unit
     */
    clearEventsForUnit(unit) {
        const matches = this.minHeap.data.filter((event) => event.source === unit || event.target === unit);
        for (const event of matches) {
            this.minHeap.remove(event);
        }
    }

    /**
     * Clear all events of a given type.
     * @param {string} type
     */
    clearEventsOfType(type) {
        const matches = this.minHeap.data.filter((event) => event.type === type);
        for (const event of matches) {
            this.minHeap.remove(event);
        }
    }

    /**
     * Clear all events and reset.
     */
    clear() {
        // Mark every dropped event as out of the queue, as remove() and pop() do, so a holder of one (a unit's
        // charging cast) can tell it is gone
        for (const event of this.minHeap.data) event._heapIndex = -1;
        this.minHeap = new IndexedMinHeap();
        this.nextSequence = 0;
    }

    /**
     * Generic clearMatching for complex predicates.
     * @param {Function} fn - Predicate
     * @returns {boolean}
     */
    clearMatching(fn) {
        const matches = this.minHeap.data.filter(fn);
        for (const event of matches) {
            this.minHeap.remove(event);
        }
        return matches.length > 0;
    }

    /**
     * Generic getMatching for complex predicates.
     * @param {Function} fn - Predicate
     * @returns {Object|null}
     */
    getMatching(fn) {
        const data = this.minHeap.data;
        for (let i = 0; i < data.length; i++) {
            if (fn(data[i])) return data[i];
        }
        return null;
    }
}

export default EventQueue;
