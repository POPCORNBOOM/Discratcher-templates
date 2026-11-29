import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

function assertAllowedUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('无效的附件下载链接');
  }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com') {
    throw new Error('仅允许从 github.com 下载附件');
  }
  const okPath =
    u.pathname.startsWith('/user-attachments/') ||
    /^\/[^/]+\/[^/]+\/files\//.test(u.pathname);
  if (!okPath) {
    throw new Error('不支持的 GitHub 附件路径');
  }
}

function runCurl(url, destPath, maxBytes, token) {
  const args = [
    '-fsSL',
    '--max-time', '60',
    '--max-filesize', String(maxBytes),
    '-o', destPath,
  ];
  if (token) {
    args.push('-H', `Authorization: Bearer ${token}`);
  }
  args.push(url);
  execFileSync('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

export function downloadZip(url, destPath, { token = '', maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  assertAllowedUrl(url);

  // Public repo attachments normally require no auth; fall back to GH token if needed.
  try {
    runCurl(url, destPath, maxBytes, '');
  } catch (firstErr) {
    if (!token) {
      throw new Error(`下载附件失败: ${firstErr.stderr?.toString('utf8')?.trim() || firstErr.message}`);
    }
    try {
      runCurl(url, destPath, maxBytes, token);
    } catch (secondErr) {
      throw new Error(`下载附件失败: ${secondErr.stderr?.toString('utf8')?.trim() || secondErr.message}`);
    }
  }

  const stat = fs.statSync(destPath);
  if (stat.size === 0) {
    throw new Error('下载的文件为空');
  }
  if (stat.size > maxBytes) {
    throw new Error(`压缩包文件大小 (${stat.size} 字节) 超出下载上限`);
  }
  return stat.size;
}
