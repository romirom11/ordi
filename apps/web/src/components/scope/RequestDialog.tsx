/**
 * One request beside the scope: what the client wrote, what was agreed, and
 * the person's answer, with the line it rests on when there is one. This is
 * the whole comparison where nothing compares by itself.
 */
import { useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { changeOrderDraftPath, projectPath, quotePath } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { useCan } from '../../lib/auth';
import { Link, useNavigate } from '../../lib/router';
import { AssistantMark } from '../assistant/AssistantMark';
import { ChangePill } from '../finance/change/ChangeOrders';
import { useCanOffer, useChangeOrders } from '../finance/change/data';
import { Dialog, DialogFooter } from '../overlays';
import { Button, Spinner, cn, fmtRelative } from '../ui';
import { useRequestActions, type ClientRequest, type Decision, type ProjectScope } from './data';
import { QuotedLine, RequestMark, RequestReason } from './RequestChip';
import { revisionsText } from './revisions';
import './i18n';

/** Who asked, where and when. */
export function RequestOrigin({ request: r, link }: { request: ClientRequest; link?: boolean }) {
  const t = useT();
  const ref = r.task && (link
    ? <Link to={`${projectPath(r.projectId)}/tasks/${r.task.id}`} className="font-mono text-[11px] hover:text-foreground hover:underline">{r.task.ref}</Link>
    : <span className="font-mono text-[11px]">{r.task.ref}</span>);
  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
      {r.requester && <span className="font-medium text-foreground">{r.requester}</span>}
      <span>{t(`request.source.${r.source}`)}</span>
      {ref}
      <span className="text-faint">{fmtRelative(r.createdAt)}</span>
    </p>
  );
}

export function RequestDialog({ request, project, canWrite, onClose }: { request: ClientRequest; project: ProjectScope; canWrite: boolean; onClose: () => void }) {
  const t = useT();
  return (
    <Dialog open onClose={onClose} title={t('request.title')} width={760} initialFocus="close">
      <Body request={request} project={project} canWrite={canWrite} onClose={onClose} />
    </Dialog>
  );
}

function Body({ request: r, project, canWrite, onClose }: { request: ClientRequest; project: ProjectScope; canWrite: boolean; onClose: () => void }) {
  const t = useT();
  const { scope, canCompare } = project;
  const { decide, compare } = useRequestActions(r);
  const quoted = r.line?.id && scope?.lines.some((l) => l.id === r.line!.id) ? r.line.id : null;
  // null: the line the verdict rests on, until the person picks or unpicks one.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const lineId = picked === undefined ? quoted : picked;
  const fixed = !canWrite || r.status === 'change_order';
  const outside = r.verdictBy === 'person' && r.verdict === 'outside';
  // AI's "looks outside" is enough to start one: preparing it is the person's answer.
  const offers = useCanOffer() && r.verdict === 'outside' && r.status === 'open' && !r.comparing;
  const navigate = useNavigate();
  // Its words when it was judged, once the scope says something else.
  const line = r.line && !quoted ? r.line : null;
  // A clear verdict on today's scope is not worth another turn.
  const comparable = (!r.verdict || r.verdict === 'unclear' || !!line) && !fixed && !!scope?.lines.length && !!canCompare && !r.comparing && r.verdictBy !== 'person' && r.status === 'open' && r.problem !== 'too_long';

  // The answer changes what stands above the buttons: held at its height, they stay under the pointer.
  const body = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<string>();
  const answer = (a: NonNullable<Decision['answer']>) => {
    setHeight(getComputedStyle(body.current!).height);
    decide.mutate(
      { answer: a, ...(a === 'inside' || a === 'outside' ? { lineId } : {}) },
      // Outside, there is one more thing to say: what will be done about it.
      { onSuccess: (now) => { if (now.verdict !== 'outside') onClose(); } },
    );
  };

  return (
    <>
      <div ref={body} style={{ height }} className="grid max-h-[46vh] gap-x-8 gap-y-6 overflow-y-auto px-4 pb-4 pt-1 text-[13px] sm:max-h-[60vh] sm:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <RequestOrigin request={r} link />
          <div className="max-h-[38vh] space-y-1.5 overflow-y-auto leading-relaxed">
            {r.title && <p className="break-words font-medium">{r.title}</p>}
            {r.text && <p className="whitespace-pre-wrap break-words">{r.text}</p>}
          </div>
          {(r.verdict || r.comparing || r.problem) && (
            <div className="space-y-2 border-t border-border pt-3">
              <RequestMark request={r} />
              <RequestReason request={r} />
              {line && <QuotedLine line={line} label={`${t('request.lineThen')} · ${t(`scope.${line.kind}`)}`} />}
              {r.verdictBy === 'person' && r.decidedBy && <p className="text-xs text-faint">{t('request.decidedBy').replace('{name}', r.decidedBy)}</p>}
            </div>
          )}
          {r.changeOrder && <AnsweredBy request={r} />}
          {comparable && (
            <Button type="button" size="sm" variant="outline" onClick={() => compare.mutate()} disabled={compare.isPending}>
              {compare.isPending ? <Spinner className="h-3.5 w-3.5" /> : <AssistantMark size={13} />} {t(r.verdict || r.problem ? 'request.compareAgain' : 'request.compare')}
            </Button>
          )}
        </div>

        <div className="min-w-0 space-y-3 border-t border-border pt-4 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0">
          {!scope ? <p className="text-muted-foreground">{t('request.noScope')}</p> : (
            <>
              {scope.lines.length > 0 && !fixed && <p className="text-xs text-faint">{t('request.pickLine')}</p>}
              {(['included', 'excluded'] as const).map((kind) => {
                const lines = scope.lines.filter((l) => l.kind === kind);
                return lines.length > 0 && (
                  <div key={kind} role="radiogroup" aria-label={t(`scope.${kind}`)}>
                    <p className="mb-1 text-xs text-muted-foreground">{t(`scope.${kind}`)}</p>
                    {lines.map((l) => (
                      <button
                        key={l.id} type="button" role="radio" aria-checked={lineId === l.id} disabled={fixed}
                        onClick={() => setPicked(lineId === l.id ? null : l.id)}
                        className={cn(
                          '-mx-2 flex w-[calc(100%+1rem)] gap-2 rounded-md px-2 py-1 text-left leading-snug transition-colors duration-150',
                          lineId === l.id ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : !fixed && 'hover:bg-muted',
                        )}
                      >
                        <span className={cn('mt-0.5 shrink-0', kind === 'included' ? 'text-success' : 'text-faint')} aria-hidden>{kind === 'included' ? <Check size={13} /> : <X size={13} />}</span>
                        <span className="min-w-0 break-words">{l.text}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
              {revisionsText(scope, t) && <p className="text-muted-foreground">{revisionsText(scope, t)}</p>}
            </>
          )}
        </div>
      </div>
      {!fixed && (
        <div className="space-y-2 border-t border-border px-4 py-3">
          <div className="flex flex-col-reverse items-start gap-2 sm:flex-row sm:items-center">
            <Button type="button" size="sm" variant="ghost" className="-ml-2.5 mr-auto text-muted-foreground" disabled={decide.isPending} onClick={() => answer('not_a_request')}>{t('request.answer.not_a_request')}</Button>
            <div className="flex w-full gap-2 sm:w-auto">{(['inside', 'revision', 'outside'] as const).map((a) => {
              const on = r.verdictBy === 'person' && (r.isRevision ? 'revision' : r.verdict) === a;
              return <Button key={a} type="button" size="sm" variant="outline" aria-pressed={on} className={cn('flex-1 whitespace-nowrap', on && 'border-primary/60 bg-primary/10 hover:border-primary/60 hover:bg-primary/15')} disabled={decide.isPending} onClick={() => answer(a)}>{t(`request.say.${a}`)}</Button>;
            })}</div>
          </div>
          {(outside || offers) && (
            <div className="flex flex-wrap items-center justify-end gap-2 text-[13px]">
              <span className="mr-auto w-full text-muted-foreground sm:w-auto">{r.status === 'open' ? t('request.next') : t(r.status === 'accepted' ? 'request.willDo' : 'request.declined')}</span>
              {!outside ? null : r.status === 'open'
                ? (['declined', 'accepted'] as const).map((status) => (
                  <Button key={status} type="button" size="sm" variant={offers ? 'ghost' : 'outline'} disabled={decide.isPending} onClick={() => decide.mutate({ status }, { onSuccess: onClose })}>{t(status === 'accepted' ? 'request.doAnyway' : 'request.decline')}</Button>
                ))
                : <Button type="button" size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ status: 'open' })}>{t('request.reopen')}</Button>}
              {offers && <Button type="button" size="sm" onClick={() => navigate(changeOrderDraftPath(r.projectId, r.id))}>{t('change.prepare')}</Button>}
            </div>
          )}
        </div>
      )}
      {fixed && <DialogFooter divided><Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.close')}</Button></DialogFooter>}
    </>
  );
}

/** The change order made for it, and what the client said. */
function AnsweredBy({ request: r }: { request: ClientRequest }) {
  const money = useCan()('finance.read');
  const change = r.changeOrder!;
  const invoiced = !!useChangeOrders(r.projectId).data?.data.find((c) => c.id === change.id)?.invoiced;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <ChangePill change={{ status: change.status, invoiced }} />
      {money ? <Link to={quotePath(change.id)} className="font-mono text-xs text-primary hover:underline">{change.number}</Link> : <span className="font-mono text-xs">{change.number}</span>}
      <span className="min-w-0 break-words">{change.title}</span>
    </div>
  );
}
