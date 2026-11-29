/**
 * API paths with every value in them encoded. A tool puts ids the model
 * chose into a path: unencoded, `../tasks/<id>?` turns `PATCH /deals/:id`
 * into `PATCH /tasks/<id>` (fetch resolves the dot segments and the `?`
 * ends the path), a write the tool was never meant to make, around any
 * approval. Each `${value}` in an apiPath`…` is one encoded segment or query
 * value; a part already built for the purpose (a URLSearchParams, a
 * taskPath) goes in through raw(). OrdiClient refuses whatever still
 * resolves to another path (client.ts).
 */

const RAW = Symbol('raw path part');

export interface RawPart { readonly [RAW]: string }

/** Text inserted as it is: an encoded query string, a path apiPath or taskPath built. */
export function raw(text: string | URLSearchParams): RawPart {
  return { [RAW]: String(text) };
}

const isRaw = (value: unknown): value is RawPart => typeof value === 'object' && value !== null && RAW in value;

export function apiPath(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = strings[0]!;
  values.forEach((value, i) => {
    out += (isRaw(value) ? value[RAW] : encodeURIComponent(String(value))) + strings[i + 1]!;
  });
  return out;
}

/** `?a=1&b=2` from the values given, leaving out the empty ones; '' when none is left. */
export function queryOf(params: Record<string, string | number | boolean | null | undefined>): RawPart {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const text = qs.toString();
  return raw(text ? `?${text}` : '');
}
