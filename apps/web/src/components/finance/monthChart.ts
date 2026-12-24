/** The top of the scale: the next round number at or above the tallest bar. 0 when there is nothing to draw. */
export function niceMax(value: number): number {
  if (!(value > 0)) return 0;
  const unit = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 4, 6, 8, 10].map((n) => n * unit).find((n) => n >= value)!;
}
