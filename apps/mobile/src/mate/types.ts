/**
 * Shared shapes of the phone's own Mate brain (MATE-L1). No React, no native — see `README.md`.
 */

/** What the small on-device model decides for one utterance. */
export type RouteKind = 'reply' | 'pc_task' | 'pc_tool' | 'remember';

export const ROUTE_KINDS: readonly RouteKind[] = ['reply', 'pc_task', 'pc_tool', 'remember'];

/** A validated routing decision. `say` is always non-empty: it is what gets spoken. */
export interface Route {
  route: RouteKind;
  say: string;
  /** pc_task / pc_tool / remember: the self-contained text for the PC. */
  task?: string;
  /** pc_tool: the PC tool's name (`^[a-z][a-z0-9_]{1,47}$`). */
  tool?: string;
  /** pc_task: a long job for the board (triage card) instead of a chat message. */
  board?: boolean;
}

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/** One line of the talk the phone keeps (the talk lives on the phone; the PC only gets results). */
export interface Turn {
  role: 'user' | 'assistant';
  text: string;
  /** ms since the epoch */
  at: number;
}

/** A fact of the owner's brain (`user/*.md`), already trimmed by the PC. */
export interface MemoryFact {
  id: string;
  title: string;
  text: string;
  pinned: boolean;
  date?: string | null;
}

/** What Mate knows about the PC right now (one line in the prompt). */
export interface PcState {
  online: boolean;
  /** Cards running on the board. */
  working?: number;
  /** Things waiting for the owner's tap (approvals / questions). */
  waiting?: number;
}
