/**
 * TP-Link Deco local web API client (the protocol the Deco web UI speaks at /webpages/index.html).
 *
 * Login: read the password RSA key (`login?form=keys`) and the signing RSA key plus a sequence number
 * (`login?form=auth`), RSA-encrypt the password (PKCS#1 v1.5, hex), pick a random AES-128-CBC key and IV, then POST
 * `sign` and `data` to `login?form=login`. `data` is the AES-encrypted JSON body (base64). `sign` is the RSA-encrypted
 * string `k=<key>&i=<iv>&h=<md5(username + password)>&s=<seq + data.length>` in 53-character chunks; later requests
 * sign `h=…&s=…` only. Answers come back as `{"data": "<AES>"}` and decrypt to `{"error_code": 0, "result": …}`.
 * The session is the `stok` path token plus the `sysauth` cookie.
 *
 * This client only reads. `read()` accepts the forms in READ_FORMS and always sends `operation: "read"`; `logout()`
 * ends the session. Nothing here can change the router's settings.
 */
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';
import type { Fetch, RecordData } from './http';
import { readCapped, record } from './http';
import { CollectorError } from './types';

/** Admin forms this client may read. Each is only ever called with `operation: "read"`. */
export const READ_FORMS = [
  'admin/device?form=device_list',
  'admin/network?form=wan_ipv4',
  'admin/network?form=performance',
  'admin/client?form=client_list',
] as const;
export type DecoForm = (typeof READ_FORMS)[number];

const LOGOUT_FORM = 'admin/system?form=logout';
const HEX = /^[0-9a-f]+$/i;
const rsaKey = z.tuple([z.string().regex(HEX).max(1024), z.string().regex(HEX).max(16)]);
const keysAnswer = z.object({ result: z.object({ password: rsaKey }) });
const authAnswer = z.object({
  result: z.object({ key: rsaKey, seq: z.union([z.number(), z.string().regex(/^\d+$/)]) }),
});
const MAX_BODY_BYTES = 4_000_000;
const envelope = z.object({ data: z.string().max(MAX_BODY_BYTES) });
const answer = z.object({
  error_code: z
    .union([z.number(), z.string()])
    .transform((code) => (/^-?\d+$/.test(String(code)) ? Number(code) : code)),
  result: z.unknown().optional(),
});

/** The router refused the login: wrong password, or too many attempts. Never retry with the same credentials. */
export class DecoAuthError extends CollectorError {}
/** Someone else took the admin session, or ours timed out. */
export class DecoSessionError extends CollectorError {}

export interface DecoCredentials {
  username: string;
  password: string;
}

export interface AesKey {
  key: string;
  iv: string;
}

/** RSA PKCS#1 v1.5 encryption with a key given as hex modulus and exponent; returns hex like the web UI. */
export function rsaEncrypt(text: string, modulus: string, exponent: string): string {
  const b64url = (hex: string) => Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url');
  const key = createPublicKey({ key: { kty: 'RSA', n: b64url(modulus), e: b64url(exponent) }, format: 'jwk' });
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(text, 'utf8')).toString('hex');
}

/**
 * 16 hex characters each, used as their ASCII bytes (AES-128). The protocol sends them as text in the signed
 * `k=…&i=…` string, so they must be form-safe printable characters; the web UI and open-source clients use hex or
 * digits, and hex is what the firmware is known to accept. That leaves 64 bits of randomness per value (see
 * docs/collectors.md).
 */
export const newAesKey = (): AesKey => ({
  key: randomBytes(8).toString('hex'),
  iv: randomBytes(8).toString('hex'),
});

export function aesEncrypt(text: string, { key, iv }: AesKey): string {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64');
}

export function aesDecrypt(data: string, { key, iv }: AesKey): string {
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

/** `sign` field: the signing string RSA-encrypted in 53-character chunks (fits a 512-bit key with PKCS#1 padding). */
export function signature(text: string, modulus: string, exponent: string): string {
  let sign = '';
  for (let pos = 0; pos < text.length; pos += 53) sign += rsaEncrypt(text.slice(pos, pos + 53), modulus, exponent);
  return sign;
}

export interface DecoClientOptions {
  /** Router base URL, e.g. http://192.0.2.1 */
  url: string;
  credentials: DecoCredentials;
  fetcher: Fetch;
  signal: AbortSignal;
  insecureTls?: boolean;
  /** Per-request timeout. */
  timeoutMs?: number;
}

/** A response with the controller that can abort its request (so its body stops downloading). */
interface Sent {
  response: Response;
  stop: AbortController;
}

interface Session {
  stok: string;
  sysauth: string;
  aes: AesKey;
  seq: number;
  hash: string;
  signKey: [string, string];
}

/** Error codes the web UI handles at login. Other codes are shown only when they are a plain small number. */
function loginError(code: number | string) {
  if (code === -5002) return new DecoAuthError('TP-Link router rejected the credentials');
  if (code === -5003 || code === -5007)
    return new DecoAuthError('TP-Link router login is locked after failed attempts');
  if (typeof code === 'number' && Number.isInteger(code) && Math.abs(code) < 100_000) {
    return new CollectorError(`TP-Link router refused the login (code ${code})`);
  }
  return new CollectorError('TP-Link router refused the login');
}

export class DecoClient {
  private session?: Session;

  constructor(private readonly options: DecoClientOptions) {}

  private async post(path: string, body: string, session?: Session, signal?: AbortSignal): Promise<Sent> {
    const { url, fetcher, insecureTls, timeoutMs = 10_000 } = this.options;
    // The web UI posts a form-encoded body under a JSON content type; the router expects exactly that.
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (session) headers.Cookie = `sysauth=${session.sysauth}`;
    // Aborting the request, not only cancelling its body, is what closes the connection on Bun 1.3.
    const stop = new AbortController();
    const response = await fetcher(new URL(`/cgi-bin/luci/;stok=${session?.stok ?? ''}/${path}`, url).href, {
      method: 'POST',
      body,
      headers,
      signal: AbortSignal.any([
        signal ?? AbortSignal.any([this.options.signal, AbortSignal.timeout(timeoutMs)]),
        stop.signal,
      ]),
      redirect: 'manual',
      tls: insecureTls ? { rejectUnauthorized: false } : undefined,
    });
    return { response, stop };
  }

  /** Drops an answer whose body is not wanted: aborts its request, then cancels the body. */
  private static discard({ response, stop }: Sent) {
    stop.abort();
    return response.body?.cancel().catch(() => {});
  }

  private async json(sent: Sent): Promise<unknown> {
    const { timeoutMs = 10_000 } = this.options;
    const { response, stop } = sent;
    if (response.status !== 200) {
      await DecoClient.discard(sent);
      if (response.status === 401 || response.status === 403) {
        throw new DecoSessionError(`TP-Link router returned HTTP ${response.status}`);
      }
      throw new CollectorError(`TP-Link router returned HTTP ${response.status}`);
    }
    const text = await readCapped(response, MAX_BODY_BYTES, timeoutMs, { abort: stop });
    if (text === 'too-large') throw new CollectorError('TP-Link router answer is too large');
    if (text === 'timeout') throw new CollectorError('TP-Link router answer timed out');
    try {
      return JSON.parse(text);
    } catch {
      throw new CollectorError('TP-Link router returned unexpected data');
    }
  }

  /** Signed, AES-encrypted request body: `sign=…&data=…` (form encoding, as the web UI sends it). */
  private seal(session: Session, payload: unknown, login: boolean) {
    const data = aesEncrypt(JSON.stringify(payload), session.aes);
    const keyPart = login ? `k=${session.aes.key}&i=${session.aes.iv}&` : '';
    const sign = signature(`${keyPart}h=${session.hash}&s=${session.seq + data.length}`, ...session.signKey);
    return new URLSearchParams({ sign, data }).toString();
  }

  private open(session: Session, body: unknown) {
    const sealed = envelope.safeParse(body);
    if (!sealed.success) {
      // Errors before the session is set up (e.g. an expired stok) can come back in clear.
      const plain = answer.safeParse(body);
      if (plain.success) return plain.data;
      throw new CollectorError('TP-Link router returned unexpected data');
    }
    try {
      const parsed = answer.safeParse(JSON.parse(aesDecrypt(sealed.data.data, session.aes)));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    throw new CollectorError('TP-Link router returned data that did not decrypt');
  }

  private async unauthenticated<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const body = await this.json(await this.post(path, JSON.stringify({ operation: 'read' })));
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new CollectorError('TP-Link router is not a Deco or answered unexpectedly');
    return parsed.data;
  }

  async login(): Promise<void> {
    const { credentials } = this.options;
    try {
      const keys = await this.unauthenticated('login?form=keys', keysAnswer);
      const auth = await this.unauthenticated('login?form=auth', authAnswer);
      const session: Session = {
        stok: '',
        sysauth: '',
        aes: newAesKey(),
        seq: Number(auth.result.seq),
        hash: createHash('md5')
          .update(credentials.username + credentials.password)
          .digest('hex'),
        signKey: auth.result.key,
      };
      const password = rsaEncrypt(credentials.password, ...keys.result.password);
      const sent = await this.post(
        'login?form=login',
        this.seal(session, { params: { password }, operation: 'login' }, true),
      );
      const cookie = /(?:^|[;,]\s*)sysauth=([^;,\s]+)/.exec(sent.response.headers.get('set-cookie') ?? '')?.[1];
      const result = this.open(session, await this.json(sent));
      if (result.error_code !== 0) throw loginError(result.error_code);
      const stok = record.safeParse(result.result).data?.stok;
      if (typeof stok !== 'string' || !/^[\w-]{1,128}$/.test(stok) || !cookie || !/^[\w.-]{1,256}$/.test(cookie)) {
        throw new CollectorError('TP-Link router returned no session token');
      }
      this.session = { ...session, stok, sysauth: cookie };
    } catch (error) {
      if (error instanceof CollectorError) throw error;
      throw new CollectorError('TP-Link router login failed');
    }
  }

  /** Reads one admin form. `params` is passed through (e.g. `{ device_mac: 'default' }` for the client list). */
  async read(form: DecoForm, params?: Record<string, string>): Promise<RecordData> {
    if (!READ_FORMS.includes(form)) throw new CollectorError('TP-Link form is not allowed');
    const session = this.session;
    if (!session) throw new CollectorError('TP-Link router session is not open');
    try {
      const payload = params ? { operation: 'read', params } : { operation: 'read' };
      const result = this.open(
        session,
        await this.json(await this.post(form, this.seal(session, payload, false), session)),
      );
      if (result.error_code === 0) {
        // A successful read always carries an object; anything else means the firmware changed under us.
        const data = record.safeParse(result.result);
        if (data.success) return data.data;
        throw new CollectorError('TP-Link router returned unexpected data');
      }
      if (result.error_code === -5001 || result.error_code === 'timeout') {
        throw new DecoSessionError('TP-Link router ended the session (another admin signed in)');
      }
      throw new CollectorError('TP-Link router refused a read');
    } catch (error) {
      if (error instanceof CollectorError) throw error;
      throw new CollectorError('TP-Link router read failed');
    }
  }

  /** Ends the admin session. Best effort: the router also times sessions out on its own. */
  async logout(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    try {
      // Not tied to the run's signal: end the session even when the run was cancelled.
      const body = this.seal(session, { operation: 'logout' }, false);
      await DecoClient.discard(await this.post(LOGOUT_FORM, body, session, AbortSignal.timeout(5_000)));
    } catch {
      // Nothing else to do.
    }
  }
}
