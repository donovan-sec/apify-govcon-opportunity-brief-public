import { Actor, log } from 'apify';
import type { DeltaStatus, SamSearchResult } from './types.js';

/**
 * A NAMED store, not the default one. The default key-value store is scoped to
 * a single run and is wiped between runs, including schedule-triggered ones,
 * which would make every notice look brand new on every run.
 */
// Storage access is scoped per Actor under Apify's limited-permissions model.
// Reusing the legacy SAM scraper's store name resolves to a store this Actor
// cannot access and fails every paid run with HTTP 403.
const STORE_NAME = 'govcon-opportunity-change-monitor-state';
const STATE_KEY = 'seen-notices';
const MAX_AGE_DAYS = 120;

interface SeenEntry {
    /** Fingerprint of the fields that define "changed" for this notice. */
    fingerprint: string;
    /** ISO timestamp of when we last saw this notice, for expiry pruning. */
    lastSeen: string;
}

type SeenMap = Record<string, SeenEntry>;

/**
 * Build the value that decides new-vs-updated-vs-unchanged.
 *
 * SAM.gov bumps `modifiedDate` on every amendment, so it is the signal. The
 * response deadline and cancellation flag are folded in because a notice whose
 * deadline moved or that got cancelled is materially different to a bidder even
 * on the rare occasion SAM doesn't touch the timestamp.
 */
function fingerprint(result: SamSearchResult): string {
    return [
        result.modifiedDate ?? '',
        result.responseDate ?? '',
        result.isCanceled === true ? 'cancelled' : '',
        result.isActive === false ? 'inactive' : '',
    ].join('~');
}

export class DeltaTracker {
    private constructor(
        private readonly store: Awaited<ReturnType<typeof Actor.openKeyValueStore>>,
        private readonly previous: SeenMap,
        private readonly current: SeenMap = {},
    ) {}

    static async open(): Promise<DeltaTracker> {
        const store = await Actor.openKeyValueStore(STORE_NAME);
        const previous = ((await store.getValue<SeenMap>(STATE_KEY)) ?? {}) as SeenMap;
        log.info(`Delta state loaded: ${Object.keys(previous).length} notice(s) previously seen`);
        return new DeltaTracker(store, previous);
    }

    /**
     * Classify a notice against the previous run. Deliberately does not record
     * it: a notice is only marked seen once it has actually reached the dataset,
     * so a run that stops early (charge limit, abort) doesn't bury notices it
     * never delivered.  Call `record` after the push instead.
     */
    classify(result: SamSearchResult): DeltaStatus {
        const seenBefore = this.previous[result._id];
        if (!seenBefore) return 'new';
        return seenBefore.fingerprint === fingerprint(result) ? 'unchanged' : 'updated';
    }

    /** Mark a notice as seen in this run. */
    record(result: SamSearchResult): void {
        this.current[result._id] = {
            fingerprint: fingerprint(result),
            lastSeen: new Date().toISOString(),
        };
    }

    /**
     * Persist state for the next run.
     *
     * Carries forward notices that weren't seen this run (a run scoped to a
     * different NAICS or agency must not make unrelated notices look "new" next
     * time), but drops anything untouched for MAX_AGE_DAYS so the store doesn't
     * grow without bound.
     */
    async save(): Promise<void> {
        const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
        const merged: SeenMap = { ...this.current };
        let pruned = 0;

        for (const [id, entry] of Object.entries(this.previous)) {
            if (merged[id]) continue;
            const lastSeen = new Date(entry.lastSeen).getTime();
            if (Number.isFinite(lastSeen) && lastSeen >= cutoff) {
                merged[id] = entry;
            } else {
                pruned++;
            }
        }

        await this.store.setValue(STATE_KEY, merged);
        log.info(
            `Delta state saved: ${Object.keys(merged).length} notice(s) tracked, ${pruned} expired entry(ies) pruned`,
        );
    }
}
