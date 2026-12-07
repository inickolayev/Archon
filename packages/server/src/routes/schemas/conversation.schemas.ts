/**
 * Zod schemas for conversation and message API endpoints.
 */
import { z } from '@hono/zod-openapi';
import { messageDeliverySchema, turnModelFieldsSchema } from './chat-turn.schemas';
import { conversationRowSchema } from '@archon/core/schemas/conversation';
import { messageRowSchema } from '@archon/core/schemas/message';
import { MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES } from '../../uploads/attachments';

/** A conversation record (wire shape with ISO string dates). */
export const conversationSchema = conversationRowSchema
  .extend({
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    deleted_at: z.string().datetime().nullable(),
    last_activity_at: z.string().datetime().nullable(),
    // ChessWin (chesswin-factory#47): the chat that created this one, when a chat did.
    parent_conversation_id: z.string().nullable().optional(),
  })
  .openapi('Conversation');

/** GET /api/conversations query params. */
export const listConversationsQuerySchema = z.object({
  platform: z.string().optional(),
  codebaseId: z.string().optional(),
  // 'true' narrows every platform to the caller's own conversations when an
  // identity resolves (always, where conversations are private). Enum makes the
  // boolean contract explicit (the handler treats only 'true' as on).
  mine: z.enum(['true', 'false']).optional(),
  // ChessWin (chesswin-factory#47): only the chats this chat (its row id) created.
  parentId: z.string().optional(),
});

/** GET /api/conversations response. */
export const conversationListResponseSchema = z
  .array(conversationSchema)
  .openapi('ConversationListResponse');

/** Path params for routes with :id (platform conversation ID). */
export const conversationIdParamsSchema = z.object({ id: z.string() });

/** POST /api/conversations request body. Uses strict() to reject unknown fields (e.g. conversationId). */
export const createConversationBodySchema = z
  .object({
    codebaseId: z.string().optional(),
    message: z.string().optional(),
    // ChessWin: the chat's working branch, made before the chat answers (chesswin-factory#45).
    branch: z.string().min(1).optional(),
    fromBranch: z.string().min(1).optional(),
    // ChessWin (chesswin-factory#46): the first message's model tier and effort.
    ...turnModelFieldsSchema,
  })
  .strict()
  .openapi('CreateConversationBody');

/** POST /api/conversations response. */
export const createConversationResponseSchema = z
  .object({
    conversationId: z.string(),
    id: z.string(),
    dispatched: z.boolean().optional(),
    /** The dispatched reply, when a message was given: what a stop names. */
    turnId: z.string().optional(),
    // ChessWin (chesswin-factory#46): the first message, saved queued.
    messageId: z.string().optional(),
    delivery: messageDeliverySchema.optional(),
    // ChessWin: where a chat created with `branch` works (chesswin-factory#45).
    branch: z.string().optional(),
    workingPath: z.string().optional(),
    head: z.string().optional(),
  })
  .openapi('CreateConversationResponse');

/** PATCH /api/conversations/:id request body. */
export const updateConversationBodySchema = z
  .object({ title: z.string().min(1).optional() })
  .openapi('UpdateConversationBody');

/** Generic success response. */
export const successResponseSchema = z.object({ success: z.boolean() }).openapi('SuccessResponse');

/** A single message row (wire shape). */
export const messageSchema = messageRowSchema
  .extend({
    created_at: z.string().datetime(),
  })
  .openapi('Message');

/** GET /api/conversations/:id/messages query params. */
export const listMessagesQuerySchema = z.object({
  limit: z.string().optional(),
});

/** GET /api/conversations/:id/messages response. */
export const messageListResponseSchema = z.array(messageSchema).openapi('MessageListResponse');

const sharedMessageSchema = z.object({ message: z.string().min(1), ...turnModelFieldsSchema });

/** POST /api/conversations/:id/message JSON request body. */
export const sendMessageBodySchema = sharedMessageSchema.openapi('SendMessageBody');

/** POST /api/conversations/:id/message multipart request body (file uploads). */
export const sendMessageMultipartSchema = sharedMessageSchema
  .extend({
    // May be empty when a recording is attached: the transcript becomes the message.
    message: z.string().openapi({
      description:
        'The message text. May be empty only when one of the files is a recording, ' +
        'which is transcribed into the message.',
    }),
    files: z
      .array(z.string().openapi({ format: 'binary' }))
      .max(MAX_FILES_PER_MESSAGE)
      .optional()
      .openapi({
        description: `Repeated files parts, each at most ${MAX_UPLOAD_BYTES} bytes. Upload MIME type restrictions apply.`,
      }),
  })
  .openapi('SendMessageMultipartBody');

/**
 * POST /api/conversations/:id/stop response.
 *
 * `stopped: false` is a normal answer, not a failure: the conversation was
 * idle, or the turn ended between the tap and the request. The caller says so
 * instead of claiming an abort that never happened.
 */
export const stopTurnResponseSchema = z
  .object({ stopped: z.boolean() })
  .openapi('StopTurnResponse');

/** Response for dispatch endpoints (send message, run workflow). */
export const dispatchResponseSchema = z
  .object({
    accepted: z.boolean(),
    status: z.string(),
    /** Names the reply this dispatch started or queued; `POST .../cancel` stops it by this id. */
    turnId: z.string(),
    // ChessWin (chesswin-factory#46): the message saved, and where it is — `queued` until a
    // turn takes it (DELETE …/messages/{messageId}/delivery takes it back until then).
    messageId: z.string().optional(),
    delivery: messageDeliverySchema.optional(),
  })
  .openapi('DispatchResponse');

/** POST /api/conversations/:id/cancel request body. */
export const cancelConversationBodySchema = z
  .object({
    /** The `turnId` the dispatch of the reply to stop returned. */
    turnId: z.string().min(1),
  })
  .openapi('CancelConversationBody');

/** POST /api/conversations/:id/cancel response. */
export const cancelConversationResponseSchema = z
  .object({
    /** Whether an in-flight reply was signalled to stop; false when nothing was running. */
    cancelled: z.boolean(),
  })
  .openapi('CancelConversationResponse');
