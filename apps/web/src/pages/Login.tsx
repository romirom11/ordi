import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Globe } from 'lucide-react';
import { api, ApiError, setSessionToken } from '../lib/api';
import { Link } from '../lib/router';
import { isTauri, beginBrowserLogin, BrowserLoginError, completeBrowserLogin, hasPendingBrowserLogin, listenForAuthDeepLink, openInBrowser } from '../lib/desktop';
import { Button, Input, Card, Spinner } from '../components/ui';
import { BrandMark } from '../components/BrandMark';
import { useT } from '../lib/i18n';

export function LoginPage() {
  const t = useT();
  // Fresh install (no owner yet) → send to the first-run setup wizard.
  const setupStatus = useQuery<{ needsSetup: boolean }>({
    queryKey: ['setup', 'status'],
    queryFn: () => api.get<{ needsSetup: boolean }>('/setup/status'),
    staleTime: Infinity,
    retry: false,
  });
  if (setupStatus.data?.needsSetup) {
    window.history.replaceState({}, '', '/setup');
    window.location.reload();
  }
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [totpRequired, setTotpRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const [loading, setLoading] = useState(false);
  // A pending sign-in survives a relaunch, so the paste box has to come back
  // with it – a deep link that relaunched the app is exactly when it is needed.
  const [browserLogin, setBrowserLogin] = useState(() => isTauri && hasPendingBrowserLogin());
  const [pastedCode, setPastedCode] = useState('');
  /** Set when the request exists but no browser opened – offer the link. */
  const [manualUrl, setManualUrl] = useState<string | null>(null);

  function fail(message: string) {
    setError(message);
    setErrorKey((k) => k + 1);
  }

  // The app shell is not mounted on this screen, so the ordi://auth deep link
  // that finishes a browser sign-in has to be picked up here.
  useEffect(() => listenForAuthDeepLink((key) => {
    setBrowserLogin(false);
    fail(t(key));
  }), [t]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await api.post<{ ok: boolean; sessionToken?: string }>(
        '/auth/login', { email, password, totp: totp || undefined, client: isTauri ? 'desktop' : 'web' },
      );
      // Desktop (tauri:// origin) cannot use same-site cookies – keep the
      // session token and send it as a bearer credential instead.
      if (isTauri && res.sessionToken) setSessionToken(res.sessionToken);
      // Only ever bounce back to a path on this origin – never to a URL a link
      // could have put in the query string.
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.href = next?.startsWith('/') && !next.startsWith('//') ? next : '/';
    } catch (err) {
      if (err instanceof ApiError) {
        const details = err.details as { totpRequired?: boolean } | undefined;
        if (details?.totpRequired && !totpRequired) {
          setTotpRequired(true);
          fail(t('auth.enterTotp'));
        } else {
          fail(err.message);
        }
      } else {
        fail(t('auth.signInFailed'));
      }
      setLoading(false);
    }
  }

  return (
    <div className="relative grid min-h-screen place-items-center overflow-hidden bg-background px-4">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{ background: 'radial-gradient(640px circle at 50% 32%, hsl(var(--primary) / 0.08), transparent 70%)' }}
      />

      <Card className="anim-pop-in relative w-full max-w-sm p-7 shadow-pop">
        <div className="mb-7 flex flex-col items-center gap-3 text-center">
          <BrandMark size={40} />
          <div>
            <h1 className="text-base font-semibold">{t('auth.signIn')}</h1>
            <p className="text-sm text-muted-foreground">{t('auth.useWorkEmail')}</p>
          </div>
        </div>

        <form onSubmit={onSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">{t('auth.email')}</label>
            <Input
              type="email"
              autoComplete="email"
              autoFocus
              required
              disabled={loading}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@agency.com"
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <label className="text-xs font-medium text-muted-foreground">{t('auth.password')}</label>
              <Link to="/forgot-password" className="text-xs text-muted-foreground hover:text-foreground">
                {t('auth.forgotPassword')}
              </Link>
            </div>
            <Input
              type="password"
              autoComplete="current-password"
              required
              disabled={loading}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>
          {totpRequired && (
            <div className="space-y-1.5">
              <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <KeyRound size={12} /> {t('auth.totp')}
              </label>
              <Input
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                disabled={loading}
                value={totp}
                onChange={(e) => setTotp(e.target.value)}
                placeholder="123456"
              />
            </div>
          )}

          {error && (
            <p key={errorKey} style={{ animation: 'shake-x 300ms var(--ease-smooth-out)' }} className="text-sm text-destructive">
              {error}
            </p>
          )}

          <Button type="submit" disabled={loading} className="w-full">
            {loading ? <Spinner /> : t('auth.signIn')}
          </Button>
        </form>

        {/* Desktop only: let the browser session do the work instead of
            retyping credentials into a second app. */}
        {isTauri && (
          <>
            <div className="my-4 flex items-center gap-3 text-[11px] uppercase tracking-wider text-faint">
              <span className="h-px flex-1 bg-border" />
              {t('auth.or')}
              <span className="h-px flex-1 bg-border" />
            </div>
            <Button
              variant="outline"
              className="w-full"
              disabled={browserLogin}
              onClick={() => {
                setError(null);
                setManualUrl(null);
                setBrowserLogin(true);
                beginBrowserLogin().catch((e: unknown) => {
                  if (e instanceof BrowserLoginError && e.url) {
                    // The sign-in is live; only launching a browser failed.
                    setManualUrl(e.url);
                    fail(t(e.messageKey));
                    return;
                  }
                  setBrowserLogin(false);
                  fail(t(e instanceof BrowserLoginError ? e.messageKey : 'desktop.browserLoginFailed'));
                });
              }}
            >
              {browserLogin ? <Spinner /> : <><Globe size={14} /> {t('desktop.signInWithBrowser')}</>}
            </Button>
            {browserLogin && (
              <div className="mt-3 space-y-2">
                <p className="text-center text-xs text-muted-foreground">{t('desktop.browserLoginWaiting')}</p>
                {manualUrl && (
                  <button
                    type="button"
                    onClick={() => { void openInBrowser(manualUrl); }}
                    className="w-full truncate rounded-md border border-border bg-muted px-2 py-1.5 text-center font-mono text-[11px] text-primary hover:border-border-strong"
                  >
                    {manualUrl}
                  </button>
                )}
                {/* Deep links do not fire reliably everywhere (Linux above all),
                    so the code the browser shows can always be pasted instead. */}
                <div className="flex gap-2">
                  <Input
                    value={pastedCode}
                    onChange={(e) => setPastedCode(e.target.value)}
                    placeholder={t('desktop.pasteCodePlaceholder')}
                    className="font-mono text-xs"
                  />
                  <Button
                    variant="outline"
                    disabled={!pastedCode.trim()}
                    onClick={() => {
                      setError(null);
                      completeBrowserLogin(pastedCode.trim())
                        .catch(() => fail(t('desktop.browserLoginFailed')));
                    }}
                  >
                    {t('desktop.pasteCodeSubmit')}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
