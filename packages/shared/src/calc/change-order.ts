/** After "the project": its name in the document's quotation marks, or nothing when it is not to be named. */
export const quotedProject = (name: string | null | undefined, language: string): string => (name ? (language === 'uk' ? ` «${name}»` : ` “${name}”`) : '');

/**
 * How a change order moves the project's end, in the document's words: "5 days
 * later, on 15 January 2027". One text for the public page, the PDF and the
 * email. Null when the end does not move.
 */
export function changeEndText(change: { days: number | null; endDate: string | null }, language: string): string | null {
  if (!change.days) return null;
  const uk = language === 'uk';
  const days = new Intl.NumberFormat(uk ? 'uk-UA' : 'en-GB', { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(change.days);
  const date = change.endDate && new Intl.DateTimeFormat(uk ? 'uk-UA' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${change.endDate}T00:00:00Z`));
  if (uk) return `на ${days} пізніше${date ? `, ${date}` : ''}`;
  return `${days} later${date ? `, on ${date}` : ''}`;
}
