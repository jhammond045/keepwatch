import { z } from 'zod';
import { CollectorError } from './types';

export const record = z.record(z.string(), z.unknown());
export const records = z.array(record);
export type RecordData = z.infer<typeof record>;
type FetchOptions = RequestInit & { tls?: { rejectUnauthorized: boolean } };
export type Fetch = (url: string, init?: FetchOptions) => Promise<Response>;
export const num = (value: unknown) => {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim() !== '')) return;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
export const str = (value: unknown) => (typeof value === 'string' && value.length ? value : undefined);
export const obj = (value: unknown) => record.safeParse(value).data ?? {};
export const flag = (value: unknown) => value === true || value === 1 || value === '1';

/** Why a request failed, without the URL, body or the HTTP client's own message. */
export type RequestFailure =
  | 'timeout'
  | 'cancelled'
  | 'connect'
  | 'refused'
  | 'reset'
  | 'unreachable'
  | 'dns'
  | 'redirect'
  | 'tls'
  | 'unexpected'
  | 'failed';

const failures: Record<RequestFailure, string> = {
  timeout: 'timed out',
  cancelled: 'request was cancelled',
  connect: 'could not connect',
  refused: 'refused the connection',
  reset: 'closed the connection',
  unreachable: 'is unreachable',
  dns: 'host name not found',
  redirect: 'answered with a redirect',
  tls: 'TLS handshake failed',
  unexpected: 'returned unexpected data',
  failed: 'request failed',
};

/**
 * Error codes and names, as fetch reports them. Bun 1.3 reports a refused port, a DNS miss and a TLS port speaking
 * plain HTTP all as `ConnectionRefused`; Bun 1.4 tells them apart (`ECONNREFUSED`, `ENOTFOUND`, `EPROTO`).
 */
const codes = new Map<string, RequestFailure>([
  ['TimeoutError', 'timeout'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['AbortError', 'cancelled'],
  ['ConnectionRefused', 'connect'],
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'reset'],
  ['EPIPE', 'reset'],
  ['UND_ERR_SOCKET', 'reset'],
  ['EHOSTUNREACH', 'unreachable'],
  ['ENETUNREACH', 'unreachable'],
  ['EHOSTDOWN', 'unreachable'],
  ['ENETDOWN', 'unreachable'],
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['EAI_NONAME', 'dns'],
  ['UnexpectedRedirect', 'redirect'],
  ['EPROTO', 'tls'],
]);

/** Maps what fetch threw (Bun's `code`, a DOMException `name`, or Node's `cause.code`) to a failure. */
export function requestFailure(error: unknown): RequestFailure {
  const fields = (value: unknown) => {
    const o = typeof value === 'object' && value !== null ? (value as { name?: unknown; code?: unknown }) : {};
    return [o.code, o.name].filter((v): v is string => typeof v === 'string');
  };
  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
  for (const key of [...fields(error), ...fields(cause)]) {
    const failure = codes.get(key);
    if (failure) return failure;
    if (/CERT|TLS|SSL/.test(key)) return 'tls';
  }
  return 'failed';
}

export class SourceRequestError extends CollectorError {
  constructor(
    source: string,
    readonly reason: RequestFailure,
  ) {
    super(`${source} ${failures[reason]}`);
  }
}

export class SourceHttpError extends CollectorError {
  constructor(
    source: string,
    readonly code: number,
  ) {
    super(`${source} returned HTTP ${code}`);
  }
}

export async function sourceJson<T>(
  source: string,
  fetcher: Fetch,
  url: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  init: FetchOptions = {},
): Promise<T> {
  let text: string;
  try {
    const response = await fetcher(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SourceHttpError(source, response.status);
    }
    text = await response.text();
  } catch (error) {
    if (error instanceof CollectorError) throw error;
    throw new SourceRequestError(source, requestFailure(error));
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SourceRequestError(source, 'unexpected');
  }
  const result = schema.safeParse(json);
  if (result.success) return result.data;
  throw new SourceRequestError(source, 'unexpected');
}

export async function batch<T, U>(rows: T[], limit: number, fn: (row: T) => Promise<U>): Promise<U[]> {
  const results: U[] = [];
  for (let i = 0; i < rows.length; i += limit) {
    const settled = await Promise.allSettled(rows.slice(i, i + limit).map(fn));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}
