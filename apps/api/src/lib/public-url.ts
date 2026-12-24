/** Whether the outside can reach this ordi, as far as its settings tell. */
import { env } from '../env';

/** API_URL when it is an https address that is not of this machine alone, or null: what a service that calls ordi needs. */
export function publicApiUrl(): string | null {
  try {
    const url = new URL(env.apiUrl);
    return url.protocol !== 'https:' || /^(localhost|127\.|\[::1\])/.test(url.host) ? null : env.apiUrl;
  } catch {
    return null;
  }
}

/** API_URL is an https address, one that only this machine or an office reaches too. */
export const hasHttps = (): boolean => URL.parse(env.apiUrl)?.protocol === 'https:';
