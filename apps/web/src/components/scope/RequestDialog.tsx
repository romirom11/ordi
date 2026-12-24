/**
 * One request beside the scope: what the client wrote, what was agreed, and
 * the person's answer, with the line it rests on when there is one. This is
 * the whole comparison where nothing compares by itself.
 */
import { useState } from 'react';
import { Check, X } from 'lucide-react';
import { projectPath } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { AssistantMark } from '../assistant/AssistantMark';
import { Dialog, DialogBody, DialogFooter } from '../overlays';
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
  // Its words when it was judged, once the scope says something else.
  const line = r.line && !quoted ? r.line : null;
  // A clear verdict on today's scope is not worth another turn.
  const comparable = (!r.verdict || r.verdict === 'unclear' || !!line) && !fixed && !!scope?.lines.length && !!canCompare && !r.comparing && r.verdictBy !== 'person' && r.status === 'open' && r.problem !== 'too_long';

  const answer = (a: NonNullable<Decision['answer']>) => decide.mutate(
    { answer: a, ...(a === 'inside' || a === 'outside' ? { lineId } : {}) },
    // Outside, there is one more thing to say: what will be done about it.
    { onSuccess: (now) => { if (now.verdict !== 'outside') onClose(); } },
  );

  return (
    <>
      <DialogBody space="none" scroll className="grid gap-x-8 gap-y-6 text-[13px] sm:grid-cols-2">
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
      </DialogBody>
      {!fixed && (
        <div className="space-y-2 border-t border-border px-4 py-3">
          {outside && (
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="mr-auto w-full text-muted-foreground sm:w-auto">{r.status === 'open' ? t('request.next') : t(r.status === 'accepted' ? 'request.willDo' : 'request.declined')}</span>
              {r.status === 'open'
                ? (['accepted', 'declined'] as const).map((status) => (
                  <Button key={status} type="button" size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate({ status }, { onSuccess: onClose })}>{t(status === 'accepted' ? 'request.doAnyway' : 'request.decline')}</Button>
                ))
                : <Button type="button" size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ status: 'open' })}>{t('request.reopen')}</Button>}
            </div>
          )}
          <div className="flex flex-col-reverse items-start gap-2 sm:flex-row sm:items-center">
            <Button type="button" size="sm" variant="ghost" className="-ml-2.5 mr-auto text-muted-foreground" disabled={decide.isPending} onClick={() => answer('not_a_request')}>{t('request.answer.not_a_request')}</Button>
            <div className="flex w-full gap-2 sm:w-auto">{(['inside', 'revision', 'outside'] as const).map((a) => {
              const on = r.verdictBy === 'person' && (r.isRevision ? 'revision' : r.verdict) === a;
              return <Button key={a} type="button" size="sm" variant="outline" aria-pressed={on} className={cn('flex-1 whitespace-nowrap', on && 'border-primary/60 bg-primary/10')} disabled={decide.isPending} onClick={() => answer(a)}>{t(`request.say.${a}`)}</Button>;
            })}</div>
          </div>
        </div>
      )}
      {fixed && <DialogFooter divided><Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.close')}</Button></DialogFooter>}
    </>
  );
}
