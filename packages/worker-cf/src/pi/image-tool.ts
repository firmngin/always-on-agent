/**
 * generate_image: the agent draws a picture through the workspace's own model
 * provider. The image block in the tool result is picked up by the engine's
 * image delivery (written to chat storage, reported as an `image` event) and
 * the model also reads a short note that the picture was attached.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { GENERATE_IMAGE_TOOL } from './agent-tools'
import { IMAGE_SIZES, generateImage } from './image-generation'
import type { ModelConnection } from './stream-fn'
import type { SubrequestBudget } from '../runtime/subrequest-budget'

export interface ImageToolOptions {
  connection: ModelConnection
  provider?: string
  baseUrl: string
  model: string
  budget: SubrequestBudget
  signal?: AbortSignal
}

export function createImageGenerationTool(options: ImageToolOptions): AgentTool {
  return {
    name: GENERATE_IMAGE_TOOL,
    label: GENERATE_IMAGE_TOOL,
    description:
      'Generate a picture from a text prompt and attach it to the reply. Use it when the owner asks for an image, illustration, diagram, logo or picture. ' +
      'Write a self-contained prompt describing the subject, setting, style and any text to render.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'What the image should show: subject, setting, style and any text to render.',
        },
        size: {
          type: 'string',
          enum: [...IMAGE_SIZES],
          description: 'Optional image shape; absent uses the provider default.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { prompt?: unknown; size?: unknown }
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      if (!prompt) throw new Error(`${GENERATE_IMAGE_TOOL} needs a prompt describing the image`)
      if (prompt.length > 4000) throw new Error(`${GENERATE_IMAGE_TOOL} prompt is too long (max 4000 characters)`)
      const size = typeof input.size === 'string' && (IMAGE_SIZES as readonly string[]).includes(input.size)
        ? input.size
        : undefined
      const image = await generateImage({
        connection: options.connection,
        provider: options.provider,
        baseUrl: options.baseUrl,
        model: options.model,
        prompt,
        size,
        budget: options.budget,
        signal: options.signal,
      })
      return {
        content: [
          { type: 'text', text: 'Image generated.' },
          { type: 'image', data: image.data, mimeType: image.media_type },
        ],
        details: {},
      }
    },
  }
}
