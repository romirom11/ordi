/**
 * Preparing a change order: from a client's request, whose words and task it
 * starts from, or by hand. What it makes is a draft; "Create and send" opens
 * it with the letter ready, and sending is confirmed there.
 */
import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { quotePath, type ChangeOrderDraft } from '@ordi/shared';
import { api, ApiError, qs } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { currencyOptions } from '../../../lib/currency';
import { parseDay } from '../../../lib/dates';
import { refreshFinance } from '../../../lib/financeCache';
import { useT } from '../../../lib/i18n';
import { useNavigate } from '../../../lib/router';
import { Dialog, DialogBody, DialogFooter, toast } from '../../overlays';
import { QueryFeedback } from '../../QueryFeedback';
import { Button, Input, Select, Skeleton, Textarea, fmtDate, fmtMoney } from '../../ui';
import { useTaxRates } from '../DocumentForm';
import { fmtBillableHours } from '../hours';
import { ChangeFields, Labelled, changeFieldsOf, hoursOf, taskDraft, type ChangeFieldsDraft } from './ChangeFields';
import { useChangeText } from './ChangeText';
import { fill } from './words';

const iso = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export function daysLater(day: string, days: number): string {
  const d = parseDay(day)!;
  d.setDate(d.getDate() + days);
  return iso(d);
}

export function ChangeDialog({ projectId, requestId, onClose }: { projectId: string; requestId: string | null; onClose: () => void }) {
  const t = useT();
  // What it starts from is read once: a refetch must not put back what the person has changed.
  const draft = useQuery({
    queryKey: ['change-orders', projectId, 'draft', requestId], queryFn: () => api.get<ChangeOrderDraft>(`/quotes/change-draft${qs({ projectId, requestId })}`),
    staleTime: 0, gcTime: 0, retry: false,
  });
  return (
    <Dialog open onClose={onClose} title={t('change.new')} width={600}>
      {draft.data ? <Form key={requestId} start={draft.data} onClose={onClose} />
        : draft.isError ? (
          <DialogBody>
            {draft.error instanceof ApiError && draft.error.status < 500
              ? <p role="alert" className="text-[13px]">{draft.error.message}</p>
              : <QueryFeedback pending={draft.isFetching} onRetry={() => void draft.refetch()} />}
          </DialogBody>
        ) : <DialogBody><Skeleton className="h-28" /><Skeleton className="h-9" /><Skeleton className="h-9" /></DialogBody>}
    </Dialog>
  );
}

function Form({ start: loaded, onClose }: { start: ChangeOrderDraft; onClose: () => void }) {
  const t = useT();
  const uid = useId();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const maySend = useCan()('finance.send');
  const [start] = useState(loaded);
  const [what, setWhat] = useState(start.description);
  const [fields, setFields] = useState<ChangeFieldsDraft>(() => ({ hours: null, days: '', showHours: false, tasks: (start.tasks.length ? start.tasks : [{ title: '', hours: null }]).map((x) => taskDraft(x.title, x.hours)) }));
  const [currency, setCurrency] = useState(start.currency);
  const [typedPrice, setPrice] = useState<string | null>(null);
  const [taxRateId, setTaxRateId] = useState(start.taxRateId ?? '');
  /** Of the request as this person knows it. */
  const [requestVersion, setRequestVersion] = useState(start.request?.version);
  const [error, setError] = useState<string | null>(null);
  /** What AI's version replaced, while that version is still as it came. */
  const [replaced, setReplaced] = useState<{ what: string; fields: ChangeFieldsDraft; by: string } | null>(null);

  const rates = useTaxRates().data?.data ?? [];
  const hours = hoursOf(fields);
  const rate = currency === start.currency ? start.rate : currency === start.otherRate?.currency ? start.otherRate.rate : null;
  const counted = rate !== null && hours ? Math.round(hours * rate * 100) / 100 : null;
  const price = typedPrice ?? (counted === null ? '' : String(counted));
  const percent = Number(rates.find((r) => r.id === taxRateId)?.ratePercent ?? 0);
  const days = Number(fields.days);

  const ai = useChangeText({ projectId: start.project.id, requestId: start.request?.id ?? null, text: what === start.description && start.request ? '' : what, language: start.language }, (text) => {
    setReplaced({ what, fields, by: text.description });
    setWhat(text.description);
    // The hours stay as they were: AI names the work, never how long it takes.
    if (text.tasks.length) setFields({ ...fields, hours: hours === null ? fields.hours : String(hours), tasks: text.tasks.map((title) => taskDraft(title)) });
  });

  const create = useMutation({
    mutationFn: (_send: boolean) => {
      const { hours: h, ...rest } = changeFieldsOf(fields);
      return api.post<{ id: string }>('/quotes', {
        kind: 'change_order', companyId: start.company.id, projectId: start.project.id, requestId: start.request?.id ?? null, requestVersion,
        issueDate: iso(new Date()), currency, language: start.language, hours: h, ...rest,
        items: [{ description: what.trim(), quantity: 1, unitPrice: Number(price), taxRateId: taxRateId || null }],
      });
    },
    onSuccess: ({ id }, send) => {
      refreshFinance(qc);
      void qc.invalidateQueries({ queryKey: ['suggestions'] });
      toast(t('change.created'));
      navigate(`${quotePath(id)}${send ? '?send=1' : ''}`);
    },
    onError: (e) => {
      if (!(e instanceof ApiError)) return setError(t('common.saveFailed'));
      if (e.code === 'version_conflict') {
        // Told what a colleague decided meanwhile, they may still go on; what they typed stays.
        const now = e.details as { version: number; status: 'open' | 'accepted' | 'declined' };
        setRequestVersion(now.version);
        return setError(t(`change.requestNow.${now.status}`));
      }
      setError((e.details as { code?: string } | undefined)?.code === 'in_change_order' ? t('change.requestTaken') : e.message);
    },
  });
  const submit = (send: boolean) => {
    if (create.isPending) return;
    if (!what.trim()) { setError(t('change.needWhat')); return; }
    if (price.trim() === '' || !(Number(price) >= 0)) { setError(t('change.needPrice')); return; }
    setError(null);
    create.mutate(send);
  };

  const priceHint = percent > 0 && Number(price) > 0 ? fill(t('change.withTax'), { total: fmtMoney(Number(price) * (1 + percent / 100), currency) })
    : counted !== null && typedPrice === null ? fill(t('change.rate'), { hours: fmtBillableHours(hours!), rate: fmtMoney(rate!, currency) })
      : rate === null ? (start.otherRate ? fill(t('change.otherRate'), { rate: fmtMoney(start.otherRate.rate, start.otherRate.currency) }) : t('change.noRate')) : null;
  const target = start.project.targetDate;
  // Their words beside the field, never in it: the client would be sent their own question.
  const asked = start.request && (start.request.text.trim() || start.request.title.trim());

  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); submit(false); }}>
      <DialogBody space="loose" scroll>
        <section>
          <div className="mb-1 flex min-h-6 flex-wrap items-center gap-x-2">
            <label htmlFor={`${uid}-what`} className="text-xs font-medium text-muted-foreground">{t('change.what')}</label>
            <span className="ml-auto">
              {replaced && what === replaced.by
                ? <Button type="button" size="xs" variant="ghost" onClick={() => { setWhat(replaced.what); setFields(replaced.fields); setReplaced(null); }}>{t('change.ai.back')}</Button>
                : ai.button}
            </span>
          </div>
          {ai.panel}
          {asked && (
            <div className="mb-2 max-h-28 overflow-y-auto border-l-2 border-border-strong pl-2.5 text-[13px]">
              <p className="text-[11px] text-faint">{fill(t('change.asked'), { name: start.request!.requester || t('public.client') })}</p>
              <p className="whitespace-pre-line break-words text-muted-foreground">{asked}</p>
            </div>
          )}
          <Textarea id={`${uid}-what`} autoFocus rows={5} className="w-full" maxLength={20_000} value={what} placeholder={t('change.whatPh')} onChange={(e) => setWhat(e.target.value)} />
          <p className="mt-1 text-xs text-muted-foreground">{t('change.whatHint')}</p>
        </section>
        <ChangeFields
          draft={fields} onChange={setFields} ownTask={start.request?.task?.ref}
          daysHint={days > 0 ? (target ? fill(t('change.newEnd'), { date: fmtDate(daysLater(target, days)) }) : t('change.noEnd')) : null}
          price={(
            <Labelled label={t('change.price')} htmlFor={`${uid}-price`} hint={priceHint}>
              <div className="flex gap-1.5">
                <Input id={`${uid}-price`} type="number" inputMode="decimal" min={0} step="0.01" className="min-w-0 flex-1 tabular-nums" value={price} onChange={(e) => setPrice(e.target.value === '' ? null : e.target.value)} />
                <Select aria-label={t('common.currency')} className="w-[4.75rem] shrink-0" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {currencyOptions(currency).map((c) => <option key={c} value={c}>{c}</option>)}
                </Select>
                {rates.length > 0 && (
                  <Select aria-label={t('finance.taxRate')} className="w-[7.5rem] shrink-0" value={taxRateId} onChange={(e) => setTaxRateId(e.target.value)}>
                    <option value="">{t('finance.noTax')}</option>
                    {rates.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </Select>
                )}
              </div>
            </Labelled>
          )}
        />
      </DialogBody>
      {error && <p role="alert" className="px-4 pb-3 text-xs text-destructive">{error}</p>}
      <DialogFooter divided>
        <Button type="button" size="sm" variant="ghost" className="hidden sm:inline-flex" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" variant={maySend ? 'outline' : 'primary'} disabled={create.isPending}>{t('change.create')}</Button>
        {maySend && <Button type="button" size="sm" disabled={create.isPending} onClick={() => submit(true)}>{t('change.createSend')}</Button>}
      </DialogFooter>
    </form>
  );
}
