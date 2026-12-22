import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { listRepos, getDefaultBranch, getRefSha, getFileContent, getFileSha, listRepoTree, formatGitHubError, createBranch, putFileContent, openPullRequest } from './github'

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

  it('listRepos keeps fetching pages until a short one, passing the AbortSignal to each', async () => {
    const page = (n: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({ full_name: `me/p${n}-${i}`, default_branch: 'main' }))
    ;(fetch as any).mockImplementation(async (url: string) => {
      const n = Number(new URL(url).searchParams.get('page') ?? '1')
      return { ok: true, json: async () => page(n, n < 3 ? 100 : 5) }
    })
    const controller = new AbortController()

    const repos = await listRepos('tok', controller.signal)

    expect(repos).toHaveLength(205)
    expect(new Set(repos.map((r) => r.fullName)).size).toBe(205)
    expect((fetch as any).mock.calls.map((c: any) => c[1].signal)).toEqual(Array(3).fill(controller.signal))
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

  it('formatGitHubError: a 404 always mentions possible scope issues, even though GitHub sends its own message', () => {
    const msg = formatGitHubError(404, 'Not Found')
    expect(msg).toMatch(/scope|access/i)
    expect(msg).toContain('Not Found')
  })

  it('formatGitHubError: a 403 says what both token types need', () => {
    const msg = formatGitHubError(403)
    expect(msg).toMatch(/classic.*`repo`/i)
    expect(msg).toMatch(/fine-grained.*contents.*pull requests/i)
  })

  it('formatGitHubError: a 422 includes GitHub\'s per-field error details, not just the summary', () => {
    const msg = formatGitHubError(422, 'Validation Failed', [{ message: 'sha wasn\'t supplied' }])
    expect(msg).toContain('Validation Failed')
    expect(msg).toContain("sha wasn't supplied")
  })

  it('getFileContent decodes base64 content and returns the blob sha', async () => {
    const b64 = btoa(unescape(encodeURIComponent('hello world')))
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ content: b64, sha: 'filesha' }) })
    expect(await getFileContent('tok', 'me/repo', 'a.txt', 'main')).toEqual({ content: 'hello world', sha: 'filesha' })
  })

  it('getFileContent returns null on 404 instead of throwing', async () => {
    ;(fetch as any).mockResolvedValue({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })
    expect(await getFileContent('tok', 'me/repo', 'missing.txt', 'main')).toBeNull()
  })

  it('getFileContent rejects a path containing ".." without ever calling fetch', async () => {
    await expect(getFileContent('tok', 'me/repo', '../pulls/1/merge', 'main')).rejects.toThrow(/invalid.*path/i)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('getFileContent percent-encodes special characters in the path', async () => {
    ;(fetch as any).mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    await getFileContent('tok', 'me/repo', 'docs/C#/a.md?x', 'main')
    const url = (fetch as any).mock.calls[0][0]
    expect(url).toContain('docs/C%23/a.md%3Fx')
  })

  it('requests bypass the HTTP cache so a write is never masked by a stale GET', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ default_branch: 'main' }) })
    await getDefaultBranch('tok', 'me/repo')
    const init = (fetch as any).mock.calls[0][1]
    expect(init.cache).toBe('no-store')
  })

  it('getDefaultBranch forwards an AbortSignal so Stop can cancel an in-flight GitHub call', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ default_branch: 'main' }) })
    const controller = new AbortController()
    await getDefaultBranch('tok', 'me/repo', controller.signal)
    expect((fetch as any).mock.calls[0][1].signal).toBe(controller.signal)
  })

  it('getFileContent rejects a directory path with a recognizable error instead of crashing', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ([{ name: 'a.ts', type: 'file' }, { name: 'b.ts', type: 'file' }]) })
    await expect(getFileContent('tok', 'me/repo', 'src', 'main')).rejects.toThrow(/directory/i)
  })

  it('getFileContent rejects non-UTF-8 (binary) content with a recognizable error instead of crashing', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ content: '////', sha: 'filesha' }) })
    await expect(getFileContent('tok', 'me/repo', 'image.png', 'main')).rejects.toThrow(/binary|utf-8/i)
  })

  it('getFileSha reads sha without decoding content, so it works for binary files and directories', async () => {
    ;(fetch as any).mockResolvedValue({ ok: true, json: async () => ({ content: '////', sha: 'filesha' }) })
    expect(await getFileSha('tok', 'me/repo', 'image.png', 'main')).toBe('filesha')
  })

  it('getFileSha returns null on 404 instead of throwing', async () => {
    ;(fetch as any).mockResolvedValue({ ok: false, status: 404, json: async () => ({ message: 'Not Found' }) })
    expect(await getFileSha('tok', 'me/repo', 'missing.txt', 'main')).toBeNull()
  })

  it('putFileContent rejects a path containing ".." without ever calling fetch', async () => {
    await expect(putFileContent('tok', 'me/repo', '../pulls/1/merge', 'x', 'msg', 'agent/x', null)).rejects.toThrow(/invalid.*path/i)
    expect(fetch).not.toHaveBeenCalled()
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
    expect(await listRepoTree('tok', 'me/repo', 'main')).toEqual({ paths: ['src/a.ts', 'src/b.ts'], truncated: false })
  })

  it('listRepoTree reports when GitHub truncated the tree', async () => {
    ;(fetch as any).mockResolvedValue({
      ok: true,
      json: async () => ({ tree: [{ path: 'a.ts', type: 'blob' }], truncated: true }),
    })
    expect(await listRepoTree('tok', 'me/repo', 'main')).toEqual({ paths: ['a.ts'], truncated: true })
  })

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
})
