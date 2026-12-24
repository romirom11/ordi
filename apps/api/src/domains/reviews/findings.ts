/**
 * From an agent's answer to what people read (plan 2026-12-24-001, R18-R21):
 * which findings are new, where each one goes, and the text of the posted
 * review and of the comment on the task. Pure: no database, no forge.
 */
import {
  BUILD_QUOTE_LIMIT, BUILD_TEXT_LIMIT, capPeopleText, commentableLines, type BuildReport, type DiffFile, type ReportedFinding, type ReviewComparison, type ReviewFinding, type ReviewReport,
} from '@ordi/shared';
import { redactPastedSecrets, PASTED_SECRET_MARKER } from '../agents/pasted-secrets';
import type { InlineComment } from './forge';

// ── A whole diff into files ──

/** Git's quoted path ("a/\303\251.ts") as it is. */
function unquotePath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, raw.endsWith('"') ? -1 : undefined);
  const plain: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '\\') { bytes.push(...Buffer.from(body[i]!, 'utf8')); continue; }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1))?.[0];
    if (octal) { bytes.push(parseInt(octal, 8)); i += 3; } else { bytes.push(plain[body[i + 1] ?? ''] ?? 63); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** A git diff of many files as one patch per file, by the file's path after the change (before it, for a removed one). */
export function splitDiff(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let before: string | null = null;
  let path: string | null = null;
  let lines: string[] = [];
  // Lines still to come in the hunk: inside one, "--- x" is a removed line, not a header.
  let left = 0;
  let right = 0;
  const flush = () => { if (path && lines.length) out.set(path, lines.join('\n')); path = null; before = null; lines = []; };
  const named = (line: string) => {
    const p = unquotePath(line.slice(4).replace(/\t.*$/, '').trimEnd());
    return p === '/dev/null' ? null : p.replace(/^[ab]\//, '');
  };
  for (const line of text.split('\n')) {
    if (left > 0 || right > 0) {
      lines.push(line);
      if (line[0] === '+') right -= 1;
      else if (line[0] === '-') left -= 1;
      else if (line[0] !== '\\') { left -= 1; right -= 1; }
      continue;
    }
    if (line.startsWith('diff --git ')) flush();
    else if (line.startsWith('--- ')) before = named(line);
    else if (line.startsWith('+++ ')) path = named(line) ?? before;
    else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        lines.push(line);
        left = hunk[1] === undefined ? 1 : Number(hunk[1]);
        right = hunk[2] === undefined ? 1 : Number(hunk[2]);
      } else if (line.startsWith('\\') && lines.length) {
        lines.push(line);
      }
    }
  }
  flush();
  return out;
}

// ── What is new ──

/** A title as two reviews would share it: words only. */
const normalized = (title: string) => title.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The findings nobody has been told yet: not one the agent itself says is an
 * earlier one, not the same title in the same file as one still open, and
 * each problem once.
 */
export function newFindings(reported: readonly ReportedFinding[], open: readonly ReviewFinding[]): ReportedFinding[] {
  const ids = new Set(open.map((f) => f.id));
  const key = (f: { path: string | null; title: string }) => `${f.path ?? ''}\n${normalized(f.title)}`;
  const seen = new Set(open.map(key));
  return reported.filter((f) => {
    if (f.sameAs && ids.has(f.sameAs)) return false;
    const k = key(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The reported findings as they are kept: an id each, and whether a comment can stand on their line. */
export function placeFindings(reviewId: string, reported: readonly ReportedFinding[], files: readonly DiffFile[]): ReviewFinding[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const lines = new Map<string, ReturnType<typeof commentableLines>>();
  return reported.map((f, i) => {
    const file = f.path ? byPath.get(f.path) : undefined;
    let side = f.side ?? (f.line ? 'RIGHT' as const : null);
    let inline = false;
    if (file && f.line && side) {
      if (!lines.has(file.path)) lines.set(file.path, commentableLines(file.patch));
      const can = lines.get(file.path)!;
      inline = can[side].has(f.line);
      // Without a side the number may be a removed line's.
      if (!inline && !f.side && can.LEFT.has(f.line)) { side = 'LEFT'; inline = true; }
    }
    return {
      id: `${reviewId.slice(-6).toLowerCase()}-${i + 1}`, severity: f.severity, path: f.path, line: f.line, side,
      title: f.title, body: f.body, inline, resolvedAt: null, resolvedByReviewId: null,
    };
  });
}

// ── Text ──

const ZWSP = '\u200b';
export const REDACTED = '[redacted]';

/** The values the run held, out of every string of its answer. */
export function withoutValues<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') return secrets.reduce<string>((text, s) => (s.length >= 8 ? text.split(s).join(REDACTED) : text), value) as T;
  if (Array.isArray(value)) return value.map((v) => withoutValues(v, secrets)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutValues(v, secrets)])) as T;
  }
  return value;
}

const clean = (text: string): string => redactPastedSecrets(text).split(PASTED_SECRET_MARKER).join(REDACTED);

/** The same for the report on a failed build. */
export function buildWithoutSecrets(report: BuildReport): BuildReport {
  return {
    ...report, cause: clean(report.cause), fix: clean(report.fix),
    evidence: report.evidence.map((e) => ({ ...e, check: e.check && clean(e.check), path: e.path && clean(e.path), quote: clean(e.quote) })),
  };
}

/** What the agent wrote without anything that looks like a password or a key, found in the code or not. */
export function withoutSecrets(report: ReviewReport): ReviewReport {
  const c = report.comparison;
  return {
    ...report, summary: clean(report.summary),
    findings: report.findings.map((f) => ({ ...f, title: clean(f.title), body: clean(f.body) })),
    comparison: c && { summary: clean(c.summary), missing: c.missing.map(clean), notAskedFor: c.notAskedFor.map(clean), unclear: c.unclear.map(clean) },
  };
}

/**
 * Text safe to post on a forge (R21), whatever the agent – or somebody whose
 * words it repeats – put in it: nobody is notified, no issue is linked or
 * closed, nothing is loaded from elsewhere, no markup but Markdown's own.
 * An invisible space does it, so code reads as it was written.
 */
export function forgeText(text: string, limit: number): string {
  const clean = text
    // Controls, direction overrides and invisible characters that could hide text.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    // An image is a request to somebody's server: its words stay.
    .replace(/!\[([^\]\n]*)\](?:\([^)\n]*\)|\[[^\]\n]*\])?/g, '$1')
    // Whatever still opens one (words over two lines, a pair the line above put together) is a link at most.
    .replace(/!(?=\[)/g, `!${ZWSP}`)
    .replace(/<(?=[A-Za-z/!?])/g, `<${ZWSP}`)
    // An entity can spell any of the characters below.
    .replace(/&(?=#|[A-Za-z][A-Za-z0-9]*;)/g, `&${ZWSP}`)
    .replace(/@(?=[\w{])/g, `@${ZWSP}`)
    .replace(/#(?=\d)/g, `#${ZWSP}`)
    .replace(/\bGH-(?=\d)/gi, (m) => `${m}${ZWSP}`);
  return capPeopleText(clean.trim(), limit);
}

/** One line of it, for a title or a list item. */
const line = (text: string, limit: number) => forgeText(text.replace(/\s+/g, ' '), limit);

const SEVERITY = { major: 'Major', minor: 'Minor' } as const;
/** The most of the review's own body: GitHub takes 65 536 characters, Bitbucket fewer. */
const BODY_LIMIT = { github: 60_000, bitbucket: 30_000 } as const;

export function commentBody(f: Pick<ReviewFinding, 'severity' | 'title' | 'body'>): string {
  return `**${SEVERITY[f.severity]}:** ${line(f.title, 220)}\n\n${forgeText(f.body, 4_200)}`.trim();
}

export interface ReviewTextInput {
  provider: 'github' | 'bitbucket';
  headSha: string;
  agentName: string;
  summary: string;
  findings: readonly ReviewFinding[];
  /** Findings of earlier reviews this one found fixed. */
  resolved: readonly ReviewFinding[];
  /** Null on a public repository, always. */
  comparison: ReviewComparison | null;
  /** The pull request has a newer commit than the one reviewed, and the lines are not commented on. */
  moved?: boolean;
}

/** The body of the posted review. `unplaced`: the findings the forge would not take as comments, besides those that never had a line. */
export function reviewBody(r: ReviewTextInput, unplaced: ReadonlySet<string> = new Set()): string {
  const parts = [`**Review of ${r.headSha.slice(0, 7)}** by ${line(r.agentName, 80)}, an ordi agent`];
  if (r.moved) parts.push('There are newer commits since. The line numbers below are those of the commit reviewed.');
  if (r.summary) parts.push(forgeText(r.summary, 3_200));
  if (!r.findings.length) parts.push('No new findings.');
  const listed = r.findings.filter((f) => !f.inline || unplaced.has(f.id));
  if (listed.length) {
    parts.push(['### Findings', ...listed.map((f) => {
      const where = f.path ? ` \`${f.path.replace(/[`\r\n]/g, '')}${f.line ? `:${f.line}` : ''}\`` : '';
      return `- **${SEVERITY[f.severity]}**${where}: ${line(f.title, 220)}\n\n  ${forgeText(f.body, 4_200).replace(/\n/g, '\n  ')}`.trimEnd();
    })].join('\n\n'));
  }
  const c = r.comparison;
  if (c?.status === 'done') {
    const items = (label: string, list: readonly string[]) => list.map((i) => `- ${label}: ${line(i, 520)}`);
    parts.push([
      `### Compared with ${line(c.ref, 40)}`, ...(c.summary ? [forgeText(c.summary, 3_200)] : []),
      [...items('Missing', c.missing), ...items('Not asked for', c.notAskedFor), ...items('Unclear', c.unclear)].join('\n'),
    ].filter(Boolean).join('\n\n'));
  }
  if (r.resolved.length) parts.push(['### Fixed since an earlier review', ...r.resolved.map((f) => `- ${line(f.title, 220)}`)].join('\n'));
  return capPeopleText(parts.join('\n\n'), BODY_LIMIT[r.provider]);
}

/** The findings that go on their lines. */
export function inlineComments(findings: readonly ReviewFinding[]): InlineComment[] {
  return findings.filter((f) => f.inline && f.path && f.line && f.side).map((f) => ({ key: f.id, path: f.path!, line: f.line!, side: f.side!, body: commentBody(f) }));
}

// ── The task ──

/** Whether the comparison says something somebody should look at. */
export const differs = (c: ReviewComparison | null): boolean => c?.status === 'done' && c.missing.length + c.notAskedFor.length > 0;

const WORDS = {
  en: {
    reviewed: (n: number) => `I reviewed pull request #${n}.`, open: 'The review', none: 'No new findings in the code.',
    found: (major: number, minor: number) => `Findings in the code: ${major} major, ${minor} minor.`,
    missing: 'Missing from the change', extra: 'In the change, but not in the task', unclear: 'Unclear', notPosted: 'It is not posted on the pull request; see it here in ordi.',
    noComparison: 'There is no comparison with the task this time.',
    decide: (n: number, rounds: number) => `Pull request #${n} came back to me ${rounds} times, and its latest review still finds something to fix. I stop here: a person has to decide what happens next.`,
    stillOpen: 'Still open', major: 'major', minor: 'minor', earlier: (n: number) => `Findings of earlier reviews still open: ${n}.`,
    decideBuild: (n: number, rounds: number) => `Pull request #${n} came back to me ${rounds} times, and its build fails again. I stop here: a person has to decide what happens next.`,
    buildFailed: (n: number, sha: string) => `The build of pull request #${n} failed at commit ${sha}. I read its logs.`, failing: 'Failing checks',
    cause: 'Likely cause', evidence: 'What shows it', fix: 'Suggested fix',
    origin: {
      change: 'It comes from the change itself.', flaky: 'It does not look caused by the change: the check is unstable.', infrastructure: 'It does not look caused by the change: something around the code failed.',
      elsewhere: 'It does not look caused by the change: the code was broken before it, or a dependency changed.', unclear: 'What I could read does not tell whether the change caused it.',
    },
    confidence: { high: 'I am sure of this.', medium: 'I am fairly sure of this.', low: 'This is a guess.' },
  },
  uk: {
    reviewed: (n: number) => `Переглянуто пул-реквест #${n}.`, open: 'Рев\'ю', none: 'Нових зауважень до коду немає.',
    found: (major: number, minor: number) => `Зауваження до коду: серйозних – ${major}, дрібних – ${minor}.`,
    missing: 'Бракує у змінах', extra: 'Є у змінах, але не в задачі', unclear: 'Незрозуміло', notPosted: 'На пул-реквесті його не опубліковано; дивіться тут, в ordi.',
    noComparison: 'Порівняння із задачею цього разу немає.',
    decide: (n: number, rounds: number) => `Пул-реквест #${n} уже повертався до мене на виправлення (разів: ${rounds}), і останнє рев'ю знову має зауваження. Далі я сам не продовжую: що робити, має вирішити людина.`,
    stillOpen: 'Досі відкрито', major: 'серйозне', minor: 'дрібне', earlier: (n: number) => `Відкритих зауважень із попередніх рев'ю: ${n}.`,
    decideBuild: (n: number, rounds: number) => `Пул-реквест #${n} уже повертався до мене на виправлення (разів: ${rounds}), і його збірка знову не проходить. Далі я сам не продовжую: що робити, має вирішити людина.`,
    buildFailed: (n: number, sha: string) => `Збірка пул-реквесту #${n} не пройшла на коміті ${sha}. Логи прочитано.`, failing: 'Не пройшли перевірки',
    cause: 'Імовірна причина', evidence: 'Що на це вказує', fix: 'Як виправити',
    origin: {
      change: 'Причина в самих змінах.', flaky: 'Схоже, зміни тут ні до чого: перевірка нестабільна.', infrastructure: 'Схоже, зміни тут ні до чого: збій стався поза кодом.',
      elsewhere: 'Схоже, зміни тут ні до чого: код був зламаний раніше або змінилася залежність.', unclear: 'З прочитаного не видно, чи причина у змінах.',
    },
    confidence: { high: 'Упевненість висока.', medium: 'Упевненість середня.', low: 'Це лише припущення.' },
  },
} as const;

/** The task's language, as far as the platform's own words go. */
export const languageOf = (text: string): keyof typeof WORDS => ((text.match(/[а-яіїєґ]/gi)?.length ?? 0) > (text.match(/[a-z]/gi)?.length ?? 0) / 2 ? 'uk' : 'en');

/** The agent's one comment on the task (R26). */
export function taskComment(r: {
  number: number; language: keyof typeof WORDS; postedUrl: string | null; findings: readonly ReviewFinding[]; comparison: ReviewComparison | null;
}): string {
  const w = WORDS[r.language];
  const major = r.findings.filter((f) => f.severity === 'major').length;
  const parts = [[w.reviewed(r.number), r.findings.length ? w.found(major, r.findings.length - major) : w.none, r.postedUrl ? `${w.open}: ${r.postedUrl}` : w.notPosted].join(' ')];
  const c = r.comparison;
  if (c?.status === 'done') {
    // Cleaned like what is posted: the run read the task and a stranger's words, and a picture's address could carry one to the other's server.
    if (c.summary) parts.push(forgeText(c.summary, 3_200));
    for (const [label, list] of [[w.missing, c.missing], [w.extra, c.notAskedFor], [w.unclear, c.unclear]] as const) {
      if (list.length) parts.push([`${label}:`, ...list.map((i) => `- ${line(i, 1_200)}`)].join('\n'));
    }
  } else if (c) {
    parts.push(w.noComparison);
  }
  return parts.join('\n\n');
}

/** Findings nobody has fixed yet, as far as later reviews say. */
export const openOf = (r: { findings: unknown }): ReviewFinding[] => ((r.findings as ReviewFinding[] | null) ?? []).filter((f) => !f.resolvedAt);

/** Whether a review leaves its author something to fix: an open finding, or a difference from the task. */
export const leavesWork = (r: { findings: unknown; comparison: unknown }): boolean => openOf(r).length > 0 || differs(r.comparison as ReviewComparison | null);

/** The author's comment once its rounds are used (R29): what is still open, for the people who now decide. */
export function decisionComment(r: {
  number: number; language: keyof typeof WORDS; rounds: number; postedUrl: string | null; findings: readonly ReviewFinding[]; comparison: ReviewComparison | null; earlierOpen: number;
}): string {
  const w = WORDS[r.language];
  const parts = [[w.decide(r.number, r.rounds), ...(r.postedUrl ? [`${w.open}: ${r.postedUrl}`] : [])].join(' ')];
  // Cleaned like what is posted: a picture's address could carry what the reviewer read to somebody's server.
  const listed = (label: string, list: readonly string[]) => { if (list.length) parts.push([`${label}:`, ...list.map((i) => `- ${line(i, 1_200)}`)].join('\n')); };
  listed(w.stillOpen, r.findings.map((f) => [w[f.severity], ...(f.path ? [`${f.path}${f.line ? `:${f.line}` : ''}`] : []), f.title].join(' · ')));
  if (r.comparison?.status === 'done') {
    listed(w.missing, r.comparison.missing);
    listed(w.extra, r.comparison.notAskedFor);
  }
  if (r.earlierOpen) parts.push(w.earlier(r.earlierOpen));
  return parts.join('\n\n');
}

/** Names in a line, the first few of them. A check is named by whoever wrote the workflow. */
const named = (checks: ReadonlyArray<{ name: string }>): string => checks.slice(0, 10).map((c) => line(c.name, 120)).join(', ') + (checks.length > 10 ? ', …' : '');

/**
 * The agent's one comment on the task about a failed build (R34). Everything
 * the model wrote, or copied from a log, goes in as forge text does: a comment
 * makes a picture of `![x](https://…)`, which would load from somebody's server.
 */
export function buildComment(r: { number: number; headSha: string; language: keyof typeof WORDS; checks: ReadonlyArray<{ name: string }>; report: BuildReport }): string {
  const w = WORDS[r.language];
  const { report } = r;
  const parts = [`${w.buildFailed(r.number, r.headSha.slice(0, 7))} ${w.failing}: ${named(r.checks)}.`];
  parts.push(`${w.cause}: ${forgeText(report.cause, BUILD_TEXT_LIMIT)}`, `${w.origin[report.origin]} ${w.confidence[report.confidence]}`);
  if (report.evidence.length) {
    parts.push([`${w.evidence}:`, ...report.evidence.map((e) =>
      `- ${[...(e.check ? [line(e.check, 120)] : []), ...(e.path ? [`${line(e.path, 300)}${e.line ? `:${e.line}` : ''}`] : []), line(e.quote, BUILD_QUOTE_LIMIT)].join(' · ')}`)].join('\n'));
  }
  if (report.fix) parts.push(`${w.fix}: ${forgeText(report.fix, BUILD_TEXT_LIMIT)}`);
  return parts.join('\n\n');
}

/** The author's comment when the build fails after its last round. The project's agent explains the failure apart. */
export function buildDecisionComment(r: { number: number; language: keyof typeof WORDS; rounds: number; checks: ReadonlyArray<{ name: string }> }): string {
  const w = WORDS[r.language];
  return `${w.decideBuild(r.number, r.rounds)}\n\n${w.failing}: ${named(r.checks)}.`;
}
