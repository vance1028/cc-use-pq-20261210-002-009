import { check, sha256, stable } from '../contracts.mjs';

export const receiptFormat = 'lockscope-round-receipt';
export const receiptVersion = 1;

/* 由密封结果生成可经可信交接渠道另行保存的轮次收据 */
export function buildRoundReceipt({ digest, report }) {
  return {
    format: receiptFormat,
    version: receiptVersion,
    round: report.round,
    campaign: report.campaign,
    archiveSha256: digest,
    reportSha256: sha256(Buffer.from(stable(report))),
    plan: { digest: report.plan.digest, campaign: report.plan.campaign },
    baseline: {
      id: report.baseline.id,
      captureSha256: report.baseline.captureSha256,
      elfSha256: report.baseline.elfSha256,
      build: report.baseline.build
    },
    roster: report.roster.map(item => ({
      candidateId: item.candidateId,
      claimedName: item.claimedName,
      group: item.group ?? null
    })),
    materials: report.candidates.flatMap(candidate =>
      candidate.variants.map(variant => ({
        candidateId: candidate.candidateId,
        variantId: variant.variantId,
        captureSha256: variant.fingerprint.captureSha256,
        elfSha256: variant.fingerprint.elfSha256,
        build: variant.fingerprint.build
      })))
  };
}

function finding(code, message, details = {}) {
  return { code, severity: 'audit', message, details };
}

/*
 * 异机审核人用独立收据核对：档案字节、轮次身份、计划、唯一基准、评审选定集合
 * 与全部候选材料指纹。任何替换/缺项/跨轮混入都在此显式列出。
 */
export function checkReceipt(report, receipt, archiveDigest) {
  const findings = [];
  check(receipt && typeof receipt === 'object', 'invalid-receipt', '收据必须是 JSON 对象');
  if (receipt.format !== receiptFormat || receipt.version !== receiptVersion) {
    return [finding('receipt-format', '收据格式或版本不是 lockscope-round-receipt v1')];
  }
  if (archiveDigest && receipt.archiveSha256 && receipt.archiveSha256 !== archiveDigest) {
    findings.push(finding('receipt-digest-mismatch',
      '档案字节与可信渠道保存的收据摘要不一致（档案被替换或交接错误）', {
        receiptArchiveSha256: receipt.archiveSha256,
        actualArchiveSha256: archiveDigest
      }));
  }
  if (receipt.round !== report.round) {
    findings.push(finding('receipt-round-mismatch',
      '收据所属轮次与档案报告不是同一轮：可能附上了另一轮的报告或档案', {
        receiptRound: receipt.round, reportRound: report.round
      }));
  }
  if (receipt.campaign && receipt.campaign !== report.campaign) {
    findings.push(finding('receipt-campaign-mismatch', '收据与档案的试验代号不一致', {
      receiptCampaign: receipt.campaign, reportCampaign: report.campaign
    }));
  }
  if (receipt.plan?.digest && receipt.plan.digest !== report.plan.digest) {
    findings.push(finding('receipt-plan-mismatch',
      '收据 pin 的验收计划与本轮实际使用的计划摘要不同（共同验收计划被替换）', {
        receiptPlan: receipt.plan.digest, reportPlan: report.plan.digest
      }));
  }
  const baseline = report.baseline;
  if (receipt.baseline) {
    const mismatches = [];
    if (receipt.baseline.captureSha256 && receipt.baseline.captureSha256 !== baseline.captureSha256) {
      mismatches.push('capture');
    }
    if (receipt.baseline.elfSha256 && receipt.baseline.elfSha256 !== baseline.elfSha256) {
      mismatches.push('elf');
    }
    if (receipt.baseline.build && receipt.baseline.build !== baseline.build) {
      mismatches.push('build');
    }
    if (mismatches.length) {
      findings.push(finding('receipt-baseline-mismatch',
        '收据核对的唯一共同基准运行与档案内基准不一致：共同基准被替换', {
          mismatched: mismatches,
          receiptBaseline: receipt.baseline,
          archiveBaseline: {
            captureSha256: baseline.captureSha256,
            elfSha256: baseline.elfSha256,
            build: baseline.build
          }
        }));
    }
  }

  const receiptRoster = new Map((receipt.roster ?? []).map(item => [item.candidateId, item]));
  const archiveRoster = new Map(report.roster.map(item => [item.candidateId, item]));
  for (const candidateId of archiveRoster.keys()) {
    if (!receiptRoster.has(candidateId)) {
      findings.push(finding('receipt-roster-missing',
        `评审选定候选 ${candidateId}（${archiveRoster.get(candidateId).claimedName}）不在独立收据的候选集合中`));
    }
  }
  for (const candidateId of receiptRoster.keys()) {
    if (!archiveRoster.has(candidateId)) {
      findings.push(finding('receipt-roster-extra',
        `收据列出的候选 ${candidateId} 不在本轮档案的评审集合中（可能混入另一轮名单）`));
    }
  }

  const materialKey = item =>
    `${item.candidateId}|${item.variantId ?? ''}|${item.captureSha256}|${item.elfSha256}`;
  const receiptMaterials = new Map((receipt.materials ?? []).map(item => [materialKey(item), item]));
  const archiveMaterials = new Map(report.candidates.flatMap(candidate =>
    candidate.variants.map(variant => [materialKey({
      candidateId: candidate.candidateId,
      variantId: variant.variantId,
      captureSha256: variant.fingerprint.captureSha256,
      elfSha256: variant.fingerprint.elfSha256
    }), { candidateId: candidate.candidateId, variantId: variant.variantId }])));
  for (const key of archiveMaterials.keys()) {
    if (!receiptMaterials.has(key)) {
      const where = archiveMaterials.get(key);
      findings.push(finding('receipt-material-missing',
        `候选 ${where.candidateId}/${where.variantId} 的运行映像或输入指纹不在收据中（材料被替换或漏登）`,
        { materialKey: key }));
    }
  }
  for (const key of receiptMaterials.keys()) {
    if (!archiveMaterials.has(key)) {
      findings.push(finding('receipt-material-extra',
        '收据登记的候选材料指纹在档案中不存在（档案少交了已登记材料或混入他轮材料）',
        { materialKey: key }));
    }
  }
  return findings;
}
