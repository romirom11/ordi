/**
 * Where each conversation was left, so moving between them loses no place.
 * At the end it follows the answer as it is written; scrolled up, it stays
 * where the person is reading, until they write something themselves. Answers
 * whether the end is on screen.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Conversation → its scroll position. None: at the end. Outlives the panel, not the page. */
const left = new Map<string, number>();
/** This close to the end still counts as the end. */
const NEAR_END = 32;

export function useThreadScroll({ content, conversationId, ready, unseen, messageId, sending }: {
  /** What scrolls is its parent: a ref to that one is not set yet when the thread mounts inside it. */
  content: RefObject<HTMLElement | null>;
  conversationId: string | null;
  /** Its messages are drawn. */
  ready: boolean;
  /** An answer came while they were elsewhere: the end is what they open it for. */
  unseen: boolean;
  /** The message to open it at, from a search. */
  messageId: string | null;
  /** A message is on its way from its composer. One written on another device moves nothing here. */
  sending: boolean;
}): boolean {
  const [atEnd, setAtEnd] = useState(false);
  const following = useRef(true);
  const toEnd = () => { const el = content.current?.parentElement; if (el) el.scrollTop = el.scrollHeight; };

  useLayoutEffect(() => {
    const body = content.current;
    const el = body?.parentElement;
    if (!ready || !conversationId || !el || !body) return;
    const found = messageId ? body.querySelector<HTMLElement>(`[data-message="${CSS.escape(messageId)}"]`) : null;
    const place = unseen ? undefined : left.get(conversationId);
    if (found) el.scrollTop += found.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    else if (place !== undefined) el.scrollTop = place;
    else toEnd();
    const settle = () => {
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END;
      if (following.current) left.delete(conversationId);
      else left.set(conversationId, el.scrollTop);
      setAtEnd(following.current);
    };
    settle();
    el.addEventListener('scroll', settle, { passive: true });
    const grown = new ResizeObserver(() => { if (following.current) toEnd(); settle(); });
    grown.observe(body);
    grown.observe(el);
    return () => { el.removeEventListener('scroll', settle); grown.disconnect(); };
    // Placed once, as it opens: an answer read on the way changes `unseen`, not the place.
  }, [ready, conversationId, messageId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (ready && sending) { following.current = true; toEnd(); }
  }, [ready, sending]); // eslint-disable-line react-hooks/exhaustive-deps
  return atEnd;
}
