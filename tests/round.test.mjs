import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { writeRoundScenario, ROUND_ID } from '../fixtures/round-scenario.mjs';
import { cli } from '../fixtures/bench-fixture.mjs';
import { archiveFile } from '../vault/files.mjs';
import { sha256, stable } from '../contracts.mjs';
import { parseIntake } from '../round/intake.mjs';
import {
  buildRoundFromManifest, assembleRound, replayRoundArchive,
  decodeRoundArchive, encodeRoundFields, checkReceipt, roundArchiveLimit
} from '../round/index.mjs';

const entry = fileURLToPath(new URL('../bin/lockscope.mjs', import.meta.url));

let root;
let scenario;
let built;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'round-native-'));
  scenario = writeRoundScenario(root);
  built = buildRoundFromManifest(scenario.intakePath);
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function candidate(report, id) {
  return report.candidates.find(item => item.candidateId === id);
}

test('同一轮只有一个登记计划和一次共同基准，所有变体对照同一基准指纹', () => {
  const { report, dossier } = built;
  assert.equal(report.round, ROUND_ID);
  assert.equal(report.campaign, 'indoor-canal');
  assert.equal(report.plan.digest, dossier.plan.digest);
  const baselineDigest = report.baseline.captureSha256;
  for (const row of report.candidates) {
    for (const variant of row.variants) {
      if (variant.status !== 'compared') continue;
      assert.equal(variant.pair.baseline.capture, baselineDigest);
      assert.equal(variant.pair.baseline.image.build, report.baseline.build);
      assert.equal(variant.pair.plan, report.plan.digest);
    }
  }
});

test('重送的同一次登记提交折叠为一个候选，同名不同内容各自保留来源', () => {
  const report = built.report;
  assert.equal(report.audit.rosterCount, 8);
  assert.equal(report.audit.deliveryCount, 8);
  assert.equal(report.audit.comparedVariantCount, 6);

  const drive = candidate(report, 'C-DRIVE');
  assert.equal(drive.status, 'compared');
  assert.equal(drive.variants.length, 1);
  assert.equal(drive.variants[0].sources.length, 2);
  assert.deepEqual(drive.variants[0].collapsedDeliveryIds, ['DLV-DRIVE-02-RESEND']);
  assert.equal(drive.variants[0].collapseReason, 'registered-resend');
  assert.ok(report.findings.some(f => f.code === 'registered-resend-collapsed' &&
    f.details.collapsedDeliveryIds.includes('DLV-DRIVE-02-RESEND')));
  assert.equal(report.candidates.filter(c => c.candidateId === 'C-DRIVE').length, 1);

  const collision = report.nameCollisions.find(item => item.claimedName === 'gate-v3');
  assert.ok(collision);
  assert.equal(collision.distinctContent, true);
  assert.deepEqual(collision.candidateIds, ['C-NAME-A', 'C-NAME-B']);
  const nameA = candidate(report, 'C-NAME-A');
  const nameB = candidate(report, 'C-NAME-B');
  assert.notEqual(nameA.variants[0].fingerprint.build, nameB.variants[0].fingerprint.build);
  assert.notEqual(nameA.variants[0].fingerprint.elfSha256, nameB.variants[0].fingerprint.elfSha256);
  const sourceA = nameA.variants[0].sources[0];
  const sourceB = nameB.variants[0].sources[0];
  assert.match(sourceA.sourcePath.capture, /C-NAME-A\//);
  assert.match(sourceB.sourcePath.capture, /C-NAME-B\//);
  assert.equal(sourceA.provenance.source, '控制二组·甲 提交目录');
  assert.equal(sourceB.provenance.source, '控制二组·乙 提交目录');
});

test('驱动延迟与传感器读数变化分别定位到最早阶段和原始序号', () => {
  const drive = candidate(built.report, 'C-DRIVE');
  assert.deepEqual(
    [drive.firstDivergence.lane, drive.firstDivergence.cycle, drive.firstDivergence.stage],
    [1, 1, 'drive']);
  assert.equal(drive.firstDivergence.baselineDelayNs, '3000000');
  assert.equal(drive.firstDivergence.candidateDelayNs, '8000000');
  assert.deepEqual([drive.firstDivergence.baselineSeq, drive.firstDivergence.candidateSeq], [5, 5]);
  assert.equal(drive.envelopeCandidate, 'outside-envelope');

  const sensor = candidate(built.report, 'C-SENSOR');
  assert.equal(sensor.firstDivergence.stage, 'level-at-settle');
  assert.equal(sensor.firstDivergence.baselineMm, 177);
  assert.equal(sensor.firstDivergence.candidateMm, 167);
  assert.deepEqual([sensor.firstDivergence.baselineSeq, sensor.firstDivergence.candidateSeq], [6, 6]);

  const nameA = candidate(built.report, 'C-NAME-A');
  assert.equal(nameA.firstDivergence.stage, 'drive');
  assert.equal(nameA.firstDivergence.candidateDelayNs, '7000000');
  assert.equal(nameA.envelopeCandidate, 'within-envelope');
  const nameB = candidate(built.report, 'C-NAME-B');
  assert.equal(nameB.firstDivergence.stage, 'level-at-settle');
  assert.equal(nameB.firstDivergence.candidateMm, 185);
  assert.equal(nameB.envelopeCandidate, 'within-envelope');
});

test('误交的独立计划不替换共用计划，同内容候选仍按共同计划判等价', () => {
  const stray = candidate(built.report, 'C-STRAY');
  assert.equal(stray.endState, 'equivalent');
  assert.equal(stray.envelopeCandidate, 'within-envelope');
  const plan = stray.variants[0].independentPlans[0];
  assert.equal(plan.valid, true);
  assert.equal(plan.sameAsRound, false);
  assert.equal(plan.campaign, 'independent-canal-07');
  assert.notEqual(plan.digest, built.report.plan.digest);
  assert.ok(built.report.findings.some(f => f.code === 'independent-plan-declined' &&
    f.details.used === false && f.candidateId === 'C-STRAY'));
  assert.equal(built.dossier.plan.digest, built.report.plan.digest);
});

test('未解释采集使受影响周期不可判，但另一完整周期结论保留且不冒充等价', () => {
  const wild = candidate(built.report, 'C-WILD');
  assert.equal(wild.status, 'compared');
  assert.equal(wild.endState, 'inconclusive');
  assert.deepEqual(wild.variants[0].summary.cycleVerdicts.map(row => row.verdict),
    ['inconclusive', 'equivalent']);
  assert.equal(wild.variants[0].collection.unmanagedCandidate, 1);
  assert.ok(wild.variants[0].collection.attribution.some(row => row.reason === 'outside-image'));
  assert.deepEqual(wild.variants[0].collection.issueReasons['duplicate-drive'], 1);
  assert.deepEqual(wild.variants[0].attachments.map(item => item.path),
    ['materials/C-WILD/extra-export.txt']);
  assert.ok(wild.variants[0].attachments[0].explanation === null);
  const finding = built.report.findings.find(f => f.code === 'unexplained-collection' && f.candidateId === 'C-WILD');
  assert.ok(finding);
  assert.equal(finding.severity, 'evidence');
  assert.equal(built.report.audit.unexplainedCollections[0].unmanaged, 1);
});

test('已列入但漏交的候选保留为复核缺陷，轮次状态为 incomplete', () => {
  const missing = candidate(built.report, 'C-MISSING');
  assert.equal(missing.status, 'missing');
  assert.equal(missing.endState, 'missing');
  assert.deepEqual(missing.variants, []);
  assert.equal(built.report.audit.reviewStatus, 'incomplete');
  assert.deepEqual(built.report.audit.missing.map(item => item.candidateId), ['C-MISSING']);
  const finding = built.report.findings.find(f => f.code === 'roster-candidate-missing');
  assert.ok(finding);
  assert.equal(finding.severity, 'audit');
  assert.equal(built.report.panel.find(row => row.candidateId === 'C-MISSING').endState, 'missing');
});

test('送达但构建身份不符的候选判为材料不合格，不拖垮其他候选的首次分歧', () => {
  const broken = candidate(built.report, 'C-BROKEN');
  assert.equal(broken.status, 'inadmissible');
  assert.equal(broken.endState, 'inadmissible');
  assert.deepEqual(broken.variants, []);
  assert.ok(broken.deliveryErrors.some(error => error.code === 'build-mismatch'));
  assert.ok(built.report.findings.some(f =>
    f.code === 'candidate-material-unreadable' && f.candidateId === 'C-BROKEN'));
  assert.deepEqual(built.report.audit.inadmissible.map(item => item.candidateId), ['C-BROKEN']);
  assert.equal(built.report.audit.countsByEndState.inadmissible, 1);
  /* 有充分证据的候选结论不受影响 */
  assert.equal(candidate(built.report, 'C-DRIVE').firstDivergence.stage, 'drive');
  assert.equal(candidate(built.report, 'C-SENSOR').firstDivergence.stage, 'level-at-settle');
});

test('LRR1 档案可凭全部来件独立重放，外部摘要与封存报告都不能被绕过', () => {
  const dest = join(root, 'round.lrround');
  const saved = archiveFile(dest, built.bytes, roundArchiveLimit);
  assert.equal(saved.state, 'created');
  assert.equal(saved.digest, built.digest);
  assert.equal(archiveFile(dest, built.bytes, roundArchiveLimit).state, 'duplicate');
  assert.throws(() => archiveFile(dest, Buffer.concat([built.bytes.subarray(0, 64), Buffer.alloc(8)]),
    roundArchiveLimit), { code: 'archive-conflict' });

  const replayed = replayRoundArchive(built.bytes, built.digest);
  assert.equal(replayed.digest, built.digest);
  assert.deepEqual(replayed.report, built.report);
  assert.throws(() => replayRoundArchive(built.bytes, '0'.repeat(64)),
    { code: 'round-digest-mismatch' });

  const corrupt = Buffer.from(built.bytes);
  corrupt[corrupt.length - 40] ^= 1;
  assert.throws(() => replayRoundArchive(corrupt), { code: 'invalid-round-proof' });

  /* 只替换封存报告为另一轮的正确报告：重放必须报 round-report-mismatch */
  const decoded = decodeRoundArchive(built.bytes);
  const foreign = JSON.parse(decoded.fields.get('round-report').toString('utf8'));
  foreign.round = 'pq-20251101-OTHER-ROUND';
  const swapped = encodeRoundFields(decoded.entries.map(entry => ({
    name: entry.name,
    bytes: entry.name === 'round-report'
      ? Buffer.from(stable(foreign)) : decoded.fields.get(entry.name)
  })));
  assert.throws(() => replayRoundArchive(swapped), { code: 'round-report-mismatch' });
});

test('独立收据能核对候选集合与唯一基准，替换基准或轮次不符均显式识别', () => {
  const receipt = built.receipt;
  assert.deepEqual(checkReceipt(built.report, receipt, built.digest), []);

  const baselineSwap = {
    ...receipt,
    baseline: { ...receipt.baseline, elfSha256: 'a'.repeat(64) }
  };
  const codes = checkReceipt(built.report, baselineSwap, built.digest).map(f => f.code);
  assert.ok(codes.includes('receipt-baseline-mismatch'));

  const otherRound = { ...receipt, round: 'pq-20251101-OTHER' };
  assert.ok(checkReceipt(built.report, otherRound, built.digest)
    .some(f => f.code === 'receipt-round-mismatch'));

  const wrongDigest = checkReceipt(built.report, receipt, 'b'.repeat(64));
  assert.ok(wrongDigest.some(f => f.code === 'receipt-digest-mismatch'));

  /* 用同一清单把基准改指向 C-SENSOR 材料，档案自洽但收据核对必须发现基准替换 */
  const swappedIntake = parseIntake(structuredClone(scenario.intake));
  const sensorDelivery = scenario.intake.submissions.find(d => d.candidateId === 'C-SENSOR');
  swappedIntake.baseline.capture = sensorDelivery.capture;
  swappedIntake.baseline.elf = sensorDelivery.elf;
  const swapped = assembleRound(swappedIntake, scenario.root);
  const findings = checkReceipt(swapped.report, receipt, swapped.digest);
  assert.ok(findings.some(f => f.code === 'receipt-baseline-mismatch'));
});

test('轮次清单严格校验未知字段、路径越界与候选外链', () => {
  assert.doesNotThrow(() => parseIntake(scenario.intake));
  assert.throws(() => parseIntake({ ...scenario.intake, unexpected: 1 }), /未知字段/);
  assert.throws(() => parseIntake({ ...scenario.intake, plan: '../plan.json' }), /相对路径/);
  const badLink = structuredClone(scenario.intake);
  badLink.submissions[0].candidateId = 'C-GHOST';
  assert.throws(() => parseIntake(badLink), /不在评审选定候选集合/);
  const dupRoster = structuredClone(scenario.intake);
  dupRoster.roster[1].candidateId = dupRoster.roster[0].candidateId;
  assert.throws(() => parseIntake(dupRoster), /roster 候选标识重复/);
  assert.throws(() => assembleRound({ ...scenario.intake, campaign: 'other-campaign' }, scenario.root),
    { code: 'round-campaign-mismatch' });
});

test('CLI round / round-verify / round-inspect 与旧 verify 自动路由可用', () => {
  const directory = join(root, 'cli');
  mkdirSync(directory, { recursive: true });
  const archivePath = join(directory, 'round.lrround');
  const first = cli('round', scenario.intakePath, archivePath);
  assert.equal(first.state, 'created');
  assert.equal(first.round, ROUND_ID);
  assert.equal(first.reviewStatus, 'incomplete');
  assert.ok(first.findings.some(f => f.code === 'roster-candidate-missing'));
  const receiptSidecar = join(directory, 'round.receipt.json');
  const savedReceipt = JSON.parse(readFileSync(receiptSidecar, 'utf8'));
  assert.equal(savedReceipt.archiveSha256, first.digest);

  const second = cli('round', scenario.intakePath, archivePath);
  assert.equal(second.state, 'duplicate');

  const verified = cli('round-verify', archivePath, first.digest);
  assert.equal(verified.verified, true);
  assert.equal(verified.round, ROUND_ID);
  assert.ok(verified.audit.findings.some(f => f.code === 'roster-candidate-missing'));

  const receiptVerified = cli('round-verify', archivePath, receiptSidecar);
  assert.equal(receiptVerified.receipt.ok, true);
  assert.deepEqual(receiptVerified.receipt.findings, []);

  const inspected = cli('round-inspect', archivePath, first.digest);
  assert.equal(inspected.roster.length, 8);
  assert.equal(inspected.materials.length, 6);
  assert.equal(inspected.baseline.build, built.dossier.baseline.build);

  const routed = cli('verify', archivePath, first.digest);
  assert.equal(routed.verified, true);
  assert.equal(routed.round, ROUND_ID);

  const help = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /round-verify/);
  assert.match(help.stdout, /round <轮次清单/);

  const badDigest = spawnSync(process.execPath,
    [entry, 'round-verify', archivePath, 'f'.repeat(64)], { encoding: 'utf8' });
  assert.equal(badDigest.status, 1);
  assert.equal(JSON.parse(badDigest.stderr).error, 'round-digest-mismatch');

  const missingManifest = spawnSync(process.execPath,
    [entry, 'round', join(root, 'does-not-exist.json'), join(directory, 'x.lrround')],
    { encoding: 'utf8' });
  assert.equal(missingManifest.status, 1);
  assert.equal(JSON.parse(missingManifest.stderr).error, 'file-not-found');
});
