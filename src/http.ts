import { log } from 'apify';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const USER_AGENT =
    'apify-govcon-opportunity-monitor/1.0 (+https://apify.com/shipsatnight/govcon-opportunity-change-monitor)';

export class HttpError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly url: string,
    ) {
        super(message);
        this.name = 'HttpError';
    }
}

function backoffMs(attempt: number): number {
    // 500ms, 1s, 2s ... plus jitter so parallel detail fetches don't sync up their retries.
    const base = 500 * 2 ** (attempt - 1);
    return base + Math.floor(Math.random() * 250);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GET a JSON endpoint with exponential backoff.
 *
 * Retries only on transient statuses and network faults. A 404 propagates
 * immediately: on SAM.gov it means the notice was withdrawn between the search
 * and the detail fetch, which retrying will never fix.
 *
 * SAM.gov's front end negotiates on `application/hal+json` specifically. A
 * plain `application/json` Accept header gets a 406, not data.
 */
export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

        try {
            const res = await fetch(url, {
                ...init,
                signal: controller.signal,
                headers: {
                    accept: 'application/hal+json',
                    'user-agent': USER_AGENT,
                    ...(init.headers ?? {}),
                },
            });

            if (res.ok) return (await res.json()) as T;

            if (!RETRY_STATUS.has(res.status) || attempt === MAX_ATTEMPTS) {
                throw new HttpError(`HTTP ${res.status} for ${url}`, res.status, url);
            }

            // Honour Retry-After when the server sends one, otherwise back off.
            const retryAfter = Number(res.headers.get('retry-after'));
            const waitMs =
                Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt);
            log.warning(`HTTP ${res.status} on attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${waitMs}ms`, {
                url,
            });
            await sleep(waitMs);
        } catch (err) {
            // A non-retryable HttpError should propagate untouched.
            if (err instanceof HttpError) throw err;

            lastError = err as Error;
            if (attempt === MAX_ATTEMPTS) break;
            const waitMs = backoffMs(attempt);
            log.warning(`Network error on attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${waitMs}ms`, {
                url,
                error: lastError.message,
            });
            await sleep(waitMs);
        } finally {
            clearTimeout(timer);
        }
    }

    throw lastError ?? new Error(`Request failed after ${MAX_ATTEMPTS} attempts: ${url}`);
}

/** Strip HTML to readable plaintext. SAM.gov description bodies are user-authored HTML. */
export function htmlToText(html: string | null | undefined): string | null {
    if (!html) return null;
    const text = html
        .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&rsquo;/g, "'")
        .replace(/&ldquo;|&rdquo;/g, '"')
        .replace(/&ndash;/g, '-')
        .replace(/&mdash;/g, '-')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    return text.length > 0 ? text : null;
}

/** Best-effort ISO 8601. Returns null rather than throwing on unparseable input. */
export function toIso(value: string | number | null | undefined): string | null {
    if (value === null || value === undefined || value === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Run an async mapper over items with bounded concurrency, preserving input order.
 *
 * SAM.gov's detail endpoint answers in ~100ms and tolerates parallel reads, but
 * it's a government host, so this keeps a 1000-record run to a steady handful of
 * open sockets rather than a thousand-way fan-out.
 */
export async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;

    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        while (true) {
            const index = cursor++;
            if (index >= items.length) return;
            results[index] = await mapper(items[index] as T, index);
        }
    });

    await Promise.all(workers);
    return results;
}
