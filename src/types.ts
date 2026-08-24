/**
 * Shapes returned by SAM.gov's public front end API, narrowed to the fields
 * this actor actually reads.
 *
 * Everything is optional and nullable on purpose. This is an undocumented
 * endpoint, so treating any field as guaranteed is how a scraper starts
 * throwing on the one notice that omits it.
 */

export interface SamAddress {
    zip?: string | null;
    city?: { code?: string | null; name?: string | null } | null;
    state?: { code?: string | null; name?: string | null } | null;
    country?: { code?: string | null; name?: string | null } | null;
    streetAddress?: string | null;
}

export interface SamOrgNode {
    name?: string | null;
    /** DEPARTMENT | AGENCY | MAJOR COMMAND | SUB COMMAND | OFFICE */
    type?: string | null;
    level?: number | null;
    organizationId?: string | null;
    address?: SamAddress | null;
}

export interface SamSearchResult {
    _id: string;
    title?: string | null;
    type?: { code?: string | null; value?: string | null } | null;
    publishDate?: string | null;
    modifiedDate?: string | null;
    responseDate?: string | null;
    responseTimeZone?: string | null;
    solicitationNumber?: string | null;
    isActive?: boolean | null;
    isCanceled?: boolean | null;
    descriptions?: { content?: string | null }[] | null;
    organizationHierarchy?: SamOrgNode[] | null;
    award?: { awardee?: { name?: string | null; ueiSAM?: string | null } | null } | null;
}

export interface SamSearchResponse {
    _embedded?: { results?: SamSearchResult[] | null } | null;
    page?: {
        size?: number | null;
        totalElements?: number | null;
        totalPages?: number | null;
        number?: number | null;
    } | null;
}

export interface SamPointOfContact {
    type?: string | null;
    fullName?: string | null;
    email?: string | null;
    phone?: string | null;
    fax?: string | null;
    title?: string | null;
}

export interface SamAward {
    date?: string | null;
    amount?: string | null;
    number?: string | null;
    lineItemNumber?: string | null;
    awardee?: {
        name?: string | null;
        ueiSAM?: string | null;
        cageCode?: string | null;
        location?: SamAddress | null;
    } | null;
}

export interface SamDetailData2 {
    title?: string | null;
    solicitationNumber?: string | null;
    type?: string | null;
    organizationId?: string | null;
    /** Each entry carries an array of codes; the `primary` entry is the one that matters. */
    naics?: { code?: string[] | null; type?: string | null }[] | null;
    /** Product Service Code (PSC). */
    classificationCode?: string | null;
    solicitation?: {
        setAside?: string | null;
        deadlines?: { response?: string | null; responseTz?: string | null } | null;
    } | null;
    placeOfPerformance?: SamAddress | null;
    pointOfContact?: SamPointOfContact[] | null;
    award?: SamAward | null;
    archive?: { date?: string | null; type?: string | null } | null;
}

export interface SamDetailResponse {
    opportunityId?: string | null;
    postedDate?: string | null;
    modifiedDate?: string | null;
    archived?: boolean | null;
    cancelled?: boolean | null;
    status?: { code?: string | null; value?: string | null } | null;
    description?: { body?: string | null }[] | null;
    data2?: SamDetailData2 | null;
}

/** new = not seen before, updated = seen but changed, unchanged = seen and identical. */
export type DeltaStatus = 'new' | 'updated' | 'unchanged';

export interface Contact {
    type: string | null;
    name: string | null;
    email: string | null;
    phone: string | null;
}

export interface PlaceOfPerformance {
    city: string | null;
    state: string | null;
    stateName: string | null;
    zip: string | null;
    country: string | null;
}

/** One row in the output dataset. */
export interface Opportunity {
    noticeId: string;
    title: string | null;
    solicitationNumber: string | null;
    url: string;
    noticeType: string | null;
    noticeTypeCode: string | null;
    setAside: string | null;
    setAsideCode: string | null;
    naicsCodes: string[];
    pscCode: string | null;
    agency: string | null;
    subAgency: string | null;
    office: string | null;
    agencyPath: string | null;
    postedDate: string | null;
    responseDeadline: string | null;
    responseTimeZone: string | null;
    archiveDate: string | null;
    placeOfPerformance: PlaceOfPerformance | null;
    contacts: Contact[];
    primaryContactName: string | null;
    primaryContactEmail: string | null;
    primaryContactPhone: string | null;
    description: string | null;
    awardAmount: number | null;
    awardDate: string | null;
    awardNumber: string | null;
    awardee: string | null;
    awardeeUei: string | null;
    isActive: boolean;
    isCanceled: boolean;
    modifiedDate: string | null;
    deltaStatus: DeltaStatus;
    scrapedAt: string;
}

export interface ActorInput {
    keywords?: string;
    naicsCodes?: string[];
    pscCodes?: string[];
    noticeTypes?: string[];
    setAsideCodes?: string[];
    state?: string;
    agencyContains?: string;
    postedWithinDays?: number;
    activeOnly?: boolean;
    maxResults?: number;
    deltaMode?: boolean;

    /** Legacy inputs from version 0.0, still accepted so saved configs keep working. */
    apiKey?: string;
    procurementType?: string;
    includeExpired?: boolean;
}
