import { describe, expect, test } from 'bun:test';
import { commandFirstPrompt, sessionCommandName } from './slash-route';
import { buildFullPrompt } from '../orchestrator/chat-context';

describe('sessionCommandName', () => {
  test('the first word of a slash message, without the slash', () => {
    expect(sessionCommandName('/prepare-task 12')).toBe('prepare-task');
    expect(sessionCommandName('  /posthog:insights now')).toBe('posthog:insights');
    expect(sessionCommandName('/compact')).toBe('compact');
  });

  test('a path or plain text is no command name', () => {
    expect(sessionCommandName('/opt/app/log.txt почему тут ошибка')).toBeUndefined();
    expect(sessionCommandName('prepare-task 12')).toBeUndefined();
    expect(sessionCommandName('/ hello')).toBeUndefined();
    expect(sessionCommandName('/')).toBeUndefined();
  });
});

describe('commandFirstPrompt', () => {
  test('without context the prompt is exactly the command', () => {
    const prompt = commandFirstPrompt(
      '/prepare-task 12',
      message => buildFullPrompt(message, undefined, undefined),
      message => buildFullPrompt(message, undefined, undefined)
    );
    expect(prompt).toBe('/prepare-task 12');
  });

  test('context goes after the command, never before it', () => {
    const prompt = commandFirstPrompt(
      '/prepare-task 12',
      message => buildFullPrompt(message, 'Issue #12: login breaks', 'user: earlier question'),
      message => buildFullPrompt(message, undefined, undefined)
    );
    expect(prompt.startsWith('/prepare-task 12\n')).toBe(true);
    expect(prompt).toContain('Issue #12: login breaks');
    expect(prompt).toContain('user: earlier question');
  });
});
