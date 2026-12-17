import { log } from 'apify';
import { fetchJson } from './http.js';
import type { SamDetailResponse, SamSearchResponse, SamSearchResult } from './types.js';

const SEARCH_URL = 'https://sam.gov/api/prod/sgs/v1/search/';
const DETAIL_URL = 'https://sam.gov/api/prod/opps/v2/opportunities';
const ORG_URL = 'https://sam.gov/api/prod/federalorganizations/v1/organizations';

/** Largest page the search endpoint will serve in one request. Verified 2026-08-24. */
export const MAX_PAGE_SIZE = 1000;

/**
 * Every query parameter this actor is allowed to send, verified one by one
 * against the live endpoint on 2026-08-24.
 *
 * This list is a safety guard, not documentation. SAM.gov's search endpoint
 * SILENTLY IGNORES parameters it doesn't recognise and returns the entire
 * 5.6M-record index instead of erroring. A typo like `state` (the real name is
 * `pop_state`) therefore doesn't fail. It bills the user for the whole
 * federal register. Anything not on this list must throw before we build a URL.
 *
 * Confirmed ignored, do not re-add: `classification_code`, `ccode`, `state`,
 * `place_of_performance.state`, `state_province`, `popState`,
 * `organization_name`, `solicitationNumber`.
 */
const SEARCH_PARAM_ALLOWLIST = new Set([
    'random',
    'index',
    'page',
    'size',
    'mode',
    'responseType',
    'sort',
    'q',
    'naics',
    'notice_type',
    'set_aside',
    'psc',
    'pop_state',
    'organization_id',
    'is_active',
    'date_filter_index',
    'publish_date.from',
    'publish_date.to',
    'response_date.from',
    'response_date.to',
    'modified_date.from',
    'modified_date.to',
]);

/** SAM.gov notice type codes, all verified to filter. */
export const NOTICE_TYPES: Record<string, string> = {
    o: 'Solicitation',
    p: 'Presolicitation',
    k: 'Combined Synopsis/Solicitation',
    r: 'Sources Sought',
    a: 'Award Notice',
    s: 'Special Notice',
    u: 'Justification and Approval (J&A)',
    g: 'Sale of Surplus Property',
    i: 'Intent to Bundle Requirements (DoD-Funded)',
};

/** SAM.gov set-aside codes, all verified to filter. */
export const SET_ASIDES: Record<string, string> = {
    SBA: 'Total Small Business Set-Aside',
    SBP: 'Partial Small Business Set-Aside',
    '8A': '8(a) Set-Aside',
    '8AN': '8(a) Sole Source',
    HZC: 'HUBZone Set-Aside',
    HZS: 'HUBZone Sole Source',
    SDVOSBC: 'Service-Disabled Veteran-Owned Small Business Set-Aside',
    SDVOSBS: 'Service-Disabled Veteran-Owned Small Business Sole Source',
    WOSB: 'Women-Owned Small Business Program Set-Aside',
    WOSBSS: 'Women-Owned Small Business Program Sole Source',
    EDWOSB: 'Economically Disadvantaged WOSB Set-Aside',
    EDWOSBSS: 'Economically Disadvantaged WOSB Sole Source',
    LAS: 'Local Area Set-Aside',
    IEE: 'Indian Economic Enterprise Set-Aside',
    ISBEE: 'Indian Small Business Economic Enterprise Set-Aside',
    BICiv: 'Buy Indian Set-Aside',
    VSA: 'Veteran-Owned Small Business Set-Aside',
    VSS: 'Veteran-Owned Small Business Sole Source',
};

export class UnknownSearchParamError extends Error {
    constructor(param: string) {
        super(
            `Refusing to send unknown SAM.gov search parameter "${param}". ` +
                `The endpoint ignores unrecognised parameters and returns the entire index, ` +
                `so this would silently produce wrong (and expensive) results.`,
        );
        this.name = 'UnknownSearchParamError';
    }
}

/**
 * Build a search URL, refusing any parameter outside the verified allow-list.
 * See SEARCH_PARAM_ALLOWLIST for why this guard exists.
 */
export function buildSearchUrl(params: Record<string, string>): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (!SEARCH_PARAM_ALLOWLIST.has(key)) throw new UnknownSearchParamError(key);
        if (value === '') continue;
        query.set(key, value);
    }
    return `${SEARCH_URL}?${query.toString()}`;
}

/**
 * SAM.gov's date filters reject a bare `YYYY-MM-DD` with a non-JSON error page.
 * They require a UTC offset suffix, so dates are always sent as `YYYY-MM-DD-00:00`.
 */
export function formatFilterDate(date: Date): string {
    const iso = date.toISOString().slice(0, 10);
    return `${iso}-00:00`;
}

export async function fetchSearchPage(params: Record<string, string>): Promise<SamSearchResult[]> {
    const url = buildSearchUrl(params);
    const body = await fetchJson<SamSearchResponse>(url);
    return body._embedded?.results ?? [];
}

export async function fetchSearchTotal(params: Record<string, string>): Promise<number> {
    const url = buildSearchUrl({ ...params, size: '1', page: '0' });
    const body = await fetchJson<SamSearchResponse>(url);
    return body.page?.totalElements ?? 0;
}

/**
 * Fetch one notice's full record: description body, contracting officer
 * contacts, NAICS, PSC, set-aside, place of performance and award data.
 *
 * Returns null instead of throwing when a single notice can't be read, so one
 * withdrawn or malformed notice doesn't abort a 1000-record run. The caller
 * drops a notice it can't complete rather than emitting a search-level husk,
 * so a null here costs that one notice, not the run.
 */
export async function fetchNoticeDetail(noticeId: string): Promise<SamDetailResponse | null> {
    try {
        return await fetchJson<SamDetailResponse>(`${DETAIL_URL}/${encodeURIComponent(noticeId)}`);
    } catch (err) {
        log.warning('Could not fetch notice detail; dropping the notice instead of delivering a partial row', {
            noticeId,
            error: (err as Error).message,
        });
        return null;
    }
}

/**
 * Fraction of failed detail fetches that means the endpoint is gone rather
 * than flaky, and the sample size below which the ratio means nothing.
 *
 * Detail failures drop the notice, so a broken endpoint delivers no records at
 * all while still paging through the entire result set looking for one. This
 * stops that walk. Set high on purpose: a partial outage should keep serving
 * the notices it can, and only a near-total failure is worth aborting for.
 */
const DETAIL_FAILURE_ABORT_RATIO = 0.8;
const DETAIL_FAILURE_MIN_SAMPLE = 20;

/** True when detail fetches are failing at a rate that means the path moved. */
export function detailFetchIsBroken(attempts: number, failures: number): boolean {
    if (attempts < DETAIL_FAILURE_MIN_SAMPLE) return false;
    return failures / attempts > DETAIL_FAILURE_ABORT_RATIO;
}

export const noticeUrl = (noticeId: string) => `https://sam.gov/opp/${noticeId}/view`;

/** Human label for a set-aside code, including SAM.gov's literal "NONE". */
export function setAsideLabel(code: string | null): string | null {
    if (code === null) return null;
    if (code === 'NONE') return 'No set-aside';
    return SET_ASIDES[code] ?? code;
}

export interface OrgInfo {
    /** Dotted department-to-office path, e.g. "DEPT OF DEFENSE.DEFENSE HEALTH AGENCY (DHA).…". */
    fullParentPathName: string | null;
    name: string | null;
    type: string | null;
}

/**
 * Look up an organisation by its numeric ID.
 *
 * Only used as a fallback: most search results already carry the full
 * `organizationHierarchy`, but a minority arrive without it and would otherwise
 * ship with a null agency, the field buyers filter on most. Results are cached
 * for the run, so a thousand notices from one agency cost one request.
 */
const orgCache = new Map<string, OrgInfo | null>();

export async function fetchOrganization(organizationId: string): Promise<OrgInfo | null> {
    const cached = orgCache.get(organizationId);
    if (cached !== undefined) return cached;

    let info: OrgInfo | null = null;
    try {
        const body = await fetchJson<{
            _embedded?: { org?: { name?: string | null; type?: string | null; fullParentPathName?: string | null } }[];
        }>(`${ORG_URL}/${encodeURIComponent(organizationId)}`);
        const org = body._embedded?.[0]?.org;
        if (org) {
            info = {
                fullParentPathName: org.fullParentPathName ?? null,
                name: org.name ?? null,
                type: org.type ?? null,
            };
        }
    } catch (err) {
        log.warning('Organisation lookup failed; agency fields will be empty for this notice', {
            organizationId,
            error: (err as Error).message,
        });
    }

    orgCache.set(organizationId, info);
    return info;
}
