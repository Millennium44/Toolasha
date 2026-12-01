/**
 * Once-a-session notice keys shared by the sync modules, in a module of their own so the payload, the manager and
 * the repair read one constant and no test that stubs one of them leaves another without it.
 */

/** The notice key of a sync record damaged on disk, apart from a read that failed for now */
export const DAMAGED_SYNC_RECORD_NOTICE = 'store-unreadable:damaged';
