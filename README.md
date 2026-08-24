# SAM.gov Federal Contract Opportunities, with contracting officer contacts

Pull US federal contract opportunities straight from SAM.gov: solicitations, presolicitations, sources sought, special notices and awards, normalized into one flat row per notice.

**No SAM.gov API key. No account. No registration.** Most SAM.gov scrapers make you go register for a government API key first, then quietly hit its undocumented daily request cap halfway through your run. This one reads SAM.gov's public endpoints directly, so there's nothing to sign up for and no quota to run out of.

**Every notice comes with the contracting officer's name and email.** That's the field you actually need to act on an opportunity, and it's included at no extra charge.

## What you get per opportunity

| Field | Notes |
| --- | --- |
| `title`, `solicitationNumber`, `noticeId`, `url` | Direct link to the notice on SAM.gov |
| `noticeType`, `noticeTypeCode` | Solicitation, Award Notice, Sources Sought, and so on |
| `setAside`, `setAsideCode` | Readable label, e.g. "Service-Disabled Veteran-Owned Small Business Set-Aside" |
| `naicsCodes` | All NAICS codes on the notice, not just the first |
| `pscCode` | Product Service Code |
| `agency`, `subAgency`, `office`, `agencyPath` | Full department to office hierarchy |
| `postedDate`, `responseDeadline`, `responseTimeZone`, `archiveDate` | ISO 8601 |
| `placeOfPerformance` | City, state, ZIP, country |
| **`contacts`**, `primaryContactName`, **`primaryContactEmail`**, `primaryContactPhone` | Primary and secondary contracting officers |
| `description` | Full solicitation text, converted to plain text |
| `awardAmount`, `awardDate`, `awardNumber`, `awardee`, `awardeeUei` | Populated on award notices |
| `isActive`, `isCanceled`, `modifiedDate` | Current status |
| `deltaStatus` | `new`, `updated` or `unchanged` when delta mode is on |

## Filters

- **Keywords** across the full notice text, including the description
- **NAICS codes**, all of them applied at once
- **Notice types**: solicitation, presolicitation, combined synopsis, sources sought, award, special notice, J&A, sale of surplus, intent to bundle
- **Set-aside types**: small business, 8(a), HUBZone, SDVOSB, WOSB, EDWOSB, Buy Indian, and the rest
- **PSC codes**
- **Place of performance state**
- **Agency name contains**, for when you only care about the Navy or the VA
- **Posted within N days**, up to a year
- **Active only**, to drop anything past its deadline

## Delta mode: cheap monitoring

Turn on **Delta mode** and the Actor remembers what it saw last time. Notices that haven't changed are skipped before they're fetched, so they cost you nothing. A daily monitor on a quiet week delivers nothing and charges nothing. When something does land, you get it tagged `new` or `updated`.

Pair it with a Schedule to get a standing feed of opportunities in your NAICS codes.

## Example: small business cyber work in Iowa

```json
{
  "keywords": "cybersecurity",
  "naicsCodes": ["541512", "541519"],
  "setAsideCodes": ["SBA", "SDVOSBC"],
  "state": "IA",
  "noticeTypes": ["o", "k", "p"],
  "postedWithinDays": 30,
  "activeOnly": true,
  "maxResults": 100,
  "deltaMode": true
}
```

## Pricing

You're charged per opportunity delivered to your dataset. Nothing else.

- Duplicate notices are removed before delivery and never charged. SAM.gov publishes the same award twice more often than you'd think.
- Notices skipped by delta mode are never charged.
- Notices filtered out by the agency filter are never charged.
- `maxResults` is a hard stop, so it doubles as your spend cap.

## Output views

Two built-in dataset views:

- **Overview**: the opportunity, agency, type, set-aside, deadline, contact email and link
- **Contacts**: a lead list, with the contracting officer's name, email and phone alongside the deadline

Export to JSON, CSV, Excel or feed it straight into your CRM through the Apify API.

## Notes

This Actor reads the same public endpoints that power the SAM.gov website, so it returns exactly what a visitor to SAM.gov sees. It doesn't need credentials and doesn't touch anything that isn't already public.

A small number of notices don't publish an agency hierarchy. For those, the Actor looks the agency up separately so the `agency` field isn't left empty.

Built by [Dralyx](https://dralyx.co).
