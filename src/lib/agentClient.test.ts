import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { callAgentModel, listToolCapableModels, AGENT_TOOLS } from './agentClient'

describe('agentClient.ts', () => {
  beforeEach(() => { global.fetch = vi.fn() })
  afterEach(() => { vi.restoreAllMocks() })

  it('callAgentModel sends the tools schema and parses tool_calls off the response', async () => {
    ;(fetch as any).mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: {
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
        } }],
      }),
    })
    const turn = await callAgentModel('key', 'anthropic/claude-3.5-sonnet', [{ role: 'user', content: 'hi' }])
    expect(turn).toEqual({ content: null, toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'a.ts' } }] })
    const body = JSON.parse((fetch as any).mock.calls[0][1].body)
    expect(body.tools).toEqual(AGENT_TOOLS)
    expect(body.model).toBe('anthropic/claude-3.5-sonnet')
  })

  it('callAgentModel returns an empty toolCalls array when the model makes none', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'just text' } }] }) })
    expect(await callAgentModel('key', 'm', [])).toEqual({ content: 'just text', toolCalls: [] })
  })

  it('callAgentModel throws a formatted error on a non-ok response', async () => {
    ;(fetch as any).mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid api key' } }) })
    await expect(callAgentModel('bad', 'm', [])).rejects.toThrow(/API key/i)
  })

  it('listToolCapableModels keeps only models advertising tools support', async () => {
    ;(fetch as any).mockResolvedValue({
      ok: true,
      json: async () => ({ data: [
        { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet', supported_parameters: ['tools', 'temperature'] },
        { id: 'some/no-tools-model', name: 'No Tools', supported_parameters: ['temperature'] },
      ] }),
    })
    expect(await listToolCapableModels('key')).toEqual([{ id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet' }])
  })
})
