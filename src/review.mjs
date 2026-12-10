// Prepares the review workspace for qodercli and publishes its result as a pull request review.
// Usage: node review.mjs prepare | publish
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repo = process.env.GITHUB_REPOSITORY;
const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const root = path.join(process.env.RUNNER_TEMP, 'qoder');
const gitDir = path.join(root, 'repo');
const workspace = path.join(root, 'workspace');
// Identifies reviews posted by this action, so follow-up runs can find the previous one.
const marker = '<!-- qoder-action-neo -->';

class GitHubError extends Error {
  constructor(status, message) {
    super(`GitHub API ${status}: ${message}`);
    this.status = status;
  }
}

async function github(method, endpoint, body) {
  const res = await fetch(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}${endpoint}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new GitHubError(res.status, text);
  return text ? JSON.parse(text) : null;
}

async function graphql(query, variables) {
  const res = await fetch(process.env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new GitHubError(res.status, JSON.stringify(json.errors ?? json));
  return json.data;
}

// The token goes through environment config so it never shows up in process arguments.
function git(...args) {
  const basic = Buffer.from(`x-access-token:${process.env.GITHUB_TOKEN}`).toString('base64');
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  return execFileSync('git', ['-C', gitDir, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 30 });
}

function diff(from, to, ...options) {
  return parseDiff(git('-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames', ...options, from, to));
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// Patterns without a slash match the file name at any depth, as in .gitignore.
function globToRegExp(glob) {
  let re = glob.includes('/') ? '' : '(?:.*/)?';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else {
        re += '.*';
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re.replace(/^\//, '')}$`);
}

function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = raw.match(/^diff --git a\/(.+) b\/(.+)$/);
      file = { oldPath: m?.[1] ?? '', path: m?.[2] ?? '', status: 'modified', binary: false, added: 0, deleted: 0, hunks: [], raw: [] };
      files.push(file);
      hunk = null;
    }
    if (!file) continue;
    file.raw.push(raw);
    if (raw.startsWith('diff --git ')) continue;
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const mark = raw[0];
      const content = raw.slice(1);
      if (mark === '+') {
        hunk.lines.push({ mark, right: newLine++, content });
        newLeft--;
        file.added++;
      } else if (mark === '-') {
        hunk.lines.push({ mark, left: oldLine++, content });
        oldLeft--;
        file.deleted++;
      } else if (mark === ' ') {
        hunk.lines.push({ mark, left: oldLine++, right: newLine++, content });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const header = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (header) {
      oldLine = Number(header[1]);
      oldLeft = Number(header[2] ?? 1);
      newLine = Number(header[3]);
      newLeft = Number(header[4] ?? 1);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
    } else if (raw.startsWith('new file mode')) {
      file.status = 'added';
    } else if (raw.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (raw.startsWith('rename from ')) {
      file.oldPath = raw.slice('rename from '.length);
      file.status = 'renamed';
    } else if (raw.startsWith('rename to ')) {
      file.path = raw.slice('rename to '.length);
    } else if (raw.startsWith('Binary files ')) {
      file.binary = true;
    } else if (raw.startsWith('--- ') && raw !== '--- /dev/null') {
      file.oldPath = raw.slice(6).replace(/\t$/, '');
    } else if (raw.startsWith('+++ ')) {
      file.path = raw === '+++ /dev/null' ? file.oldPath : raw.slice(6).replace(/\t$/, '');
    }
  }
  return files;
}

// Content of the reviewable diff, independent of line numbers and of the merge base.
function signature(files) {
  return JSON.stringify(files.filter((f) => !f.excluded).map((f) => [f.path, f.status, f.hunks.flatMap((h) => h.lines.map((l) => l.mark + l.content))]));
}

function describe(file) {
  const status = file.status === 'renamed' ? `renamed from ${file.oldPath}` : file.status;
  const note = file.binary ? ', binary' : file.excluded ? ', excluded, diff omitted' : '';
  return `${status}, +${file.added} -${file.deleted}${note}`;
}

function annotate(files, fresh) {
  const out = [];
  for (const file of files) {
    out.push(`### ${file.path} (${describe(file)})`);
    if (file.excluded) continue;
    const added = new Set(fresh?.[file.path]);
    for (const hunk of file.hunks) {
      out.push(hunk.header);
      for (const l of hunk.lines) {
        if (l.mark === '-') out.push(`L${l.left} -| ${l.content}`);
        else if (l.mark === '+') out.push(`R${l.right} ${added.has(l.right) ? '+*' : '+'}| ${l.content}`);
        else out.push(`R${l.right}  | ${l.content}`);
      }
    }
    out.push('');
  }
  return out.join('\n');
}

function projectRules(rules) {
  if (!rules) return '';
  return [
    '## Project rules',
    '',
    'These rules come from the maintainers of the repository. They take precedence over the general guidance, and violations count as issues that need attention.',
    '',
    rules,
    '',
    '',
  ].join('\n');
}

function stripFooter(body) {
  return body.replace(marker, '').replace(/\n*---\n<sub>Qoder CLI[\s\S]*$/, '').trim();
}

async function reviewThreads(prNumber) {
  const [owner, name] = repo.split('/');
  const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id isResolved isOutdated path line originalLine
            comments(first: 50) { nodes { author { login } body pullRequestReview { databaseId } } }
          }
        }
      }
    }
  }`;
  const threads = [];
  let cursor = null;
  do {
    const page = (await graphql(query, { owner, name, number: prNumber, cursor })).repository.pullRequest.reviewThreads;
    threads.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return threads;
}

// The latest review this action posted on the pull request, with the threads its reviews started.
async function previousReview(prNumber) {
  // Installation tokens such as GITHUB_TOKEN cannot read /user; they always post as a bot.
  const self = await github('GET', '/user').then((u) => u.login, () => null);
  const reviews = [];
  for (let page = 1; ; page++) {
    const batch = await github('GET', `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`);
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  // A review carrying the marker but written by the PR author is never trusted.
  const ours = reviews.filter((r) => (r.user?.type === 'Bot' || r.user?.login === self) && r.body?.includes(marker));
  if (ours.length === 0) return null;
  const ids = new Set(ours.map((r) => r.id));
  const threads = (await reviewThreads(prNumber))
    .filter((t) => ids.has(t.comments.nodes[0]?.pullRequestReview?.databaseId))
    .map((t, i) => ({ ...t, key: `T${i + 1}` }));
  const last = ours.at(-1);
  return { sha: last.commit_id, summary: stripFooter(last.body), threads };
}

function previousDoc(previous) {
  const out = ['# Previous review', '', `Reviewed commit: ${previous.sha}`, '', '## Summary', '', previous.summary, '', '## Inline comments', ''];
  if (previous.threads.length === 0) out.push('None.', '');
  for (const t of previous.threads) {
    const state = t.isResolved ? 'resolved' : t.isOutdated ? 'outdated, the code has changed since' : 'open';
    const line = t.line ?? t.originalLine;
    const [first, ...replies] = t.comments.nodes;
    out.push(`### ${t.key}: \`${t.path}\` line ${line} (${state})`, '', first.body, '');
    for (const r of replies) out.push(`Reply from @${r.author?.login ?? 'ghost'}:`, '', r.body.replace(/^/gm, '> '), '');
  }
  return out.join('\n');
}

async function prepare() {
  const prNumber = Number(process.env.PR_NUMBER);
  if (!prNumber) throw new Error('No pull request to review: pass pr_number when the event is not a pull request');
  const language = process.env.LANGUAGE || 'English';
  const exclude = (process.env.EXCLUDE ?? '').split('\n').map((s) => s.trim()).filter(Boolean).map(globToRegExp);
  const pr = await github('GET', `/repos/${repo}/pulls/${prNumber}`);

  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(workspace, 'context'), { recursive: true });
  execFileSync('git', ['init', '-q', gitDir]);
  git('remote', 'add', 'origin', `${server}/${repo}.git`);
  // Blobs are fetched on demand, which keeps large histories cheap.
  git('fetch', '-q', '--no-tags', '--filter=blob:none', 'origin', `+refs/pull/${prNumber}/head:refs/qoder/head`, `+refs/heads/${pr.base.ref}:refs/qoder/base`);
  const headSha = git('rev-parse', 'refs/qoder/head').trim();
  const baseSha = git('merge-base', 'refs/qoder/base', headSha).trim();
  // Symlinks from the PR could point the agent's Read tool outside the workspace.
  git('-c', 'core.symlinks=false', 'worktree', 'add', '-q', '--detach', path.join(workspace, 'head'), headSha);

  const isExcluded = (file) => exclude.some((re) => re.test(file.path));
  const files = diff(baseSha, headSha);
  for (const file of files) file.excluded = isExcluded(file);
  const reviewable = files.filter((f) => !f.excluded && f.hunks.length > 0);
  const skip = (reason) => {
    console.log(`Skipped #${prNumber} at ${headSha}: ${reason}`);
    setOutput('skip', true);
  };
  if (reviewable.length === 0) return skip('no files to review');

  const previous = process.env.INCREMENTAL === 'false' ? null : await previousReview(prNumber);
  let fresh = null;
  let sinceDoc = '';
  if (previous) {
    if (previous.sha === headSha) return skip('this commit was already reviewed');
    const paths = new Set([...reviewable.map((f) => f.path), ...previous.threads.map((t) => t.path)]);
    let since = null;
    try {
      git('fetch', '-q', '--no-tags', '--filter=blob:none', 'origin', previous.sha);
      const before = diff(git('merge-base', 'refs/qoder/base', previous.sha).trim(), previous.sha);
      for (const file of before) file.excluded = isExcluded(file);
      if (signature(before) === signature(files)) return skip(`the pull request diff has not changed since ${previous.sha}`);
      since = diff(previous.sha, headSha).filter((f) => paths.has(f.path));
    } catch (e) {
      console.log(`::warning::Could not compare with the previously reviewed commit ${previous.sha}, every added line counts as new: ${e.message}`);
    }
    fresh = {};
    for (const file of reviewable) {
      const changed = new Set(since?.find((f) => f.path === file.path)?.hunks.flatMap((h) => h.lines.filter((l) => l.mark === '+').map((l) => l.right)));
      const added = file.hunks.flatMap((h) => h.lines.filter((l) => l.mark === '+' && (!since || changed.has(l.right))).map((l) => l.right));
      if (added.length > 0) fresh[file.path] = added;
    }
    sinceDoc = since
      ? since.map((f) => f.raw.join('\n')).join('\n')
      : `The history was rewritten since ${previous.sha}, so the changes since the previous review cannot be isolated. Every added line counts as new.\n`;
    fs.writeFileSync(path.join(workspace, 'context', 'previous-review.md'), previousDoc(previous));
    fs.writeFileSync(path.join(workspace, 'context', 'since-last-review.diff'), sinceDoc);
  }

  const added = files.reduce((n, f) => n + f.added, 0);
  const deleted = files.reduce((n, f) => n + f.deleted, 0);
  const prDoc = [
    `# #${prNumber}: ${pr.title}`,
    '',
    `- Author: @${pr.user.login}`,
    `- Base: ${pr.base.ref} (${baseSha.slice(0, 7)})`,
    `- Head: ${pr.head.label} (${headSha.slice(0, 7)})`,
    `- Changed files: ${files.length} (+${added} -${deleted})`,
    '',
    '## Description',
    '',
    pr.body?.trim() || '(none)',
    '',
    '## Changed files',
    '',
    ...files.map((f) => `- \`${f.path}\` (${describe(f)})`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(workspace, 'context', 'pr.md'), prDoc);
  fs.writeFileSync(path.join(workspace, 'context', 'diff.txt'), annotate(files, fresh));

  const hunks = {};
  for (const file of reviewable) {
    hunks[file.path] = file.hunks.map((h) => ({
      RIGHT: h.lines.filter((l) => l.right !== undefined).map((l) => l.right),
      LEFT: h.lines.filter((l) => l.left !== undefined).map((l) => l.left),
    }));
  }
  const openThreads = Object.fromEntries(previous?.threads.filter((t) => !t.isResolved).map((t) => [t.key, t.id]) ?? []);
  fs.writeFileSync(path.join(root, 'anchors.json'), JSON.stringify({ hunks, fresh }));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ prNumber, headSha, language, previousSha: previous?.sha, threads: openThreads }));

  const template = (name) => fs.readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8');
  // Values are filled in one pass, so placeholders inside them are never expanded.
  const fill = (text, vars) => text.replace(/\{\{(\w+)\}\}/g, (m, key) => (Object.hasOwn(vars, key) ? vars[key] : m));
  const parts = {
    FOLLOW_UP: previous ? `${template('follow-up').trim()}\n\n` : '',
    SUMMARY: template(previous ? 'follow-up-summary' : 'summary').trim(),
  };
  const text = fill(fill(template('review'), parts), {
    PROJECT_RULES: projectRules(process.env.REVIEW_RULES?.trim()),
    REPO: repo,
    PR_NUMBER: String(prNumber),
    PREVIOUS_SHA: previous?.sha ?? '',
    LANGUAGE: language,
  });
  fs.writeFileSync(path.join(root, 'prompt.md'), text);

  const mode = previous ? `follow-up of ${previous.sha}, ${Object.values(fresh).flat().length} new lines` : 'full review';
  console.log(`Prepared #${prNumber} at ${headSha}: ${reviewable.length} of ${files.length} files to review, ${mode}`);
  setOutput('skip', false);
}

function resultText(raw) {
  const events = [];
  try {
    const parsed = JSON.parse(raw);
    events.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  } catch {
    for (const line of raw.split('\n')) {
      try {
        events.push(JSON.parse(line));
      } catch {}
    }
  }
  const result = events.findLast((e) => e && typeof e.result === 'string');
  if (!result) throw new Error(`No result in qodercli output:\n${raw.slice(0, 2000)}`);
  if (result.is_error) throw new Error(`qodercli failed: ${result.result}`);
  return result.result.trim();
}

function parseReview(text) {
  const candidates = [text];
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  candidates.push(...fenced.reverse(), text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  for (const candidate of candidates) {
    try {
      const review = JSON.parse(candidate);
      if (typeof review?.summary === 'string') {
        return {
          summary: review.summary,
          comments: Array.isArray(review.comments) ? review.comments : [],
          fixed: Array.isArray(review.fixed) ? review.fixed : [],
        };
      }
    } catch {}
  }
  console.log('::warning::qodercli did not return the review JSON, posting its reply as the summary');
  return { summary: text, comments: [], fixed: [] };
}

function anchor({ hunks, fresh }, comment) {
  const side = comment.side === 'LEFT' ? 'LEFT' : 'RIGHT';
  const line = Number(comment.line);
  if (!Object.hasOwn(hunks, comment.path)) return null;
  // Follow-up reviews only comment on lines added since the previous review.
  if (fresh && (side !== 'RIGHT' || !Object.hasOwn(fresh, comment.path) || !fresh[comment.path].includes(line))) return null;
  const hunk = hunks[comment.path].find((h) => h[side].includes(line));
  if (!hunk) return null;
  const start = Number(comment.start_line);
  const range = start && start < line && hunk[side].includes(start) ? { start_line: start, start_side: side } : {};
  return { path: comment.path, side, line, ...range };
}

function looseSection(comments, language) {
  if (comments.length === 0) return '';
  const heading = /chinese|中文|^zh/i.test(language) ? '未作为行内评论发布的意见' : 'Comments not posted inline';
  const items = comments.map((c) => `**\`${c.path}:${c.line}\`**\n\n${c.body}`);
  return `\n\n## ${heading}\n\n${items.join('\n\n')}`;
}

async function publish() {
  const { prNumber, headSha, language, previousSha, threads } = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  const anchors = JSON.parse(fs.readFileSync(path.join(root, 'anchors.json'), 'utf8'));
  const review = parseReview(resultText(fs.readFileSync(path.join(root, 'result.json'), 'utf8')));

  const secret = process.env.QODER_PERSONAL_ACCESS_TOKEN;
  const redact = (s) => (secret ? String(s).replaceAll(secret, '***') : String(s));

  const inline = [];
  const loose = [];
  for (const c of review.comments) {
    if (!c?.body) continue;
    const position = anchor(anchors, c);
    if (position) inline.push({ ...position, body: redact(c.body) });
    else loose.push({ ...c, body: redact(c.body) });
  }
  const since = previousSha ? ` · since ${previousSha.slice(0, 7)}` : '';
  const footer = `\n\n---\n<sub>Qoder CLI ${process.env.QODERCLI_VERSION ?? ''} · ${process.env.MODEL} · ${headSha.slice(0, 7)}${since}</sub>\n${marker}`;
  const summary = redact(review.summary);
  const endpoint = `/repos/${repo}/pulls/${prNumber}/reviews`;

  let posted;
  try {
    posted = await github('POST', endpoint, { commit_id: headSha, event: 'COMMENT', body: summary + looseSection(loose, language) + footer, comments: inline });
  } catch (e) {
    if (!(e instanceof GitHubError) || e.status !== 422 || inline.length === 0) throw e;
    console.log(`::warning::GitHub rejected the inline comments, folding them into the summary: ${e.message}`);
    posted = await github('POST', endpoint, { commit_id: headSha, event: 'COMMENT', body: summary + looseSection([...inline, ...loose], language) + footer });
    loose.push(...inline.splice(0));
  }

  let resolved = 0;
  for (const key of new Set(review.fixed)) {
    if (!Object.hasOwn(threads ?? {}, key)) continue;
    try {
      await graphql('mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }', { id: threads[key] });
      resolved++;
    } catch (e) {
      console.log(`::warning::Could not resolve the fixed review threads, which needs contents: write: ${e.message}`);
      break;
    }
  }
  console.log(`Posted review on #${prNumber}: ${inline.length} inline comments, ${loose.length} in summary, ${resolved} threads resolved`);
  setOutput('review_url', posted?.html_url ?? '');
}

const command = process.argv[2];
if (command === 'prepare') await prepare();
else if (command === 'publish') await publish();
else throw new Error(`Unknown command: ${command}`);
