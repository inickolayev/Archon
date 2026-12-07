/**
 * ChessWin (chesswin-factory#47): the tools a chat drives other chats with — one registry for
 * the agent and for the factory's MCP, and the agent's side of it on a stand-in for the server.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { TURN_EFFORTS, TURN_TIERS } from '../orchestrator/turn-model';
import {
  buildChatDelegationTools,
  CHAT_TOOL_SPECS,
  type ChatCaller,
  type ChatOperations,
} from './chat-delegation';

const caller: ChatCaller = {
  userId: 'user-1',
  conversationDbId: 'conv-db-coordinator',
  platformConversationId: 'web-coordinator',
};

interface Recorded {
  op: keyof ChatOperations;
  input: unknown;
  caller: ChatCaller;
}

/** A stand-in for the server: records each call and answers with what `answers` says. */
function fakeOperations(
  answers: Partial<Record<keyof ChatOperations, (input: unknown) => unknown>> = {}
): { ops: ChatOperations; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const op =
    (name: keyof ChatOperations) =>
    async (input: unknown, who: ChatCaller): Promise<unknown> => {
      calls.push({ op: name, input, caller: who });
      const answer = answers[name];
      return answer === undefined ? { ok: true } : answer(input);
    };
  return {
    calls,
    ops: {
      listProjects: op('listProjects'),
      list: op('list'),
      create: op('create'),
      send: op('send'),
      read: op('read'),
      state: op('state'),
      stop: op('stop'),
      unqueue: op('unqueue'),
    },
  };
}

function toolsByName(ops: ChatOperations) {
  return new Map(buildChatDelegationTools(ops, caller).map(tool => [tool.name, tool]));
}

async function callTool(ops: ChatOperations, name: string, input: Record<string, unknown>) {
  const tool = toolsByName(ops).get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return JSON.parse(await tool.handler(input)) as unknown;
}

describe('the registry of chat tools', () => {
  test('names the operations the agent and the factory MCP share', () => {
    expect(Object.keys(CHAT_TOOL_SPECS).sort()).toEqual(
      [
        'create_conversation',
        'get_conversation_state',
        'get_messages',
        'list_conversations',
        'list_projects',
        'send_message',
        'stop_turn',
        'unqueue_message',
      ].sort()
    );
  });

  test('a new chat takes project, branch and its base, title, model, effort and first message', () => {
    const input = z.object(CHAT_TOOL_SPECS.create_conversation.input);
    const parsed = input.parse({
      codebaseId: 'cb-streti',
      branch: 'feat/x',
      fromBranch: 'main',
      title: 'Разработчик',
      tier: 'small',
      effort: 'low',
      message: 'на какой ты ветке?',
    });
    expect(parsed).toEqual({
      codebaseId: 'cb-streti',
      branch: 'feat/x',
      fromBranch: 'main',
      title: 'Разработчик',
      tier: 'small',
      effort: 'low',
      message: 'на какой ты ветке?',
    });
  });

  test('model tier and effort are the lists #46 keeps, not copies of them', () => {
    for (const name of ['create_conversation', 'send_message'] as const) {
      const shape = CHAT_TOOL_SPECS[name].input;
      expect(z.toJSONSchema(shape.tier)).toMatchObject({ enum: [...TURN_TIERS] });
      expect(z.toJSONSchema(shape.effort)).toMatchObject({ enum: [...TURN_EFFORTS] });
    }
    expect(() =>
      z.object(CHAT_TOOL_SPECS.send_message.input).parse({
        conversationId: 'web-1',
        message: 'x',
        tier: 'huge',
      })
    ).toThrow();
  });

  test('list_conversations can narrow to the chats this chat created', () => {
    const parsed = z
      .object(CHAT_TOOL_SPECS.list_conversations.input)
      .parse({ children: true, limit: 5 });
    expect(parsed).toEqual({ children: true, limit: 5 });
  });
});

describe('the agent side of the chat tools', () => {
  test('every registry entry becomes a tool with its JSON Schema', () => {
    const { ops } = fakeOperations();
    const tools = toolsByName(ops);
    expect([...tools.keys()].sort()).toEqual(Object.keys(CHAT_TOOL_SPECS).sort());
    const create = tools.get('create_conversation');
    expect(create?.inputSchema).toMatchObject({
      jsonSchema: { type: 'object', properties: { branch: { type: 'string' } } },
    });
  });

  test('Завести чат-разработчика на ветке: create, then send without waiting', async () => {
    const { ops, calls } = fakeOperations({
      create: () => ({ conversationId: 'web-dev', branch: 'feat/x', head: 'abc1234' }),
      send: () => ({
        status: 'running',
        conversationId: 'web-dev',
        messageId: 'msg-1',
        delivery: { state: 'queued' },
      }),
    });

    const created = await callTool(ops, 'create_conversation', {
      codebaseId: 'cb-streti',
      branch: 'feat/x',
      title: 'Разработчик',
      tier: 'small',
      effort: 'low',
    });
    expect(created).toEqual({ conversationId: 'web-dev', branch: 'feat/x', head: 'abc1234' });

    const sent = await callTool(ops, 'send_message', {
      conversationId: 'web-dev',
      message: 'на какой ты ветке?',
    });
    expect(sent).toMatchObject({ status: 'running', delivery: { state: 'queued' } });

    expect(calls.map(c => c.op)).toEqual(['create', 'send']);
    expect(calls[0]?.input).toEqual({
      codebaseId: 'cb-streti',
      branch: 'feat/x',
      title: 'Разработчик',
      tier: 'small',
      effort: 'low',
    });
    // Отправка без ожидания: из чата ответ приходит извещением, ход родителя не стоит.
    expect(calls[1]?.input).toEqual({
      conversationId: 'web-dev',
      message: 'на какой ты ветке?',
      waitSeconds: 0,
    });
    expect(calls.every(c => c.caller === caller)).toBe(true);
  });

  test('an explicit wait is the agent’s choice and passes as given', async () => {
    const { ops, calls } = fakeOperations();
    await callTool(ops, 'send_message', {
      conversationId: 'web-dev',
      message: 'x',
      waitSeconds: 30,
    });
    expect(calls[0]?.input).toMatchObject({ waitSeconds: 30 });
  });

  test('Чат в другом проекте: the project passes through, a refusal reaches the agent', async () => {
    const { ops, calls } = fakeOperations({
      create: input => {
        if ((input as { codebaseId?: string }).codebaseId === 'cb-unknown') {
          throw new Error('Codebase not found');
        }
        return { conversationId: 'web-b' };
      },
    });
    expect(await callTool(ops, 'create_conversation', { codebaseId: 'cb-other' })).toEqual({
      conversationId: 'web-b',
    });
    expect(calls[0]?.input).toEqual({ codebaseId: 'cb-other' });
    await expect(
      callTool(ops, 'create_conversation', { codebaseId: 'cb-unknown' })
    ).rejects.toThrow('Codebase not found');
  });

  test('Остановить ход дочернего чата: stop_turn and unqueue_message reach the server', async () => {
    const { ops, calls } = fakeOperations({
      stop: () => ({ stopped: true, turnId: 'turn-1' }),
      unqueue: () => ({ unqueued: true }),
    });
    expect(await callTool(ops, 'stop_turn', { conversationId: 'web-dev' })).toEqual({
      stopped: true,
      turnId: 'turn-1',
    });
    await callTool(ops, 'unqueue_message', { conversationId: 'web-dev', messageId: 'msg-2' });
    expect(calls.map(c => [c.op, c.input])).toEqual([
      ['stop', { conversationId: 'web-dev' }],
      ['unqueue', { conversationId: 'web-dev', messageId: 'msg-2' }],
    ]);
  });

  test('reading, state and listing go to their operations', async () => {
    const { ops, calls } = fakeOperations();
    await callTool(ops, 'get_messages', { conversationId: 'web-dev', limit: 5 });
    await callTool(ops, 'get_conversation_state', { conversationId: 'web-dev' });
    await callTool(ops, 'list_conversations', { children: true });
    await callTool(ops, 'list_projects', {});
    expect(calls.map(c => c.op)).toEqual(['read', 'state', 'list', 'listProjects']);
  });

  test('input outside the schema is refused before any operation', async () => {
    const { ops, calls } = fakeOperations();
    await expect(callTool(ops, 'stop_turn', {})).rejects.toThrow();
    await expect(
      callTool(ops, 'create_conversation', { codebaseId: 'cb', effort: 'extreme' })
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
