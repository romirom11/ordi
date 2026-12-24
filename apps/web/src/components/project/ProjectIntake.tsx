/**
 * Intake triage: the queue behind the public request form. Every pending item
 * is either accepted (becomes a task, requester notified) or declined (with a
 * reason, optionally mailed back). The public form existed and collected
 * requests – this is the screen where the team finally sees them.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Code2, Copy, Inbox, Mail, Paperclip, RefreshCw, SlidersHorizontal, X } from 'lucide-react';
import { changeOrderDraftPath, intakeAnswerText, type IntakeAnswer, type IntakeFormConfig } from '@ordi/shared';
import { api, appOrigin, ApiError } from '../../lib/api';
import { useNavigate, useOpen } from '../../lib/router';
import { resolveFileSrc } from '../../lib/uploads';
import { openExternal } from '../../lib/desktop';
import { Button, Card, EmptyState, Input, Select, Skeleton, Spinner, Switch, fmtDate } from '../ui';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { IntakeEmbedDialog, IntakeFormEditor } from './IntakeFormEditor';
import { useT, extendDict } from '../../lib/i18n';
import { useHasTeammates } from '../../lib/solo';
import { splitAssignees } from '../task/Delegation';

/** Fetch the signed URL for a request's file and open it in a new tab. */
async function openIntakeAttachment(attachmentId: string): Promise<void> {
  try {
    const { url } = await api.get<{ url: string }>(`/attachments/${attachmentId}/url`);
    openExternal(resolveFileSrc(url));
  } catch (e) {
    toast.error(e instanceof ApiError ? e.message : String(e));
  }
}
import { RequestChip } from '../scope/RequestChip';
import { useClientRequests, type ClientRequest } from '../scope/data';
import { useCanOffer } from '../finance/change/data';
import '../finance/change/i18n';

extendDict({
  en: {
    'intake.title': 'Intake',
    'intake.hint': 'Requests from the public form, waiting for a decision.',
    'intake.empty': 'No pending requests',
    'intake.emptyHint': 'Requests submitted through the public form land here for triage.',
    'intake.emptyFormOff': 'The public form is off – enable it in Settings to start receiving requests.',
    'intake.accept': 'Accept',
    'intake.decline': 'Decline',
    'intake.acceptTitle': 'Accept as a task',
    'intake.isOutside': 'This is outside what was agreed with the client.',
    'intake.looksOutside': 'This looks outside what was agreed with the client.',
    'intake.declineTitle': 'Decline request',
    'intake.status': 'Status',
    'intake.assignee': 'Assignee',
    'intake.noAssignee': 'Nobody yet',
    'intake.reason': 'Reason',
    'intake.reasonPh': 'Out of scope, duplicate, needs more detail…',
    'intake.notify': 'Email the requester about this decision',
    'intake.accepted': 'Task created',
    'intake.declined': 'Request declined',
    'intake.openTask': 'Open task',
    'intake.requestedBy': 'from',
    'intake.settingsTitle': 'Intake form',
    'intake.settingsHint': 'A public page where clients submit requests without an account.',
    'intake.formEnabled': 'Public form enabled',
    'intake.formLink': 'Form link',
    'intake.copyLink': 'Copy link',
    'intake.linkCopied': 'Link copied',
    'intake.mailTitle': 'Email intake (IMAP mailbox)',
    'intake.mailHint': 'Every unseen email in the folder becomes a request and is marked as read – use a dedicated mailbox that no human reads. Checked every 10 minutes.',
    'intake.mailHost': 'IMAP host',
    'intake.mailPort': 'Port',
    'intake.mailSecure': 'Use TLS',
    'intake.mailUser': 'User',
    'intake.mailPass': 'Password',
    'intake.mailPassKeep': 'Leave blank to keep the current password.',
    'intake.mailFolder': 'Folder',
    'intake.mailDisconnect': 'Disconnect',
    'intake.mailConnect': 'Connect mailbox',
    'intake.mailDisconnected': 'Mailbox disconnected',
    'intake.customize': 'Customize',
    'intake.customizeHint': 'Fields, texts, accent colour, files and the receipt email.',
    'intake.embed': 'Embed',
    'intake.rotate': 'New link',
    'intake.rotateTitle': 'Replace the form link?',
    'intake.rotateBody': 'The current link and every site that embeds the form stop working at once. Share the new link afterwards.',
    'intake.rotated': 'The form has a new link',
    'intake.formCustomized': '{n} fields',
  },
  uk: {
    'intake.title': 'Запити',
    'intake.hint': 'Запити з публічної форми, що чекають на рішення.',
    'intake.empty': 'Немає запитів на розгляді',
    'intake.emptyHint': 'Запити з публічної форми потрапляють сюди на тріаж.',
    'intake.emptyFormOff': 'Публічна форма вимкнена – увімкніть її в Налаштуваннях, щоб отримувати запити.',
    'intake.accept': 'Прийняти',
    'intake.decline': 'Відхилити',
    'intake.acceptTitle': 'Прийняти як задачу',
    'intake.isOutside': 'Це поза домовленостями з клієнтом.',
    'intake.looksOutside': 'Схоже, це поза домовленостями з клієнтом.',
    'intake.declineTitle': 'Відхилити запит',
    'intake.status': 'Статус',
    'intake.assignee': 'Виконавець',
    'intake.noAssignee': 'Поки ніхто',
    'intake.reason': 'Причина',
    'intake.reasonPh': 'Поза скоупом, дублікат, бракує деталей…',
    'intake.notify': 'Повідомити автора запиту на email',
    'intake.accepted': 'Задачу створено',
    'intake.declined': 'Запит відхилено',
    'intake.openTask': 'Відкрити задачу',
    'intake.requestedBy': 'Від:',
    'intake.settingsTitle': 'Форма запитів',
    'intake.settingsHint': 'Публічна сторінка, де клієнти надсилають запити без акаунта.',
    'intake.formEnabled': 'Публічну форму ввімкнено',
    'intake.formLink': 'Посилання на форму',
    'intake.copyLink': 'Скопіювати посилання',
    'intake.linkCopied': 'Посилання скопійовано',
    'intake.mailTitle': 'Запити з пошти (IMAP-скринька)',
    'intake.mailHint': 'Кожен непрочитаний лист у теці стає запитом і позначається прочитаним – використовуйте окрему скриньку, яку ніхто не читає. Перевірка кожні 10 хвилин.',
    'intake.mailHost': 'IMAP-хост',
    'intake.mailPort': 'Порт',
    'intake.mailSecure': 'TLS-з’єднання',
    'intake.mailUser': 'Користувач',
    'intake.mailPass': 'Пароль',
    'intake.mailPassKeep': 'Залиште порожнім, щоб зберегти поточний пароль.',
    'intake.mailFolder': 'Тека',
    'intake.mailDisconnect': 'Відключити',
    'intake.mailConnect': 'Підключити скриньку',
    'intake.mailDisconnected': 'Скриньку відключено',
    'intake.customize': 'Налаштувати',
    'intake.customizeHint': 'Поля, тексти, колір акценту, файли та лист-підтвердження.',
    'intake.embed': 'Вбудувати',
    'intake.rotate': 'Нове посилання',
    'intake.rotateTitle': 'Замінити посилання на форму?',
    'intake.rotateBody': 'Поточне посилання і форма на всіх сайтах, куди її вбудовано, одразу перестануть працювати. Потім поділіться новим посиланням.',
    'intake.rotated': 'У форми нове посилання',
    'intake.formCustomized': 'Полів: {n}',
  },
});

export interface IntakeItem {
  id: string;
  title: string;
  description?: string | null;
  requesterName?: string | null;
  requesterEmail?: string | null;
  createdAt?: string;
  /** Files that arrived with the request (form uploads or email attachments). */
  attachments?: Array<{ attachmentId: string; filename: string; size: number; mime: string }>;
  /** Answers to the form's custom fields. */
  answers?: IntakeAnswer[];
}

interface StatusLite { id: string; name: string; isDefault?: boolean }
interface UserLite { id: string; name: string; avatar?: string | null; actorType?: string }

/** Pending intake items; also feeds the tab badge on the project header. */
export function useIntakeItems(projectId: string, enabled: boolean) {
  return useQuery<IntakeItem[]>({
    queryKey: ['project-intake', projectId],
    queryFn: () => api.get<{ data: IntakeItem[] }>(`/projects/${projectId}/intake`).then((r) => r.data),
    enabled,
  });
}

/** Outside what was agreed, and nobody has said that it will be done all the same. */
const isOutside = (r: ClientRequest): boolean => r.verdict === 'outside' && !r.comparing && (r.status === 'open' || r.status === 'change_order');

export function ProjectIntakeTab({ projectId, statuses, users }: {
  projectId: string;
  statuses: StatusLite[];
  users: UserLite[];
}) {
  const t = useT();
  const open = useOpen();
  const qc = useQueryClient();
  const itemsQ = useIntakeItems(projectId, true);
  const requests = useClientRequests(projectId, { inQueue: true }).data ?? [];
  const requestOf = (item: IntakeItem) => requests.find((r) => r.source === 'intake' && r.sourceId === item.id);
  const canOffer = useCanOffer();
  const navigate = useNavigate();
  const [accepting, setAccepting] = useState<IntakeItem | null>(null);
  const [declining, setDeclining] = useState<IntakeItem | null>(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['project-intake', projectId] });
    qc.invalidateQueries({ queryKey: ['tasks', projectId] });
    qc.invalidateQueries({ queryKey: ['project-task-counts'] });
  };

  if (itemsQ.isLoading) {
    return <div className="space-y-3 p-6">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-20" />)}</div>;
  }
  const items = itemsQ.data ?? [];

  return (
    <div className="mx-auto max-w-3xl space-y-3 px-6 py-6">
      {items.length === 0 ? (
        <EmptyState icon={<Inbox size={20} />} title={t('intake.empty')} hint={t('intake.emptyHint')} />
      ) : items.map((item) => {
        const request = requestOf(item);
        const outside = !!request && isOutside(request);
        return (
        <Card key={item.id} className="p-4">
          <div className={outside ? 'space-y-3' : 'space-y-3 sm:flex sm:items-start sm:justify-between sm:gap-3 sm:space-y-0'}>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium">{item.title}</p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                {item.requesterName && <span>{t('intake.requestedBy')} {item.requesterName}</span>}
                {item.requesterEmail && (
                  <span className="inline-flex items-center gap-1 text-faint"><Mail size={11} /> {item.requesterEmail}</span>
                )}
                {item.createdAt && <span className="text-faint">· {fmtDate(item.createdAt)}</span>}
              </p>
              {request && <div className="mt-2"><RequestChip request={request} /></div>}
              {item.description && (
                <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-muted-foreground">{item.description}</p>
              )}
              {(item.answers ?? []).length > 0 && (
                <dl className="mt-2 grid grid-cols-[minmax(0,13rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
                  {item.answers!.map((answer) => (
                    <div key={answer.key} className="contents">
                      <dt className="text-faint">{answer.label}</dt>
                      <dd className="break-words text-muted-foreground">
                        {(answer.type === 'url' || answer.type === 'hidden') && typeof answer.value === 'string' && /^https?:\/\//i.test(answer.value)
                          ? <a href={answer.value} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-foreground">{answer.value}</a>
                          : intakeAnswerText(answer)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {(item.attachments ?? []).length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {item.attachments!.map((a) => (
                    <button
                      key={a.attachmentId}
                      type="button"
                      onClick={() => openIntakeAttachment(a.attachmentId)}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <Paperclip size={11} className="shrink-0 text-faint" />
                      <span className="truncate">{a.filename}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {outside && canOffer && request!.status === 'open' && <Button size="xs" onClick={() => navigate(changeOrderDraftPath(projectId, request!.id))}>{t('change.prepare')}</Button>}
              <Button size="xs" variant={outside ? 'outline' : 'primary'} onClick={() => setAccepting(item)}>
                <Check size={12} /> {t('intake.accept')}
              </Button>
              <Button size="xs" variant="outline" onClick={() => setDeclining(item)}>
                <X size={12} /> {t('intake.decline')}
              </Button>
            </div>
          </div>
        </Card>
        );
      })}

      {accepting && (
        <AcceptDialog
          item={accepting}
          request={requestOf(accepting)}
          statuses={statuses}
          users={users}
          onClose={() => setAccepting(null)}
          onAccepted={(taskId) => {
            setAccepting(null);
            refresh();
            toast.action(
              t('intake.accepted'),
              { label: t('intake.openTask'), onSelect: () => open(`/projects/${projectId}/tasks/${taskId}`) },
              'success',
            );
          }}
        />
      )}
      {declining && (
        <DeclineDialog
          item={declining}
          onClose={() => setDeclining(null)}
          onDeclined={() => { setDeclining(null); refresh(); toast(t('intake.declined')); }}
        />
      )}
    </div>
  );
}

function AcceptDialog({ item, request, statuses, users, onClose, onAccepted }: {
  item: IntakeItem;
  request?: ClientRequest;
  statuses: StatusLite[];
  users: UserLite[];
  onClose: () => void;
  onAccepted: (taskId: string) => void;
}) {
  const t = useT();
  const defaultStatus = statuses.find((s) => s.isDefault) ?? statuses[0];
  const [statusId, setStatusId] = useState(defaultStatus?.id ?? '');
  const teammates = useHasTeammates();
  const [assigneeId, setAssigneeId] = useState('');
  const { people, agents } = splitAssignees(users);
  const [error, setError] = useState<string | null>(null);

  const accept = useMutation({
    mutationFn: () => api.post<{ taskId: string }>(`/intake/${item.id}/accept`, {
      statusId: statusId || undefined,
      assigneeIds: assigneeId ? [assigneeId] : [],
    }),
    onSuccess: (result) => onAccepted(result.taskId),
    onError: (cause) => setError(cause instanceof ApiError ? cause.message : t('common.error')),
  });

  return (
    <Dialog open onClose={onClose} title={t('intake.acceptTitle')} width={420}>
      <DialogBody
        onSubmit={(event: FormEvent) => { event.preventDefault(); accept.mutate(); }}
      >
        <div>
          <p className="text-[13px] font-medium">{item.title}</p>
          {request && isOutside(request) && <p className="mt-0.5 text-[13px] text-warning">{t(request.verdictBy === 'ai' ? 'intake.looksOutside' : 'intake.isOutside')}</p>}
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.status')}</label>
          <Select className="w-full" value={statusId} onChange={(event) => setStatusId(event.target.value)}>
            {statuses.map((status) => <option key={status.id} value={status.id}>{status.name}</option>)}
          </Select>
        </div>
        {teammates && (<div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.assignee')}</label>
          <Select className="w-full" value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)}>
            <option value="">{t('intake.noAssignee')}</option>
            {people.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
            {agents.length > 0 && (
              <optgroup label={t('delegate.agent')}>
                {agents.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
              </optgroup>
            )}
          </Select>
          {agents.some((a) => a.id === assigneeId) && <p className="text-xs text-muted-foreground">{t('delegate.youStay')}</p>}
        </div>)}
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={accept.isPending}>
            {accept.isPending ? <Spinner /> : t('intake.accept')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

function DeclineDialog({ item, onClose, onDeclined }: {
  item: IntakeItem;
  onClose: () => void;
  onDeclined: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState('');
  const [notify, setNotify] = useState(!!item.requesterEmail);
  const [error, setError] = useState<string | null>(null);

  const decline = useMutation({
    mutationFn: () => api.post(`/intake/${item.id}/decline`, { reason: reason.trim(), notify }),
    onSuccess: onDeclined,
    onError: (cause) => setError(cause instanceof ApiError ? cause.message : t('common.error')),
  });

  return (
    <Dialog open onClose={onClose} title={t('intake.declineTitle')} width={420}>
      <DialogBody
        onSubmit={(event: FormEvent) => { event.preventDefault(); decline.mutate(); }}
      >
        <p className="text-[13px] font-medium">{item.title}</p>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.reason')}</label>
          <Input autoFocus value={reason} onChange={(event) => setReason(event.target.value)} placeholder={t('intake.reasonPh')} />
        </div>
        {item.requesterEmail && (
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} />
            {t('intake.notify')}
          </label>
        )}
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="destructive" disabled={decline.isPending}>
            {decline.isPending ? <Spinner /> : t('intake.decline')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/* ─────────────── Settings: enable the form, share the link ─────────────── */

interface IntakeSettings {
  formToken: string;
  formEnabled: boolean;
  formConfig: IntakeFormConfig;
  storageConfigured: boolean;
  mailbox?: {
    host?: string;
    port?: number | null;
    secure?: boolean;
    user?: string;
    folder?: string;
    hasPassword?: boolean;
  } | null;
}

export function IntakeSettingsSection({ projectId, projectName }: { projectId: string; projectName: string }) {
  const t = useT();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [embedding, setEmbedding] = useState(false);
  const [rotating, setRotating] = useState(false);
  const settingsQ = useQuery<IntakeSettings>({
    queryKey: ['intake-settings', projectId],
    queryFn: () => api.get<IntakeSettings>(`/projects/${projectId}/intake-settings`),
  });

  const patch = useMutation({
    mutationFn: (formEnabled: boolean) => api.patch(`/projects/${projectId}/intake-settings`, { formEnabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['intake-settings', projectId] }),
    onError: (cause) => toast.error(cause instanceof ApiError ? cause.message : t('common.saveFailed')),
  });

  const rotate = useMutation({
    mutationFn: () => api.post(`/projects/${projectId}/intake-settings/rotate-token`),
    onSuccess: () => {
      setRotating(false);
      qc.invalidateQueries({ queryKey: ['intake-settings', projectId] });
      toast(t('intake.rotated'));
    },
    onError: (cause) => toast.error(cause instanceof ApiError ? cause.message : t('common.saveFailed')),
  });

  const settings = settingsQ.data;
  // appOrigin, not window.location: in the desktop app the window is not the instance.
  const link = settings ? `${appOrigin()}/intake/${settings.formToken}` : '';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast(t('intake.linkCopied'));
    } catch {
      toast.error(t('common.error'));
    }
  };

  return (
    <section>
      <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('intake.settingsTitle')}</h2>
      <div className="rounded-lg border border-border bg-card px-4">
        {settingsQ.isLoading || !settings ? (
          <div className="py-3"><Skeleton className="h-8" /></div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="text-[13px] font-medium">{t('intake.formEnabled')}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('intake.settingsHint')}</p>
              </div>
              <Switch checked={settings.formEnabled} onChange={(next) => patch.mutate(next)} disabled={patch.isPending} />
            </div>
            {settings.formEnabled && (
              <>
                <div className="flex items-center justify-between gap-4 border-t border-border py-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium">{t('intakeEditor.title')}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t('intake.customizeHint')} <span className="text-faint">· {t('intake.formCustomized').replace('{n}', String(settings.formConfig.fields.filter((f) => !f.hidden).length))}</span>
                    </p>
                  </div>
                  <Button size="xs" variant="outline" className="shrink-0" onClick={() => setEditing(true)}>
                    <SlidersHorizontal size={12} /> {t('intake.customize')}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium">{t('intake.formLink')}</p>
                    <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={link}>{link}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="xs" variant="outline" onClick={copy}>
                      <Copy size={12} /> {t('intake.copyLink')}
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => setEmbedding(true)}>
                      <Code2 size={12} /> {t('intake.embed')}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setRotating(true)}>
                      <RefreshCw size={12} /> {t('intake.rotate')}
                    </Button>
                  </div>
                </div>
              </>
            )}
            <MailboxSettings projectId={projectId} mailbox={settings.mailbox ?? null} />
          </>
        )}
      </div>
      {editing && settings && (
        <IntakeFormEditor
          projectId={projectId}
          projectName={projectName}
          config={settings.formConfig}
          storageConfigured={settings.storageConfigured}
          onClose={() => setEditing(false)}
        />
      )}
      {embedding && settings && (
        <IntakeEmbedDialog origin={appOrigin()} token={settings.formToken} config={settings.formConfig} onClose={() => setEmbedding(false)} />
      )}
      <ConfirmDialog
        open={rotating}
        onClose={() => setRotating(false)}
        onConfirm={() => rotate.mutate()}
        title={t('intake.rotateTitle')}
        body={t('intake.rotateBody')}
        confirmLabel={t('intake.rotate')}
        danger
        pending={rotate.isPending}
      />
    </section>
  );
}

/**
 * IMAP mailbox form: emails in a dedicated folder become intake requests.
 * Independent of the public form toggle – the poller reads a connected mailbox
 * either way – so it stays visible, but collapsed until a mailbox is set up.
 */
function MailboxSettings({ projectId, mailbox }: {
  projectId: string;
  mailbox: NonNullable<IntakeSettings['mailbox']> | null;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [host, setHost] = useState(mailbox?.host ?? '');
  const [port, setPort] = useState(mailbox?.port ? String(mailbox.port) : '');
  const [secure, setSecure] = useState(mailbox?.secure ?? true);
  const [user, setUser] = useState(mailbox?.user ?? '');
  const [pass, setPass] = useState('');
  const [folder, setFolder] = useState(mailbox?.folder ?? '');
  const [editing, setEditing] = useState(false);

  const refresh = () => qc.invalidateQueries({ queryKey: ['intake-settings', projectId] });
  const onError = (cause: unknown) => toast.error(cause instanceof ApiError ? cause.message : t('common.saveFailed'));

  const save = useMutation({
    mutationFn: () => api.patch(`/projects/${projectId}/intake-settings`, {
      mailbox: {
        host: host.trim(),
        port: port.trim() ? Number(port) : undefined,
        secure,
        user: user.trim(),
        pass: pass || undefined,
        folder: folder.trim() || undefined,
      },
    }),
    onSuccess: () => { setPass(''); refresh(); toast(t('common.saved')); },
    onError,
  });

  const disconnect = useMutation({
    mutationFn: () => api.patch(`/projects/${projectId}/intake-settings`, { mailbox: null }),
    onSuccess: () => {
      setHost(''); setPort(''); setSecure(true); setUser(''); setPass(''); setFolder('');
      setEditing(false);
      refresh();
      toast(t('intake.mailDisconnected'));
    },
    onError,
  });

  const busy = save.isPending || disconnect.isPending;

  if (!mailbox && !editing) {
    return (
      <div className="flex items-center justify-between gap-4 border-t border-border py-3">
        <div className="min-w-0">
          <p className="text-[13px] font-medium">{t('intake.mailTitle')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('intake.mailHint')}</p>
        </div>
        <Button size="xs" variant="outline" className="shrink-0" onClick={() => setEditing(true)}>
          <Mail size={12} /> {t('intake.mailConnect')}
        </Button>
      </div>
    );
  }

  return (
    <form
      className="space-y-3 border-t border-border py-3"
      onSubmit={(event: FormEvent) => { event.preventDefault(); save.mutate(); }}
    >
      <div>
        <p className="text-[13px] font-medium">{t('intake.mailTitle')}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('intake.mailHint')}</p>
      </div>
      <div className="grid grid-cols-[1fr_5.5rem] gap-2">
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.mailHost')}</label>
          <Input value={host} onChange={(event) => setHost(event.target.value)} placeholder="imap.example.com" />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.mailPort')}</label>
          <Input
            type="number"
            value={port}
            onChange={(event) => setPort(event.target.value)}
            placeholder={secure ? '993' : '143'}
          />
        </div>
      </div>
      <label className="flex items-center justify-between gap-4 text-[13px]">
        {t('intake.mailSecure')}
        <Switch checked={secure} onChange={setSecure} disabled={busy} label={t('intake.mailSecure')} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.mailUser')}</label>
          <Input value={user} onChange={(event) => setUser(event.target.value)} autoComplete="off" />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-muted-foreground">{t('intake.mailPass')}</label>
          <Input
            type="password"
            value={pass}
            onChange={(event) => setPass(event.target.value)}
            placeholder={mailbox?.hasPassword ? '••••••••' : undefined}
            autoComplete="new-password"
          />
          {mailbox?.hasPassword && <p className="text-xs text-faint">{t('intake.mailPassKeep')}</p>}
        </div>
      </div>
      <div className="space-y-1">
        <label className="text-xs font-medium text-muted-foreground">{t('intake.mailFolder')}</label>
        <Input value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="INBOX" />
      </div>
      <div className="flex items-center justify-end gap-2">
        {mailbox ? (
          <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => disconnect.mutate()}>
            {disconnect.isPending ? <Spinner /> : t('intake.mailDisconnect')}
          </Button>
        ) : (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
            {t('common.cancel')}
          </Button>
        )}
        <Button type="submit" size="sm" disabled={busy || !host.trim() || !user.trim()}>
          {save.isPending ? <Spinner /> : t('common.save')}
        </Button>
      </div>
    </form>
  );
}
