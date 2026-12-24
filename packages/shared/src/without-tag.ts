/**
 * Text without a tag that ordi itself writes around it, so what somebody
 * typed can neither close the block nor open another. Taken out until none is
 * left: removing one from "</t</t>ag>" would otherwise make the next.
 */
export function withoutTag(text: string, tag: string): string {
  const pattern = new RegExp(`<\\s*/?\\s*${tag}\\b[^<>]*>?`, 'gi');
  let out = text;
  for (let before = ''; before !== out;) {
    before = out;
    out = out.replace(pattern, '');
  }
  return out;
}
