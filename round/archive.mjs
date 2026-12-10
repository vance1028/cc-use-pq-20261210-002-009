import { check, sha256, stable } from '../contracts.mjs';
import { captureLimits } from '../capture/frames.mjs';
import { elfLimit } from '../capture/elf-image.mjs';

export const ROUND_MAGIC = Buffer.from('LRR1');
export const roundFormatVersion = 1;
const trailerSize = 32;
const headerFixed = 8;
const fieldNameMax = 80;

export const roundLimits = Object.freeze({
  manifestBytes: 512 * 1024,
  planBytes: 256 * 1024,
  reportBytes: 16 * 1024 * 1024,
  materials: 96,
  extraFiles: 32,
  attachmentBytes: 4 * 1024 * 1024
});

/* 理论上限仅用于读取/落盘前的尺寸闸门；真实档案远小于此 */
export const roundArchiveLimit = headerFixed + trailerSize
  + roundLimits.manifestBytes + roundLimits.planBytes
  + captureLimits.bytes + elfLimit
  + roundLimits.materials * (captureLimits.bytes + elfLimit)
  + roundLimits.extraFiles * (roundLimits.planBytes + roundLimits.attachmentBytes)
  + roundLimits.reportBytes + 64 * 1024;

function wire(condition, code, message) {
  check(condition, code, message);
}

/*
 * LRR1 布局：
 *   0..3   标记 LRR1
 *   4..5   u16 版本 1
 *   6..7   u16 字段数 N
 *   8..    目录项 N 个：u16 名字长度 + ASCII 名 + u32 载荷长度
 *   其后   按目录顺序拼接的字段载荷
 *   末尾   32 字节 SHA-256（对此前全部字节的原始摘要）
 */
export function encodeRoundFields(fields) {
  check(Array.isArray(fields) && fields.length > 0 && fields.length <= 4096,
    'invalid-round-proof', '轮次档案字段数量无效');
  const names = new Set();
  let directoryLength = headerFixed;
  for (const field of fields) {
    const name = Buffer.from(field.name, 'ascii');
    wire(name.length > 0 && name.length <= fieldNameMax, 'invalid-round-proof',
      '轮次档案字段名无效');
    wire(!names.has(field.name), 'invalid-round-proof', `轮次档案字段名重复 ${field.name}`);
    names.add(field.name);
    wire(Buffer.isBuffer(field.bytes) && field.bytes.length > 0, 'invalid-round-proof',
      `字段 ${field.name} 为空`);
    if (field.max !== undefined) {
      wire(field.bytes.length <= field.max, 'round-limit', `档案字段 ${field.name} 超过大小上限`);
    }
    directoryLength += 2 + name.length + 4;
  }
  const header = Buffer.alloc(directoryLength);
  ROUND_MAGIC.copy(header, 0);
  header.writeUInt16LE(roundFormatVersion, 4);
  header.writeUInt16LE(fields.length, 6);
  let cursor = headerFixed;
  for (const field of fields) {
    const name = Buffer.from(field.name, 'ascii');
    header.writeUInt16LE(name.length, cursor);
    cursor += 2;
    name.copy(header, cursor);
    cursor += name.length;
    header.writeUInt32LE(field.bytes.length, cursor);
    cursor += 4;
  }
  const body = Buffer.concat([header, ...fields.map(field => field.bytes)]);
  return Buffer.concat([body, Buffer.from(sha256(body), 'hex')]);
}

export function decodeRoundArchive(bytes) {
  wire(Buffer.isBuffer(bytes) && bytes.length > headerFixed + trailerSize,
    'invalid-round-proof', '轮次档案文件大小无效');
  wire(bytes.subarray(0, 4).equals(ROUND_MAGIC), 'invalid-round-proof', '不是 LRR1 轮次档案');
  wire(bytes.readUInt16LE(4) === roundFormatVersion, 'invalid-round-proof', '轮次档案格式版本未知');
  const count = bytes.readUInt16LE(6);
  wire(count >= 5 && count <= 4096, 'invalid-round-proof', '轮次档案字段数无效');
  const stop = bytes.length - trailerSize;
  wire(sha256(bytes.subarray(0, stop)) === bytes.toString('hex', stop),
    'invalid-round-proof', '轮次档案内部摘要不符');

  const entries = [];
  let cursor = headerFixed;
  for (let index = 0; index < count; index += 1) {
    wire(cursor + 2 <= stop, 'invalid-round-proof', '轮次档案目录截断');
    const nameLength = bytes.readUInt16LE(cursor);
    cursor += 2;
    wire(nameLength > 0 && nameLength <= fieldNameMax && cursor + nameLength + 4 <= stop,
      'invalid-round-proof', '轮次档案字段名长度无效');
    const name = bytes.toString('ascii', cursor, cursor + nameLength);
    cursor += nameLength;
    const size = bytes.readUInt32LE(cursor);
    cursor += 4;
    wire(size > 0, 'invalid-round-proof', `轮次档案字段 ${name} 的长度无效`);
    entries.push({ name, size });
  }
  /* 目录表连续排列，其后按目录顺序拼接全部字段载荷 */
  let payloadCursor = cursor;
  const fields = new Map();
  for (const entry of entries) {
    wire(payloadCursor + entry.size <= stop, 'invalid-round-proof',
      `轮次档案字段 ${entry.name} 的长度无效`);
    entry.offset = payloadCursor;
    fields.set(entry.name, bytes.subarray(payloadCursor, payloadCursor + entry.size));
    payloadCursor += entry.size;
  }
  wire(payloadCursor === stop, 'invalid-round-proof', '轮次档案含多余或缺失数据');
  const names = entries.map(entry => entry.name);
  wire(new Set(names).size === names.length, 'invalid-round-proof', '轮次档案字段名重复');
  return { fields, entries, digest: sha256(bytes) };
}

export function checkRoundDigest(bytes, expected) {
  if (expected === undefined || expected === null) return;
  check(typeof expected === 'string' && /^[0-9a-f]{64}$/.test(expected),
    'schema', '独立保存的轮次档案摘要应为 64 位小写十六进制');
  check(sha256(bytes) === expected, 'round-digest-mismatch',
    '轮次档案与独立保存的摘要不一致');
}

/* 由已组装的轮次数据生成密封档案；dossier/report 均为确定性纯数据 */
export function produceRoundArchive({ dossier, planBytes, baselineCapture, baselineElf,
  materialBytes, extraFiles = [], report }) {
  const fields = [
    { name: 'round-manifest', bytes: Buffer.from(stable(dossier)), max: roundLimits.manifestBytes },
    { name: 'round-plan', bytes: planBytes, max: roundLimits.planBytes },
    { name: 'baseline-capture', bytes: baselineCapture, max: captureLimits.bytes },
    { name: 'baseline-elf', bytes: baselineElf, max: elfLimit }
  ];
  for (const material of materialBytes) {
    fields.push({ name: material.captureField, bytes: material.capture, max: captureLimits.bytes });
    fields.push({ name: material.elfField, bytes: material.elf, max: elfLimit });
  }
  for (const extra of extraFiles) {
    fields.push({ name: extra.field, bytes: extra.bytes, max: extra.max ?? roundLimits.attachmentBytes });
  }
  fields.push({ name: 'round-report', bytes: Buffer.from(stable(report)), max: roundLimits.reportBytes });
  const bytes = encodeRoundFields(fields);
  return { bytes, digest: sha256(bytes) };
}
