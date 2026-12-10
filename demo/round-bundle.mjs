import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { writeRoundScenario, ROUND_ID } from '../fixtures/round-scenario.mjs';
import { cli } from '../fixtures/bench-fixture.mjs';
import { archiveFile } from '../vault/files.mjs';
import { produceProof, proofLimit } from '../vault/proof.mjs';
import { sha256, stable } from '../contracts.mjs';
import {
  buildRoundFromManifest, replayRoundArchive, decodeRoundArchive, encodeRoundFields,
  checkReceipt, renderBriefing, roundArchiveLimit
} from '../round/index.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const outputRoot = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, 'review', ROUND_ID);
rmSync(outputRoot, { recursive: true, force: true });

const scenario = writeRoundScenario(outputRoot);
const result = buildRoundFromManifest(scenario.intakePath);
const { report, receipt, dossier } = result;
assert.equal(report.round, ROUND_ID);
assert.equal(report.audit.rosterCount, 8);
assert.equal(report.audit.deliveryCount, 8);
assert.equal(report.audit.comparedVariantCount, 6);

const archivePath = join(outputRoot, 'round.lrround');
const archiveSave = archiveFile(archivePath, result.bytes, roundArchiveLimit);
assert.equal(archiveSave.state, 'created');
assert.equal(archiveSave.digest, result.digest);

const reportPath = join(outputRoot, 'round-report.json');
const receiptPath = join(outputRoot, 'round-receipt.json');
const briefingPath = join(outputRoot, '评审对照.md');
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
writeFileSync(briefingPath, renderBriefing(report, receipt, dossier));

/* 为每个可对照变体另出一份既有 LPR1 成对档案，供评审人按老格式逐对复核 */
const pairsDir = join(outputRoot, 'pairs');
mkdirSync(pairsDir, { recursive: true });
const planObject = JSON.parse(readFileSync(scenario.planPath, 'utf8'));
const baselineCapture = readFileSync(join(outputRoot, scenario.intake.baseline.capture));
const baselineElf = readFileSync(join(outputRoot, scenario.intake.baseline.elf));
const pairSummaries = [];
for (const candidate of report.candidates) {
  for (const variant of candidate.variants) {
    if (variant.status !== 'compared') continue;
    const source = variant.sources[0].sourcePath;
    const proof = produceProof(
      planObject,
      baselineCapture, baselineElf,
      readFileSync(join(outputRoot, source.capture)),
      readFileSync(join(outputRoot, source.elf))
    );
    const pairFile = join(pairsDir, `${candidate.candidateId}-${variant.variantId}.lockproof`);
    const saved = archiveFile(pairFile, proof.bytes, proofLimit);
    const verified = cli('verify', pairFile, saved.digest);
    assert.equal(verified.verified, true);
    const firstCycle = proof.report.decision.cycles[0];
    pairSummaries.push({
      candidateId: candidate.candidateId,
      claimedName: candidate.claimedName,
      variantId: variant.variantId,
      file: `pairs/${candidate.candidateId}-${variant.variantId}.lockproof`,
      digest: saved.digest,
      verdict: proof.report.decision.verdict,
      firstDifference: firstCycle.firstDifference,
      lane: firstCycle.lane,
      cycle: firstCycle.cycle,
      envelopeCandidate: proof.report.envelope.candidate.status
    });
  }
}
writeFileSync(join(pairsDir, 'SHA256SUMS'),
  pairSummaries.map(row => `${row.digest}  ${row.file.split('/').pop()}`).join('\n') + '\n');

/* 传统交接清单：对发出的整套文本/档案给出外部摘要 */
const sumFiles = ['round.lrround', 'round-report.json', 'round-receipt.json', '评审对照.md'];
const sums = sumFiles.map(name =>
  `${createHash('sha256').update(readFileSync(join(outputRoot, name))).digest('hex')}  ${name}`);
writeFileSync(join(outputRoot, 'SHA256SUMS'), `${sums.join('\n')}\n`);

/* CLI 复核：纯摘要、收据模式、清单读取、旧 verify 自动路由 */
const byDigest = cli('round-verify', archivePath, result.digest);
assert.equal(byDigest.verified, true);
assert.ok(byDigest.audit.findings.some(f => f.code === 'roster-candidate-missing' && f.candidateId === 'C-MISSING'));
const byReceipt = cli('round-verify', archivePath, receiptPath);
assert.equal(byReceipt.receipt.ok, true, JSON.stringify(byReceipt.receipt.findings));
const inspected = cli('round-inspect', archivePath, result.digest);
assert.equal(inspected.round, ROUND_ID);
assert.equal(inspected.roster.length, 8);
const autoRouted = cli('verify', archivePath, result.digest);
assert.equal(autoRouted.verified, true);
assert.equal(autoRouted.round, ROUND_ID);

/* 留存异机复核所用命令的实际输出，作为发出档案包的复核记录 */
writeFileSync(join(outputRoot, 'round-verify-digest.json'), `${JSON.stringify(byDigest, null, 2)}\n`);
writeFileSync(join(outputRoot, 'round-verify-receipt.json'), `${JSON.stringify(byReceipt, null, 2)}\n`);
writeFileSync(join(outputRoot, 'round-inspect.json'), `${JSON.stringify(inspected, null, 2)}\n`);

/* 场景事实断言：两类首次分歧、同名异源、去重、误交计划、未解释采集、漏交 */
const byId = Object.fromEntries(report.candidates.map(c => [c.candidateId, c]));
const drive = byId['C-DRIVE'];
assert.equal(drive.status, 'compared');
assert.equal(drive.variants.length, 1);
assert.equal(drive.variants[0].sources.length, 2);
assert.deepEqual(drive.variants[0].collapsedDeliveryIds, ['DLV-DRIVE-02-RESEND']);
assert.equal(drive.firstDivergence.stage, 'drive');
assert.equal(drive.firstDivergence.lane, 1);
assert.equal(drive.firstDivergence.cycle, 1);
assert.equal(drive.firstDivergence.baselineDelayNs, '3000000');
assert.equal(drive.firstDivergence.candidateDelayNs, '8000000');
assert.equal(drive.envelopeCandidate, 'outside-envelope');

const sensor = byId['C-SENSOR'];
assert.equal(sensor.firstDivergence.stage, 'level-at-settle');
assert.equal(sensor.firstDivergence.baselineMm, 177);
assert.equal(sensor.firstDivergence.candidateMm, 167);
assert.equal(sensor.envelopeCandidate, 'outside-envelope');

const nameA = byId['C-NAME-A'];
const nameB = byId['C-NAME-B'];
assert.equal(nameA.firstDivergence.stage, 'drive');
assert.equal(nameA.firstDivergence.candidateDelayNs, '7000000');
assert.equal(nameA.envelopeCandidate, 'within-envelope');
assert.equal(nameB.firstDivergence.stage, 'level-at-settle');
assert.equal(nameB.firstDivergence.candidateMm, 185);
assert.equal(nameB.envelopeCandidate, 'within-envelope');
const collision = report.nameCollisions.find(item => item.claimedName === 'gate-v3');
assert.ok(collision && collision.distinctContent);
assert.deepEqual(collision.candidateIds.sort(), ['C-NAME-A', 'C-NAME-B']);
assert.notEqual(
  nameA.variants[0].fingerprint.elfSha256,
  nameB.variants[0].fingerprint.elfSha256
);
assert.notEqual(
  nameA.variants[0].fingerprint.build,
  nameB.variants[0].fingerprint.build
);

const stray = byId['C-STRAY'];
assert.equal(stray.endState, 'equivalent');
const strayPlan = stray.variants[0].independentPlans[0];
assert.equal(strayPlan.valid, true);
assert.equal(strayPlan.sameAsRound, false);
assert.equal(strayPlan.campaign, 'independent-canal-07');

const wild = byId['C-WILD'];
assert.equal(wild.endState, 'inconclusive');
assert.deepEqual(wild.variants[0].summary.cycleVerdicts.map(row => row.verdict),
  ['inconclusive', 'equivalent']);
assert.equal(wild.variants[0].collection.unmanagedCandidate, 1);
assert.ok(wild.variants[0].collection.attribution.some(row => row.reason === 'outside-image'));
assert.ok(report.findings.some(f => f.code === 'unexplained-collection' && f.candidateId === 'C-WILD'));

const missing = byId['C-MISSING'];
assert.equal(missing.status, 'missing');
assert.equal(missing.endState, 'missing');
assert.equal(report.audit.reviewStatus, 'incomplete');

const broken = byId['C-BROKEN'];
assert.equal(broken.status, 'inadmissible');
assert.equal(broken.endState, 'inadmissible');
assert.ok(broken.deliveryErrors.some(e => e.code === 'build-mismatch'));
assert.ok(report.findings.some(f => f.code === 'candidate-material-unreadable' && f.candidateId === 'C-BROKEN'));
assert.equal(report.audit.inadmissible[0].candidateId, 'C-BROKEN');

/* 审计陷阱自证：在临时目录构造三种复核攻击/错配，必须全部被识别 */
const scratch = mkdtempSync(join(tmpdir(), 'lockscope-round-audit-'));
const tamperResults = {};
try {
  /* 1) 替换共同基准：把基准指向 C-SENSOR 的材料，但仍使用签发时的独立收据 */
  const baseSwapDir = join(scratch, 'baseline-swap');
  cpSync(outputRoot, baseSwapDir, { recursive: true });
  const tamperIntakePath = join(baseSwapDir, 'intake.round.json');
  const tamperIntake = JSON.parse(readFileSync(tamperIntakePath, 'utf8'));
  tamperIntake.baseline.capture = 'materials/C-SENSOR/capture.ltx';
  tamperIntake.baseline.elf = 'materials/C-SENSOR/image.elf';
  writeFileSync(tamperIntakePath, `${JSON.stringify(tamperIntake, null, 2)}\n`);
  const swapped = buildRoundFromManifest(tamperIntakePath);
  writeFileSync(join(scratch, 'baseline-swap.lrround'), swapped.bytes);
  const swapFindings = checkReceipt(swapped.report, receipt, swapped.digest);
  tamperResults.baselineSwap = swapFindings.map(f => f.code);
  assert.ok(tamperResults.baselineSwap.includes('receipt-baseline-mismatch'),
    JSON.stringify(tamperResults.baselineSwap));
  const swapCli = cli('round-verify', join(scratch, 'baseline-swap.lrround'), receiptPath);
  assert.ok(swapCli.receipt.findings.some(f => f.code === 'receipt-baseline-mismatch'));

  /* 2) 附上另一轮的“正确”报告：容器其他字段不变，只换 round-report */
  const decoded = decodeRoundArchive(result.bytes);
  const foreignReport = JSON.parse(decoded.fields.get('round-report').toString('utf8'));
  foreignReport.round = 'pq-20251101-OTHER-ROUND';
  const foreignBytes = encodeRoundFields(decoded.entries.map(entry => ({
    name: entry.name,
    bytes: entry.name === 'round-report'
      ? Buffer.from(stable(foreignReport))
      : decoded.fields.get(entry.name)
  })));
  const foreignPath = join(scratch, 'foreign-round.lrround');
  writeFileSync(foreignPath, foreignBytes);
  assert.throws(() => replayRoundArchive(foreignBytes), { code: 'round-report-mismatch' });
  const foreignReceiptFindings = checkReceipt(foreignReport, receipt, sha256(foreignBytes));
  tamperResults.foreignReport = foreignReceiptFindings.map(f => f.code);
  assert.ok(tamperResults.foreignReport.includes('receipt-round-mismatch'));

  /* 3) 少交已列入候选：canonical 档案本身即含 C-MISSING，CLI 复核必须点名 */
  tamperResults.missingCandidate = byDigest.audit.findings
    .filter(f => f.code === 'roster-candidate-missing').map(f => f.candidateId);
  assert.deepEqual(tamperResults.missingCandidate, ['C-MISSING']);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({
  ok: true,
  round: ROUND_ID,
  bundle: outputRoot,
  archive: archivePath,
  archiveDigest: result.digest,
  receipt: receiptPath,
  reviewStatus: report.audit.reviewStatus,
  countsByEndState: report.audit.countsByEndState,
  panel: report.panel.map(row => ({
    candidateId: row.candidateId, claimedName: row.claimedName,
    endState: row.endState, firstDivergence: row.firstDivergence
  })),
  pairProofs: pairSummaries,
  findingCodes: [...new Set(report.findings.map(finding => finding.code))].sort(),
  tamperDetection: tamperResults,
  cliVerified: true
}, null, 2));
