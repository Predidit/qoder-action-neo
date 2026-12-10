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
      file = { oldPath: m?.[1] ?? '', path: m?.[2] ?? '', status: 'modified', binary: false, added: 0, deleted: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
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

function describe(file) {
  const status = file.status === 'renamed' ? `renamed from ${file.oldPath}` : file.status;
  const note = file.binary ? ', binary' : file.excluded ? ', excluded, diff omitted' : '';
  return `${status}, +${file.added} -${file.deleted}${note}`;
}

function annotate(files) {
  const out = [];
  for (const file of files) {
    out.push(`### ${file.path} (${describe(file)})`);
    if (file.excluded) continue;
    for (const hunk of file.hunks) {
      out.push(hunk.header);
      for (const l of hunk.lines) {
        out.push(l.mark === '-' ? `L${l.left} -| ${l.content}` : `R${l.right} ${l.mark === '+' ? '+' : ' '}| ${l.content}`);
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

  const files = parseDiff(git('-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames', baseSha, headSha));
  for (const file of files) file.excluded = exclude.some((re) => re.test(file.path));
  const reviewable = files.filter((f) => !f.excluded && f.hunks.length > 0);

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
  fs.writeFileSync(path.join(workspace, 'context', 'diff.txt'), annotate(files));

  const anchors = {};
  for (const file of reviewable) {
    anchors[file.path] = file.hunks.map((h) => ({
      RIGHT: h.lines.filter((l) => l.right !== undefined).map((l) => l.right),
      LEFT: h.lines.filter((l) => l.left !== undefined).map((l) => l.left),
    }));
  }
  fs.writeFileSync(path.join(root, 'anchors.json'), JSON.stringify(anchors));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ prNumber, headSha, language }));

  const prompt = fs
    .readFileSync(new URL('./prompt.md', import.meta.url), 'utf8')
    .replace('{{PROJECT_RULES}}', () => projectRules(process.env.REVIEW_RULES?.trim()))
    .replaceAll('{{REPO}}', repo)
    .replaceAll('{{PR_NUMBER}}', String(prNumber))
    .replaceAll('{{LANGUAGE}}', language);
  fs.writeFileSync(path.join(root, 'prompt.md'), prompt);

  console.log(`Prepared #${prNumber} at ${headSha}: ${reviewable.length} of ${files.length} files to review`);
  setOutput('skip', reviewable.length === 0);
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
        return { summary: review.summary, comments: Array.isArray(review.comments) ? review.comments : [] };
      }
    } catch {}
  }
  console.log('::warning::qodercli did not return the review JSON, posting its reply as the summary');
  return { summary: text, comments: [] };
}

function anchor(anchors, comment) {
  const side = comment.side === 'LEFT' ? 'LEFT' : 'RIGHT';
  const line = Number(comment.line);
  if (!Object.hasOwn(anchors, comment.path)) return null;
  const hunk = anchors[comment.path].find((h) => h[side].includes(line));
  if (!hunk) return null;
  const start = Number(comment.start_line);
  const range = start && start < line && hunk[side].includes(start) ? { start_line: start, start_side: side } : {};
  return { path: comment.path, side, line, ...range };
}

function looseSection(comments, language) {
  if (comments.length === 0) return '';
  const heading = /chinese|中文|^zh/i.test(language) ? '未能定位到 diff 的意见' : 'Comments outside the diff';
  const items = comments.map((c) => `**\`${c.path}:${c.line}\`**\n\n${c.body}`);
  return `\n\n## ${heading}\n\n${items.join('\n\n')}`;
}

async function publish() {
  const { prNumber, headSha, language } = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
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
  const footer = `\n\n---\n<sub>Qoder CLI ${process.env.QODERCLI_VERSION ?? ''} · ${process.env.MODEL} · ${headSha.slice(0, 7)}</sub>`;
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
  console.log(`Posted review on #${prNumber}: ${inline.length} inline comments, ${loose.length} in summary`);
  setOutput('review_url', posted?.html_url ?? '');
}

const command = process.argv[2];
if (command === 'prepare') await prepare();
else if (command === 'publish') await publish();
else throw new Error(`Unknown command: ${command}`);
