/* 站点笔记（GitHub）：
 * @login optional 用 GitHub REST API。令牌按顺序找：环境变量 GITHUB_TOKEN / GH_TOKEN → `gh auth token`（装了 gh 并 gh auth login 过）。没有令牌也能用，但每小时只有 60 次、不能搜代码
 * - API：api.github.com。搜索 /search/repositories|issues|code?q=（q 支持 GitHub 搜索语法：language:rust stars:>1000 repo:o/r is:issue is:open label:bug created:>2025-01-01）
 * - 搜索接口单独限流：有令牌每分钟 30 次（搜代码 10 次），没有 10 次
 * - README：/repos/o/r/readme，Accept: application/vnd.github.raw 直接拿 Markdown 原文
 * - 目录：/repos/o/r/contents/<path>?ref=，每层最多 1000 项；整棵树用 /repos/o/r/git/trees/<ref>?recursive=1，太大的树会被 GitHub 截断
 * - 文件原文：/contents/<path> + Accept: application/vnd.github.raw；大于 1MB 的文件这个接口会拒绝，得走 blobs API（没做）
 * - Trending 没有 API，抓 github.com/trending 的 HTML（article.Box-row）
 * - Discussions 只有 GraphQL 能取，还没做；要看讨论区可以 seed-browser read 讨论页
 *
 * 函数命名只有三条规则（先按这个猜名字）：
 *   search*  跨整个 GitHub 按关键词搜：searchRepos / searchIssues / searchCode
 *   list*    列出某个仓库里的一批东西：listIssues / listPRs / listReleases / listCommits / listFiles
 *   名词     读一个东西的详情：repo（信息 + README）/ issue（issue 或 PR 的正文 + 评论）/ file / user
 *   另外 trending 是 GitHub Trending 榜（没有 API，抓网页）
 *
 * 这个库只管“调研、读东西”，全部只读。下面这些更复杂的事直接用 gh 命令行（本机装了 gh，令牌也是共用的）：
 *   - PR 的 diff / 改动文件 / review 意见：gh pr diff <号> -R o/r、gh pr view <号> -R o/r --comments
 *   - CI 和 Actions：gh pr checks、gh run list / gh run view --log-failed
 *   - 写操作：开 issue、评论、提 PR、合并、打标签、发 release（gh issue create / gh pr create …）
 *   - 克隆或要看大量源码：gh repo clone o/r（比一个个 file 读快，也没有 1MB 限制）
 *   - 这里没封装的接口：gh api /repos/o/r/...（REST，自动翻页加 --paginate）、gh api graphql（Discussions、Projects 等）
 */
import { execFileSync } from 'node:child_process'

let token
function getToken() {
  if (token !== undefined) return token
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  if (!token) {
    try {
      token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
    } catch {
      token = ''
    }
  }
  return token
}

async function gh(path, { raw = false } = {}) {
  const headers = { 'User-Agent': 'seed-browser', Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
  if (getToken()) headers.Authorization = `Bearer ${getToken()}`
  const r = await fetch(path.startsWith('http') ? path : `https://api.github.com${path}`, { headers })
  if (r.status === 404) throw new SeedBrowserError('NOT_FOUND', `GitHub 404：${path}`, '检查仓库名 / 编号')
  if (r.status === 401) throw new SeedBrowserError('NEED_LOGIN', 'GitHub 令牌无效或过期', '重新 gh auth login，或者更新 GITHUB_TOKEN')
  if (r.status === 403 || r.status === 429) {
    const reset = r.headers.get('x-ratelimit-reset')
    const left = r.headers.get('x-ratelimit-remaining')
    if (left === '0' || r.status === 429)
      throw new SeedBrowserError('BLOCKED', `GitHub API 限流${reset ? `，${new Date(reset * 1000).toLocaleTimeString()} 恢复` : ''}`, getToken() ? '等一会儿再试' : '没有令牌每小时只有 60 次：装 gh 并 gh auth login，或设置 GITHUB_TOKEN')
    if (path.startsWith('/search/code') && !getToken()) throw new SeedBrowserError('NEED_LOGIN', '搜代码必须带令牌', '装 gh 并 gh auth login，或设置 GITHUB_TOKEN')
    throw new SeedBrowserError('HTTP_ERROR', `GitHub 403：${(await r.text()).slice(0, 200)}`)
  }
  if (!r.ok) throw new SeedBrowserError('HTTP_ERROR', `GitHub ${r.status}：${(await r.text()).slice(0, 200)}`)
  return raw ? r.text() : r.json()
}

const day = s => s?.slice(0, 10)
const repoName = x => {
  const m = String(x).match(/(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$/)
  if (!m) throw new SeedBrowserError('BAD_ARGS', `要 owner/repo 或仓库链接：${x}`)
  return m[1]
}
const repoOf = r => ({
  repo: r.full_name,
  description: r.description,
  stars: r.stargazers_count,
  forks: r.forks_count,
  language: r.language,
  topics: (r.topics || []).join(',') || undefined,
  updated: day(r.pushed_at),
  created: day(r.created_at),
  archived: r.archived || undefined,
  url: r.html_url,
})
const issueOf = i => ({
  repo: i.repository_url?.replace('https://api.github.com/repos/', ''),
  number: i.number,
  title: i.title,
  kind: i.pull_request ? 'pr' : 'issue',
  state: i.state,
  author: i.user?.login,
  comments: i.comments,
  reactions: i.reactions?.total_count,
  labels: (i.labels || []).map(l => l.name).join(',') || undefined,
  created: day(i.created_at),
  updated: day(i.updated_at),
  url: i.html_url,
})

/** 跨 GitHub 搜仓库。q 支持 GitHub 语法（language:rust stars:>1000 topic:llm pushed:>2025-01-01）；sort：best-match stars forks updated
 *  @example searchRepos('sqlite language:rust', { limit: 10, sort: 'stars' }) */
export async function searchRepos(q, { limit = 20, sort = 'best-match' } = {}) {
  const p = new URLSearchParams({ q, per_page: String(Math.min(limit, 100)) })
  if (sort !== 'best-match') p.set('sort', sort)
  const j = await gh(`/search/repositories?${p}`)
  if (!j.items.length) throw new SeedBrowserError('EMPTY', `没有搜到仓库 ${q}`, '换个关键词，或者放宽条件')
  return j.items.slice(0, limit).map(repoOf)
}

/** 跨 GitHub 按关键词搜 issue / PR。默认只搜 issue，q 里写 is:pr 搜 PR。限定仓库写 repo:o/r。
 *  q 例：'repo:oven-sh/bun memory leak is:open'、'sqlite busy is:pr is:merged'；sort：best-match comments reactions created updated
 *  只想按时间 / 评论数列出某个仓库的 issue（不带关键词）用 listIssues
 *  @example searchIssues('repo:oven-sh/bun is:open segfault', { limit: 10 }) */
export async function searchIssues(q, { limit = 20, sort = 'best-match' } = {}) {
  const p = new URLSearchParams({ q: /\bis:(issue|pr)\b|\btype:/.test(q) ? q : q + ' is:issue', per_page: String(Math.min(limit, 100)) })
  if (sort !== 'best-match') p.set('sort', sort)
  const j = await gh(`/search/issues?${p}`)
  if (!j.items.length) throw new SeedBrowserError('EMPTY', `没有搜到 ${q}`, '换个关键词')
  return j.items.slice(0, limit).map(issueOf)
}

/** 跨 GitHub 搜代码（必须有令牌），只返回命中的文件，内容用 file 读。q 例：'WAL journal_mode language:go'、'repo:o/r useEffect'
 *  @login required 要 gh auth login 或 GITHUB_TOKEN
 *  @example searchCode('PRAGMA journal_mode=WAL language:go', { limit: 10 }) */
export async function searchCode(q, { limit = 20 } = {}) {
  const j = await gh(`/search/code?${new URLSearchParams({ q, per_page: String(Math.min(limit, 100)) })}`)
  return j.items.slice(0, limit).map(c => ({ repo: c.repository.full_name, path: c.path, url: c.html_url }))
}

/** 一个仓库的详情：star、语言、许可证、最新版本 + README（readme: false 不要 README）。参数可以是 owner/repo 或仓库链接
 *  @example repo('oven-sh/bun') */
export async function repo(name, { readme = true, budget = 8000 } = {}) {
  name = repoName(name)
  const [r, md, rel] = await Promise.all([
    gh(`/repos/${name}`),
    readme ? gh(`/repos/${name}/readme`, { raw: true }).catch(() => '') : '',
    gh(`/repos/${name}/releases/latest`).catch(() => null),
  ])
  return {
    ...repoOf(r),
    homepage: r.homepage || undefined,
    license: r.license?.spdx_id,
    openIssues: r.open_issues_count,
    watchers: r.subscribers_count,
    defaultBranch: r.default_branch,
    latestRelease: rel ? `${rel.tag_name} (${day(rel.published_at)})` : undefined,
    readme: md ? (md.length > budget ? md.slice(0, budget) + `\n…（README 共 ${md.length} 字，截断了）` : md) : undefined,
  }
}

/** 一个 issue 或 PR 的正文和评论（PR 也用这个）。可以传链接，或 ('o/r', 123)
 *  PR 的代码改动和 review 意见这里没有，用 gh pr diff / gh pr view --comments
 *  @example issue('https://github.com/oven-sh/bun/issues/1', { limit: 20 }) */
export async function issue(urlOrRepo, number = '', { limit = 50 } = {}) {
  let name, num
  const m = String(urlOrRepo).match(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull|discussions)\/(\d+)/)
  if (m) [name, num] = [m[1], m[2]]
  else [name, num] = [repoName(urlOrRepo), number]
  if (typeof number === 'object' && number) limit = number.limit ?? limit
  if (!num || typeof num === 'object') throw new SeedBrowserError('BAD_ARGS', '要 issue 链接，或者 (owner/repo, 编号)')
  const i = await gh(`/repos/${name}/issues/${num}`)
  const comments = []
  for (let page = 1; comments.length < limit && page <= 10; page++) {
    const c = await gh(`/repos/${name}/issues/${num}/comments?per_page=100&page=${page}`)
    comments.push(...c)
    if (c.length < 100) break
  }
  return {
    ...issueOf(i),
    repo: name,
    body: i.body || '',
    commentList: comments.slice(0, limit).map(c => ({ author: c.user?.login, time: day(c.created_at), reactions: c.reactions?.total_count || undefined, text: c.body })),
  }
}

/** 列出某个仓库的 issue（不含 PR）。state：open closed all；sort：created updated comments（comments = 讨论最多的）
 *  要按关键词找用 searchIssues；要列 PR 用 listPRs
 *  @example listIssues('oven-sh/bun', { state: 'open', sort: 'comments', limit: 10 }) */
export async function listIssues(name, { state = 'open', sort = 'created', limit = 30 } = {}) {
  return listIssuesOrPRs(name, { state, sort, limit, pulls: false })
}

/** 列出某个仓库的 PR。state：open closed all；sort：created updated popularity long-running
 *  @example listPRs('oven-sh/bun', { state: 'open', limit: 10 }) */
export async function listPRs(name, { state = 'open', sort = 'created', limit = 30 } = {}) {
  return listIssuesOrPRs(name, { state, sort, limit, pulls: true })
}

// /issues 接口会把 PR 也混进来（按评论数排时前几页可能全是 PR），过滤掉 PR 后不够数就接着翻页，最多翻 5 页
async function listIssuesOrPRs(name, { state, sort, limit, pulls }) {
  name = repoName(name)
  const perPage = pulls ? Math.min(limit, 100) : 100
  const out = []
  for (let page = 1; page <= 5 && out.length < limit; page++) {
    const j = await gh(`/repos/${name}/${pulls ? 'pulls' : 'issues'}?state=${state}&sort=${sort}&direction=desc&per_page=${perPage}&page=${page}`)
    if (!Array.isArray(j)) throw new SeedBrowserError('CHANGED', 'GitHub issue 列表返回的不是数组', '去修 listIssuesOrPRs')
    out.push(...j.filter(i => pulls || !i.pull_request))
    if (j.length < perPage) break
  }
  return out.slice(0, limit).map(i => ({ ...issueOf(i), repo: name }))
}

/** 列出某个仓库的版本发布记录（新的在前），notes 是更新说明
 *  @example listReleases('oven-sh/bun', { limit: 5 }) */
export async function listReleases(name, { limit = 10, budget = 2000 } = {}) {
  name = repoName(name)
  const j = await gh(`/repos/${name}/releases?per_page=${Math.min(limit, 100)}`)
  return j.slice(0, limit).map(r => ({ tag: r.tag_name, name: r.name, time: day(r.published_at), prerelease: r.prerelease || undefined, notes: (r.body || '').slice(0, budget), url: r.html_url }))
}

/** 列出仓库的目录和文件。默认只看根目录一层；path 看某个子目录（如 'crates'）；recursive: true 拉整棵树（树太大时会截断，改用 path 分层看）；ref 指定分支 / tag / sha
 *  要通读大量源码时直接 gh repo clone 更快
 *  @example listFiles('herdrdev/herdr')
 *  @example listFiles('herdrdev/herdr', { path: 'crates' })
 *  @example listFiles('herdrdev/herdr', { recursive: true, limit: 100 }) */
export async function listFiles(name, { path = '', ref = '', recursive = false, limit = 300 } = {}) {
  name = repoName(name)
  const row = (t) => {
    const kind = (t.type === 'tree' || t.type === 'dir') ? 'dir' : 'file'
    return { type: kind, path: t.path, size: kind === 'file' ? t.size : undefined, url: `https://github.com/${name}/${kind === 'dir' ? 'tree' : 'blob'}/${ref || 'HEAD'}/${t.path}` }
  }
  if (!recursive) {
    const clean = String(path).replace(/^\/+|\/+$/g, '')
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const j = await gh(`/repos/${name}/contents/${clean.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${q}`)
    if (!Array.isArray(j)) return [{ type: j.type || 'file', path: j.path || clean, size: j.size, url: j.html_url }]
    const rows = j.map(row).sort((a, b) => (a.type !== b.type) ? (a.type === 'dir' ? -1 : 1) : a.path.localeCompare(b.path))
    if (rows.length > limit) rows.push({ type: 'note', path: `…共 ${rows.length} 项，只显示前 ${limit} 项（--limit 调大）` })
    return rows.slice(0, limit + 1)
  }
  ref = ref || (await gh(`/repos/${name}`)).default_branch
  const j = await gh(`/repos/${name}/git/trees/${encodeURIComponent(ref)}?recursive=1`)
  if (j.truncated) throw new SeedBrowserError('EMPTY', '树太大，GitHub 把接口返回截断了', `改用 path 一层层看，如 listFiles('${name}', { path: 'src' })`)
  const rows = j.tree.filter(t => t.type === 'tree' || t.type === 'blob').map(row).sort((a, b) => a.path.localeCompare(b.path))
  if (rows.length > limit) rows.push({ type: 'note', path: `…共 ${rows.length} 项，只显示前 ${limit} 项（--limit 调大）` })
  return rows.slice(0, limit + 1)
}

/** 读仓库里一个文件的内容（大于 1MB 读不了，用 gh repo clone）。也可以直接传文件链接：file('https://github.com/o/r/blob/main/src/x.rs')；ref 指定分支 / tag / sha
 *  @example file('herdrdev/herdr', 'Cargo.toml')
 *  @example file('https://github.com/herdrdev/herdr/blob/master/AGENTS.md') */
export async function file(name, path = '', { ref = '', budget = 20000 } = {}) {
  const u = String(name).match(/github\.com\/([\w.-]+\/[\w.-]+)\/blob\/([^/]+)\/(.+)$/)
  if (u) { name = u[1]; ref = ref || decodeURIComponent(u[2]); path = path || decodeURIComponent(u[3]) }
  name = repoName(name)
  const clean = String(path).replace(/^\/+|\/+$/g, '')
  if (!clean) throw new SeedBrowserError('BAD_ARGS', '要文件路径', `如 file('${name}', 'README.md')，或直接传文件链接`)
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : ''
  const text = await gh(`/repos/${name}/contents/${clean.split('/').map(encodeURIComponent).join('/')}${q}`, { raw: true })
  const bytes = Buffer.byteLength(text)
  return {
    repo: name,
    path: clean,
    ref: ref || undefined,
    bytes,
    url: `https://github.com/${name}/blob/${ref || 'HEAD'}/${clean}`,
    content: bytes > budget ? text.slice(0, budget) + `\n…（共 ${bytes} 字节，截断了）` : text,
  }
}

/** 列出某个仓库最近的提交（新的在前，只有标题行）。path 只看某个目录 / 文件的改动；ref 指定分支 / tag / sha
 *  @example listCommits('oven-sh/bun', { limit: 5 }) */
export async function listCommits(name, { limit = 20, path = '', ref = '' } = {}) {
  name = repoName(name)
  const p = new URLSearchParams({ per_page: String(Math.min(limit, 100)) })
  if (path) p.set('path', path)
  if (ref) p.set('sha', ref)
  const j = await gh(`/repos/${name}/commits?${p}`)
  return j.map(c => ({
    repo: name,
    sha: c.sha.slice(0, 7),
    author: c.author?.login || c.commit.author?.name,
    date: day(c.commit.author?.date),
    message: (c.commit.message?.split('\n')[0] || '').slice(0, 120),
    url: c.html_url,
  }))
}

/** 一个用户 / 组织的资料，带最近活跃的 5 个仓库。参数可以是 login 或主页链接
 *  @example user('torvalds') */
export async function user(login) {
  const name = String(login).replace(/.*github\.com\//, '').replace(/\/+.*$/, '').replace(/^\/+|\/+$/g, '')
  if (!name) throw new SeedBrowserError('BAD_ARGS', '要用户 login 或主页链接', '如 user(\'torvalds\')')
  const [u, repos] = await Promise.all([
    gh(`/users/${encodeURIComponent(name)}`),
    gh(`/users/${encodeURIComponent(name)}/repos?sort=pushed&per_page=5`).catch(() => []),
  ])
  return {
    login: u.login,
    name: u.name,
    kind: u.type,
    bio: u.bio,
    followers: u.followers,
    repos: u.public_repos,
    location: u.location || undefined,
    blog: u.blog || undefined,
    created: day(u.created_at),
    url: u.html_url,
    topRepos: repos.map(r => ({ repo: r.full_name, stars: r.stargazers_count, description: r.description, url: r.html_url })),
  }
}

/** GitHub Trending。since：daily weekly monthly；language 是编程语言，如 python、rust、"c++"；spoken 是仓库的自然语言，如 zh 只看中文项目、en
 *  @login none
 *  @example trending({ limit: 25 })
 *  @example trending({ since: 'weekly', language: 'rust', limit: 10 })
 *  @example trending({ since: 'monthly', spoken: 'zh', limit: 10 }) */
export async function trending({ since = 'daily', language = '', spoken = '', limit = 25 } = {}) {
  const r = await fetch(`https://github.com/trending${language ? '/' + encodeURIComponent(language) : ''}?since=${since}${spoken ? `&spoken_language_code=${spoken}` : ''}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })
  const html = await r.text()
  const dec = s => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'").replace(/\s+/g, ' ').trim()
  const num = s => Number(String(s || '').replace(/[^\d]/g, '')) || 0
  const out = []
  for (const [, b] of html.matchAll(/<article\b[^>]*Box-row[^>]*>([\s\S]*?)<\/article>/g)) {
    const repo = b.match(/<h2\b[\s\S]*?href="\/([^"/?#]+\/[^"/?#]+)"/)?.[1]
    if (!repo) continue
    const esc = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out.push({
      rank: out.length + 1,
      repo,
      description: dec(b.match(/<p class="col-9[^"]*">([\s\S]*?)<\/p>/)?.[1] || ''),
      language: dec(b.match(/itemprop="programmingLanguage">([\s\S]*?)<\/span>/)?.[1] || '') || undefined,
      stars: num(b.match(new RegExp(`href="/${esc}/stargazers"[^>]*>([\\s\\S]*?)</a>`))?.[1].replace(/<[^>]*>/g, '')),
      forks: num(b.match(new RegExp(`href="/${esc}/forks"[^>]*>([\\s\\S]*?)</a>`))?.[1].replace(/<[^>]*>/g, '')),
      starsSince: num(b.match(/([\d,]+)\s+stars\s+(?:today|this week|this month)/i)?.[1]),
      url: `https://github.com/${repo}`,
    })
    if (out.length >= limit) break
  }
  if (!out.length) throw new SeedBrowserError(/<article/.test(html) ? 'CHANGED' : 'EMPTY', 'Trending 页面没有解析出仓库', '页面结构可能变了，去修 trending')
  return out
}
