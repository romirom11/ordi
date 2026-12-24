/**
 * The client's page at /portal/<token> (PRD §11.8): what waits for them, how
 * their projects go, their documents. Read on a phone by somebody busy, so it
 * is lines of text under a few headings; each line opens its own page, and
 * nothing is decided here.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Circle } from 'lucide-react';
import type { ClientPage, ClientPageProject } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { Button, Skeleton, cn } from '../../components/ui';
import { I18nProvider, guessLocale, useLocale, useT } from '../../lib/i18n';
import { fill, formats, projectSentence, type Formats } from './portalWords';

const DOCUMENTS_SHOWN = 4;
/** Up to this many stages are simply listed; of more, those done fold into one line. */
const STAGES_SHOWN = 6;

export function PortalPage({ token }: { token: string }) {
  const t = useT();
  const q = useQuery({
    queryKey: ['portal', token],
    queryFn: () => api.get<ClientPage>(`/portal/${encodeURIComponent(token)}`),
    retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
  });
  const title = q.data && `${q.data.company} · ${q.data.workspace.name}`;
  useEffect(() => { if (title) document.title = title; }, [title]);

  if (q.isLoading) return <Frame><Skeleton className="h-72 w-full" /></Frame>;
  const dead = q.error instanceof ApiError && q.error.status === 404;
  if (dead || !q.data) {
    return (
      <Frame>
        <div className="space-y-4 pt-10 text-center text-[15px] text-muted-foreground">
          <p>{t(dead ? 'portal.invalid' : 'portal.loadFailed')}</p>
          {!dead && <Button variant="outline" onClick={() => void q.refetch()}>{t('portal.retry')}</Button>}
        </div>
      </Frame>
    );
  }
  return <Frame><ClientPageView page={q.data} /></Frame>;
}

/** The page's content, also what the team previews: there the links are null and nothing opens. */
export function ClientPageView({ page }: { page: ClientPage }) {
  return <I18nProvider locale={page.language ?? guessLocale()}><Page page={page} /></I18nProvider>;
}

function Page({ page }: { page: ClientPage }) {
  const t = useT();
  const f = formats(useLocale());
  const waiting = page.decisions.length + page.posts.length + page.toPay.length > 0;
  return (
    <div className="text-[15px] leading-relaxed">
      <header className="mb-7">
        {page.workspace.logo
          ? <img src={page.workspace.logo} alt={page.workspace.name} className="mb-4 h-8 w-auto max-w-[180px] object-contain" />
          : <p className="mb-1 text-sm text-muted-foreground">{page.workspace.name}</p>}
        <h1 className="text-2xl font-semibold leading-tight">{page.company}</h1>
      </header>

      <main className="space-y-9">
        {waiting ? (
          <section>
            <Heading>{t('portal.waiting')}</Heading>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" data-testid="portal-waiting">
              {page.decisions.map((d) => (
                <Waiting
                  key={d.number} link={d.link} action={t('portal.answer')} primary title={d.about ?? documentName(d, t)} of={d.about ? documentName(d, t) : undefined}
                  detail={d.validUntil ? fill(t(d.validUntil.past ? 'portal.validWas' : 'portal.validUntil'), { amount: f.money(d.total, d.currency), date: f.day(d.validUntil.day) }) : f.money(d.total, d.currency)}
                />
              ))}
              {page.posts.map((p, i) => (
                <Waiting key={i} link={p.link} action={t('portal.review')} primary title={fill(t('portal.posts'), { brand: p.brand, posts: f.posts(p.count) })} />
              ))}
              {page.toPay.map((i) => (
                <Waiting
                  key={i.number} link={i.link} action={t('portal.open')} title={fill(t('portal.kind.invoice'), { number: i.number })} late={i.overdue}
                  detail={i.dueDate ? fill(t(i.overdue ? 'portal.overdue' : 'portal.dueBy'), { amount: f.money(i.amount, i.currency), date: f.day(i.dueDate) }) : f.money(i.amount, i.currency)}
                />
              ))}
            </ul>
          </section>
        ) : <p>{t('portal.nothing')}</p>}

        {page.projects.map((p, i) => <Project key={i} project={p} f={f} />)}

        {page.documents.length > 0 && <Documents documents={page.documents} f={f} />}
      </main>

      {page.questionsTo && (
        <footer className="mt-10 border-t border-border pt-4">
          <a href={`mailto:${encodeURIComponent(page.questionsTo).replace('%40', '@')}?subject=${encodeURIComponent(fill(t('portal.question'), { company: page.company }))}`} className={textLink}>
            {t('public.ask')}
          </a>
        </footer>
      )}
    </div>
  );
}

const textLink = 'inline-flex min-h-10 items-center text-primary underline-offset-4 hover:underline';

const Heading = ({ children }: { children: ReactNode }) => <h2 className="mb-2.5 text-[17px] font-semibold leading-snug">{children}</h2>;

const documentName = (d: ClientPage['decisions'][number], t: (key: string) => string) =>
  fill(t(d.project ? 'portal.changeTo' : `portal.kind.${d.kind}`), { number: d.number, project: d.project ?? '' });

/** `of`: the document, when the title says what it is about instead. */
function Waiting({ title, of, detail, action, link, primary, late }: { title: string; of?: string; detail?: string; action: string; link: string | null; primary?: boolean; late?: boolean }) {
  return (
    <li className="flex items-center gap-3 py-3 pl-4 pr-3">
      <span className="min-w-0 flex-1">
        <span className={cn('break-words font-medium leading-snug', of ? 'line-clamp-2' : 'block')}>{title}</span>
        {of && <span className="block break-words text-sm leading-snug text-muted-foreground">{of}</span>}
        {detail && <span className={cn('block text-sm leading-snug', late ? 'text-destructive' : 'text-muted-foreground')}>{detail}</span>}
      </span>
      <a
        href={link ?? undefined} aria-label={`${action}: ${of ? `${title}, ${of}` : title}`} aria-disabled={link ? undefined : true}
        className={cn('inline-flex h-10 shrink-0 items-center rounded-lg px-4 text-sm font-medium transition-colors', primary
          ? 'bg-[hsl(var(--action))] text-primary-foreground hover:bg-[hsl(var(--action-hover))]'
          : 'border border-border hover:border-border-strong hover:bg-muted')}
      >
        {action}
      </a>
    </li>
  );
}

function Project({ project: p, f }: { project: ClientPageProject; f: Formats }) {
  const t = useT();
  const locale = useLocale();
  const note = p.status?.note;
  return (
    <section data-testid="portal-project">
      <Heading>{p.name}</Heading>
      {p.status && <p>{projectSentence(p.status, t, locale, f)}</p>}
      {note && (
        <div className="mt-3 border-l-2 border-primary/50 pl-3">
          <p className="whitespace-pre-line break-words">{note.text}</p>
          <p className="mt-0.5 text-sm text-muted-foreground">{f.day(note.at)}</p>
        </div>
      )}
      {!!p.stages?.length && <Stages stages={p.stages} f={f} />}
      {!!p.hours?.total && <p className="mt-3 text-muted-foreground">{fill(t('portal.hours'), { month: f.number(p.hours.month), total: f.number(p.hours.total) })}</p>}
      {p.requestLink !== null && <a href={p.requestLink} className={cn(textLink, 'mt-1')}>{t('portal.request')}</a>}
    </section>
  );
}

function Stages({ stages, f }: { stages: NonNullable<ClientPageProject['stages']>; f: Formats }) {
  const t = useT();
  const done = stages.filter((s) => s.done);
  const folds = stages.length > STAGES_SHOWN && done.length > 1;
  const row = (s: (typeof stages)[number], i: number) => (
    <li key={i} className={cn('flex items-start gap-2.5', s.done && 'text-muted-foreground')}>
      {s.done
        ? <Check size={16} className="mt-1 shrink-0 text-success" aria-label={t('portal.done')} />
        : <Circle size={14} className="ml-px mr-px mt-[5px] shrink-0 text-faint" aria-hidden />}
      <span className="min-w-0 flex-1 break-words">{s.name}</span>
      {!s.done && s.day && <span className="shrink-0 text-sm leading-relaxed text-muted-foreground">{f.day(s.day)}</span>}
    </li>
  );
  return (
    <div className="mt-3 space-y-1.5">
      {folds && <Fold label={fill(t('portal.stagesDone'), { n: done.length })}><ul className="space-y-1.5">{done.map(row)}</ul></Fold>}
      <ul className="space-y-1.5">{(folds ? stages.filter((s) => !s.done) : stages).map(row)}</ul>
    </div>
  );
}

function Fold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight size={16} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden /> {label}
      </summary>
      <div className="pb-1">{children}</div>
    </details>
  );
}

function Documents({ documents, f }: { documents: ClientPage['documents']; f: Formats }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const paid = documents.filter((d) => d.kind === 'invoice' && d.status === 'paid');
  const rest = documents.filter((d) => !paid.includes(d));
  const shown = all ? rest : rest.slice(0, DOCUMENTS_SHOWN);
  const rows = (list: typeof documents) => (
    <ul className="divide-y divide-border">
      {list.map((d) => (
        <li key={`${d.kind}${d.number}`}>
          <a href={d.link ?? undefined} className="-mx-2 flex min-h-11 items-center gap-3 rounded-md px-2 py-2 hover:bg-muted/60">
            <span className="min-w-0 flex-1">
              <span className="block break-words leading-snug">{fill(t(`portal.kind.${d.kind}`), { number: d.number })}</span>
              <span className="block text-sm leading-snug text-muted-foreground">
                {fill(t(d.dateOf === 'issue' ? 'portal.datedIssue' : 'portal.dated'), { status: t(`public.status.${d.status}`, d.status), date: f.day(d.date) })}
              </span>
            </span>
            <span className="shrink-0 tabular-nums">{f.money(d.total, d.currency)}</span>
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <section data-testid="portal-documents">
      <Heading>{t('portal.documents')}</Heading>
      {shown.length > 0 && rows(shown)}
      {rest.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="flex min-h-10 items-center gap-1.5 text-muted-foreground hover:text-foreground">
          <ChevronDown size={16} aria-hidden /> {fill(t('portal.showAll'), { n: rest.length - shown.length })}
        </button>
      )}
      {paid.length > 0 && <Fold label={fill(t('portal.paidInvoices'), { n: paid.length })}>{rows(paid)}</Fold>}
    </section>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="min-h-screen bg-background px-4 py-8 sm:py-12"><div className="mx-auto max-w-xl">{children}</div></div>;
}
