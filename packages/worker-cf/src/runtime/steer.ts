/**
 * `POST /v1/steer` — the owner's message that arrives while a turn is running.
 *
 * The backend is a stateless relay on this path: it authenticates the owner,
 * signs one request, and forgets it. Nothing about a steer is stored on the
 * Firmngin side, so the Worker's own Durable Object is the only ordered copy —
 * which is why every rule on the way in is enforced here, before anything is
 * accepted and acknowledged:
 *
 *   - identity: a body that cannot name a workspace, agent, conversation and run
 *     is refused instead of guessed at,
 *   - binding: the body's workspace must be the workspace the request is signed
 *     for, and the signature covers the path, so a signature made for
 *     `/v1/wake` can never be replayed here,
 *   - the owner's words: empty is a mistake, oversize is bounded (an accepted
 *     steer is carried in the turn's context and stored in the object).
 *
 * The ack is `{accepted:true, id}`; `id` is the inbox item, stable across a
 * retried relay for the same `client_message_id`, so the backend can retry
 * without a second copy reaching the model.
 */

import { isUuid } from './wake-auth'

/**
 * Bounded so a relayed body can never grow the object: one steer is a spoken
 * sentence or two, and the accepted item keeps that content verbatim.
 */
export const STEER_CONTENT_MAX_BYTES = 4 * 1024
/**
 * The request body carries the same content plus ids. Bounded separately as the
 * request limit, before the signature check, so an unauthenticated flood costs
 * one read.
 */
export const STEER_BODY_LIMIT_BYTES = 16 * 1024
/**
 * The backend's own id for the message. It is the idempotency key of this path,
 * so it is a bounded printable token rather than free text.
 */
export const STEER_CLIENT_MESSAGE_ID_MAX = 128

export interface SteerRequest {
  workspace_id: string
  agent_id: string
  conversation_id: string
  run_id: string
  client_message_id: string
  content: string
}

/** Why a body was refused before the inbox ever saw it. */
export type SteerBodyError =
  | 'INVALID_STEER_BODY'
  | 'STEER_BINDING_MISMATCH'
  | 'STEER_CONTENT_EMPTY'
  | 'STEER_CONTENT_TOO_LARGE'

/** Why the inbox refused an otherwise well-formed steer. */
export type SteerAcceptError = 'NOT_ACTIVE' | 'STALE_RUN' | 'INBOX_FULL'

export type SteerParseResult =
  | { ok: true, steer: SteerRequest }
  | { ok: false, error: SteerBodyError, status: number }

/**
 * Validates one relayed steer against the signature's workspace binding.
 *
 * Only `INVALID_STEER_BODY` covers "something is not what it should be"; the
 * two content errors are separate because they are the owner's to fix (an empty
 * draft, a pasted document).
 */
export function parseSteerRequest(value: unknown, signedWorkspaceId: string): SteerParseResult {
  if (!isRecord(value)) return { ok: false, error: 'INVALID_STEER_BODY', status: 400 }
  const workspaceId = typeof value.workspace_id === 'string' ? value.workspace_id.trim() : ''
  const agentId = typeof value.agent_id === 'string' ? value.agent_id.trim() : ''
  const conversationId = typeof value.conversation_id === 'string' ? value.conversation_id.trim() : ''
  const runId = typeof value.run_id === 'string' ? value.run_id.trim() : ''
  const clientMessageId = typeof value.client_message_id === 'string' ? value.client_message_id.trim() : ''
  const content = typeof value.content === 'string' ? value.content.trim() : ''
  // All four ids end up in storage keys and object names, so each is a real uuid.
  if (!isUuid(workspaceId) || !isUuid(agentId) || !isUuid(conversationId) || !isUuid(runId)) {
    return { ok: false, error: 'INVALID_STEER_BODY', status: 400 }
  }
  if (!clientMessageId || clientMessageId.length > STEER_CLIENT_MESSAGE_ID_MAX) {
    return { ok: false, error: 'INVALID_STEER_BODY', status: 400 }
  }
  if (!content) return { ok: false, error: 'STEER_CONTENT_EMPTY', status: 400 }
  if (utf8Length(content) > STEER_CONTENT_MAX_BYTES) {
    return { ok: false, error: 'STEER_CONTENT_TOO_LARGE', status: 413 }
  }
  // The signed workspace is the authority: a body that names another one is not
  // a steer for this deployment, whatever the signature proves about the sender.
  if (workspaceId.toLowerCase() !== String(signedWorkspaceId || '').toLowerCase()) {
    return { ok: false, error: 'STEER_BINDING_MISMATCH', status: 403 }
  }
  return {
    ok: true,
    steer: {
      workspace_id: workspaceId,
      agent_id: agentId,
      conversation_id: conversationId,
      run_id: runId,
      client_message_id: clientMessageId,
      content,
    },
  }
}

/** The ack of an accepted steer: the inbox id, stable for a retried relay. */
export function steerAccepted(id: string): { accepted: true, id: string } {
  return { accepted: true, id }
}

/** The refusal of a steer the object will not take. Always HTTP 409. */
export function steerRefused(error: SteerAcceptError): { accepted: false, error: SteerAcceptError } {
  return { accepted: false, error }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}
