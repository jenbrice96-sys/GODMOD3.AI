# Agent Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an autonomous "Agent" mode to GODMOD3.AI that, given a task and a chosen GitHub repo, reads and writes files in that repo through a tool-calling loop and lands the result as a pull request.

**Architecture:** Three new client-side-only lib modules — `src/lib/github.ts` (GitHub REST access), `src/lib/agentClient.ts` (OpenRouter tool-calling requests), `src/lib/agent.ts` (the `runAgent` loop that drives the other two) — wired into the existing Zustand store, Settings modal, and chat input, following the same patterns the ULTRAPLINIAN feature already uses in each of those files.

**Tech Stack:** TypeScript, Next.js/React (existing), Zustand (existing), OpenRouter REST + GitHub REST via `fetch`, Vitest (new — this is the first test runner added to the project).

**Spec:** `docs/superpowers/specs/2026-12-22-agent-mode-design.md`

## Global Constraints

- GitHub token lives in `localStorage` via the Zustand store's existing `persist`, exactly like `apiKey` — never sent anywhere but `api.github.com` and never held server-side.
- The whole feature is client-only: nothing in this plan adds routes to `api/` (the Express server) or changes how it works.
- `src/lib/openrouter.ts`'s shared `Message`/`sendMessage`/`streamMessage` exports are not modified — `agent.ts` makes its own OpenRouter requests.
- Every agent run creates its own branch off the repo's default branch and opens a PR against that default branch; nothing in this feature ever writes to a ref named after the default branch itself.
- Edits are whole-file read/write only — no diff/patch tools.
- The Agent model dropdown is restricted to OpenRouter models that advertise `tools` support — not the full model list used elsewhere in the app.
- One agent run at a time; a run does not consume the surrounding chat thread's history, only the task text typed at submit time.
- Agent mode is unavailable in proxy mode (no personal OpenRouter key) — the enable toggle is disabled, not hidden, with an explanation, when `proxyMode` is true.
- A GitHub API error during a run stops the run immediately and surfaces the error — the loop never continues past a failed write/branch/PR call.

## Review Focus

- An expired/scopeless GitHub token: any GitHub call 401s/403s mid-run — the run must stop and report a clear error, not hang or retry blindly.
- A branch-name collision (the generated branch already exists, GitHub 422s on create): must surface as a run failure, not something the loop papers over.
- The model never calls `finish`: the loop must stop at a hard iteration cap with a clear error, never loop forever.
- The model asks to write a file larger than the configured cap: that specific write must be rejected back to the model as a tool error, without ever reaching the GitHub API with an oversized request.
- The model asks to read a file that doesn't exist (an expected, recoverable 404 — unlike a write/branch/PR failure): must come back as a normal "not found" tool result so the loop continues, not as a thrown error that kills the run.

---

### Task 1: `src/lib/github.ts` — read operations, plus test infrastructure

**Files:**
- Create: `src/lib/github.ts`
- Create: `src/lib/github.test.ts`
- Create: `vitest.config.ts`
- Modify: `package.json` (add `vitest` devDependency and a `"test": "vitest run"` script)

**Interfaces:**
- Produces: `formatGitHubError(status: number, message?: string): string`; `interface GitHubRepo { fullName: string; defaultBranch: string }`; `listRepos(token: string): Promise<GitHubRepo[]>`; `getDefaultBranch(token: string, repo: string): Promise<string>`; `getRefSha(token: string, repo: string, branch: string): Promise<string>`; `interface GitHubFile { content: string; sha: string }`; `getFileContent(token: string, repo: string, path: string, ref: string): Promise<GitHubFile | null>` (resolves `null` on a 404, i.e. file doesn't exist — does not throw for that case); `listRepoTree(token: string, repo: string, branch: string): Promise<string[]>` (file paths only).

- [ ] **Step 1: Add the test runner**

```bash
npm install -D vitest
```

Create `vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: { environment: 'node' },
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
})
```

Add to `package.json` scripts: `"test": "vitest run"`.

- [ ] **Step 2: Write the failing tests for `listRepos`, `getDefaultBranch`, `getRefSha`**

```ts
// src/lib/github.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { listRepos, getDefaultBranch, getRefSha, getFileContent, listRepoTree, formatGitHubError } from './github'

describe('github.ts', () => {
  beforeEach(() => { global.fetch = vi.fn() })
  afterEach(() => { vi.restoreAllMocks() })

  it('listRepos maps full_name and default_branch', async () => {
    ;(fetch as any).mockResolvedValue({
      ok: true,
      json: async () => [{ full_name: 'me/repo', default_branch: 'main' }],
    })
    const repos = await listRepos('tok')
    expect(repos).toEqual([{ fullName: 'me/repo', defaultBranch: 'main' }])
    const [url, init] = (fetch as any).mock.calls[0]
    expect(url).toContain('/user/repos')
    expect(init.headers.Authorization).toBe('Bearer tok')
  })

  it('getDefaultBranch reads default_branch off GET /repos/{repo}', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ default_branch: 'main' }) })
    expect(await getDefaultBranch('tok', 'me/repo')).toBe('main')
    expect((fetch as any).mock.calls[0][0]).toContain('/repos/me/repo')
  })

  it('getRefSha reads object.sha off GET /repos/{repo}/git/ref/heads/{branch}', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ object: { sha: 'abc123' } }) })
    expect(await getRefSha('tok', 'me/repo', 'main')).toBe('abc123')
    expect((fetch as any).mock.calls[0][0]).toContain('/repos/me/repo/git/ref/heads/main')
  })

  it('throws a formatted error on a non-ok response', async () => {
    ;(fetch as any).mockResolvedValue({ ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) })
    await expect(getRefSha('tok', 'me/repo', 'main')).rejects.toThrow(/token/i)
  })
})
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run src/lib/github.test.ts`
Expected: FAIL — `./github` has no exports yet.

- [ ] **Step 4: Implement `formatGitHubError`, the shared request helper, `listRepos`, `getDefaultBranch`, `getRefSha` in `src/lib/github.ts`**

```ts
const GITHUB_API_URL = 'https://api.github.com'

async function githubFetch(token: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${GITHUB_API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
}

async function githubJson<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await githubFetch(token, path, init)
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(formatGitHubError(res.status, body.message))
  }
  return res.json()
}
```

`formatGitHubError` mirrors the shape of `formatAPIError` in `openrouter.ts`: 401 → invalid/expired token message pointing at `github.com/settings/tokens`; 403 → rate-limited or token lacks the needed scope; 404 → repo/branch/file not found; 409 → conflicting change (e.g. stale sha); 422 → GitHub validation error (surface `message` verbatim, e.g. branch-already-exists); ≥500 → GitHub having issues; fallback → `message` or `GitHub API error (${status})`.

- [ ] **Step 5: Run tests, verify those four pass; write and pass the `getFileContent`/`listRepoTree` tests**

Add to the same test file:
```ts
it('getFileContent decodes base64 content and returns the blob sha', async () => {
  const b64 = btoa(unescape(encodeURIComponent('hello world')))
  ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ content: b64, sha: 'filesha' }) })
  expect(await getFileContent('tok', 'me/repo', 'a.txt', 'main')).toEqual({ content: 'hello world', sha: 'filesha' })
})

it('getFileContent returns null on 404 instead of throwing', async () => {
  ;(fetch as any).mockResolvedValue({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })
  expect(await getFileContent('tok', 'me/repo', 'missing.txt', 'main')).toBeNull()
})

it('listRepoTree returns only blob paths, recursively', async () => {
  ;(fetch as any).mockResolvedValue({
    ok: true,
    json: async () => ({ tree: [
      { path: 'src', type: 'tree' },
      { path: 'src/a.ts', type: 'blob' },
      { path: 'src/b.ts', type: 'blob' },
    ] }),
  })
  expect(await listRepoTree('tok', 'me/repo', 'main')).toEqual(['src/a.ts', 'src/b.ts'])
})
```

Implement both using `githubFetch`/`githubJson`. `getFileContent` must special-case status 404 by returning `null` before the generic throw (every other non-ok status still throws). Decode with the UTF-8-safe idiom (pin exactly, this is the one easy-to-get-wrong part):

```ts
function fromBase64(b64: string): string {
  return decodeURIComponent(escape(atob(b64.replace(/\n/g, ''))))
}
```

`listRepoTree` calls `GET /repos/{repo}/git/trees/{branch}?recursive=1` and filters `tree` entries where `type === 'blob'`, mapping to `.path`.

Run: `npx vitest run src/lib/github.test.ts`
Expected: PASS (all tests in the file).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json vitest.config.ts src/lib/github.ts src/lib/github.test.ts
git commit -m "Add vitest and GitHub read operations"
```

---

### Task 2: `src/lib/github.ts` — write operations

**Files:**
- Modify: `src/lib/github.ts`
- Modify: `src/lib/github.test.ts`

**Interfaces:**
- Consumes: `githubFetch`, `githubJson`, `formatGitHubError` (Task 1, same file).
- Produces: `createBranch(token: string, repo: string, newBranch: string, fromSha: string): Promise<void>`; `putFileContent(token: string, repo: string, path: string, content: string, message: string, branch: string, sha: string | null): Promise<void>`; `openPullRequest(token: string, repo: string, title: string, body: string, head: string, base: string): Promise<string>` (resolves the PR's `html_url`).

- [ ] **Step 1: Write the failing tests**

```ts
it('createBranch POSTs a new ref from the given sha', async () => {
  ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({}) })
  await createBranch('tok', 'me/repo', 'agent/x', 'abc123')
  const [url, init] = (fetch as any).mock.calls[0]
  expect(url).toContain('/repos/me/repo/git/refs')
  expect(JSON.parse(init.body)).toEqual({ ref: 'refs/heads/agent/x', sha: 'abc123' })
})

it('createBranch surfaces a 422 (branch already exists) as a thrown error', async () => {
  ;(fetch as any).mockResolvedValue({ ok: false, status: 422, json: async () => ({ message: 'Reference already exists' }) })
  await expect(createBranch('tok', 'me/repo', 'agent/x', 'abc123')).rejects.toThrow(/already exists/)
})

it('putFileContent base64-encodes content and includes sha only when updating', async () => {
  ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({}) })
  await putFileContent('tok', 'me/repo', 'a.txt', 'hello', 'msg', 'agent/x', 'oldsha')
  const body = JSON.parse((fetch as any).mock.calls[0][1].body)
  expect(body).toMatchObject({ message: 'msg', branch: 'agent/x', sha: 'oldsha' })
  expect(atob(body.content)).toBe('hello')

  ;(fetch as any).mockClear()
  await putFileContent('tok', 'me/repo', 'new.txt', 'hi', 'msg', 'agent/x', null)
  const createBody = JSON.parse((fetch as any).mock.calls[0][1].body)
  expect(createBody.sha).toBeUndefined()
})

it('openPullRequest returns the created PR html_url', async () => {
  ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ html_url: 'https://github.com/me/repo/pull/1' }) })
  const url = await openPullRequest('tok', 'me/repo', 'title', 'body', 'agent/x', 'main')
  expect(url).toBe('https://github.com/me/repo/pull/1')
  expect(JSON.parse((fetch as any).mock.calls[0][1].body)).toEqual({ title: 'title', body: 'body', head: 'agent/x', base: 'main' })
})
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/lib/github.test.ts` → FAIL (exports missing).

- [ ] **Step 3: Implement the three functions in `src/lib/github.ts`**

Base64-encode with the UTF-8-safe counterpart to Task 1's decoder:
```ts
function toBase64(content: string): string {
  return btoa(unescape(encodeURIComponent(content)))
}
```
`putFileContent`'s body is `{ message, content: toBase64(content), branch, ...(sha ? { sha } : {}) }` — note `sha` is omitted entirely (not sent as `null`) when creating a new file, per the test above.

- [ ] **Step 4: Run to verify all of `github.test.ts` passes** — `npx vitest run src/lib/github.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/github.ts src/lib/github.test.ts
git commit -m "Add GitHub write operations (branch, file write, PR)"
```

---

### Task 3: `src/lib/agentClient.ts` — OpenRouter tool-calling request layer

This is a separate file from `runAgent` (Task 4) specifically so Task 4's
tests can `vi.mock('./agentClient')` the same reliable way they already
mock `./github` — mocking a function from inside the same module that
calls it does not reliably intercept the call under Vitest/ESM.

**Files:**
- Create: `src/lib/agentClient.ts`
- Create: `src/lib/agentClient.test.ts`

**Interfaces:**
- Consumes: `formatAPIError` from `src/lib/openrouter.ts` (the existing pure error-formatting function — reused for its error text, without touching or depending on `sendMessage`/`streamMessage`/the shared `Message` type).
- Produces: `interface AgentToolCall { id: string; name: string; arguments: Record<string, unknown> }`; `interface AgentMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_call_id?: string; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }`; `interface AgentModelTurn { content: string | null; toolCalls: AgentToolCall[] }`; `callAgentModel(apiKey: string, model: string, messages: AgentMessage[]): Promise<AgentModelTurn>`; `interface AgentModelOption { id: string; name: string }`; `listToolCapableModels(apiKey: string): Promise<AgentModelOption[]>`; the tool schema constant `AGENT_TOOLS` (OpenAI-style `tools` array for `list_files` (no args), `read_file({path: string})`, `write_file({path: string, content: string})`, `finish({summary: string})`).

- [ ] **Step 1: Write the failing tests**

```ts
// src/lib/agentClient.test.ts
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
    expect(body.tools).toBe(AGENT_TOOLS)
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
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/lib/agentClient.test.ts` → FAIL (module doesn't exist).

- [ ] **Step 3: Implement `src/lib/agentClient.ts`**

`AGENT_TOOLS` is a module-level constant array built to the OpenAI/OpenRouter `tools` schema shape (`[{ type: 'function', function: { name, description, parameters: <JSON schema> } }, ...]`) for exactly the four tools named above — write the JSON-schema `parameters` for each (string properties as described in the Interfaces block; `read_file`/`write_file`/`finish` have their listed properties as `required`; `list_files` takes `{ type: 'object', properties: {} }`).

`callAgentModel` POSTs to `https://openrouter.ai/api/v1/chat/completions` with `{ model, messages, tools: AGENT_TOOLS }` and the same auth/referer headers style as `sendMessage` in `openrouter.ts` (`Authorization: Bearer ${apiKey}`, `HTTP-Referer`, `X-Title`). On a non-ok response, `await response.json()` and throw `new Error(formatAPIError(response.status, errorData.error?.message))` (imported from `openrouter.ts`). On success, read `choices[0].message`; map `tool_calls` (if present) to `AgentToolCall[]` by `JSON.parse`-ing each `function.arguments`; default to `[]` when absent.

`listToolCapableModels` GETs `https://openrouter.ai/api/v1/models` with the auth header, filters `data.data` for entries whose `supported_parameters` array includes `'tools'`, and maps to `{ id, name: name ?? id }`.

- [ ] **Step 4: Run to verify all pass** — `npx vitest run src/lib/agentClient.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/agentClient.ts src/lib/agentClient.test.ts
git commit -m "Add OpenRouter tool-calling request layer for Agent mode"
```

---

### Task 4: `src/lib/agent.ts` — `runAgent` loop orchestration

**Files:**
- Create: `src/lib/agent.ts`
- Create: `src/lib/agent.test.ts`

**Interfaces:**
- Consumes: `callAgentModel`, `AgentMessage`, `AgentToolCall` from `src/lib/agentClient.ts` (Task 3); `getDefaultBranch`, `getRefSha`, `createBranch`, `getFileContent`, `putFileContent`, `listRepoTree`, `openPullRequest` from `src/lib/github.ts` (Tasks 1–2).
- Produces: `type AgentStep = (line: string) => void`; `interface RunAgentOptions { task: string; apiKey: string; model: string; githubToken: string; repo: string; onStep: AgentStep }`; `interface RunAgentResult { prUrl: string; branch: string }`; `runAgent(options: RunAgentOptions): Promise<RunAgentResult>`.

- [ ] **Step 1: Write the failing tests**

```ts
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
    expect(toolResult.content).toMatch(/not found/i)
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
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/lib/agent.test.ts` → FAIL (`./agent` doesn't exist yet).

- [ ] **Step 3: Implement `runAgent` in `src/lib/agent.ts`**, importing `callAgentModel`, `AgentMessage` from `./agentClient` and the `github.ts` functions listed above.

```ts
const MAX_ITERATIONS = 25
const MAX_FILE_BYTES = 200_000

function slugify(task: string): string {
  return task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task'
}
```

Body, in order:
1. `defaultBranch = await getDefaultBranch(githubToken, repo)`; `baseSha = await getRefSha(githubToken, repo, defaultBranch)`.
2. `branch = `godmod3-agent/${slugify(task)}-${Date.now()}``; `await createBranch(githubToken, repo, branch, baseSha)`.
3. Seed `messages: AgentMessage[]` with a system message describing the repo, branch, task, and the four available tools, then a user message containing `task`.
4. Loop up to `MAX_ITERATIONS` times:
   - `onStep` a human-readable line before each model call (e.g. "Thinking...").
   - `turn = await callAgentModel(apiKey, model, messages)`; push `{ role: 'assistant', content: turn.content ?? '', tool_calls: <reconstructed from turn.toolCalls> }` onto `messages`.
   - If `turn.toolCalls.length === 0`: push a `{ role: 'user', content: 'Call a tool, or call finish if the task is complete.' }` nudge and continue the loop (this iteration still counts against `MAX_ITERATIONS`).
   - For each tool call, in order, dispatch and push a `{ role: 'tool', tool_call_id: call.id, content: <result> }` message:
     - `list_files` → `onStep('Listing files...')`; result = `JSON.stringify(await listRepoTree(githubToken, repo, branch))`.
     - `read_file` → `onStep(\`Reading ${path}...\`)`; `file = await getFileContent(...)`; result = `file === null ? 'File not found.' : file.content` (truncate to `MAX_FILE_BYTES` with a note if longer).
     - `write_file` → if `content.length > MAX_FILE_BYTES`, result = an error string (e.g. `File exceeds the ${MAX_FILE_BYTES}-byte limit; write a smaller file or split the change.`) and **do not call `putFileContent`**; otherwise `onStep(\`Writing ${path}...\`)`, look up the current `sha` via `getFileContent` (null if new), call `putFileContent(...)`, result = `'Written.'`.
     - `finish` → set a `finished` flag and `break` out of the tool-call loop (don't push further tool calls this turn); do not feed a tool result back for it since the loop ends.
   - If `finished`, break the outer loop.
   - Any error thrown by a `github.ts` call during dispatch (as opposed to a handled "not found"/"too large" case) propagates out of `runAgent` immediately — do not catch it to continue the loop.
5. If the loop exits without `finished` (hit `MAX_ITERATIONS`), `throw new Error('Agent did not finish within the iteration limit')`.
6. `prUrl = await openPullRequest(githubToken, repo, <title from task>, <body including the finish summary>, branch, defaultBranch)`; `onStep(\`Opened PR: ${prUrl}\`)`; return `{ prUrl, branch }`.

- [ ] **Step 4: Run to verify all pass** — `npx vitest run src/lib/agent.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/agent.ts src/lib/agent.test.ts
git commit -m "Add runAgent tool-calling loop"
```

---

### Task 5: Store additions

**Files:**
- Modify: `src/store/index.ts`

**Interfaces:**
- Produces (new `AppState` fields): `githubToken: string`; `agentEnabled: boolean`; `agentRepo: string | null`; `agentModel: string`; `agentStatus: 'idle' | 'running' | 'done' | 'error'`; `agentLog: string[]`.
- Produces (new actions): `setGithubToken: (token: string) => void`; `setAgentEnabled: (enabled: boolean) => void`; `setAgentRepo: (repo: string | null) => void`; `setAgentModel: (model: string) => void`; `setAgentStatus: (status: 'idle' | 'running' | 'done' | 'error') => void`; `appendAgentLog: (line: string) => void`; `resetAgentRun: () => void` (sets `agentStatus: 'idle'`, `agentLog: []`).

- [ ] **Step 1: Add the fields to the `AppState` interface**, next to the existing ULTRAPLINIAN fields, with the exact types above, default values `githubToken: ''`, `agentEnabled: false`, `agentRepo: null`, `agentModel: ''`, `agentStatus: 'idle'`, `agentLog: []`.

- [ ] **Step 2: Add the action signatures to the actions interface** and implement each with `set(...)`/`get()` following the exact style of the neighboring `setUltraplinianEnabled`/`setApiKey` actions (e.g. `setGithubToken: (githubToken) => set({ githubToken })`; `appendAgentLog: (line) => set((s) => ({ agentLog: [...s.agentLog, line] }))`; `resetAgentRun: () => set({ agentStatus: 'idle', agentLog: [] })`).

- [ ] **Step 3: Add `githubToken`, `agentEnabled`, `agentRepo`, `agentModel` to the `partialize` allowlist** (so they persist to `localStorage` like `apiKey` does) — leave `agentStatus` and `agentLog` out of `partialize`, matching how `ultraplinianRacing`/`ultraplinianLiveModel` are excluded today (run-transient state resets on reload).

- [ ] **Step 4: Typecheck**

Run: `npx tsc --noEmit`
Expected: no new errors.

- [ ] **Step 5: Commit**

```bash
git add src/store/index.ts
git commit -m "Add Agent mode state to the store"
```

---

### Task 6: Settings — Agent tab

**Files:**
- Modify: `src/components/SettingsModal.tsx`

**Interfaces:**
- Consumes: store fields/actions from Task 5; `listToolCapableModels`, `AgentModelOption` from `src/lib/agentClient.ts` (Task 3); `listRepos`, `GitHubRepo` from `src/lib/github.ts` (Task 1).

- [ ] **Step 1: Add `'agent'` to the `SettingsTab` union**, a `TabButton` entry (pick an unused `lucide-react` icon already imported, e.g. `Zap` is taken by STM — use a new import such as `GitBranch`), and `{activeTab === 'agent' && <AgentTab />}` in the tab-content switch, following the exact placement pattern of the existing `ultraplinian`/`consortium` entries.

- [ ] **Step 2: Implement `AgentTab`**, styled like `UltraplinianTab`/`APIKeyTab`:
  - Reads `apiKey`, `ultraplinianApiUrl`, `ultraplinianApiKey`, `githubToken`, `setGithubToken`, `agentEnabled`, `setAgentEnabled`, `agentRepo`, `setAgentRepo`, `agentModel`, `setAgentModel` from `useStore()`.
  - Computes `const proxyMode = !apiKey && !!ultraplinianApiUrl && !!ultraplinianApiKey` (same formula used in `ChatInput.tsx`).
  - A `ToggleSetting` for "Enable Agent Mode", `enabled={agentEnabled}`, `onChange={setAgentEnabled}`; when `proxyMode` is true, instead render the same `ToggleSetting` with `enabled={false}`, a no-op `onChange`, and its `description`/`warning` prop explaining Agent mode needs a personal OpenRouter key (not available in proxy mode) — do not let it be turned on in that state.
  - A password-style input for the GitHub token mirroring `APIKeyTab`'s key input exactly (local state + `onBlur` save via `setGithubToken`, show/hide eye icon, "Saved" flash), linking out to `https://github.com/settings/tokens` for creating one with repo + pull-request scopes.
  - Once `githubToken` is non-empty, on mount/token-change call `listRepos(githubToken)` (store the result in local `useState`, with a loading flag and an error message rendered via `formatGitHubError`'s thrown message if the call rejects) and render a `<select>` of `fullName` values bound to `agentRepo`/`setAgentRepo`.
  - Once `apiKey` is non-empty, likewise call `listToolCapableModels(apiKey)` into local state and render a `<select>` of `{id, name}` bound to `agentModel`/`setAgentModel`; if the call fails or returns empty, fall back to a `<select>` containing just the current `agentModel` value (or a single sensible default option) so the control is never empty.

- [ ] **Step 3: Typecheck and lint**

Run: `npx tsc --noEmit && npm run lint`
Expected: no new errors.

- [ ] **Step 4: Manual smoke check**

Run `npm run dev`, open Settings → Agent, paste a GitHub token, confirm the repo dropdown populates; confirm the toggle is disabled with an explanation when `apiKey` is cleared and proxy fields are set.

- [ ] **Step 5: Commit**

```bash
git add src/components/SettingsModal.tsx
git commit -m "Add Agent settings tab (GitHub token, repo picker, model picker)"
```

---

### Task 7: ChatInput — wire up the Agent run

**Files:**
- Modify: `src/components/ChatInput.tsx`

**Interfaces:**
- Consumes: `runAgent`, `RunAgentResult` from `src/lib/agent.ts` (Task 4); `agentEnabled`, `agentRepo`, `agentModel`, `githubToken`, `setAgentStatus`, `appendAgentLog`, `resetAgentRun`, `agentLog` from the store (Task 5); existing `proxyMode`, `addMessage`, `updateMessageContent`, `setIsStreaming`.

- [ ] **Step 1: Add the Agent branch to `handleSubmit`**, placed as the first mode check (before the existing CONSORTIUM branch), right after the user's message has been added to the conversation:

```ts
if (agentEnabled) {
  if (proxyMode || !agentRepo || !githubToken) {
    addMessage(currentConversationId, {
      role: 'assistant',
      content: '**Agent Mode:** set a GitHub token and choose a repo in Settings → Agent first. Agent mode also needs a personal OpenRouter key — it is not available in proxy mode.',
      model: 'agent',
      persona: persona.id,
    })
    setIsStreaming(false)
    return
  }

  resetAgentRun()
  setAgentStatus('running')
  const assistantMsgId = addMessage(currentConversationId, {
    role: 'assistant',
    content: '*Starting agent run...*',
    model: 'agent',
    persona: persona.id,
  })
  const log: string[] = []

  const result = await runAgent({
    task: originalMessage,
    apiKey,
    model: agentModel,
    githubToken,
    repo: agentRepo,
    onStep: (line) => {
      log.push(line)
      appendAgentLog(line)
      updateMessageContent(currentConversationId, assistantMsgId, log.join('\n'))
    },
  })

  log.push(`Opened PR: ${result.prUrl}`)
  updateMessageContent(currentConversationId, assistantMsgId, log.join('\n'))
  setAgentStatus('done')
  setIsStreaming(false)
  return
}
```

This sits inside the existing `try` block, so a thrown error from `runAgent` (any GitHub/model failure) falls through to the existing shared `catch` block below, which already adds a `**Error:** ...` message and resets streaming state — no changes needed there beyond also calling `setAgentStatus('error')` in that catch, guarded by `if (agentEnabled)`.

- [ ] **Step 2: Add `agentEnabled`, `agentRepo`, `agentModel`, `githubToken`, `setAgentStatus`, `appendAgentLog`, `resetAgentRun`** to the component's `useStore()` destructuring at the top of the file.

- [ ] **Step 3: Add an "AGENT" status pill** next to the existing `ultraplinianEnabled` pill (around the pipeline-status row), following that pill's exact JSX shape, showing when `agentEnabled` is true (e.g. `AGENT [${agentRepo ?? 'no repo'}]`).

- [ ] **Step 4: Typecheck and lint**

Run: `npx tsc --noEmit && npm run lint`
Expected: no new errors.

- [ ] **Step 5: Manual smoke check**

With a real OpenRouter key and GitHub token, enable Agent mode on a scratch repo, submit a small task (e.g. "add a line to README.md"), and confirm: the branch is created, the PR opens against the default branch, and the chat transcript shows the step log ending in the PR link.

- [ ] **Step 6: Commit**

```bash
git add src/components/ChatInput.tsx
git commit -m "Wire Agent mode into chat input"
```
