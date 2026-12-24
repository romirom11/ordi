/**
 * The project's code review (plan 2026-12-24-001, R9, R12, R26): the agent
 * that reviews its pull requests, the limits it works within, what stops it
 * now, and the latest reviews with what each came to. Everyone in the
 * project sees it; its admins change it.
 */
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Bot, ChevronDown, ChevronRight, ExternalLink, ScanSearch } from 'lucide-react';
import { AGENT_RUNTIMES, type ReviewBlocker } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { Link, useSearchParams } from '../../lib/router';
import {
  useCodeReviewEdits, useCodeReviewSettings, useProjectBuilds, useProjectReviews, type CodeReviewSettings, type ListedBuild, type ListedReview,
} from '../../lib/reviews';
import { useScrollInto } from '../../lib/useScrollInto';
import { draftState, type Basis, type SettingsField, type SettingsValues } from '../../lib/reviewSettings';
import { DropdownMenu, MenuItem, toast } from '../overlays';
import { QueryFeedback } from '../QueryFeedback';
import { ReviewBadge, ReviewDetails, reviewOutcome } from '../reviews/ReviewDetails';
import { agentProblem, LIMIT_TOP, readLimit, webAddress, type LimitField } from '../reviews/reviewText';
import { BuildBadge, BuildDetails } from '../reviews/BuildDetails';
import { buildLine, latestOf, looksUnrelated } from '../reviews/buildText';
import { NeedsDecision } from '../reviews/FollowUp';
import { canAskForReview, giveWorkRule, reviewerRefusal, useAskForReview, type GiveWork } from '../reviews/useAskForReview';
import { Avatar, Button, EmptySection, Input, ProgressBar, Skeleton, Spinner, Switch, Textarea, appLocale, cn, fmtMoney, fmtRelative } from '../ui';
import { SettingRow } from './SettingRow';

extendDict({
  en: {
    'codeReview.title': 'Code review',
    'codeReview.intro': 'An agent reads the project\'s pull requests and writes what it finds as comments on them. It never approves, rejects or merges anything. When a pull request names a task, it also says what the change lacks or adds; in a public repository that comparison stays in ordi.',
    'codeReview.followUps': 'When an ordi agent wrote the pull request, the findings go back to it on their own, up to two times; after that a person decides.',
    'codeReview.bitbucket': 'On Bitbucket the summary and each finding are separate comments, and pull requests from forks are not reviewed.',
    'codeReview.conflict': 'The review settings were changed elsewhere – loaded the latest version.',
    'codeReview.changedLimit': 'Somebody else changed this to {value} meanwhile.',
    'codeReview.changedText': 'Somebody else changed these instructions while you were writing. They now say:',
    'codeReview.changedToNothing': 'Somebody else cleared these instructions while you were writing.',
    'codeReview.saveMine': 'Save mine',
    'codeReview.useTheirs': 'Use theirs',
    'codeReview.reviewer': 'Reviewer',
    'codeReview.reviewerHint': 'An agent of this project that runs on Claude Code.',
    'codeReview.choose': 'Choose an agent',
    'codeReview.nobody': 'No agent',
    'codeReview.noAgents': 'No agent is a member of this project yet.',
    'codeReview.agent.runtime': 'Works on {runtime}; a review needs Claude Code',
    'codeReview.agent.disabled': 'Switched off',
    'codeReview.agent.policy': 'You cannot give it work',
    'codeReview.enabled': 'Review pull requests',
    'codeReview.enabledHint': 'Every pull request that opens, leaves draft or gets new commits. While this is off, you can still ask for a review by hand.',
    'codeReview.ci': 'Explain failed builds',
    'codeReview.ciHint': 'When the checks of an open pull request fail, the agent reads the logs and explains the likely cause on the task, or the ordi agent that wrote the pull request fixes it; the agent, the budget and the limits are the same as for reviews.',
    'codeReview.maxLines': 'Largest change',
    'codeReview.maxLinesHint': 'Added plus deleted lines. A larger pull request is not reviewed.',
    'codeReview.lines': 'lines',
    'codeReview.monthly': 'Monthly budget',
    'codeReview.spent': 'Spent this month: {spent} of {budget}',
    'codeReview.reserved': 'Work still going may add up to {amount}.',
    'codeReview.perReview': 'Limit per review',
    'codeReview.perReviewHint': 'The agent stops when a review has cost this much. The comparison with the task in a public repository is a run of its own, with the same limit.',
    'codeReview.instructions': 'What to pay attention to',
    'codeReview.instructionsHint': 'Extra instructions for the reviewer of this project.',
    'codeReview.instructionsPlaceholder': 'For example: check that every new route has a permission check, and ignore formatting.',
    'codeReview.badNumber': 'Enter a number from {min} to {max}.',
    'codeReview.overBudget': 'The limit per review cannot be over the monthly budget.',
    'codeReview.blockedTitle': 'Reviews cannot run now',
    'codeReview.setupTitle': 'Before an agent can review',
    'codeReview.blocker.no_repository': 'The project needs a GitHub or Bitbucket repository with a working connection. Connect one under Integrations above.',
    'codeReview.blocker.no_agent': 'Choose the agent that reviews, below.',
    'codeReview.blocker.no_agent_here': 'Add an agent to the project under Access above. Agents are created in Settings → Agents.',
    'codeReview.blocker.agent_disabled': 'The agent is switched off. Switch it on in Settings → Agents, or choose another below.',
    'codeReview.blocker.agent_not_on_project': 'The agent is no longer a member of the project. Add it under Access above, or choose another below.',
    'codeReview.blocker.wrong_runtime': 'The agent does not run on Claude Code. Change that in Settings → Agents, or choose another below.',
    'codeReview.blocker.no_credential': 'The agent has no access to Claude. Connect a subscription or a key in Settings → Agents.',
    'codeReview.blocker.budget': 'What is left of the month\'s budget is less than one review may cost. Raise the budget or lower the limit per review below, or wait for the next month.',
    'codeReview.openAgents': 'Open Agents',
    'codeReview.openIntegrations': 'Open Integrations',
    'codeReview.byAddress': 'Review one pull request',
    'codeReview.byAddressHint': 'Paste its address: also a draft, or one that names no task.',
    'codeReview.latest': 'Latest reviews and failed builds',
    'codeReview.none': 'No reviews or failed builds yet',
    'codeReview.more': 'Show more',
  },
  uk: {
    'codeReview.title': 'Код-ревʼю',
    'codeReview.intro': 'Агент читає пулреквести проєкту й пише знайдене в коментарях до них. Він нічого не схвалює, не відхиляє і не мерджить. Якщо пулреквест називає задачу, агент також каже, чого у змінах бракує і що в них зайве; у публічному репозиторії це порівняння лишається в ordi.',
    'codeReview.followUps': 'Якщо пулреквест написав агент ordi, зауваження самі повертаються до нього, щонайбільше двічі; далі вирішує людина.',
    'codeReview.bitbucket': 'На Bitbucket підсумок і кожне зауваження – окремі коментарі, а пулреквести з форків не перевіряються.',
    'codeReview.conflict': 'Налаштування ревʼю змінили деінде – завантажено найновішу версію.',
    'codeReview.changedLimit': 'Тим часом хтось інший змінив це на {value}.',
    'codeReview.changedText': 'Поки ви писали, хтось інший змінив ці вказівки. Тепер вони такі:',
    'codeReview.changedToNothing': 'Поки ви писали, хтось інший стер ці вказівки.',
    'codeReview.saveMine': 'Зберегти моє',
    'codeReview.useTheirs': 'Лишити нове',
    'codeReview.reviewer': 'Хто перевіряє',
    'codeReview.reviewerHint': 'Агент цього проєкту, що працює на Claude Code.',
    'codeReview.choose': 'Виберіть агента',
    'codeReview.nobody': 'Без агента',
    'codeReview.noAgents': 'Серед учасників проєкту ще немає агентів.',
    'codeReview.agent.runtime': 'Працює на {runtime}, а для ревʼю потрібен Claude Code',
    'codeReview.agent.disabled': 'Вимкнений',
    'codeReview.agent.policy': 'Ви не можете давати йому роботу',
    'codeReview.enabled': 'Перевіряти пулреквести',
    'codeReview.enabledHint': 'Кожен пулреквест, який відкрили, вивели з чернеток або доповнили комітами. Коли вимкнено, ревʼю можна попросити вручну.',
    'codeReview.ci': 'Пояснювати невдалі збірки',
    'codeReview.ciHint': 'Коли перевірки відкритого пулреквеста падають, агент читає журнали й пояснює в задачі ймовірну причину, або її виправляє агент ordi, який написав пулреквест; агент, бюджет і ліміти ті самі, що й для ревʼю.',
    'codeReview.maxLines': 'Найбільші зміни',
    'codeReview.maxLinesHint': 'Додані й видалені рядки разом. Більший пулреквест не перевіряється.',
    'codeReview.lines': 'рядків',
    'codeReview.monthly': 'Бюджет на місяць',
    'codeReview.spent': 'Витрачено цього місяця: {spent} із {budget}',
    'codeReview.reserved': 'Робота, що триває, може додати до {amount}.',
    'codeReview.perReview': 'Ліміт на одне ревʼю',
    'codeReview.perReviewHint': 'Агент зупиняється, коли ревʼю коштувало стільки. У публічному репозиторії порівняння із задачею – окремий запуск із таким самим лімітом.',
    'codeReview.instructions': 'На що зважати',
    'codeReview.instructionsHint': 'Додаткові вказівки для ревʼю в цьому проєкті.',
    'codeReview.instructionsPlaceholder': 'Наприклад: перевіряй, чи кожен новий маршрут має перевірку прав, і не зважай на форматування.',
    'codeReview.badNumber': 'Введіть число від {min} до {max}.',
    'codeReview.overBudget': 'Ліміт на одне ревʼю не може бути більшим за бюджет на місяць.',
    'codeReview.blockedTitle': 'Ревʼю зараз не працює',
    'codeReview.setupTitle': 'Що потрібно, щоб агент перевіряв',
    'codeReview.blocker.no_repository': 'Проєктові потрібен репозиторій на GitHub або Bitbucket із робочим підключенням. Привʼяжіть його вище, в «Інтеграціях».',
    'codeReview.blocker.no_agent': 'Виберіть нижче агента, який перевірятиме.',
    'codeReview.blocker.no_agent_here': 'Додайте агента до проєкту вище, в «Доступі». Агентів створюють у Налаштуваннях → Агенти.',
    'codeReview.blocker.agent_disabled': 'Агента вимкнено. Увімкніть його в Налаштуваннях → Агенти або виберіть нижче іншого.',
    'codeReview.blocker.agent_not_on_project': 'Агент більше не учасник проєкту. Додайте його вище, в «Доступі», або виберіть нижче іншого.',
    'codeReview.blocker.wrong_runtime': 'Агент працює не на Claude Code. Змініть це в Налаштуваннях → Агенти або виберіть нижче іншого.',
    'codeReview.blocker.no_credential': 'Агент не має доступу до Claude. Підключіть підписку або ключ у Налаштуваннях → Агенти.',
    'codeReview.blocker.budget': 'Залишок місячного бюджету менший, ніж може коштувати одне ревʼю. Збільште бюджет чи зменште ліміт на ревʼю нижче або дочекайтеся наступного місяця.',
    'codeReview.openAgents': 'Відкрити «Агенти»',
    'codeReview.openIntegrations': 'Відкрити «Інтеграції»',
    'codeReview.byAddress': 'Перевірити один пулреквест',
    'codeReview.byAddressHint': 'Вставте його адресу: можна й чернетку або такий, що не називає задачі.',
    'codeReview.latest': 'Останні ревʼю та невдалі збірки',
    'codeReview.none': 'Ревʼю та невдалих збірок ще не було',
    'codeReview.more': 'Показати ще',
  },
});

/** `restsOn`: the fields the choice was made by, when they are more than the ones it changes. */
type Save = (changes: SettingsValues, restsOn?: readonly SettingsField[]) => void;
type Edits = ReturnType<typeof useCodeReviewEdits>;

const RUNTIME_NAMES: Record<(typeof AGENT_RUNTIMES)[number], string> = { claude_code: 'Claude Code', codex: 'Codex' };

function Blockers({ settings: s }: { settings: CodeReviewSettings }) {
  const t = useT();
  const can = useCan();
  if (!s.blockers.length) return null;
  // Nothing chosen yet is a first step, not a fault.
  const broken = !!s.agent || s.reviewEnabled || s.ciEnabled;
  const fix = (b: ReviewBlocker): { to: string; label: string } | null => {
    if (b === 'no_repository') return can('integrations.manage') ? { to: '/settings/integrations', label: t('codeReview.openIntegrations') } : null;
    const atAgents = b === 'agent_disabled' || b === 'wrong_runtime' || b === 'no_credential' || (b === 'no_agent' && !s.agents.length);
    return atAgents && can('agents.manage') ? { to: '/settings/agents', label: t('codeReview.openAgents') } : null;
  };
  return (
    <div className={cn('mb-3 rounded-lg border px-3 py-2.5 text-[13px]', broken ? 'border-warning/40 bg-warning/5' : 'border-border bg-muted/40')}>
      <p className="flex items-center gap-1.5 font-medium">
        {broken && <AlertTriangle size={14} aria-hidden className="shrink-0 text-warning" />}
        {t(broken ? 'codeReview.blockedTitle' : 'codeReview.setupTitle')}
      </p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground marker:text-faint">
        {s.blockers.map((b) => {
          const link = fix(b);
          return (
            <li key={b}>
              {t(`codeReview.blocker.${b === 'no_agent' && !s.agents.length ? 'no_agent_here' : b}`)}
              {link && <> <Link to={link.to} className="whitespace-nowrap text-primary hover:underline">{link.label}</Link></>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AgentPicker({ settings: s, onSave }: { settings: CodeReviewSettings; onSave: Save }) {
  const t = useT();
  const trigger = (
    <span className={cn(
      'flex h-8 w-full items-center gap-2 rounded-md border border-input px-2.5 text-[13px] transition-colors',
      s.canEdit ? 'cursor-pointer hover:border-border-strong' : 'opacity-60',
    )}>
      {s.agent ? <Avatar name={s.agent.name} size={18} agent /> : <Bot size={14} className="shrink-0 text-faint" />}
      <span className={cn('min-w-0 flex-1 truncate', !s.agent && 'text-faint')}>{s.agent?.name ?? t(s.canEdit ? 'codeReview.choose' : 'codeReview.nobody')}</span>
      {s.canEdit && <ChevronDown size={14} className="shrink-0 text-faint" />}
    </span>
  );
  if (!s.canEdit) return trigger;
  return (
    <DropdownMenu align="end" width={256} matchAnchorWidth className="w-full" trigger={trigger}>
      {s.agents.map((a) => {
        const problem = agentProblem(a);
        return (
          <MenuItem key={a.id} icon={<Avatar name={a.name} size={18} agent />} checked={a.id === s.agent?.id} disabled={!!problem} onSelect={() => { if (a.id !== s.agent?.id) onSave({ agentUserId: a.id }); }}>
            <span className="block truncate">{a.name}</span>
            {problem && (
              <span className="block whitespace-normal text-[11px] leading-snug text-muted-foreground">
                {t(`codeReview.agent.${problem}`).replace('{runtime}', RUNTIME_NAMES[a.runtime as keyof typeof RUNTIME_NAMES] ?? a.runtime)}
              </span>
            )}
          </MenuItem>
        );
      })}
      {s.agents.length === 0 && <p className="px-2.5 py-2 text-xs text-faint">{t('codeReview.noAgents')}</p>}
      {s.agent && (
        <>
          <div className="mx-1 my-1 h-px bg-border" />
          {/* What runs on its own needs an agent, so it goes off with it. */}
          <MenuItem onSelect={() => onSave({ agentUserId: null, reviewEnabled: false, ciEnabled: false })}>{t('codeReview.nobody')}</MenuItem>
        </>
      )}
    </DropdownMenu>
  );
}

/**
 * An edit of one field while it is open. It remembers what it started from,
 * so it follows the settings while nothing is typed, and what somebody else
 * saved meanwhile is neither lost under it nor overwritten by it.
 */
function useDraft<F extends 'instructions' | LimitField>(field: F, s: CodeReviewSettings, edits: Edits, read: (typed: string) => CodeReviewSettings[F] | null) {
  const [draft, setDraft] = useState<{ typed: string; basis: Basis } | null>(null);
  const sending = useRef<typeof draft>(null);
  const mine = draft && read(draft.typed);
  const state = draft ? draftState(field, mine, draft.basis, edits.own, s) : 'clean';
  const drop = () => setDraft(null);
  return {
    state,
    typed: draft && (state !== 'clean' || mine === s[field]) ? draft.typed : String(s[field]),
    type: (typed: string) => {
      const basis = draft && state !== 'clean' ? draft.basis : edits.begin([field]);
      if (basis) setDraft({ typed, basis });
    },
    drop,
    /** `over`: also over what somebody else saved, now that it was seen. `revert`: a save that failed drops what was typed. */
    save: async ({ over = false, revert = false } = {}) => {
      const basis = over ? edits.begin([field]) : draft?.basis;
      if (!draft || mine === null || !basis || sending.current === draft) return;
      sending.current = draft;
      const outcome = await edits.save({ [field]: mine }, basis);
      sending.current = null;
      if (outcome === 'saved' || (outcome === 'failed' && revert)) setDraft((now) => (now === draft ? null : now));
    },
  };
}

/** Somebody else saved this field under an open edit: both stay on screen until the editor chooses. */
function ChangedMeanwhile({ children, saving, onMine, onTheirs }: { children: ReactNode; saving: boolean; onMine: () => void; onTheirs: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="mt-2 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-xs">
      {children}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="xs" variant="outline" onClick={onTheirs}>{t('codeReview.useTheirs')}</Button>
        <Button size="xs" variant="outline" disabled={saving} onClick={onMine}>{t('codeReview.saveMine')}</Button>
      </div>
    </div>
  );
}

/** One number, saved when the field is left. What cannot be saved stays typed, with the reason under it. */
function LimitInput({ field, settings: s, label, unit, edits }: {
  field: LimitField; settings: CodeReviewSettings; label: string; unit: string; edits: Edits;
}) {
  const t = useT();
  const num = (n: number) => new Intl.NumberFormat(appLocale()).format(n);
  const [problem, setProblem] = useState<'range' | 'overBudget' | null>(null);
  const draft = useDraft(field, s, edits, (typed) => {
    const got = readLimit(field, typed, s);
    return 'value' in got ? got.value : null;
  });
  const drop = () => { draft.drop(); setProblem(null); };
  const commit = (over = false) => {
    if (draft.state === 'clean') { drop(); return; }
    const got = readLimit(field, draft.typed, s);
    setProblem('problem' in got ? got.problem : null);
    if ('value' in got && (over || draft.state === 'dirty')) void draft.save({ over, revert: true });
  };
  return (
    <div>
      <div className="flex items-center gap-2">
        <Input
          inputMode={field === 'maxChangedLines' ? 'numeric' : 'decimal'} aria-label={label} aria-invalid={!!problem}
          value={draft.typed} disabled={!s.canEdit} className="tabular-nums disabled:opacity-60"
          onChange={(e) => draft.type(e.target.value)} onBlur={() => commit()}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        />
        <span className="w-12 shrink-0 text-xs text-muted-foreground">{unit}</span>
      </div>
      {problem && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {problem === 'overBudget' ? t('codeReview.overBudget') : t('codeReview.badNumber').replace('{min}', num(field === 'maxChangedLines' ? 1 : 0.01)).replace('{max}', num(LIMIT_TOP[field]))}
        </p>
      )}
      {draft.state === 'changed' && (
        <ChangedMeanwhile saving={edits.saving} onMine={() => commit(true)} onTheirs={drop}>
          <p>{t('codeReview.changedLimit').replace('{value}', num(s[field]))}</p>
        </ChangedMeanwhile>
      )}
    </div>
  );
}

/** Longer text has its own button, and stays typed when it could not be saved. */
function Instructions({ settings: s, edits }: { settings: CodeReviewSettings; edits: Edits }) {
  const t = useT();
  const draft = useDraft('instructions', s, edits, (typed) => typed.trim());
  return (
    <div className="py-3">
      <p className="text-[13px] font-medium">{t('codeReview.instructions')}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('codeReview.instructionsHint')}</p>
      <Textarea
        rows={3} maxLength={4000} className="mt-2 disabled:opacity-60" aria-label={t('codeReview.instructions')}
        value={draft.typed} disabled={!s.canEdit} placeholder={s.canEdit ? t('codeReview.instructionsPlaceholder') : undefined}
        onChange={(e) => draft.type(e.target.value)}
      />
      {draft.state === 'dirty' && (
        <div className="mt-1.5 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={draft.drop}>{t('common.cancel')}</Button>
          <Button size="sm" disabled={edits.saving} onClick={() => { void draft.save(); }}>{edits.saving && <Spinner className="h-3 w-3" />} {t('common.save')}</Button>
        </div>
      )}
      {draft.state === 'changed' && (
        <ChangedMeanwhile saving={edits.saving} onMine={() => { void draft.save({ over: true }); }} onTheirs={draft.drop}>
          <p>{t(s.instructions ? 'codeReview.changedText' : 'codeReview.changedToNothing')}</p>
          {s.instructions && <p className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-muted-foreground">{s.instructions}</p>}
        </ChangedMeanwhile>
      )}
    </div>
  );
}

function AskByAddress({ projectId }: { projectId: string }) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const { ask, pending } = useAskForReview(projectId, setProblem);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setProblem(null);
    const address = webAddress(url.trim());
    if (!address) { setProblem(t('reviews.problem.url')); return; }
    ask({ url: address }, () => setUrl(''));
  };
  return (
    <form onSubmit={submit} noValidate>
      <h3 className="text-[13px] font-semibold">{t('codeReview.byAddress')}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('codeReview.byAddressHint')}</p>
      <div className="mt-2 flex gap-2">
        <Input
          type="url" value={url} maxLength={500} aria-label={t('codeReview.byAddress')} aria-invalid={!!problem}
          placeholder="https://github.com/acme/site/pull/12" className="font-mono text-[12px]"
          onChange={(e) => { setUrl(e.target.value); setProblem(null); }}
        />
        <Button type="submit" variant="outline" disabled={pending || !url.trim()}>
          {pending ? <Spinner className="h-3.5 w-3.5" /> : <ScanSearch size={14} />} {t('reviews.ask')}
        </Button>
      </div>
      {problem && <p role="alert" className="mt-1 text-xs text-destructive">{problem}</p>}
    </form>
  );
}

/** A row of the list: the pull request, what became of it, and the whole of it behind a click. */
function LatestRow({ pullRequest: pr, page, costUsd, line, children }: {
  pullRequest: ListedReview['pullRequest']; page: string | null; costUsd: number; line: ReactNode; children: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-border px-3 py-2.5 last:border-0">
      <div className="flex items-start gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 flex-1 items-start gap-2 text-left">
          <ChevronRight size={14} aria-hidden className={cn('mt-0.5 shrink-0 text-faint transition-transform duration-[250ms] ease-smooth-out', open && 'rotate-90')} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium"><span className="text-muted-foreground">#{pr.number}</span> {pr.title}</span>
            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">{line}</span>
          </span>
        </button>
        {costUsd > 0 && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{fmtMoney(costUsd, 'USD')}</span>}
        {page && (
          <a
            href={page} target="_blank" rel="noreferrer noopener" aria-label={t('reviews.openPullRequest')} title={t('reviews.openPullRequest')}
            className="-my-0.5 shrink-0 rounded p-1 text-faint transition-colors duration-150 hover:bg-muted hover:text-foreground"
          >
            <ExternalLink size={13} />
          </a>
        )}
      </div>
      {open && <div className="mt-3 pl-[22px]">{children}</div>}
    </li>
  );
}

function ReviewRow({ review: r, mayGiveWork }: { review: ListedReview; mayGiveWork: GiveWork }) {
  const outcome = reviewOutcome(r, useT());
  return (
    <LatestRow
      pullRequest={r.pullRequest} page={webAddress(r.postedUrl) ?? webAddress(r.pullRequest.url)} costUsd={r.costUsd}
      line={<>
        <ReviewBadge status={r.status} />
        <NeedsDecision reviews={[r]} pr={r.pullRequest} />
        {outcome && <span>{outcome}</span>}
        <span className="text-faint">{fmtRelative(r.finishedAt ?? r.createdAt)}</span>
      </>}
    >
      <ReviewDetails reviewId={r.id} mayGiveWork={mayGiveWork} />
    </LatestRow>
  );
}

function BuildRow({ build: b }: { build: ListedBuild }) {
  const t = useT();
  return (
    <LatestRow
      pullRequest={b.pullRequest} page={webAddress(b.pullRequest.url)} costUsd={b.costUsd}
      line={<>
        <BuildBadge build={b} />
        {looksUnrelated(b) && <span>{t('builds.unrelated')}</span>}
        <span className="line-clamp-2 min-w-0 break-words [overflow-wrap:anywhere]">{buildLine(b, null, t)}</span>
        <span className="text-faint">{fmtRelative(b.finishedAt ?? b.createdAt)}</span>
      </>}
    >
      <BuildDetails buildId={b.id} />
    </LatestRow>
  );
}

const PAGE = 10;
const MOST = 100;

/** Reviews and failed builds in one list by date, so that the section is no longer with both. */
function Latest({ projectId, mayGiveWork }: { projectId: string; mayGiveWork: GiveWork }) {
  const t = useT();
  const [limit, setLimit] = useState(PAGE);
  const reviews = useProjectReviews(projectId, { limit });
  const builds = useProjectBuilds(projectId, { limit });
  const failed = [reviews, builds].filter((q) => q.isError && !q.data);
  const rows = latestOf(reviews.data?.data ?? [], builds.data?.data ?? [], limit);
  const loading = reviews.isPlaceholderData || builds.isPlaceholderData;
  const more = !!reviews.data?.nextCursor || !!builds.data?.nextCursor || (reviews.data?.data.length ?? 0) + (builds.data?.data.length ?? 0) > limit;
  return (
    <div>
      <h3 className="mb-1.5 text-[13px] font-semibold">{t('codeReview.latest')}</h3>
      {failed.length ? (
        <QueryFeedback pending={failed.some((q) => q.isFetching)} onRetry={() => { for (const q of failed) void q.refetch(); }} />
      ) : reviews.isPending || builds.isPending ? (
        <Skeleton className="h-14" />
      ) : rows.length === 0 ? (
        <EmptySection icon={<ScanSearch size={14} />} title={t('codeReview.none')} />
      ) : (
        <>
          <ul className="rounded-lg border border-border bg-card">
            {rows.map((r) => (r.kind === 'review' ? <ReviewRow key={r.review.id} review={r.review} mayGiveWork={mayGiveWork} /> : <BuildRow key={r.build.id} build={r.build} />))}
          </ul>
          {more && limit < MOST && (
            <Button size="sm" variant="ghost" className="mt-1.5" disabled={loading} onClick={() => setLimit((n) => Math.min(MOST, n + 20))}>
              {loading && <Spinner className="h-3 w-3" />} {t('codeReview.more')}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

export function ProjectCodeReview({ projectId, canWrite }: {
  projectId: string;
  /** Write access to the project: asking for a review needs it. */
  canWrite: boolean;
}) {
  const t = useT();
  const q = useCodeReviewSettings(projectId);
  const s = q.data;
  const refusal = s ? reviewerRefusal(s) : null;
  const edits = useCodeReviewEdits(projectId, (e) => {
    toast.error(e instanceof ApiError && e.status === 409 ? t('codeReview.conflict')
      // While review is on, every save answers to the agent's owner too.
      : e instanceof ApiError && refusal ? t(`reviews.refused.${refusal}`)
      : e instanceof ApiError ? e.message : t('common.saveFailed'));
  });
  const reposQ = useQuery<Array<{ provider?: string | null }>>({
    queryKey: ['project-repos', projectId],
    queryFn: () => api.get<{ data: Array<{ provider?: string | null }> }>(`/projects/${projectId}/repositories`).then((r) => r.data),
  });
  // A task's "Set up reviews" leads here, past the sections above.
  const sectionRef = useRef<HTMLElement>(null);
  const asked = useSearchParams().get('at') === 'code-review';
  const loaded = !!s;
  useScrollInto(sectionRef, asked && loaded);
  const onSave: Save = (changes, restsOn = Object.keys(changes) as SettingsField[]) => {
    const basis = edits.begin(restsOn);
    if (basis) void edits.save(changes, basis).then((outcome) => { if (outcome === 'changed') toast.error(t('codeReview.conflict')); });
  };

  const untouched = !!s && s.version === 0 && !s.agent;
  const noRepository = !!s?.blockers.includes('no_repository');
  // Nothing to see for a reader of a project that holds no code.
  if (s && untouched && noRepository && !s.canEdit) return null;

  return (
    <section ref={sectionRef} className="scroll-mt-4">
      <h2 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('codeReview.title')}</h2>
      <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
        {t('codeReview.intro')} {t('codeReview.followUps')}
        {(reposQ.data ?? []).some((r) => r.provider === 'bitbucket') && ` ${t('codeReview.bitbucket')}`}
      </p>
      {q.isPending ? (
        <Skeleton className="h-40" />
      ) : !s ? (
        <QueryFeedback pending={q.isFetching} onRetry={() => { void q.refetch(); }} />
      ) : (
        <>
          <Blockers settings={s} />
          {/* A project without a repository is told what it needs, and spared the rest. */}
          {!(untouched && noRepository) && (
            <div className="space-y-6">
              <div className="divide-y divide-border rounded-lg border border-border bg-card px-4">
                <SettingRow label={t('codeReview.reviewer')} hint={t('codeReview.reviewerHint')}>
                  <AgentPicker settings={s} onSave={onSave} />
                </SettingRow>
                <SettingRow
                  label={t('codeReview.enabled')}
                  hint={<>{t('codeReview.enabledHint')}{s.canEdit && !s.reviewEnabled && refusal === 'policy' && <span className="mt-1 block text-foreground">{t('reviews.refused.policy')}</span>}</>}
                >
                  <div className="flex sm:justify-end">
                    {/* Switching off is always open; switching on gives the agent work. */}
                    <Switch
                      checked={s.reviewEnabled} disabled={!s.canEdit || !s.agent || (!s.reviewEnabled && !!refusal)} label={t('codeReview.enabled')}
                      onChange={(v) => onSave({ reviewEnabled: v }, v ? ['reviewEnabled', 'agentUserId'] : undefined)}
                    />
                  </div>
                </SettingRow>
                <SettingRow
                  label={t('codeReview.ci')}
                  hint={<>{t('codeReview.ciHint')}{s.canEdit && !s.ciEnabled && s.reviewEnabled && refusal === 'policy' && <span className="mt-1 block text-foreground">{t('reviews.refused.policy')}</span>}</>}
                >
                  <div className="flex sm:justify-end">
                    <Switch
                      checked={s.ciEnabled} disabled={!s.canEdit || !s.agent || (!s.ciEnabled && !!refusal)} label={t('codeReview.ci')}
                      onChange={(v) => onSave({ ciEnabled: v }, v ? ['ciEnabled', 'agentUserId'] : undefined)}
                    />
                  </div>
                </SettingRow>
                <SettingRow label={t('codeReview.maxLines')} hint={t('codeReview.maxLinesHint')}>
                  <LimitInput field="maxChangedLines" settings={s} label={t('codeReview.maxLines')} unit={t('codeReview.lines')} edits={edits} />
                </SettingRow>
                <SettingRow label={t('codeReview.monthly')}>
                  <LimitInput field="monthlyBudgetUsd" settings={s} label={t('codeReview.monthly')} unit="USD" edits={edits} />
                  <ProgressBar className="mt-2.5" value={(s.month.spentUsd / s.monthlyBudgetUsd) * 100} color={s.blockers.includes('budget') ? 'hsl(var(--warning))' : undefined} />
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    {t('codeReview.spent').replace('{spent}', fmtMoney(s.month.spentUsd, 'USD')).replace('{budget}', fmtMoney(s.monthlyBudgetUsd, 'USD'))}
                    {s.month.reservedUsd > 0 && <><br />{t('codeReview.reserved').replace('{amount}', fmtMoney(s.month.reservedUsd, 'USD'))}</>}
                  </p>
                </SettingRow>
                <SettingRow label={t('codeReview.perReview')} hint={t('codeReview.perReviewHint')}>
                  <LimitInput field="maxRunUsd" settings={s} label={t('codeReview.perReview')} unit="USD" edits={edits} />
                </SettingRow>
                <Instructions settings={s} edits={edits} />
              </div>
              {canAskForReview(s, canWrite) ? <AskByAddress projectId={projectId} /> : canWrite && refusal && (
                <div>
                  <h3 className="text-[13px] font-semibold">{t('codeReview.byAddress')}</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">{t(`reviews.refused.${refusal}`)}</p>
                </div>
              )}
              <Latest projectId={projectId} mayGiveWork={giveWorkRule(s, canWrite)} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
