/**
 * How much each kind matters, 0 to 100, in one place, so a new check is put
 * among the others and not beside them. The order: a client who waits, a deal
 * that slips, a colleague's work, content. Within it what is due tomorrow
 * stands above what is merely slow, for tomorrow it is too late.
 *
 * 90-100  Money that is owed or was never billed, when it is large (hours,
 *         overdue invoices, work past a project's budget). It outranks everything.
 * 80-89   A client is waiting for us, or has said yes.
 * 60-79   A deal is slipping; money that is owed but small belongs here too.
 * 50-59   Due by the next working day: a task, then a publication.
 * 40-49   Slow: a lead gone quiet, a task nobody closes.
 * 30-39   Worth a look this week.
 *
 * Two of one kind differ by a few points at most, never enough to leave its
 * band. An amount of money decides nothing across currencies: 12 000 UAH is
 * not more than 5 000 EUR.
 *
 * One kind grows past its band: a client who waits for an answer. The engine
 * halves what was shown for three days and left, then takes a third (weight()
 * in engine.ts), which is right for advice and wrong for a person who still
 * waits. So its score is multiplied by at least what the engine will divide
 * by. The two cancel for a card shown every day, and it stays where it began;
 * one that waited unseen rises. Two of a kind a day leave room for the rest.
 */

/** `base` and up to `spread` more, by how far `share` (0 to 1) goes. */
const within = (base: number, spread: number, share: number): number => base + Math.round(spread * Math.min(1, Math.max(0, share)));

export const SCORE = {
  dealWonNoProject: 80,
  /** Work about to be done for free. Nobody has put a price on it yet, so it opens its band. */
  requestOutsideScope: 90,
  requestUnclear: 48,
  /** By its total against the usual invoice in its currency. Agreed money with no invoice: a usual one or more is large. */
  acceptedNotInvoiced: (share: number) => (share >= 1 ? within(90, 6, (share - 1) / 2) : within(62, 14, share)),
  /**
   * By how far over it is (1.2: a fifth more than there is), which compares
   * across currencies and hours. Used up, every further hour is given away.
   * A forecast can still be acted on tomorrow, so it stays below a client who
   * waits, unless it says half as much again. Three quarters used is progress:
   * worth a look, and hardly that when the forecast says it is enough.
   */
  budgetUsedUp: (share: number) => within(90, 10, (share - 1) / 0.5),
  budgetForecastOver: (share: number) => (share >= 1.5 ? 90 : within(70, 9, (share - 1) / 0.5)),
  budgetHigh: (enough: boolean) => (enough ? 34 : 48),
  /**
   * By the working days since they wrote. The card comes on the second, so on
   * the n-th it has been shown n-1 times at most, and is divided by n-2. A
   * deal has money in it: above a lead.
   */
  unanswered: (kind: 'lead' | 'deal', workingDays: number) => (kind === 'deal' ? 88 : 84) * Math.max(1, workingDays - 2),
  /** By the stage's probability, 0 to 100: the nearer to a yes, the more there is to lose. */
  dealStalled: (probability: number) => within(62, 10, probability / 100),
  /** By the lead's own score, 0 to 100. */
  leadStalled: (score: number) => within(42, 4, score / 100),
  taskDueNotStarted: (urgent: boolean) => (urgent ? 59 : 57),
  taskStuckInReview: (late: boolean) => (late ? 49 : 47),
  contentInReview: 55,
  contentDraft: 53,
  contentEmptyWeek: 32,
} as const;
