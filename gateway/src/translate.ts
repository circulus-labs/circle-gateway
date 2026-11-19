// dsh -> Circle client protocol. Pure functions over dsh's wire shapes (see
// @deepseek-ai/dsh-sdk-protocol, dsh-session's SessionEventMap, dsh-user-questions), so
// that when dsh changes, this is the file to update.
import { TOOL_OUTPUT_LIMIT, type ApprovalCard, type QuestionCard, type QuestionItem } from '@circle/protocol'
import type { NewEvent } from './store.js'

/** dsh content block, reduced to what the gateway reads. */
interface Block {
  type: string
  text?: string
}

const textOf = (blocks: readonly Block[] | undefined, type: 'text' | 'reasoning') =>
  (blocks ?? [])
    .filter(b => b?.type === type && typeof b.text === 'string')
    .map(b => b.text)
    .join('')

/** A tool call between `tool/call` and `tool/result`. */
export interface PendingTool {
  name: string
  args: string
}

/**
 * Translates one `session.event` envelope. Calls are remembered between `tool/call` and
 * `tool/result` in `pending` (approval cards read their arguments from there). Returns the
 * conversation events to record (often none).
 */
export function translateSessionEvent(event: any, pending: Map<string, PendingTool>): NewEvent[] {
  const data = event?.data
  switch (event?.type) {
    case 'assistant/message': {
      const content = data?.message?.content as Block[] | undefined
      const text = textOf(content, 'text')
      const reasoning = textOf(content, 'reasoning')
      if (!text.trim()) return [] // a step that only called tools
      return [{ kind: 'assistant_message', text, ...(reasoning.trim() ? { reasoning } : {}) }]
    }
    case 'tool/call': {
      const toolCallId = String(data?.callId ?? '')
      const name = String(data?.name ?? 'tool')
      const args = typeof data?.arguments === 'string' ? data.arguments : JSON.stringify(data?.arguments ?? {})
      pending.set(toolCallId, { name, args })
      return [{ kind: 'tool_start', toolCallId, name, args }]
    }
    case 'tool/result': {
      const toolCallId = String(data?.message?.toolCallId ?? '')
      const name = pending.get(toolCallId)?.name ?? 'tool'
      pending.delete(toolCallId)
      const full = textOf(data?.message?.content, 'text') || (data?.error?.reason ? String(data.error.reason) : '')
      const output = full.length > TOOL_OUTPUT_LIMIT ? full.slice(0, TOOL_OUTPUT_LIMIT) : full
      return [
        {
          kind: 'tool_end',
          toolCallId,
          name,
          isError: Boolean(data?.message?.isError || data?.error),
          ...(output ? { output } : {}),
          ...(full.length > TOOL_OUTPUT_LIMIT ? { truncated: true } : {}),
        },
      ]
    }
    case 'turn/end': {
      const reason = data?.reason ?? {}
      switch (reason.kind) {
        case 'completed':
          return [{ kind: 'turn_end', outcome: 'completed' }]
        case 'aborted':
        case 'interrupted':
          return [{ kind: 'turn_end', outcome: 'aborted' }]
        case 'max-tokens':
          return [{ kind: 'turn_end', outcome: 'max-tokens' }]
        case 'error':
          return [
            {
              kind: 'turn_end',
              outcome: 'error',
              error: { code: String(reason.error?.code ?? 'UNKNOWN'), message: String(reason.error?.message ?? 'the model call failed') },
            },
          ]
        default:
          return [{ kind: 'turn_end', outcome: 'other' }]
      }
    }
    default:
      // user/message is recorded by the gateway when a client sends it; step/*, request/*,
      // system and developer messages are internal to the agent loop.
      return []
  }
}

/** dsh `user-question/ask` params -> question card. */
export function questionCard(id: string, params: any, now: number): QuestionCard {
  const questions: QuestionItem[] = (Array.isArray(params?.questions) ? params.questions : []).map((q: any) => ({
    id: String(q.id),
    question: String(q.question ?? q.header ?? ''),
    ...(q.header ? { header: String(q.header) } : {}),
    ...(q.detail ? { detail: String(q.detail) } : {}),
    ...(Array.isArray(q.options) && q.options.length > 0
      ? { options: q.options.map((o: any) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })) }
      : {}),
    ...(q.multiSelect ? { multiSelect: true } : {}),
  }))
  return { id, kind: 'question', createdAt: now, questions }
}

/** dsh `approval/request` params -> approval card. */
export function approvalCard(id: string, params: any, now: number, pending: Map<string, PendingTool>): ApprovalCard {
  const toolCallId = params?.callId ? String(params.callId) : undefined
  const call = toolCallId ? pending.get(toolCallId) : undefined
  return {
    id,
    kind: 'approval',
    createdAt: now,
    toolName: String(params?.toolName ?? call?.name ?? 'tool'),
    ...(params?.reason ? { reason: String(params.reason) } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(call ? { args: call.args } : {}),
  }
}

/** Circle card response -> the JSON-RPC result dsh expects for that request. */
export function dshResult(kind: 'question' | 'approval', response: import('@circle/protocol').CardResponse): unknown {
  if (kind === 'approval') {
    if (response.action === 'allow') return { outcome: 'allowed-once' }
    if (response.action === 'reject') return { outcome: 'rejected' }
    return { outcome: 'cancelled' }
  }
  if (response.action === 'answer') {
    return { answers: response.answers.map(a => (a.custom?.trim() ? { id: a.id, selected: a.selected, custom: a.custom } : { id: a.id, selected: a.selected })) }
  }
  return { cancelled: true }
}
