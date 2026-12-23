// Ported from the MWI Combat Simulator (MIT (c) 2024 AmVoidGuy) - see third-party/mwi-combat-simulator/.
/**
 * EventQueue — binary min-heap, with an index for the one lookup made on every swing.
 *
 * A party of five keeps 10-30 events queued, where a linear scan costs nothing. A guild trial keeps thousands
 * (every aura cast queues an expiration check per ally), and asking "does this unit already have a swing or a cast
 * queued" by scanning them was most of a sixty-player run. So the type + source lookups go through an index; the
 * rare queries (a few per encounter) still scan.
 */

/**
 * Binary min-heap with O(log n) removal via position tracking.
 */
class IndexedMinHeap {
    constructor() {
        this.data = [];
        /** Event type → source unit → that unit's queued events of the type; events with no source are left out */
        this.bySource = new Map();
    }

    get size() {
        return this.data.length;
    }

    /**
     * The queued events of a type from a source.
     * @param {string} type
     * @param {Object} source
     * @returns {Array<Object>|undefined} The live list, in no particular order: copy it before removing any
     */
    ofSource(type, source) {
        return this.bySource.get(type)?.get(source);
    }

    _index(event) {
        if (!event.source) return;
        let sources = this.bySource.get(event.type);
        if (!sources) {
            sources = new Map();
            this.bySource.set(event.type, sources);
        }
        const list = sources.get(event.source);
        if (list) {
            event._sourceIndex = list.length;
            list.push(event);
        } else {
            event._sourceIndex = 0;
            sources.set(event.source, [event]);
        }
    }

    _unindex(event) {
        if (!event.source) return;
        // An emptied list stays (until forgetSource): the same unit queues the same type again within a swing or two
        const list = this.bySource.get(event.type).get(event.source);
        const last = list.pop();
        if (last !== event) {
            list[event._sourceIndex] = last;
            last._sourceIndex = event._sourceIndex;
        }
    }

    /**
     * Drop a unit's emptied lists, so a run does not hold on to every monster it killed.
     * @param {Object} source - A unit with nothing left in the queue
     */
    forgetSource(source) {
        for (const sources of this.bySource.values()) sources.delete(source);
    }

    push(event) {
        this._index(event);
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
        this._unindex(top);
        return top;
    }

    remove(event) {
        const idx = event._heapIndex;
        if (idx === undefined || idx < 0 || idx >= this.data.length || this.data[idx] !== event) {
            return false;
        }
        this._unindex(event);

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
 * EventQueue with O(log n) add/remove, indexed type + source lookups and linear scans for the rest.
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
     * Get an event matching type + source (a unit; events with no source are not found here).
     * @param {string} type
     * @param {Object} source
     * @returns {Object|null}
     */
    getByTypeAndSource(type, source) {
        const queued = this.minHeap.ofSource(type, source);
        if (!queued || queued.length === 0) return null;
        // Of several, the one nearest the front of the heap array, as a scan of it would find
        let first = queued[0];
        for (let i = 1; i < queued.length; i++) {
            if (queued[i]._heapIndex < first._heapIndex) first = queued[i];
        }
        return first;
    }

    /**
     * Clear all events matching type + source.
     * @param {string} type
     * @param {Object} source
     * @returns {boolean} true if any events were cleared
     */
    clearByTypeAndSource(type, source) {
        const queued = this.minHeap.ofSource(type, source);
        if (!queued || queued.length === 0) return false;
        // Removing shortens the live list, so take the last one until it is empty
        while (queued.length > 0) this.minHeap.remove(queued[queued.length - 1]);
        return true;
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
        this.minHeap.forgetSource(unit);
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
