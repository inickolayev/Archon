import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatStream } from './ChatStream';
import { StreamContextProvider } from '../lib/stream-context';
import type { Message } from '../primitives/message';

const message = (overrides: Partial<Message> = {}): Message => ({
  id: 'm1',
  role: 'assistant',
  content: '',
  timestamp: '2026-10-02T10:00:00.000Z',
  toolCalls: [],
  error: null,
  category: null,
  dispatch: null,
  workflowResult: null,
  nodeText: null,
  engineNotice: false,
  userId: null,
  files: [],
  ...overrides,
});

const render = (messages: Message[], showTools: boolean): string =>
  renderToStaticMarkup(
    <StreamContextProvider value={{ runStartedAt: '2026-10-02T09:59:00.000Z' }}>
      <ChatStream messages={messages} showTools={showTools} />
    </StreamContextProvider>
  );

describe('ChatStream empty messages', () => {
  test('an empty agent message does not render a bubble while its tool call remains visible', () => {
    const html = render(
      [
        message({
          toolCalls: [{ name: 'Bash', input: { command: 'x'.repeat(400) } }],
        }),
      ],
      true
    );

    expect(html).not.toContain('>Agent<');
    expect(html).toContain('>Tool<');
    expect(html).toContain('Bash');
    expect(html).toContain('aria-expanded="false"');
  });

  test('an agent message with text still renders its bubble', () => {
    expect(render([message({ content: 'working' })], true)).toContain('>Agent<');
  });

  test('an error-only agent message still renders its error', () => {
    expect(render([message({ error: { message: 'provider failed' } })], true)).toContain(
      'provider failed'
    );
  });
});

// ChessWin (chesswin-factory#46): the server saves a restart notice as an answer in the chat.
describe('ChatStream — after a server restart', () => {
  test('«ход продолжен после перезапуска» is shown in the conversation, not hidden as chatter', () => {
    const html = render(
      [
        message({
          category: 'chat_turn_restart',
          content: '↻ Ход продолжен после перезапуска сервера.',
        }),
      ],
      false
    );
    expect(html).toContain('Ход продолжен после перезапуска сервера.');
  });
});
