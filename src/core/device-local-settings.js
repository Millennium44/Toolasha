/**
 * Setting IDs that describe the machine rather than the account.
 *
 * Not secrets — nothing here would matter if it were read. They are removed for
 * the opposite reason to the credentials above: the value is *true here and
 * wrong elsewhere*. The thread settings are a core count. An eight-core
 * desktop's number arriving on a two-core laptop does not fail loudly; the
 * laptop just oversubscribes itself and every simulation it runs gets slower,
 * with nothing on screen to connect that to a sync that happened days ago. A
 * number that must be measured per machine cannot be carried between machines.
 *
 * These *are* shared across every character on this device — see
 * `SHARED_SETTING_IDS` in `settings-storage.js`, which is where the sharing
 * is decided. This list only says they stop at the edge of the device: sync never carries them,
 * and a settings file never sets them.
 */
export const DEVICE_LOCAL_SETTING_IDS = [
    'combatSim_maxThreads',
    'combatSim_uncapThreads',
    'combatSim_maxConcurrentSims',
    'combatSim_resimMaxMinutes',
    'labSim_allFightsSimBudget',
    // The split gist layout: each device decides its own (a choice, or the gist's layout when untouched; see
    // sync-manager `_writeLayout`). Carried, a new install's default "on" reached 3.97 devices, which have no
    // follow rule: their merge hands a fill-vs-fill tie to the gist (localStampWins) and a pressed Pull takes the
    // gist's value outright, and they then wrote split over a chunk gist, locking out every older device
    'sync_splitGist',
];
