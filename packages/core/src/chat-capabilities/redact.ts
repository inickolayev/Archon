/**
 * ChessWin (chesswin-factory#48): an MCP server's error text, safe to show. The SDK passes on
 * whatever the server said — URLs with `?token=`, `user:password@` hosts, stderr with keys —
 * and that text reaches the REST API, the factory's MCP tools, `/mcp` (a chat, maybe a group in
 * Telegram) and the console. It is cleaned once, where the engine first reads it.
 */
const MAX_LENGTH = 200;
const MASK = '***';

/** Any `scheme://…` URL: query and fragment dropped, userinfo dropped. */
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s?#]*)(?:[?#][^\s]*)?/gi;
/** `Authorization: <anything up to a separator>`. */
const AUTHORIZATION = /\b(authorization)\s*[:=]\s*(?:(?:basic|bearer|token)\s+)?[^\s,;]+/gi;
/** `Bearer <token>`. */
const BEARER = /\b(bearer)\s+[^\s,;]+/gi;
/** `<name containing token|key|secret|password>` followed by `=` or `:` and a value. */
const NAMED_SECRET = /\b([\w-]*(?:token|key|secret|password|passwd)[\w-]*)(\s*[=:]\s*)[^\s,;&]+/gi;

export function redactMcpError(text: string): string {
  const cleaned = text
    .replace(URL_PATTERN, (_match, scheme: string, _userinfo, rest: string) => `${scheme}${rest}`)
    .replace(AUTHORIZATION, (_match, name: string) => `${name}: ${MASK}`)
    .replace(BEARER, (_match, name: string) => `${name} ${MASK}`)
    .replace(NAMED_SECRET, (match, name: string, separator: string) =>
      match.endsWith(MASK) ? match : `${name}${separator}${MASK}`
    );
  return cleaned.length > MAX_LENGTH ? `${cleaned.slice(0, MAX_LENGTH - 1)}…` : cleaned;
}
