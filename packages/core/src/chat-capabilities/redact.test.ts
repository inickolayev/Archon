import { describe, expect, test } from 'bun:test';
import { redactMcpError } from './redact';

describe('redactMcpError', () => {
  test('a URL keeps its host and path, never its query or userinfo', () => {
    const out = redactMcpError(
      'SSE error: Non-200 status code (401) from https://mcp.example.com/sse?token=abc123&team=core'
    );
    expect(out).toBe('SSE error: Non-200 status code (401) from https://mcp.example.com/sse');
    expect(
      redactMcpError('connect to postgres://factory:s3cr3t@db.internal:5432/chesswin failed')
    ).toBe('connect to postgres://db.internal:5432/chesswin failed');
  });

  test('credentials in stderr are masked', () => {
    const out = redactMcpError(
      'MCP error -32000: Connection closed. stderr: GITHUB_TOKEN=ghp_1234567890abcdef ' +
        'api_key=sk-live-999 client_secret: shh password=hunter2'
    );
    expect(out).not.toContain('ghp_1234567890abcdef');
    expect(out).not.toContain('sk-live-999');
    expect(out).not.toContain('shh');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('GITHUB_TOKEN=***');
    expect(out).toContain('password=***');
  });

  test('bearer tokens and Authorization headers are masked', () => {
    const out = redactMcpError(
      'request failed with Authorization: Basic dXNlcjpwYXNz; retry with Bearer eyJhbGciOiJIUzI1NiJ9.e30.x'
    );
    expect(out).not.toContain('dXNlcjpwYXNz');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).toContain('Authorization: ***');
    expect(out).toContain('Bearer ***');
  });

  test('the text is capped at 200 characters', () => {
    const out = redactMcpError(`spawn failed: ${'x'.repeat(500)}`);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith('…')).toBe(true);
  });

  test('an ordinary error is left as it is', () => {
    expect(redactMcpError('connect ECONNREFUSED 127.0.0.1:5432')).toBe(
      'connect ECONNREFUSED 127.0.0.1:5432'
    );
  });
});
