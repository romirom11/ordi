/**
 * What a client's request is against the scope, in one small chip; it opens
 * the reason, the line it rests on and the person's answer. For the team
 * only: useClientRequests gives a guest nothing to show.
 */
import type { ReactNode } from 'react';
import { ArrowUpRight, Check, FilePlus2 } from 'lucide-react';
import { changeOrderDraftPath, clientRequestPath } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { AssistantMark } from '../assistant/AssistantMark';
import { useCanOffer } from '../finance/change/data';
import '../finance/change/i18n';
import { DropdownMenu, MenuSeparator, useMenuClose } from '../overlays';
import { Button, Spinner, cn } from '../ui';
import { useProjectScope, useRequestActions, type ClientRequest, type Decision } from './data';
import './i18n';

type T = (key: string) => string;

/** The verdict in two or three words. What came of it stands first once that is said. */
export function verdictText(r: ClientRequest, t: T): string {
  if (r.comparing) return t('request.comparing');
  if (r.status === 'declined') return t('request.declined');
  if (r.status === 'change_order') return t('request.changeOrder');
  if (r.isRevision) return t('request.round').replace('{n}', String(r.round ?? ''));
  if (r.verdict === 'outside') return t(r.status === 'accepted' ? 'request.willDo' : r.verdictBy === 'ai' ? 'request.outsideAi' : 'request.outside');
  if (r.verdict === 'inside') return t('request.inside');
  return t(r.verdict === 'unclear' ? 'request.unclear' : 'request.notCompared');
}

/** Only what waits for a person is coloured. */
const waits = (r: ClientRequest): boolean => r.status === 'open' && !r.comparing && (r.verdict === 'outside' || r.verdict === 'unclear');

export function RequestMark({ request: r, className }: { request: ClientRequest; className?: string }) {
  const t = useT();
  return (
    <span className={cn(
      'inline-flex h-[22px] max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-xs',
      waits(r) ? 'border-warning/40 bg-warning/10 text-foreground' : 'border-border text-muted-foreground', className,
    )}>
      {(r.comparing || r.verdictBy === 'ai') && <AssistantMark size={12} state={r.comparing ? 'working' : 'idle'} />}
      <span className="truncate">{verdictText(r, t)}</span>
    </span>
  );
}

/** Why, in words: the reason as plain text, or what stood in the way of one. */
export function RequestReason({ request: r }: { request: ClientRequest }) {
  const t = useT();
  const scope = useProjectScope(r.projectId).data?.scope;
  if (r.comparing) return null;
  if (r.isRevision && r.verdict === 'outside' && scope?.revisions != null) {
    return <p>{t('request.roundBeyond').replace('{n}', String(r.round ?? '')).replace('{agreed}', String(scope.revisions))}</p>;
  }
  if (r.reason) return <p className="whitespace-pre-line break-words">{r.reason}</p>;
  if (r.problem) return <p className="text-muted-foreground">{t(`request.problem.${r.problem}`)}</p>;
  return null;
}

/** The line it rests on, in the words it had. */
export function QuotedLine({ line, label }: { line: NonNullable<ClientRequest['line']>; label?: string }) {
  const t = useT();
  return (
    <div className="border-l-2 border-border-strong pl-2.5">
      <p className="text-[11px] text-faint">{label ?? t(`scope.${line.kind}`)}</p>
      <p className="break-words">{line.text}</p>
    </div>
  );
}

const ANSWERS = ['inside', 'outside', 'revision', 'not_a_request'] as const;
const answered = (r: ClientRequest): Decision['answer'] | null =>
  r.verdictBy !== 'person' ? null : r.isRevision ? 'revision' : (r.verdict as Decision['answer']);

export function RequestChip({ request, canAnswer = true, align = 'start', className }: { request: ClientRequest; canAnswer?: boolean; align?: 'start' | 'end'; className?: string }) {
  const t = useT();
  return (
    <DropdownMenu
      width={300} align={align} className={cn('min-w-0', className)}
      trigger={<button type="button" aria-label={`${t('request.title')}: ${verdictText(request, t)}`} className="min-w-0 rounded-full transition-colors duration-150 hover:bg-muted"><RequestMark request={request} /></button>}
    >
      <RequestPanel request={request} canAnswer={canAnswer} />
    </DropdownMenu>
  );
}

function RequestPanel({ request: r, canAnswer }: { request: ClientRequest; canAnswer: boolean }) {
  const t = useT();
  const close = useMenuClose();
  const { decide, compare } = useRequestActions(r);
  const { scope, canCompare } = useProjectScope(r.projectId).data ?? {};
  const open = canAnswer && r.status !== 'change_order';
  const mine = answered(r);
  const offers = useCanOffer() && open && r.status === 'open' && r.verdict === 'outside' && !r.comparing;
  const comparable = open && !!scope?.lines.length && !!canCompare && !r.comparing && r.verdictBy !== 'person' && r.status === 'open' && (!r.verdict || !!r.problem) && r.problem !== 'too_long';
  const says = r.reason || r.problem || r.line || (r.verdictBy === 'person' && r.decidedBy) || (r.isRevision && r.verdict === 'outside');
  return (
    <div className="text-[13px]">
      {says && !r.comparing && (
        <div className="max-h-56 space-y-2 overflow-y-auto px-2 pb-2 pt-1.5 leading-relaxed">
          <RequestReason request={r} />
          {r.line && <QuotedLine line={r.line} />}
          {r.verdictBy === 'person' && r.decidedBy && <p className="text-xs text-faint">{t('request.decidedBy').replace('{name}', r.decidedBy)}</p>}
        </div>
      )}
      {comparable && (
        <div className="px-2 pb-2 pt-1">
          <Button type="button" size="sm" variant="outline" onClick={() => compare.mutate()} disabled={compare.isPending}>
            {compare.isPending ? <Spinner className="h-3.5 w-3.5" /> : <AssistantMark size={13} />} {t(r.problem ? 'request.compareAgain' : 'request.compare')}
          </Button>
        </div>
      )}
      {(says || comparable) && !r.comparing && <MenuSeparator />}
      {open && ANSWERS.map((answer) => (
        <Answer key={answer} checked={mine === answer} disabled={decide.isPending} onPick={() => { decide.mutate({ answer }); close(); }}>{t(`request.answer.${answer}`)}</Answer>
      ))}
      {open && <MenuSeparator />}
      {offers && (
        <Link to={changeOrderDraftPath(r.projectId, r.id)} onClick={close} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 transition-colors duration-150 hover:bg-muted" role="menuitem">
          <span className="flex-1">{t('change.prepare')}</span><FilePlus2 size={13} className="text-muted-foreground" aria-hidden />
        </Link>
      )}
      <Link to={clientRequestPath(r.projectId, r.id)} onClick={close} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground" role="menuitem">
        <span className="flex-1">{t('request.openScope')}</span><ArrowUpRight size={13} aria-hidden />
      </Link>
    </div>
  );
}

function Answer({ children, checked, disabled, onPick }: { children: ReactNode; checked: boolean; disabled: boolean; onPick: () => void }) {
  return (
    <button
      type="button" role="menuitemradio" aria-checked={checked} disabled={disabled} onClick={onPick}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-150 hover:bg-muted focus-visible:bg-muted disabled:opacity-50"
    >
      <span className="flex-1">{children}</span>
      {checked && <Check size={13} className="text-primary" aria-hidden />}
    </button>
  );
}
