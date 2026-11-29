import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectFiles(rootDir, relBase = '') {
  const out = [];
  const entries = fs.readdirSync(path.join(rootDir, relBase), { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(rootDir, rel));
    } else if (entry.isFile()) {
      if (rel === 'meta.json' || rel === 'thumb.png') continue;
      out.push(rel);
    }
  }
  return out;
}

function sortFilePaths(paths) {
  return [...paths].sort((a, b) => {
    if (a === 'design.json') return -1;
    if (b === 'design.json') return 1;
    return a.localeCompare(b, 'en');
  });
}

function sortTemplateIds(ids) {
  return [...ids].sort((a, b) => {
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    return a.localeCompare(b, 'en');
  });
}

function getLastCommitSha(repoRoot, relPath) {
  return execFileSync('git', ['log', '-1', '--format=%H', '--', relPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function buildDist({ repoRoot, outDir, now = new Date().toISOString() }) {
  const blockedPath = path.join(repoRoot, 'blocked.json');
  let blocked = [];
  if (fs.existsSync(blockedPath)) {
    const raw = JSON.parse(fs.readFileSync(blockedPath, 'utf8'));
    if (!Array.isArray(raw)) {
      throw new Error('blocked.json must be a JSON array');
    }
    blocked = raw.map((id) => String(id));
  }
  const blockedSet = new Set(blocked);

  fs.rmSync(outDir, { recursive: true, force: true });
  const thumbsDir = path.join(outDir, 'thumbs');
  fs.mkdirSync(thumbsDir, { recursive: true });

  const templatesRoot = path.join(repoRoot, 'templates');
  const candidateIds = fs.existsSync(templatesRoot)
    ? fs
        .readdirSync(templatesRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
    : [];

  const templates = [];
  for (const dirId of sortTemplateIds(candidateIds)) {
    if (blockedSet.has(dirId)) continue;

    const dirPath = path.join(templatesRoot, dirId);
    const metaPath = path.join(dirPath, 'meta.json');
    const thumbPath = path.join(dirPath, 'thumb.png');
    if (!fs.existsSync(metaPath) || !fs.existsSync(thumbPath)) {
      throw new Error(`templates/${dirId} is missing meta.json or thumb.png`);
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const id = String(meta.id ?? dirId);
    if (blockedSet.has(id)) continue;

    const version = Number(meta.version) || 1;
    const rev = getLastCommitSha(repoRoot, `templates/${dirId}`);
    if (!rev) {
      throw new Error(`No git commit found for templates/${dirId}`);
    }

    const relPaths = sortFilePaths(collectFiles(dirPath));
    const files = [];
    let totalSize = 0;
    for (const rel of relPaths) {
      const buf = fs.readFileSync(path.join(dirPath, ...rel.split('/')));
      totalSize += buf.length;
      files.push({
        path: rel,
        size: buf.length,
        sha256: sha256Hex(buf),
      });
    }

    const thumbRel = `thumbs/${id}-${version}.png`;
    fs.copyFileSync(thumbPath, path.join(outDir, ...thumbRel.split('/')));

    templates.push({
      id,
      version,
      rev,
      name: meta.name,
      description: meta.description ?? '',
      author: {
        login: meta.author?.login ?? '',
        id: meta.author?.id ?? 0,
        name: meta.author?.name ?? null,
      },
      lampMm: meta.lampMm,
      distanceMm: meta.distanceMm,
      thumb: thumbRel,
      size: totalSize,
      files,
      license: meta.license || 'CC-BY-4.0',
      issue: meta.issue,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    });
  }

  const indexObj = {
    format: 1,
    updatedAt: now,
    blocked,
    templates,
  };
  const indexJson = `${JSON.stringify(indexObj, null, 2)}\n`;
  const indexBuf = Buffer.from(indexJson, 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.json'), indexBuf);

  const pointerObj = {
    format: 1,
    updatedAt: now,
    sha256: sha256Hex(indexBuf),
  };
  fs.writeFileSync(path.join(outDir, 'pointer.json'), `${JSON.stringify(pointerObj, null, 2)}\n`, 'utf8');

  return { index: indexObj, pointer: pointerObj };
}

// CLI entrypoint.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let outDir = '';
  let repoRoot = process.cwd();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = path.resolve(args[++i]);
    } else if (args[i] === '--repo' && args[i + 1]) {
      repoRoot = path.resolve(args[++i]);
    }
  }
  if (!outDir) {
    console.error('Usage: node build-dist.mjs --out <dir> [--repo <dir>]');
    process.exit(2);
  }
  const { index, pointer } = buildDist({ repoRoot, outDir });
  console.log(`Built dist index with ${index.templates.length} template(s), sha256=${pointer.sha256}`);
}
