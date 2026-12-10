import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SuperAgentConversations, setConversationStores } from '../gateway/super-agent.ts';
import type { ChatStore, StoredChat, VersionedChat } from '../src/contracts/agent-conversations.ts';
import { fixture } from './fixtures.ts';

describe('OPEND-6708: SuperAgentConversations read coalescing and lightweight summary listing', () => {
  it('coalesces concurrent get(id) calls, preserves chatBases for racing writes, and uses listForSummary() for sidebar listing', () => fixture(async store => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    const storedChat: StoredChat = {
      id: chatId,
      title: 'Multi-turn Game',
      intent: 'game',
      engine: 'codex',
      model: 'gpt-5',
      permissionMode: 'auto',
      state: 'idle',
      createdAt: 1000,
      updatedAt: 2000,
      artifacts: [],
      messages: [
        { id: 'u1', role: 'user', text: 'Build a game', createdAt: 1001 },
        { id: 't1', role: 'tool', text: 'huge tool payload', createdAt: 1002 },
        { id: 'a1', role: 'assistant', text: 'Done!', createdAt: 1003 },
      ],
    };

    let readCalls = 0;
    let fullListCalls = 0;
    let summaryListCalls = 0;

    const chats: ChatStore = {
      async read(id: string): Promise<VersionedChat | null> {
        if (id !== chatId) return null;
        readCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 20));
        return { chat: structuredClone(storedChat), version: 1 };
      },
      async list(): Promise<VersionedChat[]> {
        fullListCalls += 1;
        return [{ chat: structuredClone(storedChat), version: 1 }];
      },
      async listForSummary(): Promise<VersionedChat[]> {
        summaryListCalls += 1;
        return [{
          chat: {
            ...structuredClone(storedChat),
            messages: storedChat.messages.filter(m => m.role !== 'tool' && m.role !== 'reasoning'),
          },
          version: 1,
        }];
      },
      async save() {
        return 2;
      },
      async remove() {},
    };

    setConversationStores(store.directory, {
      chats,
      preferences: { async read() { return null; }, async update(fn) { return fn(null); } },
      uploads: { async read() { return null; }, async save() {}, async claimChat() { return 'not_found'; }, async releaseChat() {} },
    });

    const service = new SuperAgentConversations(store);
    try {
      // Simulate concurrent GET /chats/:id + GET /chats/:id/stream on cold open / SPA switch.
      const [first, second] = await Promise.all([service.get(chatId), service.get(chatId)]);
      assert.equal(readCalls, 1, 'concurrent get(id) calls must coalesce into one store read');
      assert.equal(first.id, chatId);
      assert.equal(second.id, chatId);
      assert.notEqual(first, second, 'coalesced callers must not share a mutable object reference');

      // Racing get(id) with a write path (update -> changeChat -> saveChat) must preserve the stored-version base
      // on the coalesced clone so the write succeeds on the first attempt without a CHAT_SAVE_CONFLICT retry.
      let saveCalls = 0;
      const savedVersions: Array<number | null> = [];
      chats.save = async (chat, opts) => {
        saveCalls += 1;
        savedVersions.push(opts.version);
        storedChat.title = chat.title;
        return 2;
      };
      const [racedGet, updated] = await Promise.all([
        service.get(chatId),
        service.update(chatId, { title: 'Renamed While Reading' }),
      ]);
      assert.equal(readCalls, 2, 'concurrent get + update should share a single extra store read');
      assert.equal(saveCalls, 1, 'coalesced write waiter must save on the first attempt without CHAT_SAVE_CONFLICT');
      assert.deepEqual(savedVersions, [1]);
      assert.equal(racedGet.id, chatId);
      assert.equal(updated.title, 'Renamed While Reading');

      // Sidebar listing must use lightweight listForSummary() instead of full list().
      const summaries = await service.list();
      assert.equal(summaryListCalls, 1);
      assert.equal(fullListCalls, 0);
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0].id, chatId);
      assert.equal(summaries[0].messageCount, 2, 'non-tool message count must stay exact');
    } finally {
      await service.close();
    }
  }));
});
