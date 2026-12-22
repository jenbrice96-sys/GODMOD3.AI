import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as github from './github'
import * as agentClient from './agentClient'
import { runAgent } from './agent'
import type { AgentToolCall } from './agentClient'

vi.mock('./github')
vi.mock('./agentClient')

describe('runAgent', () => {
  const steps: string[] = []
  const base = { task: 'add a readme line', apiKey: 'k', model: 'm', githubToken: 't', repo: 'me/repo', onStep: (l: string) => steps.push(l) }

  beforeEach(() => {
    vi.clearAllMocks()
    steps.length = 0
    vi.mocked(github.getDefaultBranch).mockResolvedValue('main')
    vi.mocked(github.getRefSha).mockResolvedValue('basesha')
    vi.mocked(github.createBranch).mockResolvedValue(undefined)
    vi.mocked(github.openPullRequest).mockResolvedValue('https://github.com/me/repo/pull/9')
  })

  it('finishes cleanly: creates a branch, applies a write, opens a PR, never touches the default branch ref', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'README.md', content: 'hi' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })
    vi.mocked(github.getFileSha).mockResolvedValue(null)
    vi.mocked(github.putFileContent).mockResolvedValue(undefined)

    const result = await runAgent(base)

    expect(result.prUrl).toBe('https://github.com/me/repo/pull/9')
    expect(github.createBranch).toHaveBeenCalledWith('t', 'me/repo', result.branch, 'basesha', undefined)
    expect(github.putFileContent).toHaveBeenCalledWith('t', 'me/repo', 'README.md', 'hi', expect.any(String), result.branch, null, undefined)
    expect(github.openPullRequest).toHaveBeenCalledWith('t', 'me/repo', expect.any(String), expect.any(String), result.branch, 'main', undefined)
    expect(steps[steps.length - 1]).toBe(`Opened PR: [${result.prUrl}](${result.prUrl})`)
  })

  it('stops immediately and rejects when a GitHub write call fails, without calling finish logic', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'a.ts', content: 'x' } }] })
    vi.mocked(github.getFileContent).mockResolvedValue(null)
    vi.mocked(github.putFileContent).mockRejectedValue(new Error('409 conflict'))

    await expect(runAgent(base)).rejects.toThrow(/409 conflict/)
    expect(github.openPullRequest).not.toHaveBeenCalled()
  })

  it('returns a clean "not found" tool result for a missing file instead of throwing', async () => {
    vi.mocked(github.getFileContent).mockResolvedValue(null)
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'read_file', arguments: { path: 'missing.ts' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    const secondCallMessages = vi.mocked(agentClient.callAgentModel).mock.calls[1][2]
    const toolResult = secondCallMessages.find((m: any) => m.tool_call_id === '1')
    expect(toolResult).toBeDefined()
    expect(toolResult!.content).toMatch(/not found/i)
  })

  it('rejects a write over the size cap without calling putFileContent', async () => {
    const huge = 'x'.repeat(250_000)
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'big.txt', content: huge } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)
    expect(github.putFileContent).not.toHaveBeenCalled()
  })

  it('measures the write cap in UTF-8 bytes, not characters', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'big.txt', content: '€'.repeat(100_000) } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    expect(github.putFileContent).not.toHaveBeenCalled()
  })

  it('truncates a read at the byte cap without splitting a character', async () => {
    vi.mocked(github.getFileContent).mockResolvedValue({ content: '€'.repeat(100_000), sha: 's' })
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'read_file', arguments: { path: 'big.txt' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    const toolResult = vi.mocked(agentClient.callAgentModel).mock.calls[1][2].find((m) => m.tool_call_id === '1')
    // 200,000 bytes hold 66,666 whole three-byte characters.
    expect(toolResult!.content).toBe(`${'€'.repeat(66_666)}\n...[truncated, file exceeds 200000 bytes]`)
  })

  it.each([true, false])('list_files tells the model whether the listing is incomplete (truncated: %s)', async (truncated) => {
    vi.mocked(github.listRepoTree).mockResolvedValue({ paths: ['a.ts'], truncated })
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'list_files', arguments: {} }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    const toolResult = vi.mocked(agentClient.callAgentModel).mock.calls[1][2].find((m) => m.tool_call_id === '1')
    expect(toolResult!.content).toContain('["a.ts"]')
    expect(/incomplete/i.test(toolResult!.content)).toBe(truncated)
  })

  it('throws an iteration-limit error after exactly the capped number of model calls when finish is never called', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValue({ content: null, toolCalls: [{ id: 'x', name: 'list_files', arguments: {} }] })
    vi.mocked(github.listRepoTree).mockResolvedValue({ paths: [], truncated: false })

    await expect(runAgent(base)).rejects.toThrow(/iteration/i)
    expect(agentClient.callAgentModel).toHaveBeenCalledTimes(25)
  })

  it('iteration-limit error names the abandoned branch so it can be cleaned up', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValue({ content: null, toolCalls: [{ id: 'x', name: 'list_files', arguments: {} }] })
    vi.mocked(github.listRepoTree).mockResolvedValue({ paths: [], truncated: false })

    await expect(runAgent(base)).rejects.toThrow(/godmod3-agent\//)
  })

  it('rejects a write to a path outside the repo as a tool error, without ever calling putFileContent', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: '../pulls/1/merge', content: 'x' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    expect(github.putFileContent).not.toHaveBeenCalled()
    const secondCallMessages = vi.mocked(agentClient.callAgentModel).mock.calls[1][2]
    const toolResult = secondCallMessages.find((m: any) => m.tool_call_id === '1')
    expect(toolResult!.content).toMatch(/invalid.*path/i)
  })

  it('returns a recoverable tool result (not a thrown error) when reading a directory or binary file', async () => {
    vi.mocked(github.getFileContent).mockRejectedValue(new Error('File is a directory, not a file: src'))
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'read_file', arguments: { path: 'src' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    const secondCallMessages = vi.mocked(agentClient.callAgentModel).mock.calls[1][2]
    const toolResult = secondCallMessages.find((m: any) => m.tool_call_id === '1')
    expect(toolResult!.content).toMatch(/directory/i)
  })

  it('still rejects and stops the run on a genuine GitHub read failure (e.g. 403)', async () => {
    vi.mocked(github.getFileContent).mockRejectedValue(new Error('GitHub denied the request'))
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'read_file', arguments: { path: 'a.ts' } }] })

    await expect(runAgent(base)).rejects.toThrow(/denied/i)
  })

  it('looks up the existing sha via getFileSha (not getFileContent) before overwriting a file', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'README.md', content: 'hi' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })
    vi.mocked(github.getFileSha).mockResolvedValue('oldsha')
    vi.mocked(github.putFileContent).mockResolvedValue(undefined)

    await runAgent(base)

    expect(github.getFileSha).toHaveBeenCalledWith('t', 'me/repo', 'README.md', expect.any(String), undefined)
    expect(github.getFileContent).not.toHaveBeenCalled()
    expect(github.putFileContent).toHaveBeenCalledWith('t', 'me/repo', 'README.md', 'hi', expect.any(String), expect.any(String), 'oldsha', undefined)
  })

  it('skips opening a pull request when the model finishes without writing anything', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'finish', arguments: { summary: 'nothing to change' } }] })

    const result = await runAgent(base)

    expect(github.openPullRequest).not.toHaveBeenCalled()
    expect(result.prUrl).toBeNull()
  })

  it('truncates an overly long task into a valid PR title', async () => {
    const longTask = 'x'.repeat(400)
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'write_file', arguments: { path: 'a.txt', content: 'hi' } }] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })
    vi.mocked(github.getFileSha).mockResolvedValue(null)

    await runAgent({ ...base, task: longTask })

    const title = vi.mocked(github.openPullRequest).mock.calls[0][2]
    expect(title.length).toBeLessThanOrEqual(256)
  })

  it('omits the tool_calls key on an assistant message when the model made no tool calls that turn', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: 'thinking out loud', toolCalls: [] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '1', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    const secondCallMessages = vi.mocked(agentClient.callAgentModel).mock.calls[1][2]
    const assistantMsg = secondCallMessages.find((m: any) => m.content === 'thinking out loud')
    expect(assistantMsg).toBeDefined()
    expect('tool_calls' in assistantMsg!).toBe(false)
  })

  it('surfaces a malformed tool-call (parseError) as a tool-error result instead of invoking the tool', async () => {
    const badCall: AgentToolCall = { id: '1', name: 'write_file', arguments: {}, parseError: 'Could not parse JSON arguments for write_file.' }
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValueOnce({ content: null, toolCalls: [badCall] })
      .mockResolvedValueOnce({ content: null, toolCalls: [{ id: '2', name: 'finish', arguments: { summary: 'done' } }] })

    await runAgent(base)

    expect(github.putFileContent).not.toHaveBeenCalled()
    const secondCallMessages = vi.mocked(agentClient.callAgentModel).mock.calls[1][2]
    const toolResult = secondCallMessages.find((m: any) => m.tool_call_id === '1')
    expect(toolResult!.content).toMatch(/could not parse/i)
  })
})
