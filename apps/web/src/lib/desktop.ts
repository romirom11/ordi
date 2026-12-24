/**
 * Desktop (Tauri) glue (PRD §18). The SPA is the single UI for web and desktop;
 * when running inside Tauri (withGlobalTauri exposes window.__TAURI__), this
 * module wires the native extras: OS notifications, dock/taskbar badge, the
 * global quick-add shortcut event and ordi:// deep links. Every call is
 * best-effort – a missing plugin must never break the web app.
 */
import { api, appOrigin, getInstanceUrl, setSessionToken } from './api';
import { sha256Hex as sha256Fallback } from './sha256';

export const isTauri: boolean =
  typeof window !== 'undefined' &&
  (('__TAURI__' in window) || ('__TAURI_INTERNALS__' in window));

/**
 * macOS desktop runs with an overlay titlebar (tauri.conf titleBarStyle) –
 * the traffic lights float over the webview, so the tab strip must leave room
 * for them and act as the drag region. Other platforms keep native bars.
 */
export const isMacDesktop: boolean =
  isTauri && typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

function t(): any {
  return (window as any).__TAURI__;
}

/** OS notification. A click on it brings the window back. */
export function notifyDesktop(title: string, body: string): void {
  if (!isTauri) return;
  try {
    t()?.core?.invoke?.('notify', { title, body })?.catch?.(() => {});
  } catch { /* a shell without the command */ }
}

/** Unread badge on the dock/taskbar icon (macOS/Linux; no-op elsewhere). */
export function setBadge(count: number): void {
  if (!isTauri) return;
  try {
    const win = t()?.window?.getCurrentWindow?.();
    win?.setBadgeCount?.(count > 0 ? count : undefined)?.catch?.(() => {});
  } catch { /* older runtime */ }
}

/** What the native tray menu shows (apps/desktop/src-tauri/src/tray.rs). */
interface TrayState {
  locale: string;
  signedIn: boolean;
  /** The person may use the assistant and it is on. */
  assistant?: boolean;
  /** What waits in the inbox. */
  inbox?: number;
  /** When the running timer started, by this computer's clock. */
  timerStartedAt?: number | null;
}

/** Tell the tray menu what to show. */
export function setTrayState(state: TrayState): void {
  if (!isTauri) return;
  try {
    t()?.core?.invoke?.('set_tray_state', { state })?.catch?.(() => {});
  } catch { /* a shell without the tray menu */ }
}

/** Bring the app window up: a tray command that ran without it has news. */
export function showDesktopWindow(): void {
  if (!isTauri) return;
  try {
    t()?.core?.invoke?.('show_window')?.catch?.(() => {});
  } catch { /* a shell without the command */ }
}

export interface CloseBehaviour {
  quitOnClose: boolean;
  /** False on a desktop without a tray, where closing always quits. */
  canStay: boolean;
}

/** What closing the window does on this computer; null when the shell cannot say. */
export async function desktopCloseBehaviour(): Promise<CloseBehaviour | null> {
  if (!isTauri) return null;
  try {
    return (await t()?.core?.invoke?.('close_behaviour')) ?? null;
  } catch {
    return null;
  }
}

/** Answer to the first close: stay in the tray, or quit now and on every close. */
export function answerFirstClose(answer: 'stay' | 'quit'): void {
  if (!isTauri) return;
  try {
    t()?.core?.invoke?.(answer === 'stay' ? 'hide_window' : 'quit_on_close_now')?.catch?.(() => {});
  } catch { /* a shell without the command */ }
}

export function setQuitOnClose(quit: boolean): void {
  if (!isTauri) return;
  try {
    t()?.core?.invoke?.('set_quit_on_close', { quit })?.catch?.(() => {});
  } catch { /* a shell without the command */ }
}

/** Listen for commands from the menu bar and the tray menu. */
export function onDesktopMenu(cb: (command: string) => void): () => void {
  if (!isTauri) return () => {};
  let un: Promise<() => void> | undefined;
  try {
    un = t()?.event?.listen?.('ordi://menu', (e: { payload: unknown }) => cb(String(e?.payload ?? '')));
  } catch { /* event API absent */ }
  return () => { un?.then((f) => f()).catch(() => {}); };
}

interface DesktopHandlers {
  onQuickAdd: () => void;
  onMenu: (command: string) => void;
  onNavigate: (to: string) => void;
}

/**
 * Desktop updates run in the shell: it looks for a new build at launch and
 * every half hour, downloads it silently and only then tells the web layer,
 * which shows a quiet "Update" row in the sidebar. Installing waits for that
 * click (or, on macOS, for quitting the app).
 */

/** Ask the shell to look for a new build right now (the server just moved
 *  ahead). Resolves to the downloaded version, or null when there is none yet. */
export async function checkDesktopUpdate(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const res = await t()?.core?.invoke?.('check_update');
    return typeof res === 'string' && res.startsWith('ready:') ? res.slice('ready:'.length) : null;
  } catch {
    return null;
  }
}

/** The version downloaded and waiting to be installed, if any. */
export async function pendingDesktopUpdate(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const res = await t()?.core?.invoke?.('update_status');
    return typeof res === 'string' && res ? res : null;
  } catch {
    return null;
  }
}

/** Fires with the version whenever the shell finishes downloading a build. */
export function onDesktopUpdateReady(cb: (version: string) => void): () => void {
  if (!isTauri) return () => {};
  let un: Promise<() => void> | undefined;
  try {
    un = t()?.event?.listen?.('ordi://update-ready', (e: { payload: unknown }) => cb(String(e?.payload ?? '')));
  } catch { /* event API absent */ }
  return () => { un?.then((f) => f()).catch(() => {}); };
}

/** Install the downloaded build and relaunch into it. Resolves only on
 *  failure – on success the app is gone. */
export async function installDesktopUpdate(): Promise<boolean> {
  if (!isTauri) return false;
  try {
    await t()?.core?.invoke?.('install_update');
    return true;
  } catch {
    return false;
  }
}

/** Open a URL in the user's real browser, not in the app window. */
export async function openInBrowser(url: string): Promise<boolean> {
  // Optional chaining would swallow a missing invoke and silently open
  // nothing, so check for it before deciding the plugin handled the URL.
  const invoke = t()?.core?.invoke;
  if (typeof invoke === 'function') {
    try {
      await invoke('plugin:opener|open_url', { url });
      return true;
    } catch { /* fall through to the webview's own opener */ }
  }
  return window.open(url, '_blank') !== null;
}

/**
 * Open a URL outside the app window: the real browser on desktop, a new tab on
 * the web. Always prefer this over a bare window.open – the desktop webview
 * swallows window.open and the user sees nothing happen at all.
 */
export function openExternal(url: string): void {
  if (isTauri) { void openInBrowser(url); return; }
  window.open(url, '_blank', 'noopener');
}

/**
 * Send the user through a flow that runs on a provider's site – OAuth consent,
 * installing the GitHub App – and comes back by redirect. On the web the tab
 * itself goes there. The desktop window must not: it would end up on GitHub
 * (or, after the redirect, on the web build of ordi) with no way back, so the
 * system browser takes the flow instead. The provider's callback finishes it
 * on the server – they are public, authenticated by a signed state – and
 * `onReturn` runs whenever the window regains focus afterwards, for the
 * caller to refetch what the flow changed. Returns whether it left the app,
 * i.e. whether the caller should stop showing a spinner.
 */
export function startExternalFlow(url: string, onReturn?: () => void): boolean {
  if (!isTauri) { window.location.assign(url); return false; }
  void openInBrowser(url);
  if (onReturn) {
    const stop = Date.now() + RETURN_WATCH_MS;
    const onFocus = () => {
      if (Date.now() > stop) { window.removeEventListener('focus', onFocus); return; }
      onReturn();
    };
    window.addEventListener('focus', onFocus);
  }
  return true;
}
/** How long a flow started from the desktop window keeps refetching on focus. */
const RETURN_WATCH_MS = 15 * 60_000;

/** An href that names its own scheme; anything else resolves against the app. */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** The schemes the operating system owns rather than the app window. */
const BROWSER_SCHEME = /^(https?|mailto|tel):/i;

/**
 * Where a clicked link belongs in the browser, or null to leave it to the
 * webview. An explicit scheme decides on its own – the OS owns http(s), mail
 * and tel, while ordi://, blob: and friends stay inside the app. A relative
 * href instead resolves against the shell origin (tauri://localhost, or
 * http://tauri.localhost on Windows), an address that exists nowhere outside
 * this window, so a rooted new-tab path – the public invoice, an invoice PDF –
 * is rebased onto the configured instance, the address that actually opens.
 * Anything else stays with the router, which owns in-app navigation.
 */
function browserUrlFor(a: HTMLAnchorElement): string | null {
  const raw = (a.getAttribute('href') ?? '').trim();
  if (!raw || raw.startsWith('#')) return null;
  if (HAS_SCHEME.test(raw) || raw.startsWith('//')) {
    return BROWSER_SCHEME.test(a.href) ? a.href : null;
  }
  if (a.target !== '_blank' || !raw.startsWith('/')) return null;
  try {
    const url = new URL(a.href);
    return appOrigin() + url.pathname + url.search + url.hash;
  } catch { return null; }
}

/**
 * Send external links to the user's browser (PRD §18). None of the webviews
 * ordi ships on – WKWebView, WebKitGTK, WebView2 – hand a new-window request
 * to the system, so inside the desktop shell every target="_blank" anchor is
 * dead: the click does nothing whatsoever. Delegating from the document covers
 * links the SPA renders later too (rich text, task bodies, CRM fields), which
 * is what keeps this from decaying into one forgotten call site per new link.
 */
export function installExternalLinkHandler(): () => void {
  if (!isTauri) return () => {};
  const onClick = (e: MouseEvent): void => {
    // A modifier click means the same thing here as a plain one; the webview
    // has no tabs of its own to open the link in either way.
    if (e.defaultPrevented || e.button !== 0) return;
    if (!(e.target instanceof Element)) return;
    const anchor = e.target.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const url = browserUrlFor(anchor);
    if (!url) return;
    e.preventDefault();
    void openInBrowser(url);
  };
  document.addEventListener('click', onClick);
  return () => document.removeEventListener('click', onClick);
}

const VERIFIER_KEY = 'ordi:desktopAuthVerifier';
/** A pending sign-in is worthless after the server-side request expires. */
const VERIFIER_TTL_MS = 10 * 60_000;

interface PendingLogin { verifier: string; state: string; at: number }

/**
 * localStorage, not sessionStorage: a deep link can relaunch the app (Windows
 * and Linux always did before single-instance), and a fresh webview would
 * otherwise have no verifier to redeem the code with.
 */
function readPending(): PendingLogin | null {
  try {
    const raw = localStorage.getItem(VERIFIER_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw) as PendingLogin;
    if (!pending?.verifier || Date.now() - pending.at > VERIFIER_TTL_MS) {
      localStorage.removeItem(VERIFIER_KEY);
      return null;
    }
    return pending;
  } catch { return null; }
}

function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  // getRandomValues is available outside secure contexts; subtle is not.
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * crypto.subtle exists only in a secure context, which the tauri:// origin is
 * not on every platform. Use it when present, and a plain implementation
 * otherwise – PKCE must not depend on the origin being trusted.
 */
async function sha256Hex(value: string): Promise<string> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* unavailable or blocked – fall back */ }
  return sha256Fallback(value);
}

/** A human-readable name for this machine, shown on the browser approval screen. */
function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /Mac/.test(ua) ? 'macOS' : /Win/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Desktop';
  return `ordi for ${os}`;
}

/**
 * Start the browser sign-in: register the request, remember the verifier, and
 * hand the browser only its hash so an app that hijacks the ordi:// scheme
 * cannot redeem the code it sees.
 */
export class BrowserLoginError extends Error {
  /** i18n key describing which step failed, so the UI can be specific. */
  messageKey: string;
  /** Set when the request exists but the browser did not open by itself. */
  url?: string;
  constructor(messageKey: string, url?: string) {
    super(messageKey);
    this.messageKey = messageKey;
    this.url = url;
  }
}

export async function beginBrowserLogin(): Promise<void> {
  const verifier = randomToken();
  const state = randomToken(16);
  const codeChallenge = await sha256Hex(verifier);
  localStorage.setItem(VERIFIER_KEY, JSON.stringify({ verifier, state, at: Date.now() }));

  try {
    await api.post('/auth/desktop/start', { state, codeChallenge, deviceLabel: deviceLabel() });
  } catch {
    localStorage.removeItem(VERIFIER_KEY);
    throw new BrowserLoginError('desktop.browserLoginNoServer');
  }

  const url = `${getInstanceUrl()}/desktop-auth?state=${encodeURIComponent(state)}`;
  // The request is live either way; if we could not launch a browser the user
  // can still open the link themselves, so keep it and say so.
  if (!(await openInBrowser(url))) throw new BrowserLoginError('desktop.browserLoginNoBrowser', url);
}

/** True while a browser sign-in is waiting for its code. */
export function hasPendingBrowserLogin(): boolean {
  return readPending() !== null;
}

/**
 * Listen for the ordi://auth deep link from the login screen, where the app
 * shell (and its deep-link listener) is not mounted yet.
 *
 * The app may have been RELAUNCHED by the deep link, in which case the URL
 * arrived as a launch argument rather than an event – ask for it once too.
 */
export function listenForAuthDeepLink(onError: (message: string) => void): () => void {
  if (!isTauri) return () => {};
  let unlisten: (() => void) | null = null;

  const redeem = (url: string): void => {
    if (!url.startsWith('ordi://auth')) return;
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    const code = params.get('code');
    if (!code) return;
    completeBrowserLogin(code, params.get('state') ?? undefined)
      .catch(() => onError('desktop.browserLoginFailed'));
  };

  // Cold start: the launch URL is not replayed as an event.
  try {
    void (t()?.core?.invoke?.('plugin:deep-link|get_current') as Promise<string[] | null> | undefined)
      ?.then((urls) => (urls ?? []).forEach(redeem))
      .catch(() => {});
  } catch { /* plugin absent */ }

  try {
    void t()?.event?.listen?.('deep-link://new-url', (e: { payload: unknown }) => {
      const urls = Array.isArray(e?.payload) ? (e.payload as string[]) : [String(e?.payload ?? '')];
      urls.forEach(redeem);
    }).then((un: () => void) => { unlisten = un; });
  } catch { /* plugin absent */ }
  return () => { unlisten?.(); };
}

/** Redeem a code from the deep link (or pasted by hand) for a session token. */
export async function completeBrowserLogin(code: string, state?: string): Promise<void> {
  const pending = readPending();
  if (!pending) throw new Error('no pending sign-in');
  if (state && state !== pending.state) throw new Error('sign-in state mismatch');

  const res = await api.post<{ sessionToken: string }>('/auth/desktop/exchange', {
    code: code.trim(), verifier: pending.verifier,
  });
  localStorage.removeItem(VERIFIER_KEY);
  setSessionToken(res.sessionToken);
  window.location.href = '/';
}

/** Resolve an ordi://task/KEY-42 deep link to an in-app route via search. */
async function resolveDeepLink(raw: string, onNavigate: (to: string) => void): Promise<void> {
  // ordi://auth?code=… finishes a browser sign-in rather than navigating.
  if (raw.startsWith('ordi://auth')) {
    const params = new URLSearchParams(raw.slice(raw.indexOf('?') + 1));
    const code = params.get('code');
    if (code) await completeBrowserLogin(code, params.get('state') ?? undefined).catch(() => {});
    return;
  }
  const m = raw.match(/^ordi:\/\/task\/([A-Za-z]+-\d+)/);
  if (!m) return;
  try {
    const res = await api.get<{ data: { kind: string; url: string; title: string }[] }>(
      `/search?q=${encodeURIComponent(m[1]!)}`,
    );
    const task = res.data.find((r) => r.kind === 'task');
    if (task) onNavigate(task.url);
  } catch { /* not found / offline */ }
}

/** Wire native events once per app mount. Returns an unsubscribe function. */
export function initDesktop(handlers: DesktopHandlers): () => void {
  if (!isTauri) return () => {};
  const unlisteners: Promise<() => void>[] = [];
  try {
    const ev = t()?.event;
    if (ev?.listen) {
      // Global shortcut (registered in Rust) → open the quick-create modal.
      unlisteners.push(ev.listen('ordi://quick-add', () => handlers.onQuickAdd()));
      unlisteners.push(ev.listen('ordi://menu', (e: { payload: unknown }) => handlers.onMenu(String(e.payload))));
      // Deep links: the deep-link plugin emits this event with the URL list.
      unlisteners.push(ev.listen('deep-link://new-url', (e: { payload: unknown }) => {
        const urls = Array.isArray(e?.payload) ? (e.payload as string[]) : [String(e?.payload ?? '')];
        for (const u of urls) void resolveDeepLink(u, handlers.onNavigate);
      }));
    }
  } catch { /* best-effort */ }
  return () => {
    for (const p of unlisteners) p.then((un) => un()).catch(() => {});
  };
}
