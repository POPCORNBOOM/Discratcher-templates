import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadZip } from './download.mjs';
import { addLabels, findCheckComment, removeLabel, upsertCheckComment } from './github-api.mjs';
import { formatCheckMarker, parseCheckMarker, parseIssueBody } from './parse-issue.mjs';
import { validateZipFile } from './validate.mjs';

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function buildCommentBody({ checks, ok, validation, form, removedApproved, meta }) {
  const lines = [
    formatCheckMarker(meta),
    ok ? '### ✓ 模板自动检查通过' : '### ✗ 模板自动检查未通过',
    '',
  ];

  for (const item of checks) {
    lines.push(`- ${item.ok ? '✓' : '✗'} **${item.label}**：${item.detail}`);
  }

  if (removedApproved) {
    lines.push('');
    lines.push('> 检测到压缩包在审核通过后发生变更（或校验未通过），已自动移除 `approved` 标签，请等待维护者重新审核。');
  }

  if (ok && validation?.manifest) {
    const templateName = (form.name || validation.manifest.name).trim();
    const lamp = validation.manifest.lampMm.join(', ');
    lines.push('');
    lines.push('#### 模板摘要');
    lines.push(`- 名称：${templateName}`);
    lines.push(`- 灯体尺寸 (lampMm)：[${lamp}] mm`);
    lines.push(`- 距离 (distanceMm)：${validation.manifest.distanceMm} mm`);
    lines.push(`- 文件数：${validation.fileCount}，解压总计：${formatBytes(validation.totalUncompressed)}`);
    if (validation.thumbSize) {
      lines.push(`- 缩略图：${validation.thumbSize.width}x${validation.thumbSize.height} PNG（审核发布后将展示于索引中）`);
    }
    lines.push(`- 压缩包 SHA-256：\`${validation.zipSha256}\``);
    lines.push('');
    lines.push('等待维护者审核并添加 `approved` 标签后自动发布。');
  } else {
    lines.push('');
    lines.push('请根据以上提示修改并重新编辑本 Issue，保存后会自动重新检查。');
  }

  return lines.join('\n');
}

function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || '';

  if (!eventPath || !repo) {
    throw new Error('Missing GITHUB_EVENT_PATH or GITHUB_REPOSITORY');
  }

  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const issue = event.issue;
  if (!issue) {
    throw new Error('Event payload does not contain issue');
  }

  const issueNumber = issue.number;
  const labels = (issue.labels || []).map((l) => l.name);
  const hasApproved = labels.includes('approved');

  const form = parseIssueBody(issue.body || '');
  const existingComment = findCheckComment(repo, issueNumber);
  const prevMeta = existingComment ? parseCheckMarker(existingComment.body) : {};

  const checks = [];
  let validation = null;
  let tmpDir = null;

  // Check form-level fields first.
  checks.push({
    label: '版权与 CC BY 4.0 授权确认',
    ok: form.licenseConfirmed,
    detail: form.licenseConfirmed ? '已确认' : '请勾选 CC BY 4.0 授权确认项',
  });

  if (form.name) {
    const nameOk = form.name.length >= 1 && form.name.length <= 60;
    checks.push({
      label: '表单模板名称',
      ok: nameOk,
      detail: nameOk ? form.name : `长度需在 1 至 60 个字符之间（当前为 ${form.name.length}）`,
    });
  }

  if (!form.zipUrl) {
    checks.push({
      label: '模板压缩包链接',
      ok: false,
      detail: '未在 Issue 正文中找到有效的 GitHub .zip 附件链接',
    });
  } else {
    checks.push({
      label: '模板压缩包链接',
      ok: true,
      detail: '已识别附件链接',
    });

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discratcher-check-'));
    const zipPath = path.join(tmpDir, 'submission.zip');
    try {
      downloadZip(form.zipUrl, zipPath, { token });
      validation = validateZipFile(zipPath);
      checks.push(...validation.checks);
    } catch (err) {
      checks.push({
        label: '下载压缩包',
        ok: false,
        detail: err.message,
      });
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const allOk = checks.every((c) => c.ok);
  const currentZipSha256 = validation?.zipSha256 || null;

  // Revoke approved label if the issue was edited after approval with a different zip.
  let removedApproved = false;
  const expectedApprovedSha = prevMeta.approvedSha256 || (hasApproved ? prevMeta.zipSha256 : null) || null;
  const nextMeta = { zipSha256: currentZipSha256 };

  if (hasApproved) {
    const shaChanged = !currentZipSha256 || (expectedApprovedSha && currentZipSha256 !== expectedApprovedSha);
    if (!allOk || shaChanged) {
      removeLabel(repo, issueNumber, 'approved');
      removedApproved = true;
    } else {
      nextMeta.approvedSha256 = expectedApprovedSha || currentZipSha256;
    }
  }

  const commentBody = buildCommentBody({
    checks,
    ok: allOk,
    validation,
    form,
    removedApproved,
    meta: nextMeta,
  });

  upsertCheckComment(repo, issueNumber, commentBody, existingComment?.id || null);

  if (allOk) {
    addLabels(repo, issueNumber, ['valid']);
    removeLabel(repo, issueNumber, 'invalid');
  } else {
    addLabels(repo, issueNumber, ['invalid']);
    removeLabel(repo, issueNumber, 'valid');
  }
}

main();
