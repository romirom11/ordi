/**
 * The failing checks of a commit as an agent may see them (plan
 * 2026-12-24-001, U4, R33): a handful, each with what it says and the parts
 * of its log that matter, and nothing in them that is a secret of a project.
 */
import { BUILD_LOG_LIMIT, BUILD_LOGS_LIMIT, BUILD_MAX_CHECKS, excerptLog, plainLog, type BuildCheck } from '@ordi/shared';
import { projectSecretValues } from '../secrets/service';
import { PASTED_SECRET_MARKER, redactPastedSecrets } from '../agents/pasted-secrets';
import { projectsOfRepository } from './admission';
import { REDACTED, withoutValues } from './findings';
import { reading, type CheckDetails, type FailedCheck, type Forge } from './forge';

/** A secrets provider did not answer, so nobody can say what a log must not show. */
export class SecretsUnavailable extends Error {}

export interface ReadChecks {
  checks: BuildCheck[];
  /** All of them, for the record. */
  named: NamedCheck[];
  /** Names of failing checks beyond those read. */
  alsoFailing: string[];
  /** Whether any of it says what went wrong. */
  telling: boolean;
  /** Logs there are, and the connection may not read them. */
  denied: boolean;
}

/** GitHub writes this one on every failed job; the log says why. */
const EXIT_CODE = /^process completed with exit code \d+\.?$/i;

/**
 * How much of one line is read. The rules for what looks like a secret skip a
 * line much longer than this, and an excerpt keeps only the start of one.
 */
const LINE_READ = 4_000;

/** A line longer than that up to its last whole word: a secret cut in half would not be recognised. */
function shortenLine(l: string): string {
  if (l.length <= LINE_READ) return l;
  let end = LINE_READ;
  while (end > 0 && !/\s/.test(l[end]!)) end -= 1;
  return `${l.slice(0, end)} [… the rest of the line left out …]`;
}

export type Cleaner = (text: string) => string;

/**
 * What a forge says about a repository's builds (logs, names, descriptions,
 * links) as plain text without what looks like a secret and without the values
 * the projects keep. Throws SecretsUnavailable: then nothing of it is used.
 */
export async function cleanerFor(repositoryId: string): Promise<Cleaner> {
  let values: string[];
  try {
    // The build is the repository's: it may print a secret of any project it belongs to.
    values = (await Promise.all((await projectsOfRepository(repositoryId)).map((p) => projectSecretValues(p.projectId)))).flat();
  } catch (e) {
    throw new SecretsUnavailable('A secrets provider of the project did not answer', { cause: e });
  }
  // A value is often saved with the line break it was pasted with, and a log prints a key line by line, cut anywhere between.
  // A link carries a value in its own spelling, a query with a plus for each space. The longest go first: one can be a part of another.
  const spelled = values.flatMap((v) => [v, v.trim(), ...(v.trim().includes('\n') ? v.split('\n').map((l) => l.trim()).filter((l) => l.length >= 8 && /[A-Za-z0-9]/.test(l)) : [])]).filter(Boolean);
  const known = [...new Set(spelled.flatMap((v) => [v, inLink(v), inLink(v).replace(/%20/g, '+'), new URLSearchParams([['', v]]).toString().slice(1)]))].sort((a, b) => b.length - a.length);
  const short = known.filter(isShortSecret).map((v) => new RegExp(`(?<![A-Za-z0-9])${v.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')}(?![A-Za-z0-9])`, 'g'));
  return (raw) => {
    // The values first, while the text is whole.
    const text = short.reduce((t, re) => t.replace(re, REDACTED), withoutValues(plainLog(raw), known));
    return redactPastedSecrets(text.split('\n').map(shortenLine).join('\n')).split(PASTED_SECRET_MARKER).join(REDACTED).trim();
  };
}

function inLink(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    // Half a character, which no link can carry.
    return value;
  }
}

/**
 * Below the eight characters withoutValues starts at, a value is taken out
 * where it stands alone. Not a plain word or a small number ("admin", "5432"):
 * a log is full of those, and without them it says nothing.
 */
const isShortSecret = (v: string): boolean => v.length >= 4 && v.length < 8 && !/^[A-Za-z]+$/.test(v) && !/^\d{1,5}$/.test(v);

/**
 * Reads what the forge has on the failing checks. Throws ForgeError when it
 * did not answer, and SecretsUnavailable.
 */
export async function readChecks(forge: Forge, sha: string, failed: readonly FailedCheck[]): Promise<ReadChecks> {
  const clean = await cleanerFor(forge.repository.id);
  // Those that have a log first, then those that say something.
  const weight = (c: FailedCheck) => (c.ref.job ? 0 : c.description || c.ref.check ? 1 : 2);
  const ordered = [...failed].sort((a, b) => weight(a) - weight(b));
  const chosen = ordered.slice(0, BUILD_MAX_CHECKS);
  const details = await Promise.all(chosen.map((c) => reading(() => forge.readCheck(sha, c))));
  const count = details.reduce((n, d) => n + d.logs.length, 0);
  const limit = Math.min(BUILD_LOG_LIMIT, Math.floor(BUILD_LOGS_LIMIT / Math.max(1, count)));
  const checks = chosen.map((c, i) => buildCheck(c, details[i]!, limit, clean));
  return {
    checks, named: nameChecks(failed, clean), alsoFailing: ordered.slice(BUILD_MAX_CHECKS).map((c) => clean(c.name)), denied: details.some((d) => d.missing === 'denied'),
    telling: checks.some((c) => c.log || c.description || c.annotations.some((a) => a.level === 'failure')),
  };
}

function buildCheck(check: FailedCheck, d: CheckDetails, limit: number, text: Cleaner): BuildCheck {
  const logs = d.logs.map((l) => ({ ...l, text: excerptLog(text(l.text), limit).trim() })).filter((l) => l.text);
  return {
    name: text(check.name), url: linkOf(check.url, text), description: check.description && text(check.description),
    annotations: d.annotations.map((a) => ({ ...a, path: a.path && text(a.path), message: text(a.message) }))
      .filter((a) => a.message && !EXIT_CODE.test(a.message)).sort((a, b) => Number(b.level === 'failure') - Number(a.level === 'failure')),
    log: logs.map((l) => (l.name ? `[step: ${text(l.name)}]\n${l.text}` : l.text)).join('\n\n') || null,
    logNote: logs.some((l) => l.endMissing) ? 'end_missing' : logs.length ? null : check.ref.job ? d.missing ?? 'unavailable' : 'not_a_job',
  };
}

/** What ordi says itself of checks nobody could read: their names. */
export function namesOnly(checks: ReadonlyArray<{ name: string; url: string | null }>): BuildCheck[] {
  return checks.slice(0, BUILD_MAX_CHECKS).map((c) => ({ name: c.name, url: c.url, description: null, annotations: [], log: null, logNote: 'unavailable' }));
}

/** A failing check as the record keeps it. */
export interface NamedCheck { name: string; url: string | null }

/** The names and pages for the record, which the task's comments and the author's brief quote: they are somebody's text as well. */
export const nameChecks = (failed: readonly FailedCheck[], clean: Cleaner): NamedCheck[] =>
  failed.slice(0, 50).map((c) => ({ name: clean(c.name).slice(0, 200), url: linkOf(c.url, clean) }));

/** A check's page. One with a secret in it is no use without it, and one cut short leads elsewhere. */
function linkOf(url: string | null, clean: Cleaner): string | null {
  return url && /^https?:\/\//.test(url) && url.length <= 1_000 && clean(url) === url ? url : null;
}
