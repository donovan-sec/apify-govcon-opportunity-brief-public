import { Actor, log } from 'apify';
import { DeltaTracker } from './delta.js';
import { mapWithConcurrency } from './http.js';
import { resolveInput } from './input.js';
import { matchesAgency, normalize } from './normalize.js';
import {
    MAX_PAGE_SIZE,
    detailFetchIsBroken,
    fetchNoticeDetail,
    fetchOrganization,
    fetchSearchPage,
    fetchSearchTotal,
} from './sam.js';
import type { ActorInput, Opportunity, SamSearchResult } from './types.js';

/** Billable event name. Must match the event map configured on the Actor. */
const CHARGE_EVENT = 'opportunity';

/** SAM.gov answers detail requests in ~100ms; this keeps a big run polite but quick. */
const DETAIL_CONCURRENCY = 8;
const FREE_OPPORTUNITY_LIMIT = 10;

function isPayingApifyUser(): boolean {
    return process.env.APIFY_USER_IS_PAYING === '1' || process.env.APIFY_USER_IS_PAYING === 'true';
}

/**
 * Identity of a notice for deduplication.
 *
 * Deliberately NOT the solicitation number on its own. Award notices reuse one
 * solicitation number across separate awards and line items, so keying on it
 * alone discarded ~18% of a live award sample as false duplicates (164 of 200
 * kept, against 197 with this key). SAM's genuine duplicates repeat the title
 * and awardee as well, so those still collapse.
 */
function dedupeKey(result: SamSearchResult): string {
    const solicitation = result.solicitationNumber?.trim();
    if (!solicitation) return `id:${result._id}`;
    return [solicitation, result.title?.trim() ?? '', result.award?.awardee?.name?.trim() ?? ''].join('|');
}

await Actor.init();

const input = resolveInput(((await Actor.getInput()) ?? {}) as ActorInput);
const { searchParams, maxResults: requestedMaxResults, deltaMode, agencyContains } = input;
const isPaying = isPayingApifyUser();
const maxResults = isPaying ? requestedMaxResults : Math.min(requestedMaxResults, FREE_OPPORTUNITY_LIMIT);
const freeTierLimited = !isPaying && maxResults < requestedMaxResults;

// Under FREE pricing (and local runs) there is no event map to charge against,
// so pushData must be called without an event name. Passing one to a non-PPE
// Actor is how you get a run that pushes nothing.
const chargingManager = Actor.getChargingManager();
const isPayPerEvent = chargingManager.getPricingInfo().isPayPerEvent;
if (!isPayPerEvent) {
    log.info('Actor is not running under pay-per-event pricing; results will not be charged.');
} else {
    // Logged every run on purpose. A paid run that delivers records but charges
    // nothing is this Actor's known historical failure mode, and it is silent:
    // nothing errors, results look perfect, and the revenue is simply absent.
    log.info('Pay-per-event pricing active', {
        maxTotalChargeUsd: chargingManager.getMaxTotalChargeUsd(),
        chargeableOpportunities: chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT),
    });
}

const delta = await DeltaTracker.open();

const totalAvailable = await fetchSearchTotal(searchParams);
log.info('Starting SAM.gov scrape', {
    filters: searchParams,
    maxResults,
    deltaMode,
    agencyContains: agencyContains || '(none)',
    totalAvailable,
    isPaying,
});

if (totalAvailable === 0) {
    log.warning('No opportunities match these filters. Nothing to do.');
}

let delivered = 0;
let skippedUnchanged = 0;
let skippedAgency = 0;
let duplicates = 0;
let detailAttempts = 0;
let detailFailures = 0;
let chargeLimitReached = false;

const seenThisRun = new Set<string>();

// Fixed for the whole run. SAM.gov pages by index rather than offset, so a
// page size that shrinks as results are delivered makes consecutive pages
// overlap, re-fetching records that were already handled. Overshooting a
// little is cheap; the client-side filters below reject rows for free.
const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(maxResults, 50));

for (let page = 0; delivered < maxResults && !chargeLimitReached; page++) {
    const results = await fetchSearchPage({
        ...searchParams,
        page: String(page),
        size: String(pageSize),
    });

    if (results.length === 0) {
        log.info('No more results from SAM.gov.');
        break;
    }

    // SAM.gov really does publish byte-identical duplicate notices under
    // different notice IDs (observed seconds apart on the same award), and the
    // `-modifiedDate` sort shifts under us mid-run so pages can overlap too.
    // Dedupe before spending a detail request, and never charge for a repeat.
    const fresh: SamSearchResult[] = [];
    for (const result of results) {
        const key = dedupeKey(result);
        if (seenThisRun.has(key)) {
            duplicates++;
            continue;
        }
        seenThisRun.add(key);
        fresh.push(result);
    }

    // Delta filtering happens before the detail fetch so an unchanged notice
    // costs nothing: no request to SAM.gov, no charge to the user.
    const candidates = fresh.filter((result) => {
        if (!deltaMode) return true;
        if (delta.classify(result) === 'unchanged') {
            delta.record(result);
            skippedUnchanged++;
            return false;
        }
        return true;
    });

    const details = await mapWithConcurrency(candidates, DETAIL_CONCURRENCY, (result) =>
        fetchNoticeDetail(result._id),
    );

    detailAttempts += candidates.length;
    detailFailures += details.filter((detail) => detail === null).length;

    // Incomplete notices are dropped below, so a dead detail endpoint delivers
    // nothing while still paging through the whole result set hunting for a
    // record it can complete. Stop instead of walking the federal register.
    if (detailFetchIsBroken(detailAttempts, detailFailures)) {
        await Actor.fail(
            `SAM.gov's detail endpoint failed for ${detailFailures} of ${detailAttempts} notices, ` +
                'so there is nothing complete left to deliver. The undocumented sam.gov/api/prod ' +
                'paths have most likely changed and need re-deriving from browser devtools.',
        );
    }

    for (const [index, result] of candidates.entries()) {
        if (delivered >= maxResults) break;

        // A notice without its detail record is missing contacts, NAICS, PSC,
        // set-aside and the full description: the fields this Actor exists to
        // provide. Drop it rather than shipping a search-level husk the user
        // has to spot and filter out. Nothing is pushed, so nothing is charged,
        // and `delta.record` below is never reached, so the notice comes back
        // as new on the next run instead of being buried as already seen.
        const detail = details[index] ?? null;
        if (detail === null) continue;

        // Only a minority of notices arrive without an agency hierarchy; those
        // get a cached lookup so the agency fields aren't left empty.
        const organizationId = detail?.data2?.organizationId ?? null;
        const org =
            (result.organizationHierarchy ?? []).length === 0 && organizationId
                ? await fetchOrganization(organizationId)
                : null;

        const opportunity: Opportunity = normalize(result, detail, delta.classify(result), org);

        if (agencyContains !== '' && !matchesAgency(opportunity, agencyContains)) {
            skippedAgency++;
            continue;
        }

        // pushData with an event name charges and delivers atomically, so the
        // user is never billed for a record that didn't reach the dataset.
        const pushResult = isPayPerEvent
            ? await Actor.pushData(opportunity, CHARGE_EVENT)
            : await Actor.pushData(opportunity);

        delivered++;
        delta.record(result);

        if (isPayPerEvent && delivered === 1) {
            log.info('First charge result', { chargeResult: pushResult });
        }

        if (pushResult && (pushResult as { eventChargeLimitReached?: boolean }).eventChargeLimitReached) {
            log.warning('Run charge limit reached, stopping cleanly.', { delivered });
            chargeLimitReached = true;
            break;
        }
    }

    if (results.length < pageSize) {
        log.info('Reached the end of the SAM.gov result set.');
        break;
    }
}

await delta.save();

if (freeTierLimited) {
    await Actor.setStatusMessage(
        `Free Apify plan limit reached — returned ${delivered} sample row(s). Upgrade to a paid Apify plan for full runs. Free-plan usage does not unlock full output.`,
    );
}

log.info('Scrape complete', {
    delivered,
    duplicates,
    skippedUnchanged,
    skippedAgency,
    detailAttempts,
    detailFailures,
    chargeLimitReached,
    freeTierLimited,
});

if (detailFailures > 0) {
    log.warning(
        `${detailFailures} of ${detailAttempts} notice(s) were dropped because SAM.gov's detail ` +
            'endpoint did not answer for them. They were neither delivered nor charged, and are ' +
            'still marked unseen, so the next run will try them again.',
    );
}

await Actor.exit();
