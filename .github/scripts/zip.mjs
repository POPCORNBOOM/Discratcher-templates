import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const UNIX_HOST = 3;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

// Precomputed IEEE 802.3 CRC-32 table (works across all Node 20.x versions).
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function findEocd(buf) {
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let off = 0;
  while (off + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(off);
    const dataSize = extra.readUInt16LE(off + 2);
    off += 4;
    if (off + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let p = off;
      const out = {};
      if (needUncomp && p + 8 <= off + dataSize) {
        out.uncompSize = Number(extra.readBigUInt64LE(p));
        p += 8;
      }
      if (needComp && p + 8 <= off + dataSize) {
        out.compSize = Number(extra.readBigUInt64LE(p));
        p += 8;
      }
      if (needOffset && p + 8 <= off + dataSize) {
        out.localHeaderOffset = Number(extra.readBigUInt64LE(p));
      }
      return out;
    }
    off += dataSize;
  }
  return null;
}

// Parse and safely decompress ZIP entries in memory with strict size, count, and symlink checks.
export function readZipEntries(buf, {
  maxEntries = 64,
  maxFileSize = 20 * 1024 * 1024,
  maxTotalSize = 20 * 1024 * 1024,
} = {}) {
  const errors = [];
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, errors: ['文件不是有效的 ZIP 压缩包'], entries: [] };
  }

  const eocdOff = findEocd(buf);
  if (eocdOff < 0) {
    return { ok: false, errors: ['无法解析 ZIP 目录结束标记（EOCD）'], entries: [] };
  }

  const diskNum = buf.readUInt16LE(eocdOff + 4);
  const cdDisk = buf.readUInt16LE(eocdOff + 6);
  let totalEntries = buf.readUInt16LE(eocdOff + 10);
  let cdSize = buf.readUInt32LE(eocdOff + 12);
  let cdOffset = buf.readUInt32LE(eocdOff + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    return { ok: false, errors: ['不支持分卷 ZIP 压缩包'], entries: [] };
  }

  // Handle ZIP64 EOCD if any field uses sentinel values.
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locOff = eocdOff - 20;
    if (locOff < 0 || buf.readUInt32LE(locOff) !== ZIP64_LOCATOR_SIG) {
      return { ok: false, errors: ['ZIP64 目录结构损坏'], entries: [] };
    }
    const z64Off = Number(buf.readBigUInt64LE(locOff + 8));
    if (z64Off < 0 || z64Off + 56 > buf.length || buf.readUInt32LE(z64Off) !== ZIP64_EOCD_SIG) {
      return { ok: false, errors: ['ZIP64 头部无效'], entries: [] };
    }
    totalEntries = Number(buf.readBigUInt64LE(z64Off + 32));
    cdSize = Number(buf.readBigUInt64LE(z64Off + 40));
    cdOffset = Number(buf.readBigUInt64LE(z64Off + 48));
  }

  if (totalEntries > maxEntries) {
    return {
      ok: false,
      errors: [`压缩包条目数为 ${totalEntries}，超过上限 ${maxEntries}`],
      entries: [],
    };
  }

  if (cdOffset + cdSize > buf.length) {
    return { ok: false, errors: ['ZIP 中央目录越界'], entries: [] };
  }

  const entries = [];
  const seenNames = new Set();
  let off = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (off + 46 > cdOffset + cdSize || buf.readUInt32LE(off) !== CD_SIG) {
      errors.push('ZIP 中央目录条目损坏');
      break;
    }

    const versionMadeBy = buf.readUInt16LE(off + 4);
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const expectedCrc = buf.readUInt32LE(off + 16);
    let compSize = buf.readUInt32LE(off + 20);
    let uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const externalAttr = buf.readUInt32LE(off + 38);
    let localHeaderOffset = buf.readUInt32LE(off + 42);

    const nameStart = off + 46;
    const extraStart = nameStart + nameLen;
    const nextOff = extraStart + extraLen + commentLen;
    if (nextOff > cdOffset + cdSize) {
      errors.push('ZIP 条目元数据越界');
      break;
    }

    const rawName = buf.subarray(nameStart, extraStart);
    const name = rawName.toString('utf8');
    const extra = buf.subarray(extraStart, extraStart + extraLen);
    off = nextOff;

    if (rawName.includes(0)) {
      errors.push(`压缩包条目路径包含非法空字节: ${JSON.stringify(name)}`);
      continue;
    }

    if (seenNames.has(name)) {
      errors.push(`压缩包包含重复条目: ${name}`);
      continue;
    }
    seenNames.add(name);

    const needUncomp = uncompSize === 0xffffffff;
    const needComp = compSize === 0xffffffff;
    const needOffset = localHeaderOffset === 0xffffffff;
    if (needUncomp || needComp || needOffset) {
      const z64 = parseZip64Extra(extra, needUncomp, needComp, needOffset);
      if (!z64) {
        errors.push(`条目 ${name} 缺少有效的 ZIP64 扩展字段`);
        continue;
      }
      if (needUncomp) uncompSize = z64.uncompSize;
      if (needComp) compSize = z64.compSize;
      if (needOffset) localHeaderOffset = z64.localHeaderOffset;
    }

    if (flags & 1) {
      errors.push(`不支持加密的 ZIP 条目: ${name}`);
      continue;
    }

    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttr >>> 16) & S_IFMT;
    if (hostOs === UNIX_HOST) {
      if (unixMode === S_IFLNK) {
        errors.push(`压缩包禁止包含符号链接: ${name}`);
        continue;
      }
      if (unixMode !== 0 && unixMode !== S_IFREG && unixMode !== S_IFDIR) {
        errors.push(`压缩包禁止包含特殊文件类型: ${name}`);
        continue;
      }
    }

    const isDir = name.endsWith('/') || (hostOs === UNIX_HOST && unixMode === S_IFDIR);
    if (isDir) {
      if (uncompSize !== 0) {
        errors.push(`目录条目大小异常: ${name}`);
        continue;
      }
      entries.push({ name, isDir: true, size: 0, data: Buffer.alloc(0) });
      continue;
    }

    if (uncompSize > maxFileSize) {
      errors.push(`文件 ${name} 解压后大小为 ${uncompSize} 字节，超过单文件 20 MiB 限制`);
      continue;
    }

    if (totalUncompressed + uncompSize > maxTotalSize) {
      errors.push('压缩包解压后总大小超过 20 MiB 限制');
      break;
    }

    if (method !== 0 && method !== 8) {
      errors.push(`文件 ${name} 使用了不支持的压缩算法 (${method})`);
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      errors.push(`文件 ${name} 的本地文件头损坏`);
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      errors.push(`文件 ${name} 的压缩数据越界`);
      continue;
    }

    const compData = buf.subarray(dataStart, dataEnd);
    let data;
    const remainingBudget = Math.min(maxFileSize, maxTotalSize - totalUncompressed);

    if (method === 0) {
      if (compData.length > remainingBudget) {
        errors.push(`文件 ${name} 大小超出 20 MiB 限制`);
        continue;
      }
      data = Buffer.from(compData);
    } else {
      try {
        data = zlib.inflateRawSync(compData, { maxOutputLength: remainingBudget });
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
          errors.push(`文件 ${name} 实际解压大小超过 20 MiB 限制`);
        } else {
          errors.push(`文件 ${name} 解压失败: ${err.message}`);
        }
        continue;
      }
    }

    if (data.length !== uncompSize) {
      errors.push(`文件 ${name} 实际解压大小 (${data.length}) 与文件头声明 (${uncompSize}) 不符`);
      continue;
    }

    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      errors.push(`文件 ${name} CRC32 校验失败`);
      continue;
    }

    totalUncompressed += data.length;
    entries.push({ name, isDir: false, size: data.length, data });
  }

  return {
    ok: errors.length === 0,
    errors,
    entries,
    totalUncompressed,
  };
}
