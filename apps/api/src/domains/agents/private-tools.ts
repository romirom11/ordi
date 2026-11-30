/**
 * Tools whose calls stay out of the run log (content plan 2026-11-30-001).
 *
 * Everyone who reads a task reads its runs, a guest of the project included,
 * and the run log carries each tool's arguments and the start of its result.
 * The brand tools carry the brand card, which a guest may never read: their
 * arguments (update_brand's are card content) and their results are recorded
 * as a neutral line, with the tool's name and nothing else.
 *
 * The publication tools (U4) are kept out the same way: their arguments and
 * results carry a publication's text, which a guest reads only from review
 * on and never as a draft, and the text-check warnings, which quote the
 * brand card's bans. A line names a publication only by its id.
 *
 * The idea tools (U5) are kept out too: an idea is working material a guest
 * of the project never sees, and the rubric balance lists the topics of
 * publications without a rubric, drafts among them.
 * The media library tools (U6) too: the library is the team's and a guest
 * never sees it, and their results carry asset titles and tags.
 *
 * The CRM touch tools (U7) are kept out too: link_content_to_lead and
 * list_lead_touches carry a publication's topic and links, and
 * log_lead_reply carries a prospect's own words, a DM included. Their lines
 * are neutral: no id and no text, not even the publication's or the lead's.
 *
 * Pure, so the worker and the API share it: the worker keeps the result of
 * such a call out of what it sends, and the API (run-events.ts) rewrites the
 * events again before they are stored or streamed, whoever sent them.
 */

const LINES: Record<string, (input: unknown) => string> = {
  list_brands: () => 'listed brands',
  get_brand: (input) => {
    const ref = typeof (input as { brand?: unknown } | null)?.brand === 'string' ? (input as { brand: string }).brand.trim() : '';
    // An id names nothing; a name is the brand's, so it is left out.
    return /^[0-9a-hjkmnp-tv-z]{26}$/i.test(ref) ? `read brand ${ref}` : 'read a brand';
  },
  update_brand: () => 'proposed a brand change',
  list_content: () => 'listed publications',
  get_content: (input) => byId(input, 'read publication', 'read a publication'),
  create_content: () => 'created a publication',
  update_content: (input) => byId(input, 'changed publication', 'changed a publication'),
  upsert_content: () => 'wrote a publication by key',
  submit_for_review: (input) => byId(input, 'submitted publication', 'submitted a publication'),
  mark_published: (input) => byId(input, 'marked published publication', 'marked a publication published'),
  duplicate_content: (input) => byId(input, 'copied publication', 'copied a publication'),
  list_ideas: () => 'listed ideas',
  create_idea: () => 'added an idea',
  idea_to_content: (input) => byId(input, 'made a publication of idea', 'made a publication of an idea'),
  get_rubric_balance: () => 'read a rubric balance',
  link_content_to_lead: (input) => ((input as { unlink?: unknown } | null)?.unlink === true
    ? 'unlinked a publication from the CRM'
    : 'linked a publication to the CRM'),
  list_lead_touches: () => 'listed social touches',
  log_lead_reply: () => "logged a lead's reply",
  upload_asset: () => 'uploaded a media asset',
  list_assets: () => 'listed media assets',
  attach_asset_to_content: (input) => byId(input, 'attached media to publication', 'attached media to a publication'),
  detach_asset_from_content: (input) => byId(input, 'detached media from publication', 'detached media from a publication'),
};

const ID = /^[0-9a-hjkmnp-tv-z]{26}$/i;

/** "<verb> <id>" when the call names its publication by an id, else the line without one. */
function byId(input: unknown, verb: string, otherwise: string): string {
  const id = typeof (input as { id?: unknown } | null)?.id === 'string' ? (input as { id: string }).id.trim() : '';
  return ID.test(id) ? `${verb} ${id}` : otherwise;
}

/** The tool's own name, whatever the runtime prefixed it with (`mcp__ordi__get_brand`). */
function baseName(name: string): string {
  const parts = name.split('__');
  return parts[parts.length - 1] ?? name;
}

/** Is this one of the tools whose calls stay out of the log? */
export function isPrivateTool(name: unknown): boolean {
  return typeof name === 'string' && baseName(name) in LINES;
}

/** A line this module wrote: the worker's, which the API keeps as it is. */
const WRITTEN = new RegExp(`^(${[
  'listed brands', 'read a brand', 'read brand [0-9a-hjkmnp-tv-z]{26}', 'proposed a brand change',
  'listed publications', 'created a publication', 'wrote a publication by key',
  '(?:read|changed|submitted|marked published|copied) publication [0-9a-hjkmnp-tv-z]{26}',
  'read a publication', 'changed a publication', 'submitted a publication', 'marked a publication published', 'copied a publication',
  'listed ideas', 'added an idea', 'made a publication of idea [0-9a-hjkmnp-tv-z]{26}', 'made a publication of an idea', 'read a rubric balance',
  'linked a publication to the CRM', 'unlinked a publication from the CRM', 'listed social touches', "logged a lead's reply",
  'uploaded a media asset', 'listed media assets',
  '(?:attached media to|detached media from) publication [0-9a-hjkmnp-tv-z]{26}',
  'attached media to a publication', 'detached media from a publication',
].join('|')})$`, 'i');

/** The line that stands for such a call's arguments, or null for any other tool. */
export function privateToolLine(name: unknown, input: unknown): string | null {
  if (typeof name !== 'string') return null;
  const line = LINES[baseName(name)];
  if (!line) return null;
  return typeof input === 'string' && WRITTEN.test(input) ? input : line(input);
}

/** What stands for such a call's result. */
export const PRIVATE_RESULT_TEXT = 'The result is not kept in the run log: it holds a brand card, a publication, an idea, a lead\'s words or the media library.';
