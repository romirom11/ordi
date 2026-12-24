/** REST client for the MCP server: every call goes through the ordi API with the
 * agent's API token (PRD §16). No direct DB access – the token's scope is the
 * agent's permission boundary. */

export interface OrdiClientConfig {
  baseUrl: string;
  token: string;
  /**
   * Origin embedded file links are resolved against when it differs from
   * baseUrl – the HTTP-served MCP calls the API on localhost, but the links it
   * hands an agent must be on the public app origin or the agent cannot fetch
   * them. Defaults to baseUrl.
   */
  publicUrl?: string;
  /**
   * Sent with every request besides the token. The hosted MCP endpoint marks
   * its own calls with them, so the API can tell them from the same token
   * used directly (a run token whose confirm policy keeps it to MCP).
   */
  headers?: Record<string, string>;
}

/**
 * A failed API call, with the machine-readable code the API returns
 * (`not_found`, `forbidden`, `version_conflict`, …) kept intact. The tools turn
 * that code into the sentence a model can act on: "someone else edited this
 * record" is a different situation from "this id does not exist", and a
 * flattened `HTTP 409` told them apart for nobody.
 */
export class OrdiApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'OrdiApiError';
  }
}

/** Thrown before anything is sent: the path would reach somewhere other than it says. */
function pathRefused(path: string): OrdiApiError {
  return new OrdiApiError(400, 'validation_error',
    `Refused to call ${JSON.stringify(path.slice(0, 200))}: a value in it (an id, a key) contains "..", "/", "?", "#" or "\\" and would reach another record. Nothing was sent; pass ids exactly as ordi returned them`);
}

/** decodeURI that answers null instead of throwing on a malformed escape. */
function decoded(text: string): string | null {
  try { return decodeURI(text); } catch { return null; }
}

/**
 * The URL a request goes to, or a refusal when the path would not reach
 * what it names. fetch resolves dot segments (`..`, `.`, and their %2e
 * spellings) and cuts the path at `?` and `#`, so an id the model chose –
 * `../tasks/<id>?` – could turn `PATCH /deals/:id` into `PATCH /tasks/<id>`.
 * The tools encode their values (paths.ts); this is the check that what is
 * sent is the path that was built.
 */
export function apiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (!path.startsWith('/') || path.includes('#') || path.includes('\\')) throw pathRefused(path);
  const q = path.indexOf('?');
  const pathPart = q === -1 ? path : path.slice(0, q);
  const search = q === -1 ? '' : path.slice(q);
  for (const segment of pathPart.split('/')) {
    let value: string;
    try { value = decodeURIComponent(segment); } catch { throw pathRefused(path); }
    if (value === '.' || value === '..') throw pathRefused(path);
  }
  const url = new URL(`${base}/api/v1${path}`);
  const expectedPath = `${new URL(base).pathname.replace(/\/+$/, '')}/api/v1${pathPart}`;
  const sameSearch = decoded(url.search) === decoded(search === '?' ? '' : search);
  if (decoded(url.pathname) === null || decoded(url.pathname) !== decoded(expectedPath) || !sameSearch) throw pathRefused(path);
  return url.href;
}

export class OrdiClient {
  constructor(private cfg: OrdiClientConfig) {}

  /**
   * fetch, with a refused redirect said plainly: the token is never sent on
   * to where a redirect points, and the cure is the URL, not a retry.
   */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (e) {
      const cause = (e as { cause?: unknown }).cause;
      if (e instanceof TypeError && /redirect/i.test(`${e.message} ${cause instanceof Error ? cause.message : String(cause ?? '')}`)) {
        throw new Error(`ORDI_URL redirects (${this.cfg.baseUrl}); use the final URL.`);
      }
      throw e;
    }
  }

  /** The origin an agent's embedded file links resolve against. */
  get publicUrl(): string {
    return (this.cfg.publicUrl ?? this.cfg.baseUrl).replace(/\/+$/, '');
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.send(apiUrl(this.cfg.baseUrl, path), {
      method,
      // A redirect would take the token somewhere this path does not name.
      redirect: 'error',
      headers: {
        ...this.cfg.headers,
        Authorization: `Bearer ${this.cfg.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const error = ((data as any)?.error ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
      throw new OrdiApiError(
        res.status,
        typeof error.code === 'string' ? error.code : 'http_error',
        typeof error.message === 'string' ? error.message : `HTTP ${res.status}`,
        error.details,
      );
    }
    return data as T;
  }

  get<T>(path: string) { return this.request<T>('GET', path); }
  post<T>(path: string, body?: unknown) { return this.request<T>('POST', path, body); }
  put<T>(path: string, body?: unknown) { return this.request<T>('PUT', path, body); }
  patch<T>(path: string, body?: unknown) { return this.request<T>('PATCH', path, body); }
  del<T>(path: string) { return this.request<T>('DELETE', path); }

  /** Multipart upload for /attachments – FormData with a File/Blob, no JSON Content-Type. */
  async postForm<T>(path: string, form: FormData): Promise<T> {
    const res = await this.send(apiUrl(this.cfg.baseUrl, path), {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...this.cfg.headers,
        Authorization: `Bearer ${this.cfg.token}`,
      },
      body: form as unknown as any,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const error = ((data as any)?.error ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
      throw new OrdiApiError(
        res.status,
        typeof error.code === 'string' ? error.code : 'http_error',
        typeof error.message === 'string' ? error.message : `HTTP ${res.status}`,
        error.details,
      );
    }
    return data as T;
  }
}
