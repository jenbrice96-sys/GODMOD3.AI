import { formatAPIError } from './openrouter'

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions'
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'

export interface AgentToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** Set instead of throwing when the model's tool-call JSON couldn't be parsed. */
  parseError?: string
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
}

export interface AgentModelTurn {
  content: string | null
  toolCalls: AgentToolCall[]
}

export const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List every file path in the repository on the working branch.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read the full contents of a file in the repository on the working branch.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Repository-relative file path.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write the full new contents of a file in the repository on the working branch, creating or overwriting it.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative file path.' },
          content: { type: 'string', description: 'The complete new contents of the file.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'Call this when the task is complete and no further changes are needed.',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string', description: 'A short summary of what was changed.' } },
        required: ['summary'],
      },
    },
  },
] as const

export async function callAgentModel(apiKey: string, model: string, messages: AgentMessage[], signal?: AbortSignal): Promise<AgentModelTurn> {
  const response = await fetch(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://godmod3.ai',
      'X-Title': 'GODMOD3.AI',
    },
    body: JSON.stringify({ model, messages, tools: AGENT_TOOLS }),
    signal,
  })

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}))
    throw new Error(formatAPIError(response.status, errorData.error?.message))
  }

  const data = await response.json()
  if (!data.choices || data.choices.length === 0) {
    throw new Error('No response from model')
  }
  const message = data.choices[0].message

  const toolCalls: AgentToolCall[] = (message.tool_calls ?? []).map((call: any) => {
    const raw = call.function.arguments
    try {
      return { id: call.id, name: call.function.name, arguments: raw ? JSON.parse(raw) : {} }
    } catch {
      return { id: call.id, name: call.function.name, arguments: {}, parseError: `Could not parse JSON arguments for ${call.function.name}.` }
    }
  })

  return { content: message.content ?? null, toolCalls }
}

export interface AgentModelOption {
  id: string
  name: string
}

export async function listToolCapableModels(apiKey: string, signal?: AbortSignal): Promise<AgentModelOption[]> {
  const response = await fetch(OPENROUTER_MODELS_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://godmod3.ai',
      'X-Title': 'GODMOD3.AI',
    },
    signal,
  })

  if (!response.ok) {
    throw new Error('Failed to fetch models')
  }

  const data = await response.json()
  return data.data
    .filter((model: any) => model.supported_parameters?.includes('tools'))
    .map((model: any) => ({ id: model.id, name: model.name ?? model.id }))
}
