export const CHECK_MARKER = '<!-- template-check -->';
const META_RE = /<!--\s*template-check-meta:(\{[\s\S]*?\})\s*-->/;

const SECTION_ALIASES = new Map([
  ['模板名称', 'name'],
  ['name', 'name'],
  ['说明', 'description'],
  ['description', 'description'],
  ['署名', 'displayName'],
  ['display_name', 'displayName'],
  ['模板文件', 'package'],
  ['模板压缩包', 'package'],
  ['package', 'package'],
  ['版权与授权确认', 'license'],
  ['版权与授权', 'license'],
  ['license', 'license'],
  ['提交作者设置', 'anonymous'],
  ['作者署名选项', 'anonymous'],
  ['anonymous', 'anonymous'],
]);

function cleanValue(raw) {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed === '_No response_' || trimmed === '_无回复_') return '';
  return trimmed;
}

function isAllowedGithubAttachmentUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return false;
    return (
      u.pathname.startsWith('/user-attachments/') ||
      /^\/[^/]+\/[^/]+\/files\//.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function looksLikeZipUrl(url, linkText = '') {
  try {
    const u = new URL(url);
    if (u.pathname.toLowerCase().endsWith('.zip')) return true;
  } catch {
    return false;
  }
  return linkText.trim().toLowerCase().endsWith('.zip');
}

export function extractZipUrl(text) {
  if (!text) return null;

  // Prefer Markdown links [label](url) pointing to a .zip attachment.
  const mdLinkRe = /\[([^\]]*)\]\((https:\/\/github\.com\/[^\s)]+)\)/g;
  let fallbackUrl = null;
  for (const m of text.matchAll(mdLinkRe)) {
    const [, label, url] = m;
    if (!isAllowedGithubAttachmentUrl(url)) continue;
    if (looksLikeZipUrl(url, label)) return url;
    if (!fallbackUrl) fallbackUrl = url;
  }

  // Next check bare URLs.
  const bareUrlRe = /https:\/\/github\.com\/(?:user-attachments\/[^\s<>()"']+|[^/\s<>()"']+\/[^/\s<>()"']+\/files\/[^\s<>()"']+)/g;
  for (const m of text.matchAll(bareUrlRe)) {
    const url = m[0].replace(/[.,;:!?)]+$/, '');
    if (!isAllowedGithubAttachmentUrl(url)) continue;
    if (looksLikeZipUrl(url)) return url;
    if (!fallbackUrl) fallbackUrl = url;
  }

  return fallbackUrl;
}

function hasCheckedBox(text, keyword = '') {
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (/^\s*[-*]\s+\[[xX]\]\s+/.test(line)) {
      if (!keyword || line.includes(keyword)) return true;
    }
  }
  return false;
}

export function parseIssueBody(body = '') {
  const sections = {};
  const lines = String(body || '').split(/\r?\n/);
  let currentKey = null;
  let buffer = [];

  const flush = () => {
    if (currentKey) {
      sections[currentKey] = buffer.join('\n').trim();
    }
    buffer = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^#{2,3}\s+(.+?)\s*$/);
    if (headingMatch) {
      flush();
      const rawHeading = headingMatch[1].trim();
      const mapped = SECTION_ALIASES.get(rawHeading) || SECTION_ALIASES.get(rawHeading.toLowerCase()) || null;
      currentKey = mapped;
    } else if (currentKey) {
      buffer.push(line);
    }
  }
  flush();

  const name = cleanValue(sections.name);
  const description = cleanValue(sections.description);
  const displayName = cleanValue(sections.displayName);
  const zipUrl = extractZipUrl(sections.package) || extractZipUrl(body);
  const licenseConfirmed =
    hasCheckedBox(sections.license) || hasCheckedBox(body, 'CC BY 4.0');
  const anonymous =
    hasCheckedBox(sections.anonymous) || hasCheckedBox(body, '不要用我的 GitHub 账户作为提交作者');

  return {
    name,
    description,
    displayName: displayName || null,
    zipUrl,
    licenseConfirmed,
    anonymous,
  };
}

export function parseCheckMarker(commentBody = '') {
  const m = String(commentBody || '').match(META_RE);
  if (!m) return {};
  try {
    const parsed = JSON.parse(m[1]);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function formatCheckMarker(meta = {}) {
  return `${CHECK_MARKER}\n<!-- template-check-meta:${JSON.stringify(meta)} -->`;
}
