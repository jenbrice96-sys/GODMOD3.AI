const GITHUB_API_URL = 'https://api.github.com'
const REPOS_PER_PAGE = 100

async function githubFetch(token: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${GITHUB_API_URL}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
}

/**
 * Percent-encodes a repo-relative file path for use in a GitHub Contents API
 * URL, segment by segment, and rejects `.`/`..`/empty segments so a
 * model-controlled path can never escape `/contents/{path}` into another
 * GitHub endpoint or another repo.
 */
function encodeRepoPath(path: string): string {
  const segments = path.split('/')
  if (segments.length === 0 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`Invalid file path: ${path}`)
  }
  return segments.map(encodeURIComponent).join('/')
}

async function githubJson<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await githubFetch(token, path, init)
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(formatGitHubError(res.status, body.message, body.errors))
  }
  return res.json()
}

/**
 * Maps GitHub API error responses to specific, actionable user-facing messages.
 * GitHub almost always sends its own `message` (and sometimes a per-field
 * `errors[]` on 422s), so these are appended as context rather than replaced —
 * a `message || friendlyText` fallback would nearly always skip the friendly
 * text entirely.
 */
export function formatGitHubError(status: number, message?: string, errors?: { message?: string }[]): string {
  const detail = [message, ...(errors ?? []).map((e) => e.message).filter(Boolean)]
    .filter(Boolean)
    .join('; ')
  const withDetail = (text: string) => (detail ? `${text} (GitHub said: "${detail}")` : text)

  if (status === 401) {
    return 'Your GitHub token is invalid or expired. Go to Settings → Agent and enter a valid token from [github.com/settings/tokens](https://github.com/settings/tokens).'
  }
  if (status === 403) {
    return 'GitHub denied the request — you may be rate-limited, or your token may lack access. A classic token needs the `repo` scope; a fine-grained token needs read and write access to Contents and Pull requests on this repo.'
  }
  if (status === 404) {
    return withDetail('The repository, branch, or file was not found — or your token lacks access to it. Check its scopes at [github.com/settings/tokens](https://github.com/settings/tokens).')
  }
  if (status === 409) {
    return withDetail('GitHub reported a conflicting change (the branch or file moved under us).')
  }
  if (status === 422) {
    return withDetail('GitHub rejected the request as invalid.')
  }
  if (status >= 500) {
    return 'GitHub is experiencing server issues. Try again in a moment.'
  }
  return withDetail(`GitHub API error (${status})`)
}

export interface GitHubRepo {
  fullName: string
  defaultBranch: string
}

export async function listRepos(token: string, signal?: AbortSignal): Promise<GitHubRepo[]> {
  const repos: GitHubRepo[] = []
  for (let page = 1; ; page++) {
    const batch = await githubJson<{ full_name: string; default_branch: string }[]>(
      token,
      `/user/repos?per_page=${REPOS_PER_PAGE}&sort=pushed&page=${page}`,
      { signal }
    )
    repos.push(...batch.map((r) => ({ fullName: r.full_name, defaultBranch: r.default_branch })))
    if (batch.length < REPOS_PER_PAGE) return repos
  }
}

export async function getDefaultBranch(token: string, repo: string, signal?: AbortSignal): Promise<string> {
  const data = await githubJson<{ default_branch: string }>(token, `/repos/${repo}`, { signal })
  return data.default_branch
}

export async function getRefSha(token: string, repo: string, branch: string, signal?: AbortSignal): Promise<string> {
  const data = await githubJson<{ object: { sha: string } }>(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, { signal })
  return data.object.sha
}

export interface GitHubFile {
  content: string
  sha: string
}

function fromBase64(b64: string): string {
  return decodeURIComponent(escape(atob(b64.replace(/\n/g, ''))))
}

async function fetchContentsEntry(token: string, repo: string, path: string, ref: string, signal?: AbortSignal): Promise<{ content: unknown; sha: string } | null> {
  const res = await githubFetch(token, `/repos/${repo}/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(ref)}`, { signal })
  if (res.status === 404) {
    return null
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(formatGitHubError(res.status, body.message, body.errors))
  }
  const data = await res.json()
  if (Array.isArray(data)) {
    throw new Error(`File is a directory, not a file: ${path}`)
  }
  return data
}

export async function getFileContent(token: string, repo: string, path: string, ref: string, signal?: AbortSignal): Promise<GitHubFile | null> {
  const data = await fetchContentsEntry(token, repo, path, ref, signal)
  if (data === null) {
    return null
  }
  try {
    return { content: fromBase64(String(data.content)), sha: data.sha }
  } catch {
    throw new Error(`File is not valid UTF-8 text (likely binary): ${path}`)
  }
}

/** Reads a file's blob sha without decoding its content, so it works for binary files and still 404s cleanly. */
export async function getFileSha(token: string, repo: string, path: string, ref: string, signal?: AbortSignal): Promise<string | null> {
  const data = await fetchContentsEntry(token, repo, path, ref, signal)
  return data === null ? null : data.sha
}

export interface RepoTree {
  paths: string[]
  /** GitHub caps recursive tree responses; true means some paths are missing. */
  truncated: boolean
}

export async function listRepoTree(token: string, repo: string, branch: string, signal?: AbortSignal): Promise<RepoTree> {
  const data = await githubJson<{ tree: { path: string; type: string }[]; truncated?: boolean }>(
    token,
    `/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { signal }
  )
  return {
    paths: data.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path),
    truncated: data.truncated === true,
  }
}

export async function createBranch(token: string, repo: string, newBranch: string, fromSha: string, signal?: AbortSignal): Promise<void> {
  await githubJson(token, `/repos/${repo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha: fromSha }),
    signal,
  })
}

function toBase64(content: string): string {
  return btoa(unescape(encodeURIComponent(content)))
}

export async function putFileContent(
  token: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  branch: string,
  sha: string | null,
  signal?: AbortSignal
): Promise<void> {
  await githubJson(token, `/repos/${repo}/contents/${encodeRepoPath(path)}`, {
    method: 'PUT',
    body: JSON.stringify({
      message,
      content: toBase64(content),
      branch,
      ...(sha ? { sha } : {}),
    }),
    signal,
  })
}

export async function openPullRequest(
  token: string,
  repo: string,
  title: string,
  body: string,
  head: string,
  base: string,
  signal?: AbortSignal
): Promise<string> {
  const data = await githubJson<{ html_url: string }>(token, `/repos/${repo}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title, body, head, base }),
    signal,
  })
  return data.html_url
}
