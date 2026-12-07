/**
 * `/<name> <arguments>` in chat, where `<name>` is a skill or command of the chat's session,
 * goes to the runtime unwrapped: the runtime runs a slash command only when the prompt
 * starts with it, and the chat's usual wrapping (`## User Message`, thread context) would
 * bury it. Context still reaches the agent, after the command.
 */

/** A slash command name as the runtime spells skills: no slash, no spaces, maybe `plugin:`. */
const COMMAND_NAME = /^\/([A-Za-z0-9][\w.:-]*)(?:\s|$)/;

/** The name `message` invokes, or undefined when it does not start with a command name. */
export function sessionCommandName(message: string): string | undefined {
  return COMMAND_NAME.exec(message.trim())?.[1];
}

const COMMAND_ABOVE = 'The request is the slash command at the top of this message.';

/**
 * The prompt for a session command: the command first, then whatever context the turn's own
 * prompt builder would have wrapped around a message. `promptFor(message)` is that builder
 * with the turn's context, `barePromptFor(message)` the same builder with none; when they
 * agree there is nothing to add and the prompt is the command alone.
 */
export function commandFirstPrompt(
  command: string,
  promptFor: (message: string) => string,
  barePromptFor: (message: string) => string
): string {
  const withContext = promptFor(COMMAND_ABOVE);
  if (withContext === barePromptFor(COMMAND_ABOVE)) return command;
  return `${command}\n\n---\n\n${withContext.trim()}`;
}
