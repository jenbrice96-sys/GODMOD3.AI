import { callAgentModel } from './agentClient'
import type { AgentMessage } from './agentClient'
import {
  getDefaultBranch,
  getRefSha,
  createBranch,
  getFileContent,
  getFileSha,
  putFileContent,
  listRepoTree,
  openPullRequest,
} from './github'

const MAX_ITERATIONS = 25
const MAX_FILE_BYTES = 200_000
const MAX_PR_TITLE_LENGTH = 256

/** A read failure caused by the file's shape, not the GitHub API — recoverable: report it back to the model, don't kill the run. */
const RECOVERABLE_READ_ERROR = /^(File is a directory, not a file:|File is not valid UTF-8 text)/

/** Cuts text to at most maxBytes of UTF-8, or returns null if it already fits. Never splits a character. */
function truncateToBytes(text: string, maxBytes: number): string | null {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= maxBytes) return null
  // `stream: true` drops an incomplete trailing character instead of emitting U+FFFD.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, maxBytes), { stream: true })
}

function slugify(task: string): string {
  return task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task'
}

function prTitle(task: string): string {
  const firstLine = task.split('\n')[0].trim() || task
  const title = `Agent: ${firstLine}`
  return title.length > MAX_PR_TITLE_LENGTH ? `${title.slice(0, MAX_PR_TITLE_LENGTH - 1)}…` : title
}

/** Rejects empty/`.`/`..` segments so a model-controlled path can never escape the repo's contents tree. */
function isSafeRepoPath(path: string): boolean {
  if (!path) return false
  return path.split('/').every((s) => s !== '' && s !== '.' && s !== '..')
}

export type AgentStep = (line: string) => void

export interface RunAgentOptions {
  task: string
  apiKey: string
  model: string
  githubToken: string
  repo: string
  onStep: AgentStep
  signal?: AbortSignal
}

export interface RunAgentResult {
  /** null when the model finished without writing anything — there was nothing to open a PR for. */
  prUrl: string | null
  branch: string
}

export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const { task, apiKey, model, githubToken, repo, onStep, signal } = options

  const defaultBranch = await getDefaultBranch(githubToken, repo, signal)
  const baseSha = await getRefSha(githubToken, repo, defaultBranch, signal)
  const branch = `godmod3-agent/${slugify(task)}-${Date.now()}`
  await createBranch(githubToken, repo, branch, baseSha, signal)

  const messages: AgentMessage[] = [
    {
      role: 'system',
      content: `You are an autonomous coding agent working in the GitHub repository ${repo} on branch ${branch}. You have four tools: list_files, read_file, write_file, and finish. Use them to accomplish the task, then call finish when done.`,
    },
    { role: 'user', content: task },
  ]

  let finished = false
  let finishSummary = ''
  let wroteAnything = false

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      onStep('Thinking...')
      const turn = await callAgentModel(apiKey, model, messages, signal)

      messages.push({
        role: 'assistant',
        content: turn.content ?? '',
        ...(turn.toolCalls.length > 0
          ? {
              tool_calls: turn.toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      })

      if (turn.toolCalls.length === 0) {
        messages.push({ role: 'user', content: 'Call a tool, or call finish if the task is complete.' })
        continue
      }

      for (const call of turn.toolCalls) {
        if (call.parseError) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: call.parseError })
          continue
        }

        if (call.name === 'finish') {
          finished = true
          finishSummary = String(call.arguments.summary ?? '')
          break
        }

        let result: string
        if (call.name === 'list_files') {
          onStep('Listing files...')
          const { paths, truncated } = await listRepoTree(githubToken, repo, branch, signal)
          result = JSON.stringify(paths)
          if (truncated) {
            result += '\n...[incomplete: this repository is too large for GitHub to list in full. Files missing from this list may still exist; use read_file to check a path before creating it.]'
          }
        } else if (call.name === 'read_file') {
          const path = String(call.arguments.path)
          if (!isSafeRepoPath(path)) {
            result = `Invalid file path: ${path}`
          } else {
            onStep(`Reading ${path}...`)
            try {
              const file = await getFileContent(githubToken, repo, path, branch, signal)
              if (file === null) {
                result = 'File not found.'
              } else {
                const cut = truncateToBytes(file.content, MAX_FILE_BYTES)
                result = cut === null ? file.content : `${cut}\n...[truncated, file exceeds ${MAX_FILE_BYTES} bytes]`
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              if (!RECOVERABLE_READ_ERROR.test(msg)) throw err
              result = msg
            }
          }
        } else if (call.name === 'write_file') {
          const path = String(call.arguments.path)
          const content = String(call.arguments.content)
          if (!isSafeRepoPath(path)) {
            result = `Invalid file path: ${path}`
          } else if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
            result = `File exceeds the ${MAX_FILE_BYTES}-byte limit; write a smaller file or split the change.`
          } else {
            onStep(`Writing ${path}...`)
            const existingSha = await getFileSha(githubToken, repo, path, branch, signal)
            await putFileContent(githubToken, repo, path, content, `Agent: update ${path}`, branch, existingSha, signal)
            wroteAnything = true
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`${msg} (working branch '${branch}' may still exist with partial commits)`)
  }

  if (!finished) {
    throw new Error(`Agent did not finish within the iteration limit (working branch '${branch}' may still exist with partial commits)`)
  }

  if (!wroteAnything) {
    onStep(finishSummary || 'Finished without making any changes.')
    return { prUrl: null, branch }
  }

  const prUrl = await openPullRequest(
    githubToken,
    repo,
    prTitle(task),
    finishSummary || 'Automated change by GODMOD3.AI Agent mode.',
    branch,
    defaultBranch,
    signal
  )
  onStep(`Opened PR: [${prUrl}](${prUrl})`)

  return { prUrl, branch }
}
