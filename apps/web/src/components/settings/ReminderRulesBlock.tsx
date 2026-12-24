/** Settings → Finance: when clients are reminded to pay, and what they read. */
import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellOff, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { extendDict, useLocale, useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { QueryFeedback } from '../QueryFeedback';
import { Button, EmptyState, IconButton, Input, SegmentedControl, Select, Skeleton, Spinner, Switch } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { RowList } from './primitives';

extendDict({
  en: {
    'reminders.title': 'Payment reminders',
    'reminders.hint': 'ordi emails the client about an invoice that is not paid in full. Paid, canceled and draft invoices, and those without a due date, get no reminders.',
    'reminders.none': 'Nobody is reminded',
    'reminders.noneHint': 'Add a reminder, and ordi will email clients about unpaid invoices by itself.',
    'reminders.allOff': 'All reminders are off, so nobody is reminded.',
    'reminders.noMail': 'Email is not set up in ordi, so reminders cannot go out.',
    'reminders.mailSettings': 'Open email settings',
    'reminders.onDay': 'On the due date',
    'reminders.before.one': '{n} day before the due date',
    'reminders.before.other': '{n} days before the due date',
    'reminders.after.one': '{n} day after the due date',
    'reminders.after.other': '{n} days after the due date',
    'reminders.add': 'Add reminder',
    'reminders.when': 'When',
    'reminders.days': 'Days',
    'reminders.optBefore': 'before the due date',
    'reminders.optOn': 'on the due date',
    'reminders.optAfter': 'after the due date',
    'reminders.lateNote': 'Clients whose invoices are already past this day get it too, once, within a day.',
    'reminders.taken': 'There is already a reminder for this day.',
    'reminders.editOne': 'Change: {name}',
    'reminders.deleteOne': 'Delete: {name}',
    'reminders.deleteTitle': 'Delete reminder',
    'reminders.deleteBody': '“{name}” will no longer be sent.',
    'reminders.preview': 'What the client receives',
    'reminders.previewHint': 'In the language of the invoice. After a part payment it asks for what is left.',
    'reminders.previewBefore': 'Before or on the date',
    'reminders.previewAfter': 'After the date',
    'reminders.language': 'Language',
    'reminders.subject': 'Subject:',
  },
  uk: {
    'reminders.title': 'Нагадування про оплату',
    'reminders.hint': 'ordi пише клієнту про рахунок, який не оплачено повністю. Про оплачені, скасовані, чернетки та рахунки без терміну оплати нагадувань немає.',
    'reminders.none': 'Нікому не нагадуємо',
    'reminders.noneHint': 'Додайте нагадування, і ordi сам писатиме клієнтам про неоплачені рахунки.',
    'reminders.allOff': 'Усі нагадування вимкнено, тож клієнти їх не отримують.',
    'reminders.noMail': 'Пошту в ordi не налаштовано, тож нагадування не надсилаються.',
    'reminders.mailSettings': 'Відкрити налаштування пошти',
    'reminders.onDay': 'У день терміну оплати',
    'reminders.before.one': 'За {n} день до терміну оплати',
    'reminders.before.few': 'За {n} дні до терміну оплати',
    'reminders.before.many': 'За {n} днів до терміну оплати',
    'reminders.before.other': 'За {n} днів до терміну оплати',
    'reminders.after.one': 'Через {n} день після терміну оплати',
    'reminders.after.few': 'Через {n} дні після терміну оплати',
    'reminders.after.many': 'Через {n} днів після терміну оплати',
    'reminders.after.other': 'Через {n} днів після терміну оплати',
    'reminders.add': 'Додати нагадування',
    'reminders.when': 'Коли',
    'reminders.days': 'Днів',
    'reminders.optBefore': 'до терміну оплати',
    'reminders.optOn': 'у день терміну оплати',
    'reminders.optAfter': 'після терміну оплати',
    'reminders.lateNote': 'Клієнти, в рахунках яких цей день уже минув, теж отримають його один раз, протягом доби.',
    'reminders.taken': 'На цей день нагадування вже є.',
    'reminders.editOne': 'Змінити: {name}',
    'reminders.deleteOne': 'Видалити: {name}',
    'reminders.deleteTitle': 'Видалити нагадування',
    'reminders.deleteBody': 'Нагадування «{name}» більше не надсилатиметься.',
    'reminders.preview': 'Що отримує клієнт',
    'reminders.previewHint': 'Мовою рахунку. Після часткової оплати йдеться про залишок.',
    'reminders.previewBefore': 'До терміну або в його день',
    'reminders.previewAfter': 'Після терміну',
    'reminders.language': 'Мова',
    'reminders.subject': 'Тема:',
  },
});

interface Rule { id: string; offsetDays: number; active: boolean }
interface Letter { subject: string; heading: string; body: string; button: string; note: string }
type Preview = Record<'en' | 'uk', { before: Letter; after: Letter }>;
type Side = 'before' | 'on' | 'after';

const KEY = ['reminder-rules'];

function useSentence(): (offset: number) => string {
  const t = useT();
  const locale = useLocale();
  return (offset) => {
    if (offset === 0) return t('reminders.onDay');
    const n = Math.abs(offset);
    return t(`reminders.${offset < 0 ? 'before' : 'after'}.${new Intl.PluralRules(locale).select(n)}`).replace('{n}', String(n));
  };
}

export function ReminderRulesBlock() {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const sentence = useSentence();
  const q = useQuery({ queryKey: KEY, queryFn: () => api.get<{ data: Rule[]; mailConfigured: boolean }>('/reminder-rules') });
  const rules = q.data?.data ?? [];
  /** The rule being changed, 'new' for one being added. */
  const [editing, setEditing] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<Rule | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: KEY });
  const failed = (e: unknown) => { void refresh(); toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')); };
  const save = useMutation({
    mutationFn: ({ id, offsetDays }: { id?: string; offsetDays: number }) => (id ? api.patch(`/reminder-rules/${id}`, { offsetDays }) : api.post('/reminder-rules', { offsetDays })),
    // Only the form that was saved closes: another may have been opened since.
    onSuccess: async (_, { id }) => { await refresh(); setEditing((open) => (open === (id ?? 'new') ? null : open)); toast(t('common.saved')); },
    onError: failed,
  });
  /** On its own, so that a switch leaves an open form alone. */
  const toggle = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) => api.patch(`/reminder-rules/${id}`, { active }),
    onSuccess: async () => { await refresh(); toast(t('common.saved')); },
    onError: failed,
  });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/reminder-rules/${id}`),
    onSuccess: () => { setToDelete(null); void refresh(); },
    onError: failed,
  });

  const form = (rule?: Rule) => (
    <RuleForm
      rule={rule} taken={rules.filter((r) => r.id !== rule?.id).map((r) => r.offsetDays)} pending={save.isPending}
      onCancel={() => setEditing(null)} onSave={(offsetDays) => save.mutate({ id: rule?.id, offsetDays })}
    />
  );
  const add = <Button size="sm" variant="outline" onClick={() => setEditing('new')}><Plus size={14} /> {t('reminders.add')}</Button>;

  return (
    <section>
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('reminders.title')}</h3>
      <p className="mb-3 text-xs text-muted-foreground">{t('reminders.hint')}</p>
      {q.isError && <QueryFeedback stale={q.data !== undefined} pending={q.isFetching} onRetry={() => void q.refetch()} />}
      {q.isLoading && <Skeleton className="h-28 w-full" />}
      {q.data && <>
        {!q.data.mailConfigured && (
          <p role="status" className="mb-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
            <span>{t('reminders.noMail')}{can('settings.manage') && <> <Link to="/settings/email" className="text-primary hover:underline">{t('reminders.mailSettings')}</Link></>}</span>
          </p>
        )}
        <RowList>
          {rules.length === 0 && editing !== 'new' && <EmptyState icon={<BellOff size={18} />} title={t('reminders.none')} hint={t('reminders.noneHint')} action={add} />}
          {rules.map((r) => (
            <div key={r.id} className="border-b border-border px-3 py-2 text-[13px] last:border-0">
              {editing === r.id ? form(r) : (
                <div className="flex min-h-8 items-center gap-2">
                  <Switch checked={r.active} label={sentence(r.offsetDays)} disabled={toggle.isPending} onChange={(active) => toggle.mutate({ id: r.id, active })} />
                  <span className={r.active ? 'min-w-0 flex-1' : 'min-w-0 flex-1 text-muted-foreground'}>{sentence(r.offsetDays)}</span>
                  <IconButton size="sm" aria-label={t('reminders.editOne').replace('{name}', sentence(r.offsetDays))} onClick={() => setEditing(r.id)}><Pencil size={14} /></IconButton>
                  <IconButton size="sm" aria-label={t('reminders.deleteOne').replace('{name}', sentence(r.offsetDays))} onClick={() => setToDelete(r)}><Trash2 size={14} /></IconButton>
                </div>
              )}
            </div>
          ))}
          {editing === 'new' && <div className="px-3 py-2">{form()}</div>}
        </RowList>
        {rules.length > 0 && !rules.some((r) => r.active) && <p className="mt-2 text-xs text-warning">{t('reminders.allOff')}</p>}
        {rules.length > 0 && editing !== 'new' && <div className="mt-3">{add}</div>}
        <LetterPreview />
      </>}
      <ConfirmDialog
        open={!!toDelete} onClose={() => setToDelete(null)} onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('reminders.deleteTitle')} body={toDelete && t('reminders.deleteBody').replace('{name}', sentence(toDelete.offsetDays))}
        confirmLabel={t('common.delete')} danger pending={del.isPending}
      />
    </section>
  );
}

function RuleForm({ rule, taken, pending, onSave, onCancel }: {
  rule?: Rule; taken: number[]; pending: boolean; onSave: (offsetDays: number) => void; onCancel: () => void;
}) {
  const t = useT();
  const uid = useId();
  const [days, setDays] = useState(String(Math.abs(rule?.offsetDays ?? 0) || 3));
  const [side, setSide] = useState<Side>(!rule ? 'after' : rule.offsetDays < 0 ? 'before' : rule.offsetDays > 0 ? 'after' : 'on');
  const n = Number(days);
  const offset = side === 'on' ? 0 : side === 'before' ? -n : n;
  const dayValid = side === 'on' || (Number.isInteger(n) && n >= 1 && n <= 365);
  const isTaken = dayValid && taken.includes(offset);
  return (
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (dayValid && !isTaken && !pending) onSave(offset); }}>
      <div className="flex flex-wrap items-center gap-2">
        {side !== 'on' && <Input autoFocus aria-label={t('reminders.days')} aria-describedby={`${uid}-note`} type="number" min={1} max={365} step={1} value={days} onChange={(e) => setDays(e.target.value)} className="w-20" />}
        <Select aria-label={t('reminders.when')} value={side} onChange={(e) => setSide(e.target.value as Side)} className="min-w-0 flex-[1_1_10rem] sm:max-w-60">
          <option value="before">{t('reminders.optBefore')}</option>
          <option value="on">{t('reminders.optOn')}</option>
          <option value="after">{t('reminders.optAfter')}</option>
        </Select>
        <div className="ml-auto flex gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!dayValid || isTaken || pending}>{pending && <Spinner />} {rule ? t('common.save') : t('common.add')}</Button>
        </div>
      </div>
      <p id={`${uid}-note`} aria-live="polite" className={isTaken ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{t(isTaken ? 'reminders.taken' : 'reminders.lateNote')}</p>
    </form>
  );
}

function LetterPreview() {
  const t = useT();
  const locale = useLocale();
  const [lang, setLang] = useState<'en' | 'uk'>(locale === 'uk' ? 'uk' : 'en');
  const [when, setWhen] = useState<'before' | 'after'>('before');
  const q = useQuery({ queryKey: ['reminder-rules', 'preview'], queryFn: () => api.get<Preview>('/reminder-rules/preview'), staleTime: 5 * 60_000 });
  const letter = q.data?.[lang][when];
  return (
    <div className="mt-5">
      <h4 className="text-[13px] font-medium">{t('reminders.preview')}</h4>
      <p className="mb-2 text-xs text-muted-foreground">{t('reminders.previewHint')}</p>
      <div className="mb-2 flex flex-wrap gap-2">
        <SegmentedControl fit options={[{ key: 'before', label: t('reminders.previewBefore') }, { key: 'after', label: t('reminders.previewAfter') }]} value={when} onChange={setWhen} />
        <Select aria-label={t('reminders.language')} value={lang} onChange={(e) => setLang(e.target.value === 'uk' ? 'uk' : 'en')}>
          <option value="en">English</option>
          <option value="uk">Українська</option>
        </Select>
      </div>
      {q.isError && !letter ? <QueryFeedback pending={q.isFetching} onRetry={() => void q.refetch()} /> : !letter ? <Skeleton className="h-40 w-full max-w-lg" /> : (
        <div lang={lang} className="max-w-lg space-y-2.5 rounded-lg border border-border bg-card p-4 text-[13px]">
          <p className="border-b border-border pb-2 text-xs text-muted-foreground"><span lang={locale}>{t('reminders.subject')}</span> <span className="text-foreground">{letter.subject}</span></p>
          <p className="text-base font-semibold">{letter.heading}</p>
          <p>{letter.body}</p>
          {/* A picture of the button: it opens the invoice in the letter, nothing here. */}
          <span className="inline-block rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">{letter.button}</span>
          <p className="text-xs text-muted-foreground">{letter.note}</p>
        </div>
      )}
    </div>
  );
}
