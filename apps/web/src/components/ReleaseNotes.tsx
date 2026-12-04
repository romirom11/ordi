/**
 * Release notes read from CHANGELOG.md, newest version first: what a person
 * sees before an update (UpdateDialogs) and after one (WhatsNew).
 */
import { Fragment, type ReactNode } from 'react';
import { openExternal } from '../lib/desktop';
import { formatDay } from '../lib/dates';
import { extendDict, useT } from '../lib/i18n';
import type { ChangelogRelease } from '../lib/changelog';

extendDict({
  en: {
    'whatsNew.allReleases': 'All releases',
    'whatsNew.group.features': 'New',
    'whatsNew.group.fixes': 'Fixes',
    'whatsNew.group.breaking': 'Before you upgrade',
    'whatsNew.group.performance': 'Faster',
    'whatsNew.group.reverts': 'Reverted',
  },
  uk: {
    'whatsNew.allReleases': 'Усі релізи',
    'whatsNew.group.features': 'Нове',
    'whatsNew.group.fixes': 'Виправлення',
    'whatsNew.group.breaking': 'Перед оновленням',
    'whatsNew.group.performance': 'Швидше',
    'whatsNew.group.reverts': 'Скасовано',
  },
});

export const RELEASES_URL = 'https://github.com/romirom11/ordi/releases';

/** release-please's section titles, mapped to the app's own words. */
const GROUP_KEYS: Record<string, string> = {
  features: 'whatsNew.group.features',
  fixes: 'whatsNew.group.fixes',
  'bug fixes': 'whatsNew.group.fixes',
  '⚠ breaking changes': 'whatsNew.group.breaking',
  'breaking changes': 'whatsNew.group.breaking',
  performance: 'whatsNew.group.performance',
  'performance improvements': 'whatsNew.group.performance',
  reverts: 'whatsNew.group.reverts',
};

function groupTitle(title: string, t: (key: string) => string): string {
  const key = GROUP_KEYS[title.toLowerCase()];
  return key ? t(key) : title;
}

export function ReleaseNotes({ releases }: { releases: ChangelogRelease[] }) {
  const t = useT();
  return (
    <>
      {releases.map((r) => (
        <section key={r.version}>
          <h3 className="flex items-baseline gap-2 text-[15px] font-semibold">
            v{r.version}
            {r.date && <span className="text-[12px] font-normal text-faint">{formatDay(r.date)}</span>}
          </h3>
          {r.groups.map((g, gi) => (
            <div key={gi} className="mt-3">
              {g.title && (
                <h4 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">
                  {groupTitle(g.title, t)}
                </h4>
              )}
              <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground marker:text-faint">
                {g.items.map((item, ii) => (
                  <li key={ii}>
                    <Inline text={item.text} />
                    {item.children.length > 0 && (
                      <ul className="mt-1 list-[circle] space-y-1 pl-5">
                        {item.children.map((c, ci) => <li key={ci}><Inline text={c} /></li>)}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
      <button type="button" onClick={() => openExternal(RELEASES_URL)} className="text-[13px] font-medium text-primary hover:underline">
        {t('whatsNew.allReleases')}
      </button>
    </>
  );
}

/**
 * The inline Markdown the CHANGELOG uses – **bold**, `code` and
 * [links](https://…) – as React nodes. No HTML is ever injected.
 */
export function Inline({ text }: { text: string }): ReactNode {
  return <>{renderInline(text)}</>;
}

const TOKEN = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const key = out.length;
    if (m[1] !== undefined) {
      out.push(<strong key={key} className="font-semibold text-foreground">{renderInline(m[1])}</strong>);
    } else if (m[2] !== undefined) {
      out.push(<code key={key} className="rounded bg-muted px-1 py-px font-mono text-[12px]">{m[2]}</code>);
    } else {
      const href = m[4] ?? '';
      out.push(
        <a
          key={key}
          href={href}
          onClick={(e) => { e.preventDefault(); openExternal(href); }}
          className="text-primary hover:underline"
        >
          {m[3]}
        </a>,
      );
    }
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.map((n, i) => (typeof n === 'string' ? <Fragment key={`t${i}`}>{n}</Fragment> : n));
}
