/**
 * `PcPort` over the bridge client: the two doors a routed task goes through. Kept free of React and native modules so
 * the choices (one stable "Mate" chat, a stale chat is replaced once, the board is read from the PC) are unit-tested
 * with a fake client.
 */
import type { BridgeClient } from '../bridge/client';
import type { PcPort } from './dispatch';

/** The one persistent value the port needs: which PC chat is "Mate (phone)". */
export interface ChatSlot {
  get(): Promise<string | null>;
  set(chatId: string | null): Promise<void>;
}

export interface PcPortDeps {
  client: () => Pick<BridgeClient, 'newChat' | 'send' | 'kanban' | 'kanbanCreate'>;
  online: () => boolean;
  chat: ChatSlot;
}

const isGone = (err: unknown): boolean => {
  const s = (err as { status?: unknown } | null)?.status;
  return s === 404;
};

export function bridgePcPort(deps: PcPortDeps): PcPort {
  let creating: Promise<string> | null = null;

  const ensureChat = async (fresh = false): Promise<string> => {
    if (!fresh) {
      const known = await deps.chat.get();
      if (known) return known;
    }
    if (!creating) {
      creating = (async () => {
        const { chatId } = await deps.client().newChat();
        await deps.chat.set(chatId);
        return chatId;
      })().finally(() => {
        creating = null;
      });
    }
    return creating;
  };

  return {
    online: deps.online,

    async sendText(text, id) {
      let chatId = await ensureChat();
      try {
        await deps.client().send(chatId, text, id);
      } catch (err) {
        // The chat vanished on the PC (history cleaned): one new chat, one retry. Anything else is the caller's.
        if (!isGone(err)) throw err;
        chatId = await ensureChat(true);
        await deps.client().send(chatId, text, id);
      }
    },

    async createCard(title, body, id) {
      // `status=triage` keeps the payload small; the answer still names the board the PC treats as active.
      const page = await deps.client().kanban({ status: 'triage' });
      if (!page.board) throw Object.assign(new Error('the PC has no task board'), { status: 404 });
      // The outbox id is the idempotency key: after a crash between the create and the outbox ack, the repeat
      // gets the first card back (`duplicate: true`) instead of a second one.
      await deps.client().kanbanCreate(page.board, { title, body, triage: true, idempotency_key: id });
    },
  };
}
