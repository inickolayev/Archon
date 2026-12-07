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
