/** When a payment reminder goes out, in words: the rule stores days counted from the due date, negative before it. */
export function reminderDay(offsetDays: number): string {
  if (offsetDays === 0) return 'On the due date';
  const n = Math.abs(offsetDays);
  return `${n} ${n === 1 ? 'day' : 'days'} ${offsetDays < 0 ? 'before' : 'after'} the due date`;
}
