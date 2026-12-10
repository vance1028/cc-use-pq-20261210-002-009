import { BenchImage, elfLimit } from '../capture/elf-image.mjs';
import { normalizeRecording, recordingLimit } from '../capture/recorder.mjs';
import { summarizeReport } from '../vault/summary.mjs';
import { captureLimits } from '../capture/frames.mjs';
import { check, decimal, integer, jsonBytes, TrialError } from '../contracts.mjs';
import { reviewWindow } from '../trial/window.mjs';
import { explain } from '../vault/paired-trial.mjs';
import { archiveFile, loadFile, readPrefix } from '../vault/files.mjs';
import { inspectProof, planLimit, produceProof, proofLimit, replayProof } from '../vault/proof.mjs';
import { writeFileSync } from 'node:fs';
import {
  buildRoundFromManifest, replayRoundArchive, inspectRoundArchive,
  checkReceipt, ROUND_MAGIC, roundArchiveLimit
} from '../round/index.mjs';

function loadCapture(path) {
  return loadFile(path, captureLimits.bytes);
}

function loadImage(path) {
  return loadFile(path, elfLimit);
}

function runCompare([config, captureA, imageA, captureB, imageB, out]) {
  const plan = jsonBytes(loadFile(config, planLimit), '试验计划');
  const trial = produceProof(plan, loadCapture(captureA), loadImage(imageA),
    loadCapture(captureB), loadImage(imageB));
  const save = archiveFile(out, trial.bytes, proofLimit);
  return { campaign: trial.report.campaign, ...save, decision: trial.report.decision,
    envelope: trial.report.envelope, lanes: trial.report.lanes };
}

function runVerify([file, expected]) {
  if (readPrefix(file, 4).equals(ROUND_MAGIC)) {
    return runRoundVerify([file, expected]);
  }
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  return { digest, campaign: report.campaign, decision: report.decision, envelope: report.envelope, lanes: report.lanes, verified: true };
}

function runManifest([file, expected]) {
  if (readPrefix(file, 4).equals(ROUND_MAGIC)) {
    return runRoundInspect([file, expected]);
  }
  return inspectProof(loadFile(file, proofLimit), expected);
}

function resolveRoundExternal(external) {
  if (/^[0-9a-f]{64}$/.test(external)) {
    return { kind: 'digest', digest: external };
  }
  const receipt = jsonBytes(loadFile(external, 256 * 1024), '轮次收据');
  check(receipt?.format === 'lockscope-round-receipt', 'invalid-receipt',
    'round-verify 的第二个参数须为 64 位档案摘要或 lockscope-round-receipt 收据 JSON');
  return { kind: 'receipt', receipt };
}

function roundVerifyOutput(digest, report, receiptCheck) {
  return {
    verified: true,
    digest,
    round: report.round,
    campaign: report.campaign,
    reviewStatus: report.audit.reviewStatus,
    receipt: receiptCheck,
    audit: {
      reviewStatus: report.audit.reviewStatus,
      rosterCount: report.audit.rosterCount,
      comparedVariantCount: report.audit.comparedVariantCount,
      countsByEndState: report.audit.countsByEndState,
      findings: report.findings
    },
    panel: report.panel
  };
}

function runRound([manifestPath, out]) {
  const result = buildRoundFromManifest(manifestPath);
  const save = archiveFile(out, result.bytes, roundArchiveLimit);
  const receiptPath = out.endsWith('.lrround')
    ? `${out.slice(0, -'.lrround'.length)}.receipt.json`
    : `${out}.receipt.json`;
  writeFileSync(receiptPath, `${JSON.stringify(result.receipt, null, 2)}\n`);
  return {
    state: save.state,
    digest: save.digest,
    archive: out,
    receipt: receiptPath,
    round: result.report.round,
    campaign: result.report.campaign,
    reviewStatus: result.report.audit.reviewStatus,
    rosterCount: result.report.audit.rosterCount,
    deliveryCount: result.report.audit.deliveryCount,
    comparedCandidateCount: result.report.audit.comparedCandidateCount,
    comparedVariantCount: result.report.audit.comparedVariantCount,
    countsByEndState: result.report.audit.countsByEndState,
    findings: result.report.findings,
    panel: result.report.panel
  };
}

function runRoundVerify([file, external]) {
  const bytes = loadFile(file, roundArchiveLimit);
  const resolved = resolveRoundExternal(external);
  if (resolved.kind === 'digest') {
    const { digest, report } = replayRoundArchive(bytes, resolved.digest);
    return roundVerifyOutput(digest, report, null);
  }
  const { digest, report } = replayRoundArchive(bytes);
  const findings = checkReceipt(report, resolved.receipt, digest);
  return roundVerifyOutput(digest, report, {
    mode: 'receipt',
    receiptRound: resolved.receipt.round,
    ok: findings.length === 0,
    findings
  });
}

function runRoundInspect([file, expected]) {
  const bytes = loadFile(file, roundArchiveLimit);
  const { digest, dossier } = inspectRoundArchive(bytes, expected);
  return {
    digest,
    format: dossier.format,
    round: dossier.round,
    campaign: dossier.campaign,
    plan: dossier.plan,
    baseline: dossier.baseline,
    roster: dossier.roster,
    deliveries: dossier.deliveries,
    materials: dossier.materials,
    deliveryFailures: dossier.deliveryFailures
  };
}

function runExplain([file, expected, side, input]) {
  check(/^[0-9]{1,5}$/.test(input), 'usage', '记录序号须为正整数');
  const seq = integer(Number(input), 1, captureLimits.records, '记录序号');
  const { report } = replayProof(loadFile(file, proofLimit), expected);
  return explain(report, side, seq);
}

function signedTime(input, name) {
  if (input.startsWith('-')) {
    return -decimal(input.slice(1), name);
  }
  return decimal(input, name);
}

function runWindow([file, expected, lane, cycle, first, last, tolerance]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const result = reviewWindow(report, integer(Number(lane), 1, 32, '线别'),
    integer(Number(cycle), 1, 0xffffffff, '周期'),
    signedTime(first, '窗口起点'), signedTime(last, '窗口结束'), decimal(tolerance, '容差'));
  return { digest, ...result };
}

function runRecord([input, file, rate, destination]) {
  check(/^[0-9]{1,10}$/.test(rate), 'usage', '采集频率应为十进制整数');
  const hz = integer(Number(rate), 1, 1_000_000_000, '采集频率');
  const { bytes, summary } = normalizeRecording(loadFile(input, recordingLimit), loadImage(file), hz);
  return { ...archiveFile(destination, bytes, captureLimits.bytes), ...summary };
}

function runSummary([file, expected, lane]) {
  const { digest, report } = replayProof(loadFile(file, proofLimit), expected);
  const chosen = lane === 'all' ? null : integer(Number(lane), 1, 32, '试验线');
  return { digest, ...summarizeReport(report, chosen) };
}

const strategies = new Map([
  ['record', {
    command: 'record <原始记录文本> <ELF> <采集频率Hz> <输出采集>',
    arity: 4,
    run: runRecord
  }],
  ['summary', {
    command: 'summary <档案> <外部摘要> <线别|all>',
    arity: 3,
    run: runSummary
  }],
  ['window', {
    command: 'window <档案> <外部摘要> <线别> <周期> <相对起点ns> <相对终点ns> <并排容差ns>',
    arity: 7,
    run: runWindow
  }],
  ['image', {
    command: 'image <ELF>',
    arity: 1,
    run: ([file]) => new BenchImage(loadImage(file)).describe()
  }],
  ['compare', {
    command: 'compare <计划> <基准采集> <基准ELF> <候选采集> <候选ELF> <输出档案>',
    arity: 6,
    run: runCompare
  }],
  ['verify', {
    command: 'verify <档案> <外部摘要>（自动识别 LPR1 成对档案与 LRR1 轮次档案）',
    arity: 2,
    run: runVerify
  }],
  ['manifest', {
    command: 'manifest <档案> <外部摘要>（自动识别 LPR1 与 LRR1）',
    arity: 2,
    run: runManifest
  }],
  ['round', {
    command: 'round <轮次清单.json> <输出.lrround>：登记去重、钉扎唯一基准、逐候选对照并封存轮次档案',
    arity: 2,
    run: runRound
  }],
  ['round-review', {
    command: 'round-review <轮次清单.json> <输出.lrround>（round 的别名）',
    arity: 2,
    run: runRound
  }],
  ['round-verify', {
    command: 'round-verify <轮次档案.lrround> <外部SHA256|轮次收据.json>：从全部来件重算并核对候选集合与基准',
    arity: 2,
    run: runRoundVerify
  }],
  ['round-audit', {
    command: 'round-audit <轮次档案.lrround> <轮次收据.json>（round-verify 收据模式别名）',
    arity: 2,
    run: runRoundVerify
  }],
  ['round-inspect', {
    command: 'round-inspect <轮次档案.lrround> [外部SHA256]：读取轮次清单、基准与候选材料身份',
    minArity: 1,
    maxArity: 2,
    run: runRoundInspect
  }],
  ['explain', {
    command: 'explain <档案> <外部摘要> <baseline|candidate> <序号>',
    arity: 4,
    run: runExplain
  }]
]);

function routeMatches(route, argc) {
  if (route.arity !== undefined) return route.arity === argc;
  return argc >= route.minArity && argc <= route.maxArity;
}

function usage() {
  return [...strategies.values()].map(x => 'node bin/lockscope.mjs ' + x.command).join('\n');
}

function run([name, ...args]) {
  if (name === '--help' && !args.length) {
    console.log(usage());
    return;
  }
  const route = strategies.get(name);
  check(route && routeMatches(route, args.length), 'usage', usage());
  console.log(JSON.stringify(route.run(args), null, 2));
}

try {
  run(process.argv.slice(2));
} catch (error) {
  const code = error instanceof TrialError ? error.code : error.code === 'ENOENT' ? 'file-not-found' : 'io-error';
  console.error(JSON.stringify({ error: code, message: error.message }));
  process.exitCode = code === 'usage' ? 2 : 1;
}
