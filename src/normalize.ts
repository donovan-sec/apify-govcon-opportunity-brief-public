import { htmlToText, toIso } from './http.js';
import { NOTICE_TYPES, noticeUrl, setAsideLabel } from './sam.js';
import type { OrgInfo } from './sam.js';
import type {
    Contact,
    DeltaStatus,
    Opportunity,
    PlaceOfPerformance,
    SamAddress,
    SamDetailResponse,
    SamOrgNode,
    SamSearchResult,
} from './types.js';

const blankToNull = (value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
};

/** Pick the organisation node at a given hierarchy type, e.g. DEPARTMENT or OFFICE. */
const orgNamed = (hierarchy: SamOrgNode[], type: string): string | null =>
    blankToNull(hierarchy.find((node) => node.type === type)?.name);

function toPlace(address: SamAddress | null | undefined): PlaceOfPerformance | null {
    if (!address) return null;
    const place: PlaceOfPerformance = {
        city: blankToNull(address.city?.name),
        state: blankToNull(address.state?.code),
        stateName: blankToNull(address.state?.name),
        zip: blankToNull(address.zip),
        country: blankToNull(address.country?.code),
    };
    return Object.values(place).some((value) => value !== null) ? place : null;
}

/**
 * Award amounts arrive as strings like "25292.50". Parsed to a number so users
 * can sort and filter on it, but only when it really is numeric. A non-numeric
 * value becomes null rather than NaN, which would serialise to null anyway and
 * hide the fact that we couldn't read it.
 */
function toAmount(value: string | null | undefined): number | null {
    const raw = blankToNull(value);
    if (raw === null) return null;
    const parsed = Number(raw.replace(/[$,]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Merge a search hit with its detail record into one flat output row.
 *
 * The two payloads are complementary and neither is sufficient alone: the
 * search result carries the readable notice type and the full agency
 * hierarchy, while only the detail record carries contacts, NAICS, PSC,
 * set-aside and the full description body. `detail` is null when the detail
 * fetch failed. This function can still build a search-level row for that
 * case; the run drops it instead of pushing a partial record.
 */
export function normalize(
    result: SamSearchResult,
    detail: SamDetailResponse | null,
    deltaStatus: DeltaStatus,
    org: OrgInfo | null = null,
): Opportunity {
    const data = detail?.data2 ?? null;
    const hierarchy = result.organizationHierarchy ?? [];

    // A minority of notices come back with no hierarchy at all. For those the
    // caller looks the organisation up by ID and passes it here, so the agency
    // fields don't just come out null.
    const orgPath =
        hierarchy.length > 0
            ? null
            : (org?.fullParentPathName ?? null)
                  ?.split('.')
                  .map((part) => part.trim())
                  .filter((part) => part.length > 0) ?? null;

    const contacts: Contact[] = (data?.pointOfContact ?? [])
        .map((poc) => ({
            type: blankToNull(poc.type),
            name: blankToNull(poc.fullName),
            email: blankToNull(poc.email),
            phone: blankToNull(poc.phone),
        }))
        .filter((contact) => contact.name !== null || contact.email !== null);

    const primary = contacts.find((contact) => contact.type === 'primary') ?? contacts[0] ?? null;

    // NAICS arrives as a list of entries each holding a list of codes; the
    // `primary` entry first, then anything else, deduplicated.
    const naicsEntries = data?.naics ?? [];
    const naicsCodes = [
        ...new Set(
            [
                ...naicsEntries.filter((entry) => entry.type === 'primary'),
                ...naicsEntries.filter((entry) => entry.type !== 'primary'),
            ]
                .flatMap((entry) => entry.code ?? [])
                .map((code) => blankToNull(code))
                .filter((code): code is string => code !== null),
        ),
    ];

    const setAsideCode = blankToNull(data?.solicitation?.setAside);
    const noticeTypeCode = blankToNull(result.type?.code ?? data?.type);

    // The detail record's description is the full body; the search result only
    // carries a truncated preview, so it is the fallback rather than the source.
    const descriptionHtml = detail?.description?.[0]?.body ?? result.descriptions?.[0]?.content ?? null;

    const award = data?.award ?? null;

    return {
        noticeId: result._id,
        title: blankToNull(result.title ?? data?.title),
        solicitationNumber: blankToNull(result.solicitationNumber ?? data?.solicitationNumber),
        url: noticeUrl(result._id),
        noticeType:
            blankToNull(result.type?.value) ??
            (noticeTypeCode ? (NOTICE_TYPES[noticeTypeCode] ?? null) : null),
        noticeTypeCode,
        setAside: setAsideLabel(setAsideCode),
        setAsideCode,
        naicsCodes,
        pscCode: blankToNull(data?.classificationCode),
        agency: orgNamed(hierarchy, 'DEPARTMENT') ?? orgNamed(hierarchy, 'AGENCY') ?? orgPath?.[0] ?? null,
        subAgency: orgNamed(hierarchy, 'AGENCY') ?? (orgPath && orgPath.length > 2 ? orgPath[1] : null) ?? null,
        office:
            orgNamed(hierarchy, 'OFFICE') ??
            (org?.type === 'OFFICE' ? blankToNull(org.name) : null) ??
            null,
        agencyPath:
            (hierarchy.length > 0
                ? hierarchy
                      .map((node) => blankToNull(node.name))
                      .filter((name): name is string => name !== null)
                      .join(' > ')
                : (orgPath ?? []).join(' > ')) || null,
        postedDate: toIso(detail?.postedDate ?? result.publishDate),
        responseDeadline: toIso(data?.solicitation?.deadlines?.response ?? result.responseDate),
        responseTimeZone:
            blankToNull(data?.solicitation?.deadlines?.responseTz) ?? blankToNull(result.responseTimeZone),
        archiveDate: toIso(data?.archive?.date),
        placeOfPerformance: toPlace(data?.placeOfPerformance),
        contacts,
        primaryContactName: primary?.name ?? null,
        primaryContactEmail: primary?.email ?? null,
        primaryContactPhone: primary?.phone ?? null,
        description: htmlToText(descriptionHtml),
        awardAmount: toAmount(award?.amount),
        awardDate: toIso(award?.date),
        awardNumber: blankToNull(award?.number),
        awardee: blankToNull(award?.awardee?.name ?? result.award?.awardee?.name),
        awardeeUei: blankToNull(award?.awardee?.ueiSAM ?? result.award?.awardee?.ueiSAM),
        isActive: detail?.archived === true ? false : (result.isActive ?? true),
        isCanceled: detail?.cancelled ?? result.isCanceled ?? false,
        modifiedDate: toIso(detail?.modifiedDate ?? result.modifiedDate),
        deltaStatus,
        scrapedAt: new Date().toISOString(),
    };
}

/** Case-insensitive substring match anywhere in the agency hierarchy path. */
export function matchesAgency(opportunity: Opportunity, needle: string): boolean {
    if (needle.trim() === '') return true;
    return (opportunity.agencyPath ?? '').toLowerCase().includes(needle.trim().toLowerCase());
}
