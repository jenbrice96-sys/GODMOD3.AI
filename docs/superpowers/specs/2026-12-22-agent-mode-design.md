# Agent Mode — Design

## Intent & why

GODMOD3.AI is currently a chat interface: you talk to one or more models
and read their replies. The request is to add a mode where a model can
act on your own code — read files in a GitHub repo you choose, write
changes, and land them as a pull request — instead of just producing
text in a chat bubble. This turns the app from "ask a model about code"
into "ask a model to change code," using the same multi-model roster
(Claude, GPT, Grok, Llama, etc., all via OpenRouter) the rest of the app
already has access to.

The user runs it fully autonomously: give it a task, it works
unattended through the whole read/edit/PR loop, and only surfaces
itself once a pull request is open for review. No per-step approval.

## Goals

- A new mode, reachable the same way ULTRAPLINIAN is today (a toggle in
  the chat input, not a separate page), that takes a task description
  and a chosen repo + model, and runs an autonomous tool-calling loop:
  list files, read files, write files, finish by opening a PR.
- GitHub auth follows the exact pattern the OpenRouter key already
  uses: pasted into Settings, held in browser `localStorage`, sent
  directly from the browser to `api.github.com`. No new server-side
  secret.
- The loop runs entirely client-side (Approach A from the brainstorm):
  a React hook drives repeated OpenRouter tool-calling turns, calling
  the GitHub REST API directly between them. Nothing new touches the
  optional Express API server.
- Edits use whole-file read/write tools (Approach A), not diffs/patches.
- All changes land on a fresh branch via a PR — never a direct push to
  the repo's default branch.
- Progress streams into the chat transcript as it happens (which files
  it's reading/writing, when the PR goes up), consistent with how
  ULTRAPLINIAN already narrates its race.

## Non-goals

- No support for local/Ollama models in this mode (explicitly deferred
  by the user).
- No per-step human-in-the-loop approval gate before each write — the
  user asked for fully autonomous runs.
- No support for running the loop when the browser tab is closed —
  that would need the server-backed approach (B), which was declined.
- No change to how the existing chat/ULTRAPLINIAN/consortium flows work.
- Not building a general file-upload or local-filesystem agent — repos
  only, via the GitHub API.

## Anti-goals

- It must never push directly to a repo's default branch, or to any
  branch other than the one it created for the task — a bug here would
  mean unreviewed code landing live.
- It must not silently continue after a GitHub API error (e.g. a
  write that 409s because the branch moved) — it should stop and report
  the failure in the transcript, not retry blindly into a bad state.
- It must not require broader GitHub token scope than it needs (repo
  contents + pull requests) — don't ask users to grant more than that.

## Constraints (from the existing codebase)

- Model access is entirely through OpenRouter's chat-completions
  endpoint (`src/lib/openrouter.ts`); this mode reuses that, using
  OpenRouter's OpenAI-compatible `tools` parameter for function-calling.
  Not every model on OpenRouter supports tools reliably — the model
  dropdown for Agent mode is a short curated list of models known to do
  tool-calling well (e.g. Claude 3.5+ Sonnet, GPT-4o/4.1, Grok via
  `x-ai/grok-*` tool-calling-capable variants), not the full 50+ list.
- All persisted app state lives in one Zustand store
  (`src/store/index.ts`) with `persist`/`localStorage`. New state (the
  GitHub token, the agent conversation/log, the chosen repo) follows
  the same store, same as `apiKey` does today.
- The UI has no tab router — "modes" are toggles inside `ChatInput.tsx`
  that change what happens on send, rendered into the same
  `ChatArea.tsx` transcript (see how `ultraplinianEnabled` works today).
  Agent mode follows that pattern: an "Agent" toggle, not a new route.
- `SettingsModal.tsx` is where every credential (OpenRouter key,
  Ultraplinian API URL/key) is entered and validated today; the GitHub
  token field belongs there too.

## Approaches considered

**Where the loop runs:**
- A (chosen) — client-side only, same trust model as the rest of the
  app, works unmodified on the hosted godmod3.ai site.
- B (declined) — server-backed via `api/`, would survive tab close but
  requires the self-hosted server and moves the GitHub token
  server-side.

**How edits happen:**
- A (chosen) — whole-file read/write tools. Simple, and avoids models
  producing diffs that don't apply.
- B (declined) — unified diffs. Smaller payloads, but failure-prone.

## What's decided (the how)

- **`openrouter.ts` is not touched.** Tool-calling (request `tools`
  param, `tool_calls` on the assistant response, `tool` role messages)
  has no precedent anywhere in this codebase today, and the existing
  `Message`/`sendMessage` shape doesn't support it. Rather than extend
  the shared chat path that normal chat/ULTRAPLINIAN/consortium already
  depend on — risking a regression there, and conflicting with the
  stated non-goal of leaving those flows alone — `agent.ts` gets its
  own self-contained request/response types and makes its own `fetch`
  calls to OpenRouter's chat-completions endpoint, duplicating the
  small amount of auth-header/error-handling boilerplate it needs
  rather than sharing it.
- **New lib, `src/lib/github.ts`**: thin REST wrapper (mirrors the
  shape of `openrouter.ts`) over the GitHub API: list repos for the
  token, get a repo's default branch, create a branch, get/put file
  contents, open a PR. Plain `fetch`, token in `Authorization: Bearer`.
- **New lib, `src/lib/agent.ts`**: the tool-calling loop itself. Defines
  the tool schema (`list_files`, `read_file`, `write_file`, `finish`),
  drives its own repeated OpenRouter calls (see above) with `tools`
  set, dispatches each tool call to `github.ts`, feeds results back as
  tool messages, and on `finish` creates the branch/commit(s)/PR. Caps
  on loop iterations and file sizes to keep it from running away.
  - Each submission is a fresh, independent run: a new task prompt
    (just the text typed into the input at submit time — it does not
    inherit the surrounding chat thread's prior messages) starts a new
    branch/PR from scratch. Sending a follow-up after a PR has opened
    starts an unrelated second run, not a continuation of the first —
    continuing an existing PR is out of scope for v1.
  - Only one run at a time: submitting while a run is active is not
    supported, the same way ULTRAPLINIAN disables the input while
    racing. Store state for an in-progress run (status/current
    step/log lines) is a single flat slice, not something keyed by
    run id.
- **Proxy-mode users (no personal OpenRouter key, relying on the
  self-hosted server's shared key via `sendMessageViaProxy`) cannot use
  Agent mode** — it's a direct consequence of Agent mode being
  client-only with no server involvement at all. The AGENT toggle is
  disabled (not hidden) with a short explanation when in proxy mode, so
  it's discoverable but clearly gated, rather than silently missing.
- **Store additions** (`src/store/index.ts`): `githubToken: string`,
  `agentEnabled: boolean`, `agentRepo: string | null`,
  `agentModel: string`, plus the single in-progress-run slice above —
  same persistence pattern as existing fields.
- **Settings**: a "GitHub" section in `SettingsModal.tsx` next to the
  OpenRouter key section — token field, a link to GitHub's token-scopes
  page, and the repo picker (populated by calling `github.ts`'s list
  function once a token is present).
- **ChatInput**: an "AGENT" toggle alongside the existing ULTRAPLINIAN
  one; when on, submitting the input calls `agent.ts`'s loop instead of
  a normal/race send, targeting `agentRepo` with `agentModel`.
- **ChatArea**: render the agent's step-by-step log (reading X, writing
  Y, opened PR #N → link) into the transcript as the loop runs, the way
  ULTRAPLINIAN's live model/score already streams in.
- **Safety**: every run creates its own branch (e.g.
  `godmod3-agent/<slug>-<timestamp>`) off the repo's default branch and
  opens a PR against that default branch; the loop never calls any
  "update ref" style operation against the default branch itself.
- **Scope**: a repo picker lists repos the token can see; nothing
  constrains which of those the user points it at — that trust is the
  same as the token itself.

## What's left to the builder

- Exact curated model list for the Agent dropdown (needs checking which
  OpenRouter-listed Claude/GPT/Grok variants currently support `tools`
  reliably at implementation time).
- Iteration/size caps in the loop (e.g. max tool calls per run, max
  file size read/written) — pick sensible defaults, no need to ask.
- Exact log line wording/formatting in the transcript.
- Branch-naming slug format.
- Whether `list_files` is a repo-tree listing or a search-by-path tool —
  implementer's call based on what's simplest against the GitHub API.
