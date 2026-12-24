/**
 * Conversations that do not exist yet. Each has a name of its own until the
 * server gives it an id, so its draft, its message on the way and a message
 * that failed never mix with those of the next one. One of them is what the
 * panel shows as "a new conversation".
 */

export interface NewChats {
  /** The one "New conversation" shows. */
  current: string;
  /** Others whose first message failed: the text waits in their drafts. */
  unsent: readonly string[];
  /** Places – these names and conversation ids alike – with a message on its way. */
  sending: readonly string[];
}

/** How many names a reload looks for drafts under. */
const SCANNED = 10;
const nameOf = (n: number) => (n === 1 ? 'new' : `new-${n}`);

function freeName(s: NewChats): string {
  for (let n = 1; ; n += 1) {
    const name = nameOf(n);
    if (name !== s.current && !s.unsent.includes(name) && !s.sending.includes(name)) return name;
  }
}

/** After a reload: whatever was being written comes back, the first of them on screen. */
export function restoreNewChats(hasDraft: (name: string) => boolean): NewChats {
  const [current = nameOf(1), ...unsent] = Array.from({ length: SCANNED }, (_, i) => nameOf(i + 1)).filter(hasDraft);
  return { current, unsent, sending: [] };
}

/** "New conversation": the one being written, unless it is on its way or empty while an unsent one waits. */
export function startNew(s: NewChats, hasDraft: (name: string) => boolean): NewChats {
  const [next, ...rest] = s.unsent;
  if (!s.sending.includes(s.current) && (next === undefined || hasDraft(s.current))) return s;
  return { ...s, current: next ?? freeName(s), unsent: rest };
}

/** Back to this unsent one; what was being written in the current one waits its turn. */
export function showNew(s: NewChats, name: string, hasDraft: (name: string) => boolean): NewChats {
  if (name === s.current) return s;
  const kept = hasDraft(s.current) && !s.sending.includes(s.current) ? [s.current] : [];
  return { ...s, current: name, unsent: [...s.unsent.filter((n) => n !== name), ...kept] };
}

export function sendStarted(s: NewChats, place: string): NewChats {
  return { ...s, sending: [...s.sending, place] };
}

/** `unsent`: a new conversation's first message failed, and its text went back to its draft. */
export function sendEnded(s: NewChats, place: string, unsent = false): NewChats {
  return {
    ...s,
    sending: s.sending.filter((p) => p !== place),
    unsent: unsent && place !== s.current && !s.unsent.includes(place) ? [...s.unsent, place] : s.unsent,
  };
}
