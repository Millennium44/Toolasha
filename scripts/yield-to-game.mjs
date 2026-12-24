/**
 * Lower this process's priority on Windows, so tests and builds give way to a game open on the same machine.
 *
 * Child processes inherit it. Measured 2026-12-24 over four live tabs: storage waits of 3 s and more came in 6-7% of
 * the tab-minutes with a suite or build running, and in none of the 222 without one. An idle machine loses nothing.
 */
import os from 'node:os';

if (process.platform === 'win32') {
    try {
        os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
        // Not allowed to: the run goes on at the normal priority
    }
}
