/**
 * The assistant's icon: ordi's own mark (assets/ordi-mark.svg), an open ring
 * with a dot in its gap, without the tile. The ring takes the text colour and
 * the dot the accent, both told apart by shape too:
 *
 * - working: the dot travels round the ring (`.mark-orbit`, index.css); where
 *   motion is reduced nothing moves, and the ring is a circle of dots instead;
 * - answer: the gap opens wider for a larger dot, with a glow round it.
 *
 * Decorative: whatever it stands in names it.
 */
import { cn } from '../ui';

export type AssistantMarkState = 'idle' | 'working' | 'answer';

const C = 12;
const R = 8.6;
/** The gap and its dot are centred at the top right, at 45°. */
const point = (deg: number) => `${(C + R * Math.cos((deg * Math.PI) / 180)).toFixed(3)} ${(C - R * Math.sin((deg * Math.PI) / 180)).toFixed(3)}`;
const [DOT_X, DOT_Y] = point(45).split(' ');
/** The ring from one side of the gap round to the other; `half` is half the gap, in degrees. */
const ring = (half: number) => `M${point(45 - half)}A${R} ${R} 0 1 1 ${point(45 + half)}`;

export function AssistantMark({ size = 16, state = 'idle', className }: { size?: number; state?: AssistantMarkState; className?: string }) {
  const answer = state === 'answer';
  // Below 16 px a line in proportion would be a blur of about a pixel.
  const stroke = size < 16 ? 3.2 : 2.7;
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} fill="none" aria-hidden
      className={cn('shrink-0 overflow-visible', state === 'working' && 'mark-orbit', className)}
    >
      {answer && <circle className="mark-dot" cx={DOT_X} cy={DOT_Y} r={7.2} opacity={0.22} />}
      {/* pathLength: seven steps between the dots of the circle that stands still. */}
      <path className="mark-ring" d={ring(answer ? 57 : 45)} pathLength={7} stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" />
      <circle className="mark-dot" cx={DOT_X} cy={DOT_Y} r={answer ? 4.3 : stroke * 0.95} />
    </svg>
  );
}
