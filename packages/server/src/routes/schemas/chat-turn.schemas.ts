/**
 * ChessWin (chesswin-factory#46): wire shapes of a chat's queue and turns.
 */
import { z } from '@hono/zod-openapi';

export const deliveryStateSchema = z
  .enum(['queued', 'delivered', 'merged', 'unqueued'])
  .openapi('MessageDeliveryState');

/** What happened to one user message: waiting, with the agent in a turn, or taken back. */
export const messageDeliverySchema = z
  .object({
    state: deliveryStateSchema,
    /** The turn that took the message, once one did. */
    turnId: z.string().optional(),
  })
  .openapi('MessageDelivery');

export const messageDeliveryParamsSchema = z.object({
  id: z.string(),
  messageId: z.string(),
});

/** DELETE /api/conversations/{id}/messages/{messageId}/delivery response. */
export const unqueueMessageResponseSchema = z
  .object({
    messageId: z.string(),
    delivery: messageDeliverySchema,
  })
  .openapi('UnqueueMessageResponse');

/**
 * The lists core accepts (`turn-model.ts`), restated so the schemas load no database code;
 * `api.chat-turns.test.ts` holds them equal.
 */
export const WIRE_TURN_TIERS = ['small', 'medium', 'large'] as const;
export const WIRE_TURN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** GET /api/conversations/{id}/turn response: is the chat answering, and what waits. */
export const conversationTurnStateSchema = z
  .object({
    state: z.enum(['answering', 'idle']),
    turnId: z.string().optional(),
    queued: z.number().int(),
    /** The chat's model choice; absent while the chat runs the personal default. */
    turnModel: z
      .object({
        tier: z.enum(WIRE_TURN_TIERS).optional(),
        effort: z.enum(WIRE_TURN_EFFORTS).optional(),
      })
      .optional(),
  })
  .openapi('ConversationTurnState');

/** A message's model tier and effort (chesswin-factory#46): optional, refused outside the lists. */
export const turnModelFieldsSchema = {
  tier: z.enum(WIRE_TURN_TIERS).optional().openapi({
    description: 'Model tier for this chat from now on: small, medium or large.',
  }),
  effort: z.enum(WIRE_TURN_EFFORTS).optional().openapi({
    description: 'Reasoning effort for this chat from now on: low, medium, high, xhigh or max.',
  }),
};
