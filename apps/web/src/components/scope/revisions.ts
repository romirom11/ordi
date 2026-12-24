import type { ProjectScope } from './data';

/** "2 of 3 rounds of revisions used"; null where there is nothing to say. A guest is not told how many are used. */
export function revisionsText(scope: NonNullable<ProjectScope['scope']>, t: (key: string) => string): string | null {
  const used = scope.revisionsUsed;
  if (scope.revisions === null) return used ? t('scope.revisionsCounted').replace('{used}', String(used)) : null;
  if (used === undefined) return `${t('scope.revisions')}: ${scope.revisions}`;
  return t('scope.revisionsUsed').replace('{used}', String(used)).replace('{agreed}', String(scope.revisions));
}
