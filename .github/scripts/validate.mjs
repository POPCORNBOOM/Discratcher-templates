import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readZipEntries } from './zip.mjs';

export const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_ENTRIES = 64;
export const MAX_THUMB_PX = 1024;

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
const ALLOWED_MODEL_EXTS = new Set(['.glb', '.obj', '.gltf']);
const ALLOWED_ASSET_EXTS = new Set([...ALLOWED_IMAGE_EXTS, ...ALLOWED_MODEL_EXTS]);

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GLB_SIG = Buffer.from('glTF', 'ascii');

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isSafeRelativePath(relPath, allowTrailingSlash = false) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.startsWith('/') || relPath.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(relPath)) return false;

  const trimmed = allowTrailingSlash && relPath.endsWith('/') ? relPath.slice(0, -1) : relPath;
  if (trimmed.length === 0) return false;
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return false;
  }
  return true;
}

function isAllowedLayoutPath(entryName, isDir) {
  if (!isSafeRelativePath(entryName, isDir)) {
    return { ok: false, reason: `非法路径（包含绝对路径、反斜杠或 ..）: ${entryName}` };
  }
  if (isDir) {
    const clean = entryName.slice(0, -1);
    if (clean === 'assets' || clean.startsWith('assets/')) {
      return { ok: true };
    }
    return { ok: false, reason: `不允许的目录条目: ${entryName}` };
  }
  if (entryName === 'manifest.json' || entryName === 'design.json' || entryName === 'thumb.png') {
    return { ok: true };
  }
  if (entryName.startsWith('assets/')) {
    const ext = path.posix.extname(entryName).toLowerCase();
    if (!ALLOWED_ASSET_EXTS.has(ext)) {
      return { ok: false, reason: `assets 目录下不支持的文件类型: ${entryName}` };
    }
    return { ok: true };
  }
  return { ok: false, reason: `不允许的文件路径: ${entryName}` };
}

function checkMagicBytes(filePath, buf) {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext === '.png') {
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
      return `PNG 文件头无效: ${filePath}`;
    }
    return null;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      return `JPEG 文件头无效: ${filePath}`;
    }
    return null;
  }
  if (ext === '.webp') {
    if (
      buf.length < 12 ||
      buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buf.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return `WEBP 文件头无效: ${filePath}`;
    }
    return null;
  }
  if (ext === '.bmp') {
    if (buf.length < 2 || buf[0] !== 0x42 || buf[1] !== 0x4d) {
      return `BMP 文件头无效: ${filePath}`;
    }
    return null;
  }
  if (ext === '.glb') {
    if (buf.length < 4 || !buf.subarray(0, 4).equals(GLB_SIG)) {
      return `GLB 文件头无效（应以 glTF 开头）: ${filePath}`;
    }
    return null;
  }
  if (ext === '.gltf') {
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return `GLTF 内容不是有效的 JSON 对象: ${filePath}`;
      }
    } catch {
      return `GLTF 文件无法解析为 JSON: ${filePath}`;
    }
    return null;
  }
  if (ext === '.obj') {
    if (buf.includes(0)) {
      return `OBJ 文件包含非法二进制空字节: ${filePath}`;
    }
    return null;
  }
  return `不支持的资源扩展名: ${filePath}`;
}

function readPngDimensions(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }
  const chunkLen = buf.readUInt32BE(8);
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR' || chunkLen !== 13) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isLampMm(v) {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);
}

function lampMmEqual(a, b) {
  return isLampMm(a) && isLampMm(b) && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function validateZipBuffer(zipBuf) {
  const zipSha256 = sha256Hex(zipBuf);
  const checks = [];
  const errors = [];

  const zipRes = readZipEntries(zipBuf, {
    maxEntries: MAX_ENTRIES,
    maxFileSize: MAX_BYTES,
    maxTotalSize: MAX_BYTES,
  });

  if (!zipRes.ok) {
    checks.push({ label: 'ZIP 结构与大小限制', ok: false, detail: zipRes.errors.join('；') });
    return { ok: false, checks, errors: [...zipRes.errors], zipSha256 };
  }
  checks.push({
    label: 'ZIP 结构与大小限制',
    ok: true,
    detail: `${zipRes.entries.length} 个条目，解压总计 ${zipRes.totalUncompressed} 字节`,
  });

  // Check path safety and allowed layout.
  const layoutErrors = [];
  const fileMap = new Map();
  for (const entry of zipRes.entries) {
    const check = isAllowedLayoutPath(entry.name, entry.isDir);
    if (!check.ok) {
      layoutErrors.push(check.reason);
      continue;
    }
    if (!entry.isDir) {
      fileMap.set(entry.name, entry.data);
    }
  }
  for (const req of ['manifest.json', 'design.json', 'thumb.png']) {
    if (!fileMap.has(req)) {
      layoutErrors.push(`缺少必需文件: ${req}`);
    }
  }
  checks.push({
    label: '目录布局与路径安全',
    ok: layoutErrors.length === 0,
    detail: layoutErrors.length === 0 ? '布局符合规范' : layoutErrors.join('；'),
  });
  errors.push(...layoutErrors);

  // Parse and validate manifest.json.
  let manifest = null;
  const manifestErrors = [];
  const hashErrors = [];
  if (fileMap.has('manifest.json')) {
    try {
      manifest = JSON.parse(fileMap.get('manifest.json').toString('utf8'));
    } catch (err) {
      manifestErrors.push(`manifest.json 解析失败: ${err.message}`);
    }

    if (manifest && (typeof manifest !== 'object' || Array.isArray(manifest))) {
      manifestErrors.push('manifest.json 顶层必须为 JSON 对象');
      manifest = null;
    }

    if (manifest) {
      if (manifest.format !== 1) {
        manifestErrors.push(`manifest.format 必须为 1（当前为 ${JSON.stringify(manifest.format)}）`);
      }
      if (typeof manifest.app !== 'string' || manifest.app.trim().length === 0) {
        manifestErrors.push('manifest.app 必须为非空字符串');
      }
      if (typeof manifest.name !== 'string') {
        manifestErrors.push('manifest.name 必须为字符串');
      } else {
        const trimmedName = manifest.name.trim();
        if (trimmedName.length < 1 || trimmedName.length > 60) {
          manifestErrors.push(`manifest.name 长度需在 1 至 60 个字符之间（当前为 ${trimmedName.length}）`);
        }
      }
      if (manifest.description !== undefined && typeof manifest.description !== 'string') {
        manifestErrors.push('manifest.description 必须为字符串');
      }
      if (!isLampMm(manifest.lampMm)) {
        manifestErrors.push('manifest.lampMm 必须为包含 3 个有限数值的数组');
      }
      if (!isFiniteNumber(manifest.distanceMm) || manifest.distanceMm < 150 || manifest.distanceMm > 600) {
        manifestErrors.push('manifest.distanceMm 必须为 150 至 600 之间的有限数值');
      }

      if (!Array.isArray(manifest.files)) {
        manifestErrors.push('manifest.files 必须为数组');
      } else {
        const listed = new Set();
        for (const item of manifest.files) {
          if (!item || typeof item !== 'object') {
            hashErrors.push('manifest.files 包含无效条目');
            continue;
          }
          const p = item.path;
          if (typeof p !== 'string' || !isSafeRelativePath(p, false)) {
            hashErrors.push(`manifest.files 路径非法: ${JSON.stringify(p)}`);
            continue;
          }
          if (p === 'manifest.json') {
            hashErrors.push('manifest.files 不应包含 manifest.json 本身');
            continue;
          }
          if (listed.has(p)) {
            hashErrors.push(`manifest.files 包含重复路径: ${p}`);
            continue;
          }
          listed.add(p);

          if (!fileMap.has(p)) {
            hashErrors.push(`manifest.files 中声明的文件在压缩包中不存在: ${p}`);
            continue;
          }
          const buf = fileMap.get(p);
          if (item.size !== buf.length) {
            hashErrors.push(`文件 ${p} 大小不匹配（声明 ${item.size}，实际 ${buf.length}）`);
          }
          const expectedSha = typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : '';
          const actualSha = sha256Hex(buf);
          if (!/^[0-9a-f]{64}$/.test(expectedSha) || expectedSha !== actualSha) {
            hashErrors.push(`文件 ${p} SHA-256 校验不匹配`);
          }
        }

        for (const actualPath of fileMap.keys()) {
          if (actualPath === 'manifest.json') continue;
          if (!listed.has(actualPath)) {
            hashErrors.push(`压缩包存在未在 manifest.files 中声明的文件: ${actualPath}`);
          }
        }
      }
    }
  } else {
    manifestErrors.push('缺少 manifest.json');
  }

  checks.push({
    label: 'manifest.json 字段校验',
    ok: manifestErrors.length === 0,
    detail: manifestErrors.length === 0 ? '字段有效' : manifestErrors.join('；'),
  });
  errors.push(...manifestErrors);

  checks.push({
    label: '文件清单与 SHA-256 校验',
    ok: hashErrors.length === 0 && manifest !== null && Array.isArray(manifest.files),
    detail:
      hashErrors.length === 0 && manifest && Array.isArray(manifest.files)
        ? `已核验 ${manifest.files.length} 个文件`
        : hashErrors.join('；') || '因 manifest.json 无效而跳过',
  });
  errors.push(...hashErrors);

  // Parse and validate design.json and asset references.
  let design = null;
  const designErrors = [];
  if (fileMap.has('design.json')) {
    try {
      design = JSON.parse(fileMap.get('design.json').toString('utf8'));
    } catch (err) {
      designErrors.push(`design.json 解析失败: ${err.message}`);
    }

    if (design && (typeof design !== 'object' || Array.isArray(design))) {
      designErrors.push('design.json 顶层必须为 JSON 对象');
      design = null;
    }

    if (design) {
      if (!isFiniteNumber(design.version)) {
        designErrors.push('design.version 必须为有限数值');
      }
      for (const arrKey of ['positions', 'objects', 'images']) {
        if (!Array.isArray(design[arrKey])) {
          designErrors.push(`design.${arrKey} 必须为数组`);
        }
      }
      if (manifest && isLampMm(manifest.lampMm)) {
        if (!lampMmEqual(design.lampMm, manifest.lampMm)) {
          designErrors.push('design.lampMm 与 manifest.lampMm 不一致');
        }
      } else if (!isLampMm(design.lampMm)) {
        designErrors.push('design.lampMm 必须为包含 3 个有限数值的数组');
      }
      if (manifest && isFiniteNumber(manifest.distanceMm)) {
        if (design.distanceMm !== manifest.distanceMm) {
          designErrors.push('design.distanceMm 与 manifest.distanceMm 不一致');
        }
      } else if (!isFiniteNumber(design.distanceMm)) {
        designErrors.push('design.distanceMm 必须为有限数值');
      }

      // Models built into the app (such as `builtin:star`) are not in the package.
      const BUILTIN_MODELS = new Set(['builtin:star']);
      const checkRefPath = (refPath, label, builtinOk = false) => {
        if (builtinOk && BUILTIN_MODELS.has(refPath)) return;
        if (typeof refPath !== 'string' || !isSafeRelativePath(refPath, false) || !refPath.startsWith('assets/')) {
          designErrors.push(`${label} 路径无效: ${JSON.stringify(refPath)}`);
          return;
        }
        if (!fileMap.has(refPath)) {
          designErrors.push(`${label} 引用的资源不存在: ${refPath}`);
        }
      };

      if (Array.isArray(design.objects)) {
        design.objects.forEach((obj, i) => {
          if (obj && typeof obj === 'object' && obj.path !== undefined && obj.path !== null) {
            checkRefPath(obj.path, `objects[${i}].path`, true);
          }
        });
      }
      if (Array.isArray(design.images)) {
        design.images.forEach((img, i) => {
          if (img && typeof img === 'object' && img.path !== undefined && img.path !== null) {
            checkRefPath(img.path, `images[${i}].path`);
          }
        });
      }
      if (Array.isArray(design.positions)) {
        design.positions.forEach((pos, i) => {
          if (!pos || typeof pos !== 'object' || !Array.isArray(pos.crops)) return;
          pos.crops.forEach((crop, j) => {
            if (crop && typeof crop === 'object' && crop.kind === 'mask') {
              checkRefPath(crop.path, `positions[${i}].crops[${j}].path`);
            }
          });
        });
      }
    }
  } else {
    designErrors.push('缺少 design.json');
  }

  checks.push({
    label: 'design.json 结构与资源引用',
    ok: designErrors.length === 0,
    detail: designErrors.length === 0 ? '结构与引用完整' : designErrors.join('；'),
  });
  errors.push(...designErrors);

  // Check asset magic bytes.
  const assetErrors = [];
  let assetCount = 0;
  for (const [filePath, buf] of fileMap.entries()) {
    if (!filePath.startsWith('assets/')) continue;
    assetCount += 1;
    const err = checkMagicBytes(filePath, buf);
    if (err) assetErrors.push(err);
  }
  checks.push({
    label: '图片与模型文件头校验',
    ok: assetErrors.length === 0,
    detail: assetErrors.length === 0 ? `已检查 ${assetCount} 个资源文件` : assetErrors.join('；'),
  });
  errors.push(...assetErrors);

  // Check thumb.png format and dimensions.
  const thumbErrors = [];
  let thumbSize = null;
  if (fileMap.has('thumb.png')) {
    const dims = readPngDimensions(fileMap.get('thumb.png'));
    if (!dims) {
      thumbErrors.push('thumb.png 不是有效的 PNG 图片');
    } else {
      thumbSize = dims;
      if (dims.width === 0 || dims.height === 0) {
        thumbErrors.push(`thumb.png 尺寸无效 (${dims.width}x${dims.height})`);
      } else if (dims.width !== dims.height) {
        thumbErrors.push(`thumb.png 必须为正方形（当前为 ${dims.width}x${dims.height}）`);
      } else if (dims.width > MAX_THUMB_PX) {
        thumbErrors.push(`thumb.png 边长不能超过 ${MAX_THUMB_PX} px（当前为 ${dims.width}x${dims.height}）`);
      }
    }
  } else {
    thumbErrors.push('缺少 thumb.png');
  }
  checks.push({
    label: '缩略图 thumb.png 校验',
    ok: thumbErrors.length === 0,
    detail:
      thumbErrors.length === 0 && thumbSize
        ? `PNG ${thumbSize.width}x${thumbSize.height}`
        : thumbErrors.join('；'),
  });
  errors.push(...thumbErrors);

  const ok = errors.length === 0;
  return {
    ok,
    checks,
    errors,
    zipSha256,
    manifest,
    design,
    thumbSize,
    totalUncompressed: zipRes.totalUncompressed,
    fileCount: fileMap.size,
    files: fileMap,
  };
}

export function validateZipFile(zipPath) {
  const buf = fs.readFileSync(zipPath);
  return validateZipBuffer(buf);
}

// CLI entrypoint.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const jsonFlag = args.includes('--json');
  const zipPath = args.find((a) => !a.startsWith('-'));
  if (!zipPath) {
    console.error('Usage: node validate.mjs <zipPath> [--json]');
    process.exit(2);
  }
  const result = validateZipFile(zipPath);
  if (jsonFlag) {
    const { files: _files, ...printable } = result;
    console.log(JSON.stringify(printable, null, 2));
  } else {
    for (const c of result.checks) {
      console.log(`${c.ok ? '✓' : '✗'} ${c.label}: ${c.detail}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
