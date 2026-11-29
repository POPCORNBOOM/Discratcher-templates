import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadZip } from './download.mjs';
import {
  addLabels,
  closeIssueCompleted,
  findCheckComment,
  getCollaboratorPermission,
  postComment,
  removeLabel,
  upsertCheckComment,
} from './github-api.mjs';
import { formatCheckMarker, parseIssueBody } from './parse-issue.mjs';
import { validateZipFile } from './validate.mjs';

const ALLOWED_PERMISSIONS = new Set(['write', 'maintain', 'admin']);
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function setOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  fs.appendFileSync(outPath, `${key}=${value}\n`, 'utf8');
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function updateCheckCommentApprovedSha(repo, issueNumber, zipSha256) {
  const existing = findCheckComment(repo, issueNumber);
  if (!existing) return;
  const newMarker = formatCheckMarker({ zipSha256, approvedSha256: zipSha256 });
  const updatedBody = existing.body
    .replace(/<!--\s*template-check\s*-->\s*(?:<!--\s*template-check-meta:\{[\s\S]*?\}\s*-->)?/, newMarker);
  upsertCheckComment(repo, issueNumber, updatedBody, existing.id);
}

function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || '';
  const repoRoot = process.cwd();

  if (!eventPath || !repo) {
    throw new Error('Missing GITHUB_EVENT_PATH or GITHUB_REPOSITORY');
  }

  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const issue = event.issue;
  const senderLogin = event.sender?.login;
  if (!issue || !senderLogin) {
    throw new Error('Event payload missing issue or sender');
  }

  const issueNumber = issue.number;
  const id = String(issueNumber);

  // Verify labeler has write, maintain, or admin permission.
  const perm = getCollaboratorPermission(repo, senderLogin);
  if (!ALLOWED_PERMISSIONS.has(perm)) {
    removeLabel(repo, issueNumber, 'approved');
    postComment(
      repo,
      issueNumber,
      `@${senderLogin} 仅仓库维护者可添加 \`approved\` 标签触发发布，已自动移除该标签。`,
    );
    setOutput('published', 'false');
    return;
  }

  const form = parseIssueBody(issue.body || '');
  const preErrors = [];
  if (!form.licenseConfirmed) {
    preErrors.push('未勾选 CC BY 4.0 授权确认项');
  }
  if (!form.zipUrl) {
    preErrors.push('未在 Issue 正文中找到有效的 GitHub .zip 附件链接');
  }
  if (form.name && form.name.length > 60) {
    preErrors.push(`表单模板名称超过 60 个字符（当前为 ${form.name.length}）`);
  }

  let validation = null;
  if (preErrors.length === 0) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discratcher-publish-'));
    const zipPath = path.join(tmpDir, 'submission.zip');
    try {
      downloadZip(form.zipUrl, zipPath, { token });
      validation = validateZipFile(zipPath);
      if (!validation.ok) {
        preErrors.push(...validation.errors);
      }
    } catch (err) {
      preErrors.push(err.message);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (preErrors.length > 0 || !validation?.ok) {
    removeLabel(repo, issueNumber, 'approved');
    addLabels(repo, issueNumber, ['invalid']);
    removeLabel(repo, issueNumber, 'valid');
    const detail = preErrors.map((e) => `- ${e}`).join('\n');
    postComment(
      repo,
      issueNumber,
      `### ✗ 发布前复检未通过\n\n已移除 \`approved\` 标签，请修正以下问题后重新审核：\n\n${detail}`,
    );
    setOutput('published', 'false');
    process.exit(1);
  }

  // Determine version and timestamps.
  const nowIso = new Date().toISOString();
  const targetDir = path.join(repoRoot, 'templates', id);
  const metaPath = path.join(targetDir, 'meta.json');

  let version = 1;
  let createdAt = nowIso;
  if (fs.existsSync(metaPath)) {
    try {
      const oldMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      version = (Number(oldMeta.version) || 0) + 1;
      if (typeof oldMeta.createdAt === 'string' && oldMeta.createdAt) {
        createdAt = oldMeta.createdAt;
      }
    } catch {
      version = 1;
    }
  }

  const templateName = (form.name || validation.manifest.name).trim();
  const templateDesc = form.description || validation.manifest.description || '';
  const submitterLogin = issue.user.login;
  const submitterId = issue.user.id;
  const displayName = form.displayName || null;

  const meta = {
    id,
    version,
    name: templateName,
    description: templateDesc,
    author: {
      login: submitterLogin,
      id: submitterId,
      name: displayName,
    },
    license: 'CC-BY-4.0',
    issue: issueNumber,
    lampMm: validation.manifest.lampMm,
    distanceMm: validation.manifest.distanceMm,
    createdAt,
    updatedAt: nowIso,
    zipSha256: validation.zipSha256,
  };

  // Replace template directory contents (manifest.json is intentionally not stored).
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  for (const [relPath, buf] of validation.files.entries()) {
    if (relPath === 'manifest.json') continue;
    const outFile = path.join(targetDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, buf);
  }
  fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  // Commit to main with submitter (or bot if anonymous) as git author.
  runGit(['add', '-A', '--', `templates/${id}`], repoRoot);

  const commitTitle = `模板 #${id} ${templateName.replace(/[\r\n]+/g, ' ')}`;
  const commitArgs = [
    '-c', `user.name=${BOT_NAME}`,
    '-c', `user.email=${BOT_EMAIL}`,
    'commit',
    '-m', commitTitle,
  ];
  if (!form.anonymous) {
    const safeAuthorName = (displayName || submitterLogin).replace(/[<>\r\n]/g, '').trim() || submitterLogin;
    const authorEmail = `${submitterId}+${submitterLogin}@users.noreply.github.com`;
    commitArgs.push('--author', `${safeAuthorName} <${authorEmail}>`);
  }

  runGit(commitArgs, repoRoot);
  const commitSha = runGit(['rev-parse', 'HEAD'], repoRoot);

  // Normal push only; main is append-only.
  runGit(['push', 'origin', 'main'], repoRoot);

  // Record approved zip sha in check comment marker, confirm publication, and close issue.
  updateCheckCommentApprovedSha(repo, issueNumber, validation.zipSha256);
  addLabels(repo, issueNumber, ['valid']);
  removeLabel(repo, issueNumber, 'invalid');

  postComment(
    repo,
    issueNumber,
    [
      `### ✓ 模板 #${id} 已发布 (v${version})`,
      '',
      `- 名称：${templateName}`,
      `- 提交：\`${commitSha.slice(0, 7)}\``,
      `- 协议：CC BY 4.0`,
      '',
      '正在重建 `dist` 索引分支，稍后即可在 Discratcher 中看到此模板。感谢贡献！',
    ].join('\n'),
  );

  closeIssueCompleted(repo, issueNumber);
  setOutput('published', 'true');
}

main();
