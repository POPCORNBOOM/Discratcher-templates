import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDist } from '../build-dist.mjs';
import { CHECK_MARKER, formatCheckMarker, parseCheckMarker, parseIssueBody } from '../parse-issue.mjs';
import { sha256Hex, validateZipBuffer, validateZipFile } from '../validate.mjs';
import { crc32 } from '../zip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, '..');

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeMinimalPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeMinimalJpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
}

function makeMinimalWebp() {
  const buf = Buffer.alloc(16);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  return buf;
}

function makeMinimalBmp() {
  return Buffer.from([0x42, 0x4d, 0x1e, 0x00, 0x00, 0x00, 0x00, 0x00]);
}

function makeMinimalGlb() {
  const buf = Buffer.alloc(12);
  buf.write('glTF', 0, 'ascii');
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(12, 8);
  return buf;
}

// Build a minimal stored ZIP buffer directly for arbitrary entry names (e.g. "../evil" or "/abs").
function buildRawStoredZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, data);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildSamplePackageFiles(overrides = {}) {
  const lampMm = overrides.lampMm ?? [120, 80, 10];
  const distanceMm = overrides.distanceMm ?? 350;

  const files = {
    'assets/bg.png': makeMinimalPng(64, 64),
    'assets/photo.jpg': makeMinimalJpeg(),
    'assets/sticker.webp': makeMinimalWebp(),
    'assets/icon.bmp': makeMinimalBmp(),
    'assets/mask.png': makeMinimalPng(32, 32),
    'assets/model.glb': makeMinimalGlb(),
    'assets/frame.obj': Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'utf8'),
    'assets/scene.gltf': Buffer.from(JSON.stringify({ asset: { version: '2.0' } }), 'utf8'),
    'thumb.png': overrides.thumb ?? makeMinimalPng(256, 256),
  };

  if (overrides.extraFiles) {
    Object.assign(files, overrides.extraFiles);
  }
  if (overrides.deleteFiles) {
    for (const k of overrides.deleteFiles) delete files[k];
  }

  const designObj = overrides.design ?? {
    version: 3,
    lampMm,
    distanceMm,
    positions: [
      {
        id: 'p1',
        crops: [
          { kind: 'rect', x: 0, y: 0, w: 10, h: 10 },
          { kind: 'mask', path: 'assets/mask.png' },
        ],
        items: [
          { kind: 'model', id: 'o1', path: 'assets/model.glb' },
          { kind: 'model', id: 'o2', path: 'assets/frame.obj' },
          { kind: 'model', id: 'o3', path: 'assets/scene.gltf' },
          { kind: 'picture', id: 'i1', path: 'assets/bg.png' },
          { kind: 'picture', id: 'i2', path: 'assets/photo.jpg' },
          { kind: 'picture', id: 'i3', path: 'assets/sticker.webp' },
          { kind: 'picture', id: 'i4', path: 'assets/icon.bmp' },
        ],
      },
    ],
  };

  files['design.json'] = Buffer.from(JSON.stringify(designObj, null, 2), 'utf8');

  const manifestFiles = Object.entries(files).map(([rel, buf]) => ({
    path: rel,
    size: buf.length,
    sha256: sha256Hex(buf),
  }));

  if (overrides.mutateManifestFiles) {
    overrides.mutateManifestFiles(manifestFiles);
  }

  const manifestObj = {
    format: 1,
    app: '0.2.1',
    name: overrides.name ?? '测试模板',
    description: overrides.description ?? '用于本地测试的模板',
    lampMm,
    distanceMm,
    files: manifestFiles,
    ...(overrides.manifestPatch || {}),
  };

  files['manifest.json'] = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8');
  return files;
}

function writeZipWithCli(dir, files, zipPath) {
  const stageDir = path.join(dir, 'stage');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  for (const [rel, buf] of Object.entries(files)) {
    const dest = path.join(stageDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
  fs.rmSync(zipPath, { force: true });
  const topEntries = fs.readdirSync(stageDir);
  execFileSync('zip', ['-q', '-r', zipPath, ...topEntries], { cwd: stageDir });
  return zipPath;
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'discratcher-templates-test-'));

try {
  // 1. Valid zip via `zip` CLI + CLI script check.
  const validZipPath = path.join(workRoot, 'valid.zip');
  test('validator accepts valid sample zip built by zip CLI', () => {
    const files = buildSamplePackageFiles();
    writeZipWithCli(workRoot, files, validZipPath);
    const res = validateZipFile(validZipPath);
    assert.equal(res.ok, true, `Expected valid, got errors: ${res.errors.join('; ')}`);
    assert.equal(res.thumbSize.width, 256);
    assert.equal(res.thumbSize.height, 256);
    assert.equal(res.fileCount, Object.keys(files).length);

    const cliOut = execFileSync('node', [path.join(SCRIPTS_DIR, 'validate.mjs'), validZipPath, '--json'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(cliOut);
    assert.equal(parsed.ok, true);
  });

  // A package written by the app itself (Discratcher's `community::export`).
  test('validator accepts a package exported by the app', () => {
    const res = validateZipFile(path.join(SCRIPTS_DIR, 'test', 'fixtures', 'app-export.zip'));
    assert.equal(res.ok, true, `Expected valid, got errors: ${res.errors.join('; ')}`);
  });

  test('validator rejects a design in the format before positions held their items', () => {
    const zipPath = path.join(workRoot, 'old-format.zip');
    const files = buildSamplePackageFiles({ design: { version: 2, lampMm: [120, 80, 10], distanceMm: 350, positions: [{ id: 'p1', crops: [] }], objects: [], images: [] } });
    writeZipWithCli(workRoot, files, zipPath);
    const res = validateZipFile(zipPath);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('design.version 必须为 3')), res.errors.join('; '));
  });

  // 2. Bad SHA-256.
  test('validator rejects mismatched sha256', () => {
    const zipPath = path.join(workRoot, 'bad-sha.zip');
    const files = buildSamplePackageFiles({
      mutateManifestFiles: (list) => {
        const target = list.find((f) => f.path === 'design.json');
        target.sha256 = '0'.repeat(64);
      },
    });
    writeZipWithCli(workRoot, files, zipPath);
    const res = validateZipFile(zipPath);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('SHA-256')));
  });

  // 3. Unlisted file in zip.
  test('validator rejects unlisted file in zip', () => {
    const zipPath = path.join(workRoot, 'unlisted.zip');
    const files = buildSamplePackageFiles({
      mutateManifestFiles: (list) => {
        const idx = list.findIndex((f) => f.path === 'assets/icon.bmp');
        list.splice(idx, 1);
      },
    });
    writeZipWithCli(workRoot, files, zipPath);
    const res = validateZipFile(zipPath);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('未在 manifest.files 中声明')));
  });

  // 4. Path traversal (`../`) and absolute path.
  test('validator rejects ../ path traversal and absolute paths', () => {
    const files = buildSamplePackageFiles();
    const baseEntries = Object.entries(files).map(([name, data]) => ({ name, data }));

    const traversalBuf = buildRawStoredZip([
      ...baseEntries,
      { name: '../evil.png', data: makeMinimalPng(8, 8) },
    ]);
    const res1 = validateZipBuffer(traversalBuf);
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => e.includes('非法路径')));

    const absBuf = buildRawStoredZip([
      ...baseEntries,
      { name: '/etc/passwd', data: Buffer.from('root:x:0:0') },
    ]);
    const res2 = validateZipBuffer(absBuf);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes('非法路径')));
  });

  // 5. Symlink inside zip (using `zip -y`).
  test('validator rejects symlink entry in zip', () => {
    const symStage = path.join(workRoot, 'sym-stage');
    fs.mkdirSync(path.join(symStage, 'assets'), { recursive: true });
    const files = buildSamplePackageFiles();
    for (const [rel, buf] of Object.entries(files)) {
      const dest = path.join(symStage, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    }
    fs.symlinkSync('bg.png', path.join(symStage, 'assets', 'link.png'));
    const symZip = path.join(workRoot, 'symlink.zip');
    execFileSync('zip', ['-q', '-r', '-y', symZip, 'manifest.json', 'design.json', 'thumb.png', 'assets'], {
      cwd: symStage,
    });
    const res = validateZipFile(symZip);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('符号链接')));
  });

  // 6. Missing asset referenced by design.json.
  test('validator rejects missing asset referenced by design.json', () => {
    const zipPath = path.join(workRoot, 'missing-asset.zip');
    const files = buildSamplePackageFiles({ deleteFiles: ['assets/mask.png'] });
    writeZipWithCli(workRoot, files, zipPath);
    const res = validateZipFile(zipPath);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('positions[0].crops[1].path')));
  });

  // 7. Non-square and oversized thumb.png.
  test('validator rejects non-square and >1024px thumb.png', () => {
    const nonSqZip = path.join(workRoot, 'nonsquare-thumb.zip');
    writeZipWithCli(workRoot, buildSamplePackageFiles({ thumb: makeMinimalPng(256, 128) }), nonSqZip);
    const res1 = validateZipFile(nonSqZip);
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => e.includes('正方形')));

    const bigZip = path.join(workRoot, 'big-thumb.zip');
    writeZipWithCli(workRoot, buildSamplePackageFiles({ thumb: makeMinimalPng(1025, 1025) }), bigZip);
    const res2 = validateZipFile(bigZip);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes('1024')));
  });

  // 8. Bad image and GLB magic bytes.
  test('validator rejects invalid image and glb magic bytes', () => {
    const badImgZip = path.join(workRoot, 'bad-magic.zip');
    const files = buildSamplePackageFiles({
      extraFiles: {
        'assets/bg.png': Buffer.from('not a png'),
        'assets/model.glb': Buffer.from('NOTG12345678'),
      },
    });
    writeZipWithCli(workRoot, files, badImgZip);
    const res = validateZipFile(badImgZip);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('PNG 文件头无效')));
    assert.ok(res.errors.some((e) => e.includes('GLB 文件头无效')));
  });

  // 9. Manifest/design parameter mismatches and range checks.
  test('validator rejects distanceMm out of range, lampMm mismatch, and oversized name', () => {
    const badDistZip = path.join(workRoot, 'bad-dist.zip');
    writeZipWithCli(workRoot, buildSamplePackageFiles({ distanceMm: 700, name: 'a'.repeat(61) }), badDistZip);
    const res1 = validateZipFile(badDistZip);
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => e.includes('distanceMm')));
    assert.ok(res1.errors.some((e) => e.includes('manifest.name')));

    const mismatchZip = path.join(workRoot, 'lamp-mismatch.zip');
    writeZipWithCli(
      workRoot,
      buildSamplePackageFiles({ manifestPatch: { lampMm: [1, 2, 3] } }),
      mismatchZip,
    );
    const res2 = validateZipFile(mismatchZip);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes('lampMm 与 manifest.lampMm 不一致')));
  });

  // 10. Entry count limit (>64) and total uncompressed size limit (>20 MiB).
  test('validator rejects >64 entries and >20 MiB uncompressed payload', () => {
    const manyExtras = {};
    for (let i = 0; i < 62; i++) {
      manyExtras[`assets/e${i}.png`] = makeMinimalPng(8, 8);
    }
    const manyZip = path.join(workRoot, 'too-many.zip');
    writeZipWithCli(workRoot, buildSamplePackageFiles({ extraFiles: manyExtras }), manyZip);
    const resMany = validateZipFile(manyZip);
    assert.equal(resMany.ok, false);
    assert.ok(resMany.errors.some((e) => e.includes('超过上限 64')));

    const hugeZip = path.join(workRoot, 'too-large.zip');
    const hugePng = Buffer.concat([makeMinimalPng(8, 8), Buffer.alloc(21 * 1024 * 1024)]);
    writeZipWithCli(workRoot, buildSamplePackageFiles({ extraFiles: { 'assets/bg.png': hugePng } }), hugeZip);
    const resHuge = validateZipFile(hugeZip);
    assert.equal(resHuge.ok, false);
    assert.ok(resHuge.errors.some((e) => e.includes('20 MiB')));
  });

  // 11. Issue form parser and marker helpers.
  test('parseIssueBody parses Chinese issue form fields, checkboxes, and zip URLs', () => {
    const body = [
      '### 模板名称',
      '',
      '古典星盘',
      '',
      '### 说明',
      '',
      '_No response_',
      '',
      '### 署名',
      '',
      '星盘作者',
      '',
      '### 模板文件',
      '',
      '[astrolabe.zip](https://github.com/user-attachments/files/123456/astrolabe.zip)',
      '',
      '### 版权与授权确认',
      '',
      '- [X] 我确认图片和模型是我本人创作，或我有权以 CC BY 4.0 发布',
      '',
      '### 提交作者设置',
      '',
      '- [ ] 不要用我的 GitHub 账户作为提交作者',
    ].join('\n');

    const parsed = parseIssueBody(body);
    assert.equal(parsed.name, '古典星盘');
    assert.equal(parsed.description, '');
    assert.equal(parsed.displayName, '星盘作者');
    assert.equal(parsed.zipUrl, 'https://github.com/user-attachments/files/123456/astrolabe.zip');
    assert.equal(parsed.licenseConfirmed, true);
    assert.equal(parsed.anonymous, false);

    const anonParsed = parseIssueBody(
      body
        .replace('- [ ] 不要用我的 GitHub 账户作为提交作者', '- [x] 不要用我的 GitHub 账户作为提交作者')
        .replace('https://github.com/user-attachments/files/123456/astrolabe.zip', 'https://evil.example.com/a.zip'),
    );
    assert.equal(anonParsed.anonymous, true);
    assert.equal(anonParsed.zipUrl, null);

    const marker = formatCheckMarker({ zipSha256: 'aaa', approvedSha256: 'bbb' });
    assert.ok(marker.includes(CHECK_MARKER));
    const roundtrip = parseCheckMarker(`${marker}\n### ✓ 通过`);
    assert.deepEqual(roundtrip, { zipSha256: 'aaa', approvedSha256: 'bbb' });
  });

  // 12. Dist builder in a temporary git repository.
  test('buildDist generates index.json, pointer.json, thumbs, rev SHAs, and filters blocked IDs', () => {
    const fixtureRepo = path.join(workRoot, 'fixture-repo');
    const distOut = path.join(workRoot, 'dist-out');
    fs.mkdirSync(fixtureRepo, { recursive: true });

    const git = (args) =>
      execFileSync('git', args, {
        cwd: fixtureRepo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@example.com']);

    // Commit template 12 (v2).
    const t12Dir = path.join(fixtureRepo, 'templates', '12');
    fs.mkdirSync(path.join(t12Dir, 'assets'), { recursive: true });
    const t12Design = Buffer.from('{"version":3,"lampMm":[100,60,10],"distanceMm":350,"positions":[]}\n');
    const t12Asset = makeMinimalPng(16, 16);
    const t12Thumb = makeMinimalPng(128, 128);
    fs.writeFileSync(path.join(t12Dir, 'design.json'), t12Design);
    fs.writeFileSync(path.join(t12Dir, 'assets', 'a.png'), t12Asset);
    fs.writeFileSync(path.join(t12Dir, 'thumb.png'), t12Thumb);
    fs.writeFileSync(
      path.join(t12Dir, 'meta.json'),
      JSON.stringify({
        id: '12',
        version: 2,
        name: '星轨',
        description: '测试描述',
        author: { login: 'alice', id: 42, name: null },
        license: 'CC-BY-4.0',
        issue: 12,
        lampMm: [100, 60, 10],
        distanceMm: 350,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        zipSha256: 'a'.repeat(64),
      }),
    );
    fs.writeFileSync(path.join(fixtureRepo, 'blocked.json'), '["5"]\n');
    git(['add', '-A']);
    git(['commit', '-m', 'add template 12']);
    const rev12 = git(['rev-parse', 'HEAD']);

    // Commit template 5 (blocked) in a separate commit.
    const t5Dir = path.join(fixtureRepo, 'templates', '5');
    fs.mkdirSync(t5Dir, { recursive: true });
    fs.writeFileSync(path.join(t5Dir, 'design.json'), Buffer.from('{}'));
    fs.writeFileSync(path.join(t5Dir, 'thumb.png'), makeMinimalPng(64, 64));
    fs.writeFileSync(
      path.join(t5Dir, 'meta.json'),
      JSON.stringify({
        id: '5',
        version: 1,
        name: '已屏蔽模板',
        description: '',
        author: { login: 'bob', id: 7, name: 'Bob' },
        license: 'CC-BY-4.0',
        issue: 5,
        lampMm: [50, 50, 10],
        distanceMm: 300,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        zipSha256: 'b'.repeat(64),
      }),
    );
    git(['add', '-A']);
    git(['commit', '-m', 'add template 5']);
    const rev5 = git(['rev-parse', 'HEAD']);
    assert.notEqual(rev12, rev5);

    const fixedNow = '2026-03-10T12:00:00.000Z';
    buildDist({ repoRoot: fixtureRepo, outDir: distOut, now: fixedNow });

    const indexBuf = fs.readFileSync(path.join(distOut, 'index.json'));
    const index = JSON.parse(indexBuf.toString('utf8'));
    const pointer = JSON.parse(fs.readFileSync(path.join(distOut, 'pointer.json'), 'utf8'));

    assert.equal(index.format, 1);
    assert.equal(index.updatedAt, fixedNow);
    assert.deepEqual(index.blocked, ['5']);
    assert.equal(index.templates.length, 1);

    const t = index.templates[0];
    assert.equal(t.id, '12');
    assert.equal(t.version, 2);
    assert.equal(t.rev, rev12);
    assert.equal(t.name, '星轨');
    assert.deepEqual(t.author, { login: 'alice', id: 42, name: null });
    assert.equal(t.thumb, 'thumbs/12-2.png');
    assert.equal(t.size, t12Design.length + t12Asset.length);
    assert.deepEqual(t.files, [
      { path: 'design.json', size: t12Design.length, sha256: sha256Hex(t12Design) },
      { path: 'assets/a.png', size: t12Asset.length, sha256: sha256Hex(t12Asset) },
    ]);

    const copiedThumb = fs.readFileSync(path.join(distOut, 'thumbs', '12-2.png'));
    assert.equal(Buffer.compare(copiedThumb, t12Thumb), 0);
    assert.equal(fs.existsSync(path.join(distOut, 'thumbs', '5-1.png')), false);

    assert.equal(pointer.format, 1);
    assert.equal(pointer.updatedAt, fixedNow);
    assert.equal(pointer.sha256, crypto.createHash('sha256').update(indexBuf).digest('hex'));

    // Also verify CLI execution.
    const distOutCli = path.join(workRoot, 'dist-out-cli');
    execFileSync('node', [path.join(SCRIPTS_DIR, 'build-dist.mjs'), '--repo', fixtureRepo, '--out', distOutCli]);
    assert.equal(fs.existsSync(path.join(distOutCli, 'index.json')), true);
    assert.equal(fs.existsSync(path.join(distOutCli, 'pointer.json')), true);
  });

  console.log(`\nAll ${passed} tests passed.`);
} finally {
  fs.rmSync(workRoot, { recursive: true, force: true });
}
