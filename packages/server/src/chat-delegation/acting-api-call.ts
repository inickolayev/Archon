/**
 * ChessWin (chesswin-factory#47): the REST API, called in process for the person of a chat
 * turn — what the agent's chat tools run on.
 *
 * The factory MCP forwards its caller's credentials to the same routes; a chat turn has no
 * credentials to forward, and putting the person's token into the agent's environment is
 * exactly what must not happen. Instead the identity is bound to each Request object the
 * server builds here (`actAsUserInProcess`), so every route authorizes the call as it would
 * that person's token — no more — and no token exists.
 */
import type { User } from '@archon/core';
import * as userDb from '@archon/core/db/users';
import type { ApiCall, InProcessApp } from '../mcp/api-client';
import { actAsUserInProcess } from '../routes/api-request-auth';
import { markSentByChat } from './sent-by-chat';

/** Who the calls are made for, and the chat that makes them. */
export interface ActingCaller {
  userId: string;
  conversationDbId: string;
}

export function createActingApiCall(app: InProcessApp, caller: ActingCaller): ApiCall {
  let role: Promise<User['role']> | undefined;
  const roleOf = async (): Promise<User['role']> => {
    const user = await userDb.getUserById(caller.userId);
    if (user === null) throw new Error(`Пользователь хода ${caller.userId} не найден`);
    return user.role;
  };

  return async (method, path, options = {}) => {
    const url = new URL(path, 'http://archon.internal');
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const init: RequestInit =
      options.body === undefined
        ? { method }
        : {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(options.body),
          };
    const request = new Request(url.toString(), init);
    role ??= roleOf();
    actAsUserInProcess(request, { userId: caller.userId, role: await role, viaToken: true });
    markSentByChat(request, caller.conversationDbId);

    const response = await app.request(request);
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text === '' ? null : JSON.parse(text);
    } catch {
      // Not JSON: keep the text so the error reaches the agent as the API wrote it.
    }
    return { status: response.status, ok: response.ok, data };
  };
}
