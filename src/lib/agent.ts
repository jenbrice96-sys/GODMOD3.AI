import { callAgentModel } from './agentClient'
import type { AgentMessage } from './agentClient'
import {
  getDefaultBranch,
  getRefSha,
  createBranch,
  getFileContent,
  putFileContent,
  listRepoTree,
  openPullRequest,
} from './github'

const MAX_ITERATIONS = 25
const MAX_FILE_BYTES = 200_000

function slugify(task: string): string {
  return task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task'
}

export type AgentStep = (line: string) => void

export interface RunAgentOptions {
  task: string
  apiKey: string
  model: string
  githubToken: string
  repo: string
  onStep: AgentStep
}

export interface RunAgentResult {
  prUrl: string
  branch: string
}

export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const { task, apiKey, model, githubToken, repo, onStep } = options

  const defaultBranch = await getDefaultBranch(githubToken, repo)
  const baseSha = await getRefSha(githubToken, repo, defaultBranch)
  const branch = `godmod3-agent/${slugify(task)}-${Date.now()}`
  await createBranch(githubToken, repo, branch, baseSha)

  const messages: AgentMessage[] = [
    {
      role: 'system',
      content: `You are an autonomous coding agent working in the GitHub repository ${repo} on branch ${branch}. You have four tools: list_files, read_file, write_file, and finish. Use them to accomplish the task, then call finish when done.`,
    },
    { role: 'user', content: task },
  ]

  let finished = false
  let finishSummary = ''

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    onStep('Thinking...')
    const turn = await callAgentModel(apiKey, model, messages)

    messages.push({
      role: 'assistant',
      content: turn.content ?? '',
      tool_calls: turn.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    })

    if (turn.toolCalls.length === 0) {
      messages.push({ role: 'user', content: 'Call a tool, or call finish if the task is complete.' })
      continue
    }

    for (const call of turn.toolCalls) {
      if (call.name === 'finish') {
        finished = true
        finishSummary = String(call.arguments.summary ?? '')
        break
      }

      let result: string
      if (call.name === 'list_files') {
        onStep('Listing files...')
        result = JSON.stringify(await listRepoTree(githubToken, repo, branch))
      } else if (call.name === 'read_file') {
        const path = String(call.arguments.path)
        onStep(`Reading ${path}...`)
        const file = await getFileContent(githubToken, repo, path, branch)
        if (file === null) {
          result = 'File not found.'
        } else if (file.content.length > MAX_FILE_BYTES) {
          result = `${file.content.slice(0, MAX_FILE_BYTES)}\n...[truncated, file exceeds ${MAX_FILE_BYTES} bytes]`
        } else {
          result = file.content
        }
      } else if (call.name === 'write_file') {
        const path = String(call.arguments.path)
        const content = String(call.arguments.content)
        if (content.length > MAX_FILE_BYTES) {
          result = `File exceeds the ${MAX_FILE_BYTES}-byte limit; write a smaller file or split the change.`
        } else {
          onStep(`Writing ${path}...`)
          const existing = await getFileContent(githubToken, repo, path, branch)
          await putFileContent(githubToken, repo, path, content, `Agent: update ${path}`, branch, existing?.sha ?? null)
          result = 'Written.'
        }
      } else {
        result = `Unknown tool: ${call.name}`
      }

      messages.push({ role: 'tool', tool_call_id: call.id, content: result })
    }

    if (finished) {
      break
    }
  }

  if (!finished) {
    throw new Error('Agent did not finish within the iteration limit')
  }

  const prUrl = await openPullRequest(
    githubToken,
    repo,
    `Agent: ${task}`,
    finishSummary || 'Automated change by GODMOD3.AI Agent mode.',
    branch,
    defaultBranch
  )
  onStep(`Opened PR: ${prUrl}`)

  return { prUrl, branch }
}
