import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as github from './github'
import * as agentClient from './agentClient'
import { runAgent } from './agent'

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
    vi.mocked(github.getFileContent).mockResolvedValue(null)
    vi.mocked(github.putFileContent).mockResolvedValue(undefined)

    const result = await runAgent(base)

    expect(result.prUrl).toBe('https://github.com/me/repo/pull/9')
    expect(github.createBranch).toHaveBeenCalledWith('t', 'me/repo', result.branch, 'basesha')
    expect(github.putFileContent).toHaveBeenCalledWith('t', 'me/repo', 'README.md', 'hi', expect.any(String), result.branch, null)
    expect(github.openPullRequest).toHaveBeenCalledWith('t', 'me/repo', expect.any(String), expect.any(String), result.branch, 'main')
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

  it('throws an iteration-limit error after exactly the capped number of model calls when finish is never called', async () => {
    vi.mocked(agentClient.callAgentModel)
      .mockResolvedValue({ content: null, toolCalls: [{ id: 'x', name: 'list_files', arguments: {} }] })
    vi.mocked(github.listRepoTree).mockResolvedValue([])

    await expect(runAgent(base)).rejects.toThrow(/iteration/i)
    expect(agentClient.callAgentModel).toHaveBeenCalledTimes(25)
  })
})
