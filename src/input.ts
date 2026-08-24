import { log } from 'apify';
import { NOTICE_TYPES, SET_ASIDES, formatFilterDate } from './sam.js';
import type { ActorInput } from './types.js';

export interface ResolvedInput {
    /** Filter parameters only; paging is added per request by the caller. */
    searchParams: Record<string, string>;
    maxResults: number;
    deltaMode: boolean;
    agencyContains: string;
}

const MAX_POSTED_WITHIN_DAYS = 365;
const MAX_RESULTS_CEILING = 10_000;

const clean = (values: string[] | undefined): string[] =>
    (values ?? []).map((value) => String(value).trim()).filter((value) => value.length > 0);

function assertAllKnown(values: string[], known: Record<string, string>, label: string): void {
    const unknown = values.filter((value) => !(value in known));
    if (unknown.length > 0) {
        throw new Error(
            `Unknown ${label}: ${unknown.join(', ')}. Valid values are: ${Object.keys(known).join(', ')}.`,
        );
    }
}

function clampInt(value: unknown, fallback: number, min: number, max: number, label: string): number {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        throw new Error(`${label} must be a number, got "${String(value)}".`);
    }
    const rounded = Math.floor(parsed);
    if (rounded < min || rounded > max) {
        log.warning(`${label} of ${rounded} is outside ${min}-${max}, clamping.`);
    }
    return Math.min(max, Math.max(min, rounded));
}

/**
 * Turn raw actor input into validated SAM.gov query parameters.
 *
 * Validates code values up front rather than letting SAM.gov quietly return
 * nothing (or, for an unrecognised parameter name, everything). A filter that
 * doesn't apply is worse than an error, because the user pays for the results.
 */
export function resolveInput(raw: ActorInput): ResolvedInput {
    if (raw.apiKey && raw.apiKey.trim() !== '') {
        log.warning(
            'A SAM.gov API key was supplied but is no longer required. This Actor reads SAM.gov\'s public endpoints directly, so the key will be ignored.',
        );
    }

    // Legacy input from version 0.0: a single-letter procurement type code.
    let noticeTypes = clean(raw.noticeTypes);
    if (noticeTypes.length === 0 && raw.procurementType && raw.procurementType.trim() !== '') {
        noticeTypes = [raw.procurementType.trim()];
        log.info(`Mapped legacy "procurementType" input to noticeTypes: ${noticeTypes.join(', ')}`);
    }
    assertAllKnown(noticeTypes, NOTICE_TYPES, 'notice type code(s)');

    const setAsideCodes = clean(raw.setAsideCodes);
    assertAllKnown(setAsideCodes, SET_ASIDES, 'set-aside code(s)');

    const naicsCodes = clean(raw.naicsCodes);
    const badNaics = naicsCodes.filter((code) => !/^\d{2,6}$/.test(code));
    if (badNaics.length > 0) {
        throw new Error(`NAICS codes must be 2-6 digits, got: ${badNaics.join(', ')}.`);
    }

    const pscCodes = clean(raw.pscCodes);
    const badPsc = pscCodes.filter((code) => !/^[A-Za-z0-9]{2,4}$/.test(code));
    if (badPsc.length > 0) {
        throw new Error(`PSC codes must be 2-4 letters or digits, got: ${badPsc.join(', ')}.`);
    }

    const state = (raw.state ?? '').trim().toUpperCase();
    if (state !== '' && !/^[A-Z]{2}$/.test(state)) {
        throw new Error(`State must be a two-letter code such as IA or VA, got "${raw.state}".`);
    }

    // Legacy `includeExpired` is the inverse of `activeOnly`; the explicit new
    // field wins when both are present.
    const activeOnly = raw.activeOnly ?? (raw.includeExpired === true ? false : true);

    const postedWithinDays = clampInt(raw.postedWithinDays, 30, 1, MAX_POSTED_WITHIN_DAYS, 'postedWithinDays');
    const maxResults = clampInt(raw.maxResults, 100, 1, MAX_RESULTS_CEILING, 'maxResults');

    const postedFrom = new Date();
    postedFrom.setUTCDate(postedFrom.getUTCDate() - postedWithinDays);
    // `to` is tomorrow so notices posted today are always inside the window,
    // whatever timezone SAM.gov resolves the boundary in.
    const postedTo = new Date();
    postedTo.setUTCDate(postedTo.getUTCDate() + 1);

    const searchParams: Record<string, string> = {
        index: 'opp',
        mode: 'search',
        responseType: 'json',
        sort: '-modifiedDate',
        date_filter_index: 'publishDate',
        'publish_date.from': formatFilterDate(postedFrom),
        'publish_date.to': formatFilterDate(postedTo),
    };

    if (raw.keywords && raw.keywords.trim() !== '') searchParams.q = raw.keywords.trim();
    if (naicsCodes.length > 0) searchParams.naics = naicsCodes.join(',');
    if (pscCodes.length > 0) searchParams.psc = pscCodes.join(',');
    if (noticeTypes.length > 0) searchParams.notice_type = noticeTypes.join(',');
    if (setAsideCodes.length > 0) searchParams.set_aside = setAsideCodes.join(',');
    if (state !== '') searchParams.pop_state = state;
    if (activeOnly) searchParams.is_active = 'true';

    return {
        searchParams,
        maxResults,
        deltaMode: raw.deltaMode === true,
        agencyContains: (raw.agencyContains ?? '').trim(),
    };
}
