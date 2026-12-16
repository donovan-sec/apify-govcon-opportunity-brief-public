import { describe, expect, test } from 'bun:test';
import { resolveInput } from './input.js';
import { buildSearchUrl, detailFetchIsBroken, formatFilterDate, setAsideLabel } from './sam.js';
import { matchesAgency, normalize } from './normalize.js';
import type { Opportunity, SamDetailResponse, SamSearchResult } from './types.js';

describe('buildSearchUrl', () => {
    test('accepts every verified parameter', () => {
        const url = buildSearchUrl({
            index: 'opp',
            naics: '541512,541519',
            notice_type: 'o,k',
            set_aside: 'SBA',
            psc: 'D302',
            pop_state: 'IA',
            is_active: 'true',
            'publish_date.from': '2026-08-01-00:00',
        });
        expect(url).toContain('naics=541512%2C541519');
        expect(url).toContain('pop_state=IA');
    });

    // The endpoint returns the entire 5.6M-record index for parameters it does
    // not recognise, so a typo must fail loudly rather than bill the user for
    // the whole federal register.
    test.each(['state', 'classification_code', 'ccode', 'organization_name', 'solicitationNumber'])(
        'refuses the silently-ignored parameter %s',
        (param) => {
            expect(() => buildSearchUrl({ index: 'opp', [param]: 'x' })).toThrow(/unknown SAM.gov search parameter/i);
        },
    );

    test('omits empty values rather than sending blanks', () => {
        expect(buildSearchUrl({ index: 'opp', q: '' })).not.toContain('q=');
    });
});

describe('formatFilterDate', () => {
    // A bare YYYY-MM-DD makes SAM.gov return a non-JSON error page.
    test('appends the UTC offset SAM.gov requires', () => {
        expect(formatFilterDate(new Date('2026-08-24T12:00:00Z'))).toBe('2026-08-24-00:00');
    });
});

describe('resolveInput', () => {
    test('applies every NAICS code, not just the first', () => {
        const { searchParams } = resolveInput({ naicsCodes: ['541512', '541519', '541690'] });
        expect(searchParams.naics).toBe('541512,541519,541690');
    });

    test('rejects unknown notice type and set-aside codes', () => {
        expect(() => resolveInput({ noticeTypes: ['zz'] })).toThrow(/notice type/i);
        expect(() => resolveInput({ setAsideCodes: ['NOPE'] })).toThrow(/set-aside/i);
    });

    test('rejects malformed NAICS and state values', () => {
        expect(() => resolveInput({ naicsCodes: ['54AB12'] })).toThrow(/NAICS/i);
        expect(() => resolveInput({ state: 'Iowa' })).toThrow(/two-letter/i);
    });

    test('maps legacy procurementType onto noticeTypes', () => {
        const { searchParams } = resolveInput({ procurementType: 'o' });
        expect(searchParams.notice_type).toBe('o');
    });

    test('legacy includeExpired turns off the active-only filter', () => {
        expect(resolveInput({ includeExpired: true }).searchParams.is_active).toBeUndefined();
        expect(resolveInput({}).searchParams.is_active).toBe('true');
    });

    test('an explicit activeOnly beats the legacy flag', () => {
        expect(resolveInput({ includeExpired: true, activeOnly: true }).searchParams.is_active).toBe('true');
    });

    test('defaults maxResults to 100 so a default run is not a surprise bill', () => {
        expect(resolveInput({}).maxResults).toBe(100);
    });

    test('clamps maxResults and postedWithinDays into range', () => {
        expect(resolveInput({ maxResults: 0 }).maxResults).toBe(1);
        expect(resolveInput({ postedWithinDays: 9999 }).searchParams['publish_date.from']).toBeDefined();
    });
});

describe('setAsideLabel', () => {
    test('renders SAM.gov codes as readable text', () => {
        expect(setAsideLabel('SBA')).toBe('Total Small Business Set-Aside');
        expect(setAsideLabel('NONE')).toBe('No set-aside');
        expect(setAsideLabel(null)).toBeNull();
    });

    test('passes through codes it does not know rather than dropping them', () => {
        expect(setAsideLabel('FUTURE_CODE')).toBe('FUTURE_CODE');
    });
});

const searchResult: SamSearchResult = {
    _id: 'abc123',
    title: 'Cyber support services',
    type: { code: 'o', value: 'Solicitation' },
    publishDate: '2026-08-20T10:00:00+00:00',
    modifiedDate: '2026-08-21T10:00:00+00:00',
    responseDate: '2026-09-01T17:00:00+00:00',
    solicitationNumber: 'W123-26-R-0001',
    isActive: true,
    isCanceled: false,
    organizationHierarchy: [
        { name: 'DEPT OF DEFENSE', type: 'DEPARTMENT', level: 1 },
        { name: 'DEPT OF THE NAVY', type: 'AGENCY', level: 2 },
        { name: 'NAVFAC NW', type: 'OFFICE', level: 6 },
    ],
};

const detail: SamDetailResponse = {
    postedDate: '2026-08-20T10:00:00+00:00',
    modifiedDate: '2026-08-21T10:00:00+00:00',
    archived: false,
    cancelled: false,
    description: [{ body: '<p>Provide <strong>cyber</strong> support.</p>' }],
    data2: {
        naics: [{ code: ['541512'], type: 'primary' }],
        classificationCode: 'D302',
        solicitation: { setAside: 'SBA', deadlines: { response: '2026-09-01T17:00:00-04:00', responseTz: 'America/New_York' } },
        placeOfPerformance: { zip: '98314', city: { name: 'Bremerton' }, state: { code: 'WA', name: 'Washington' }, country: { code: 'USA' } },
        pointOfContact: [
            { type: 'primary', fullName: 'Jane Doe', email: 'jane.doe@navy.mil', phone: '555-0100' },
            { type: 'secondary', fullName: 'John Roe', email: 'john.roe@navy.mil' },
        ],
        award: { amount: '25292.50', date: '2026-07-01', number: 'N001', awardee: { name: 'Acme Inc', ueiSAM: 'UEI123' } },
    },
};

describe('normalize', () => {
    test('merges search and detail into one row with contacts', () => {
        const row = normalize(searchResult, detail, 'new');
        expect(row.primaryContactEmail).toBe('jane.doe@navy.mil');
        expect(row.primaryContactName).toBe('Jane Doe');
        expect(row.contacts).toHaveLength(2);
        expect(row.naicsCodes).toEqual(['541512']);
        expect(row.pscCode).toBe('D302');
        expect(row.setAside).toBe('Total Small Business Set-Aside');
        expect(row.agency).toBe('DEPT OF DEFENSE');
        expect(row.office).toBe('NAVFAC NW');
        expect(row.url).toBe('https://sam.gov/opp/abc123/view');
        expect(row.description).toBe('Provide cyber support.');
        expect(row.awardAmount).toBe(25292.5);
    });

    // normalize can still describe a notice whose detail fetch failed. The run
    // drops that row rather than pushing it; this only checks the row shape.
    test('survives a missing detail record', () => {
        const row = normalize(searchResult, null, 'new');
        expect(row.title).toBe('Cyber support services');
        expect(row.noticeType).toBe('Solicitation');
        expect(row.contacts).toEqual([]);
        expect(row.primaryContactEmail).toBeNull();
    });

    test('falls back to an organisation lookup when the hierarchy is absent', () => {
        const row = normalize(
            { ...searchResult, organizationHierarchy: [] },
            detail,
            'new',
            {
                fullParentPathName: 'DEPT OF DEFENSE.DEFENSE HEALTH AGENCY (DHA).DEFENSE HEALTH AGENCY',
                name: 'DEFENSE HEALTH AGENCY',
                type: 'OFFICE',
            },
        );
        expect(row.agency).toBe('DEPT OF DEFENSE');
        expect(row.subAgency).toBe('DEFENSE HEALTH AGENCY (DHA)');
        expect(row.office).toBe('DEFENSE HEALTH AGENCY');
        expect(row.agencyPath).toBe('DEPT OF DEFENSE > DEFENSE HEALTH AGENCY (DHA) > DEFENSE HEALTH AGENCY');
    });

    test('a non-numeric award amount becomes null, not NaN', () => {
        const row = normalize(searchResult, { ...detail, data2: { ...detail.data2, award: { amount: 'TBD' } } }, 'new');
        expect(row.awardAmount).toBeNull();
    });
});

describe('detailFetchIsBroken', () => {
    // Aborting on a tiny sample would kill a 4-record run over one bad notice.
    test('ignores failures below the minimum sample', () => {
        expect(detailFetchIsBroken(4, 4)).toBe(false);
        expect(detailFetchIsBroken(19, 19)).toBe(false);
    });

    test('trips when the endpoint is gone', () => {
        expect(detailFetchIsBroken(500, 500)).toBe(true);
        expect(detailFetchIsBroken(100, 90)).toBe(true);
    });

    // SAM.gov answered every detail request on the 2026-08-24 live run, and a
    // partial outage should keep serving the notices it can complete.
    test('tolerates a healthy or partly degraded run', () => {
        expect(detailFetchIsBroken(500, 0)).toBe(false);
        expect(detailFetchIsBroken(500, 40)).toBe(false);
        expect(detailFetchIsBroken(100, 80)).toBe(false);
    });
});

describe('matchesAgency', () => {
    const row = normalize(searchResult, detail, 'new') as Opportunity;

    test('matches case-insensitively anywhere in the path', () => {
        expect(matchesAgency(row, 'navy')).toBe(true);
        expect(matchesAgency(row, 'NAVFAC')).toBe(true);
        expect(matchesAgency(row, 'veterans')).toBe(false);
    });

    test('an empty filter matches everything', () => {
        expect(matchesAgency(row, '  ')).toBe(true);
    });
});
