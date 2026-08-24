// Apify SDK - toolkit for building Apify Actors (Read more at https://docs.apify.com/sdk/js/)
import { Actor } from 'apify';
import { Dataset, log } from 'crawlee';

await Actor.init();

const {
    apiKey = process.env.SAM_API_KEY ?? '',
    keywords = '',
    naicsCodes = [],
    postedWithinDays = 30,
    maxResults = 1000,
    includeExpired = false,
    procurementType = '',
} = (await Actor.getInput()) ?? {};

if (!apiKey) {
    throw new Error(
        'No SAM.gov API key available. Either pass apiKey in the input, or the Actor operator must set the SAM_API_KEY environment variable.',
    );
}

// Strips HTML tags/entities from SAM.gov's description HTML so the dataset
// field is readable plain text rather than markup.
const stripHtml = (html) =>
    html
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

// Fetches the real opportunity description text. SAM.gov's search API only
// returns a URL to a separate description endpoint (returns
// {"description": "<html>...</html>"}), not the text itself.
//
// SAM.gov enforces a DAILY quota on this endpoint (confirmed via
// `retry-after` header pointing to next midnight UTC on 429, not a
// short burst window) — once exhausted, every call fails for the rest
// of the day. There is no useful client-side retry once that happens,
// so we detect it, stop calling the endpoint entirely for the rest of
// this run, and surface it clearly instead of silently returning ''
// for every remaining record.
let descriptionQuotaExhausted = false;

const fetchDescription = async (descriptionUrl) => {
    if (!descriptionUrl || descriptionQuotaExhausted) return '';
    try {
        const params = new URLSearchParams({ api_key: apiKey });
        const resp = await fetch(`${descriptionUrl}&${params.toString()}`, {
            headers: { 'User-Agent': 'ApifyActor/1.0 (sam-gov-contract-scraper)' },
        });
        if (resp.status === 429) {
            descriptionQuotaExhausted = true;
            log.warning(
                'SAM.gov description endpoint quota exhausted for today (daily limit, resets at UTC midnight). Remaining records will have an empty description field.',
                { retryAfter: resp.headers.get('retry-after') },
            );
            return '';
        }
        if (!resp.ok) {
            log.warning('Description fetch failed', { status: resp.status, descriptionUrl });
            return '';
        }
        const data = await resp.json();
        return stripHtml(data?.description ?? '');
    } catch (err) {
        log.warning('Failed to fetch description', { descriptionUrl, message: err.message });
        return '';
    }
};

// SAM.gov Get Opportunities Public API
// Docs: https://open.gsa.gov/api/get-opportunities-public-api/
const SAM_API_BASE = 'https://api.sam.gov/opportunities/v2/search';
const PAGE_SIZE = 1000; // max per request

const formatDate = (d) =>
    `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;

const postedFrom = new Date();
postedFrom.setDate(postedFrom.getDate() - postedWithinDays);

const baseParams = {
    api_key: apiKey,
    postedFrom: formatDate(postedFrom),
    postedTo: formatDate(new Date()),
    limit: String(PAGE_SIZE),
    ...(keywords ? { title: keywords } : {}),
    ...(naicsCodes.length > 0 ? { ncode: naicsCodes[0] } : {}), // API accepts one NAICS at a time
    ...(!includeExpired ? { active: 'Yes' } : {}),
    ...(procurementType ? { ptype: procurementType } : {}),
};

log.info('Starting SAM.gov API scrape', {
    keywords,
    naicsCodes,
    postedWithinDays,
    maxResults,
    dateRange: `${baseParams.postedFrom} → ${baseParams.postedTo}`,
});

let offset = 0;
let totalFetched = 0;
let totalSaved = 0;
let totalAvailable = null;
const seenSolicitations = new Set();

while (true) {
    const params = new URLSearchParams({ ...baseParams, offset: String(offset) });
    const url = `${SAM_API_BASE}?${params.toString()}`;
    const safeUrl = url.replace(/api_key=[^&]+/, 'api_key=REDACTED');

    log.info('Fetching page', { offset, url: safeUrl });

    let data;
    try {
        const resp = await fetch(url, {
            headers: { 'User-Agent': 'ApifyActor/1.0 (sam-gov-contract-scraper)' },
        });

        if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            log.error('API request failed', { status: resp.status, body: body.slice(0, 500) });
            break;
        }

        data = await resp.json();
    } catch (err) {
        log.error('Fetch error', { message: err.message });
        break;
    }

    const opportunities = data?.opportunitiesData ?? [];

    if (totalAvailable === null) {
        totalAvailable = data?.totalRecords ?? 0;
        log.info(`Total available: ${totalAvailable} opportunities`);
    }

    if (opportunities.length === 0) {
        log.info('No more results.');
        break;
    }

    let savedThisPage = 0;
    let hitMaxResults = false;
    for (const opp of opportunities) {
        // SAM.gov's own API returns duplicate notices under different
        // noticeIds for the same solicitation — dedupe on solicitation number.
        const dedupeKey = opp.solicitationNumber || opp.noticeId;
        if (dedupeKey && seenSolicitations.has(dedupeKey)) continue;
        if (dedupeKey) seenSolicitations.add(dedupeKey);

        const description = await fetchDescription(opp.description);

        await Dataset.pushData({
            title: opp.title ?? '',
            solicitationNumber: opp.solicitationNumber ?? '',
            agency: opp.fullParentPathName ?? opp.organizationId ?? '',
            naicsCode: opp.naicsCode ?? '',
            postedDate: opp.postedDate ?? '',
            responseDeadline: opp.responseDeadLine ?? '',
            type: opp.type ?? '',
            setAside: opp.typeOfSetAside ?? '',
            placeOfPerformance: [
                opp.placeOfPerformance?.city?.name,
                opp.placeOfPerformance?.state?.code,
            ].filter(Boolean).join(', '),
            description: description.slice(0, 2000),
            url: `https://sam.gov/opp/${opp.noticeId}/view`,
            noticeId: opp.noticeId ?? '',
            scrapedAt: new Date().toISOString(),
        });
        savedThisPage += 1;
        totalSaved += 1;

        // Check against the actual saved (deduped) count, not raw records
        // fetched from the API — otherwise maxResults is silently ignored
        // whenever a page contains duplicates.
        if (totalSaved >= maxResults) {
            hitMaxResults = true;
            break;
        }
    }

    totalFetched += opportunities.length;
    log.info(`Saved ${savedThisPage} new this page (${totalSaved} total saved, ${totalFetched}/${totalAvailable} raw fetched)`);

    if (hitMaxResults || totalFetched >= totalAvailable) {
        log.info(hitMaxResults ? 'Reached maxResults, stopping.' : 'No more results available, stopping.');
        break;
    }

    offset += PAGE_SIZE;
}

log.info(`Scraping complete. Total opportunities saved: ${totalSaved}`);

await Actor.exit();

