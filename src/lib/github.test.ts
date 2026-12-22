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
})
