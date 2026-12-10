import { check, key } from '../contracts.mjs';

export const roundIntakeVersion = 1;
export const intakeLimit = 1024 * 1024;
export const attachmentLimit = 4 * 1024 * 1024;
export const maxRoster = 64;
export const maxDeliveries = 128;
export const maxExtraFiles = 16;

const topKeys = new Set([
  'version', 'round', 'title', 'campaign', 'issuedAt',
  'plan', 'baseline', 'roster', 'submissions'
]);
const rosterKeys = new Set(['candidateId', 'claimedName', 'group', 'note']);
const baselineKeys = new Set(['id', 'label', 'group', 'capture', 'elf', 'provenance']);
const deliveryKeys = new Set([
  'deliveryId', 'submissionId', 'candidateId', 'claimedName', 'group',
  'capture', 'elf', 'provenance', 'independentPlans', 'attachments'
]);
const attachmentKeys = new Set(['path', 'explanation']);
const provenanceKeys = new Set(['source', 'runId', 'origin', 'exportedAt', 'operator', 'note']);

function exactKeys(value, allowed, path) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'schema', `${path} 应为对象`);
  for (const name of Object.keys(value)) {
    check(allowed.has(name), 'schema', `${path} 含未知字段 ${name}`);
  }
}

function text(value, path, max = 160, { required = true } = {}) {
  if (value === undefined || value === null) {
    check(!required, 'schema', `${path} 不能为空`);
    return null;
  }
  check(typeof value === 'string' && value.trim().length > 0 && value.length <= max,
    'schema', `${path} 应为不超过 ${max} 字符的非空文本`);
  return value;
}

/* 轮次包内的相对路径：禁止绝对路径、盘符与 .. 越界，保证档案包自包含可移植 */
export function relativePath(value, path) {
  check(typeof value === 'string' && value.length >= 1 && value.length <= 512 &&
    !value.includes('\0'), 'schema', `${path} 应为 1 至 512 字符的路径`);
  check(!value.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(value),
    'schema', `${path} 必须是轮次清单目录内的相对路径`);
  const segments = value.split('/');
  check(segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..'),
    'schema', `${path} 必须是轮次包内的相对路径，路径段不得为空、. 或 ..`);
  return value;
}

function provenance(value, path) {
  if (value === undefined || value === null) return null;
  exactKeys(value, provenanceKeys, path);
  text(value.source, `${path}.source`, 200);
  for (const name of ['runId', 'origin', 'exportedAt', 'operator', 'note']) {
    text(value[name], `${path}.${name}`, 200, { required: false });
  }
  return { ...value };
}

function parseRosterItem(value, index) {
  const path = `roster[${index}]`;
  exactKeys(value, rosterKeys, path);
  const candidateId = key(value.candidateId, `${path}.candidateId`);
  const claimedName = text(value.claimedName, `${path}.claimedName`, 64);
  return {
    candidateId,
    claimedName,
    group: text(value.group, `${path}.group`, 64, { required: false }),
    note: text(value.note, `${path}.note`, 200, { required: false })
  };
}

function parseAttachment(value, path) {
  exactKeys(value, attachmentKeys, path);
  return {
    path: relativePath(value.path, `${path}.path`),
    explanation: text(value.explanation, `${path}.explanation`, 300, { required: false })
  };
}

function parseDelivery(value, index, rosterById) {
  const path = `submissions[${index}]`;
  exactKeys(value, deliveryKeys, path);
  const deliveryId = key(value.deliveryId, `${path}.deliveryId`);
  const submissionId = key(value.submissionId, `${path}.submissionId`);
  const candidateId = key(value.candidateId, `${path}.candidateId`);
  check(rosterById.has(candidateId), 'schema',
    `${path}.candidateId ${candidateId} 不在评审选定候选集合 roster 中`);
  const roster = rosterById.get(candidateId);
  const claimedName = text(value.claimedName, `${path}.claimedName`, 64, { required: false })
    ?? roster.claimedName;
  const group = text(value.group, `${path}.group`, 64, { required: false }) ?? roster.group;
  const independentPlans = Array.isArray(value.independentPlans)
    ? value.independentPlans.map((item, i) => relativePath(item, `${path}.independentPlans[${i}]`))
    : [];
  check(independentPlans.length <= maxExtraFiles, 'schema', `${path} 误交计划数量超限`);
  const attachments = Array.isArray(value.attachments)
    ? value.attachments.map((item, i) => parseAttachment(item, `${path}.attachments[${i}]`))
    : [];
  check(attachments.length <= maxExtraFiles, 'schema', `${path} 附加采集数量超限`);
  return {
    deliveryId,
    submissionId,
    candidateId,
    claimedName,
    group,
    capture: relativePath(value.capture, `${path}.capture`),
    elf: relativePath(value.elf, `${path}.elf`),
    provenance: provenance(value.provenance, `${path}.provenance`),
    independentPlans,
    attachments
  };
}

/* 解析并校验轮次受理清单（评审会选定集合 + 唯一基准 + 全部送达记录） */
export function parseIntake(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'schema', '轮次清单应为 JSON 对象');
  for (const name of Object.keys(input)) {
    check(topKeys.has(name), 'schema', `轮次清单含未知字段 ${name}`);
  }
  check(input.version === roundIntakeVersion, 'schema', '轮次清单版本未知');
  const round = key(input.round, 'round');
  const campaign = key(input.campaign, 'campaign');
  const title = text(input.title, 'title', 160, { required: false });
  const issuedAt = text(input.issuedAt, 'issuedAt', 64, { required: false });
  const plan = relativePath(input.plan, 'plan');

  const baselineInput = input.baseline;
  exactKeys(baselineInput, baselineKeys, 'baseline');
  const baseline = {
    id: key(baselineInput.id, 'baseline.id'),
    label: text(baselineInput.label, 'baseline.label', 160),
    group: text(baselineInput.group, 'baseline.group', 64, { required: false }),
    capture: relativePath(baselineInput.capture, 'baseline.capture'),
    elf: relativePath(baselineInput.elf, 'baseline.elf'),
    provenance: provenance(baselineInput.provenance, 'baseline.provenance')
  };

  check(Array.isArray(input.roster) && input.roster.length >= 1 && input.roster.length <= maxRoster,
    'schema', `roster 应有 1 至 ${maxRoster} 个已列入候选`);
  const roster = input.roster.map(parseRosterItem);
  const rosterIds = new Set();
  for (const item of roster) {
    check(!rosterIds.has(item.candidateId), 'schema', `roster 候选标识重复 ${item.candidateId}`);
    rosterIds.add(item.candidateId);
  }
  const rosterById = new Map(roster.map(item => [item.candidateId, item]));

  check(Array.isArray(input.submissions) && input.submissions.length <= maxDeliveries,
    'schema', `submissions 数量不得超过 ${maxDeliveries}`);
  const submissions = (input.submissions ?? []).map((item, index) =>
    parseDelivery(item, index, rosterById));
  const deliveryIds = new Set();
  for (const delivery of submissions) {
    check(!deliveryIds.has(delivery.deliveryId), 'schema',
      `送达记录标识重复 ${delivery.deliveryId}`);
    deliveryIds.add(delivery.deliveryId);
  }

  return Object.freeze({
    version: roundIntakeVersion, round, title, campaign, issuedAt, plan, baseline,
    roster: Object.freeze(roster.map(item => Object.freeze({ ...item }))),
    submissions: Object.freeze(submissions.map(item => Object.freeze({
      ...item,
      independentPlans: Object.freeze([...item.independentPlans]),
      attachments: Object.freeze(item.attachments.map(attachment => Object.freeze({ ...attachment })))
    })))
  });
}
