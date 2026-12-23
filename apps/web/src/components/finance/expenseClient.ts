/**
 * The client of an expense when its project changes. One a project filled in
 * goes with that project; one the person picked stays.
 */
export function clientForProject(p: {
  companyId: string;
  /** Null: an expense opened for correction, where the client counts as the project's when it is the project's client. */
  filledByProject: boolean | null;
  from?: { companyId?: string | null };
  to?: { companyId?: string | null };
}): { companyId: string; filledByProject: boolean } {
  const filled = p.filledByProject ?? p.from?.companyId === p.companyId;
  if (p.companyId && !filled) return { companyId: p.companyId, filledByProject: false };
  return { companyId: p.to?.companyId ?? '', filledByProject: true };
}
