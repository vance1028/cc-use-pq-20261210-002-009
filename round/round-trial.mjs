import { dirname, resolve, join } from 'node:path';
import { check, jsonBytes, sha256, stable } from '../contracts.mjs';
import { loadFile } from '../vault/files.mjs';
import { decodeCapture, captureLimits } from '../capture/frames.mjs';
import { BenchImage, elfLimit } from '../capture/elf-image.mjs';
import { TrialPlan } from '../trial/plan.mjs';
import { comparePair } from '../vault/paired-trial.mjs';
import { parseIntake, intakeLimit, attachmentLimit } from './intake.mjs';
import {
  decodeRoundArchive, produceRoundArchive, checkRoundDigest, roundLimits
} from './archive.mjs';
import { buildRoundReceipt } from './receipt.mjs';

export const roundReportFormat = 'lockscope-round-report';

const stageRank = new Map([
  ['drive', 0], ['settle', 1], ['level-at-settle', 2], ['finish', 3], ['completion', 4]
]);

function rankOf(divergence) {
  return stageRank.get(divergence?.stage) ?? 99;
}

function tryRead(baseDir, relative, limit) {
  try {
    return { ok: true, bytes: loadFile(join(baseDir, relative), limit) };
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? 'io-error',
      message: error?.message ?? String(error)
    };
  }
}

function fingerprintPair(captureBytes, elfBytes) {
  const capture = decodeCapture(captureBytes);
  const image = new BenchImage(elfBytes);
  check(capture.build === image.buildId, 'build-mismatch', '采集构建 ID 与提交的 ELF 不相符');
  return {
    captureSha256: sha256(captureBytes),
    elfSha256: sha256(elfBytes),
    build: capture.build,
    records: capture.records.length,
    rate: capture.rate
  };
}

function readRequiredPair(baseDir, capturePath, elfPath) {
  const capture = loadFile(join(baseDir, capturePath), captureLimits.bytes);
  const elf = loadFile(join(baseDir, elfPath), elfLimit);
  return { capture, elf, fingerprint: fingerprintPair(capture, elf) };
}

/* 读取清单并完成全部登记对账：计划、唯一基准、送达记录、去重材料组与随包文件 */
export function buildDossier(intake, baseDir) {
  const planRaw = loadFile(join(baseDir, intake.plan), roundLimits.planBytes);
  const plan = new TrialPlan(jsonBytes(planRaw, '轮次计划'));
  const planSnapshot = plan.snapshot();
  check(planSnapshot.campaign === intake.campaign, 'round-campaign-mismatch',
    `轮次清单 campaign 为 ${intake.campaign}，但登记计划 campaign 为 ${planSnapshot.campaign}；同一轮只能使用一套验收计划`);
  const planBytes = Buffer.from(stable(planSnapshot));

  const baselinePair = readRequiredPair(baseDir, intake.baseline.capture, intake.baseline.elf);
  const baseline = {
    id: intake.baseline.id,
    label: intake.baseline.label,
    group: intake.baseline.group,
    sourcePath: { capture: intake.baseline.capture, elf: intake.baseline.elf },
    provenance: intake.baseline.provenance,
    ...baselinePair.fingerprint,
    captureField: 'baseline-capture',
    elfField: 'baseline-elf'
  };

  const inspections = new Map();
  const deliveryExtras = {};
  const extraFiles = [];
  const fieldBytes = new Map([
    ['baseline-capture', baselinePair.capture],
    ['baseline-elf', baselinePair.elf]
  ]);
  let extraSequence = 0;

  for (const delivery of intake.submissions) {
    const captureRead = tryRead(baseDir, delivery.capture, captureLimits.bytes);
    const elfRead = tryRead(baseDir, delivery.elf, elfLimit);
    if (!captureRead.ok) {
      inspections.set(delivery.deliveryId, {
        delivery, ok: false, stage: 'capture-read', ...captureRead
      });
    } else if (!elfRead.ok) {
      inspections.set(delivery.deliveryId, {
        delivery, ok: false, stage: 'elf-read', ...elfRead
      });
    } else {
      try {
        const fingerprint = fingerprintPair(captureRead.bytes, elfRead.bytes);
        inspections.set(delivery.deliveryId, {
          delivery, ok: true, captureBytes: captureRead.bytes, elfBytes: elfRead.bytes, fingerprint
        });
      } catch (error) {
        inspections.set(delivery.deliveryId, {
          delivery, ok: false, stage: 'identity',
          code: error.code ?? 'invalid-material', message: error.message
        });
      }
    }

    const extras = { independentPlans: [], attachments: [] };
    for (const relative of delivery.independentPlans ?? []) {
      const field = `extra-plan-${extraSequence += 1}`;
      const read = tryRead(baseDir, relative, roundLimits.planBytes);
      if (!read.ok) {
        extras.independentPlans.push({
          sourcePath: relative, field, sha256: null, valid: false,
          code: read.code, message: read.message
        });
        continue;
      }
      const descriptor = { sourcePath: relative, field, sha256: sha256(read.bytes), valid: false };
      try {
        const independent = new TrialPlan(jsonBytes(read.bytes, '误交的独立计划'));
        const independentSnapshot = independent.snapshot();
        descriptor.valid = true;
        descriptor.digest = independent.digest;
        descriptor.campaign = independentSnapshot.campaign;
        descriptor.sameAsRound = independent.digest === plan.digest;
      } catch (error) {
        descriptor.code = error.code ?? 'schema';
        descriptor.message = error.message;
      }
      extras.independentPlans.push(descriptor);
      extraFiles.push({ field, bytes: read.bytes, max: roundLimits.planBytes });
      fieldBytes.set(field, read.bytes);
    }
    for (const attachment of delivery.attachments ?? []) {
      const field = `attachment-${extraSequence += 1}`;
      const read = tryRead(baseDir, attachment.path, attachmentLimit);
      if (!read.ok) {
        extras.attachments.push({
          path: attachment.path, field, sha256: null,
          explanation: attachment.explanation ?? null, readable: false,
          code: read.code, message: read.message
        });
        continue;
      }
      extras.attachments.push({
        path: attachment.path, field, sha256: sha256(read.bytes),
        size: read.bytes.length, explanation: attachment.explanation ?? null, readable: true
      });
      extraFiles.push({ field, bytes: read.bytes, max: attachmentLimit });
      fieldBytes.set(field, read.bytes);
    }
    deliveryExtras[delivery.deliveryId] = extras;
  }

  /* 同一候选内按 采集+ELF 内容指纹归并材料组；同指纹的重送折叠为一个变体 */
  const materials = [];
  const materialByteList = [];
  let materialIndex = 0;
  for (const rosterItem of intake.roster) {
    const deliveries = intake.submissions.filter(item => item.candidateId === rosterItem.candidateId);
    const groups = new Map();
    for (const delivery of deliveries) {
      const inspection = inspections.get(delivery.deliveryId);
      if (!inspection?.ok) continue;
      const key = `${inspection.fingerprint.captureSha256}|${inspection.fingerprint.elfSha256}`;
      if (!groups.has(key)) {
        groups.set(key, { key, fingerprint: inspection.fingerprint, members: [] });
      }
      groups.get(key).members.push(inspection);
    }
    let variantOrdinal = 0;
    for (const group of groups.values()) {
      variantOrdinal += 1;
      const index = materialIndex += 1;
      const variantId = `v${variantOrdinal}`;
      const primary = group.members[0];
      const collapsed = group.members.slice(1);
      const sameRegistration = collapsed.length > 0 &&
        collapsed.every(member => member.delivery.submissionId === primary.delivery.submissionId);
      const captureField = `material-capture-${index}`;
      const elfField = `material-elf-${index}`;
      const material = {
        index,
        materialId: `M${index}`,
        candidateId: rosterItem.candidateId,
        variantId,
        ...group.fingerprint,
        fingerprintKey: group.key,
        captureField,
        elfField,
        collapseReason: collapsed.length
          ? (sameRegistration ? 'registered-resend' : 'identical-content') : null,
        collapsedDeliveryIds: collapsed.map(member => member.delivery.deliveryId),
        sources: group.members.map((member, position) => ({
          deliveryId: member.delivery.deliveryId,
          submissionId: member.delivery.submissionId,
          role: position === 0
            ? 'primary'
            : (sameRegistration ? 'resubmission' : 'identical-copy'),
          sourcePath: { capture: member.delivery.capture, elf: member.delivery.elf },
          provenance: member.delivery.provenance ?? null
        }))
      };
      materials.push(material);
      materialByteList.push({
        captureField, elfField,
        capture: primary.captureBytes, elf: primary.elfBytes
      });
      fieldBytes.set(captureField, primary.captureBytes);
      fieldBytes.set(elfField, primary.elfBytes);
    }
  }

  const deliveryFailures = [...inspections.values()]
    .filter(item => !item.ok)
    .map(item => ({
      deliveryId: item.delivery.deliveryId,
      candidateId: item.delivery.candidateId,
      stage: item.stage,
      code: item.code,
      message: item.message
    }));

  const dossier = {
    format: 'lockscope-round-dossier',
    version: 1,
    round: intake.round,
    title: intake.title,
    campaign: intake.campaign,
    issuedAt: intake.issuedAt,
    plan: {
      sourcePath: intake.plan,
      digest: plan.digest,
      campaign: planSnapshot.campaign,
      tickHz: plan.tickHz,
      canonicalSha256: sha256(planBytes)
    },
    baseline,
    roster: intake.roster.map(item => ({ ...item })),
    deliveries: intake.submissions.map(item => ({
      deliveryId: item.deliveryId,
      submissionId: item.submissionId,
      candidateId: item.candidateId,
      claimedName: item.claimedName,
      group: item.group,
      paths: { capture: item.capture, elf: item.elf },
      provenance: item.provenance ?? null
    })),
    deliveryExtras,
    deliveryFailures,
    materials
  };

  return {
    dossier, plan, planBytes,
    baselineBytes: { capture: baselinePair.capture, elf: baselinePair.elf },
    materialByteList, extraFiles, fieldBytes
  };
}

function extractFirstDivergence(pair) {
  for (const cycle of pair.decision.cycles) {
    if (!cycle.firstDifference) continue;
    const part = cycle.comparison.find(item => item.stage === cycle.firstDifference) ?? null;
    return {
      lane: cycle.lane,
      cycle: cycle.cycle,
      stage: cycle.firstDifference,
      baselineDelayNs: part?.baselineDelayNs ?? null,
      candidateDelayNs: part?.candidateDelayNs ?? null,
      baselineMm: part?.baselineMm ?? null,
      candidateMm: part?.candidateMm ?? null,
      baselineSeq: part?.baselineEvidence?.seq ?? null,
      candidateSeq: part?.candidateEvidence?.seq ?? null
    };
  }
  return null;
}

function extractCollection(pair) {
  const candidate = pair.candidate;
  const attribution = [];
  const affectedCycles = [];
  const issueReasons = {};
  for (const cycle of candidate.cycles) {
    for (const observation of cycle.observations) {
      if (observation.attributionIssue) {
        attribution.push({
          seq: observation.seq, lane: cycle.lane, cycle: cycle.cycle,
          reason: observation.attributionIssue,
          address: observation.image?.address ?? null,
          symbol: observation.image?.name ?? null
        });
      }
    }
    if (cycle.issues.length) {
      affectedCycles.push({
        lane: cycle.lane, cycle: cycle.cycle, state: cycle.state,
        issues: cycle.issues.map(issue => ({ reason: issue.reason, seq: issue.seq }))
      });
      for (const issue of cycle.issues) {
        issueReasons[issue.reason] = (issueReasons[issue.reason] ?? 0) + 1;
      }
    }
  }
  const timing = [];
  for (const clock of candidate.clocks) {
    for (const span of clock.invalidSpans) {
      timing.push({ source: clock.source, kind: 'invalid-span', firstSeq: span.first, lastSeq: span.last, problem: span.problem });
    }
    for (const seq of clock.unsynced) {
      timing.push({ source: clock.source, kind: 'unbracketed', seq });
    }
  }
  return {
    unmanagedCandidate: pair.decision.unmanaged.candidate,
    unmanagedBaseline: pair.decision.unmanaged.baseline,
    attribution, timing, issueReasons, affectedCycles
  };
}

function aggregateEndState(variants) {
  const verdicts = variants.map(variant => variant.summary.verdict);
  if (verdicts.includes('different')) return 'different';
  if (verdicts.includes('inconclusive')) return 'inconclusive';
  return 'equivalent';
}

function aggregateEnvelope(variants) {
  const states = variants.map(variant => variant.summary.envelope.candidate);
  if (states.includes('outside-envelope')) return 'outside-envelope';
  if (states.includes('insufficient-evidence')) return 'insufficient-evidence';
  return 'within-envelope';
}

/* 用档案中的字节对每个已登记材料组重放成对对照；纯计算，可在异机重复 */
export function evaluateCandidates(dossier, planSnapshot, baselineBytes, fieldBytes) {
  const failuresByCandidate = new Map();
  for (const failure of dossier.deliveryFailures ?? []) {
    if (!failuresByCandidate.has(failure.candidateId)) {
      failuresByCandidate.set(failure.candidateId, []);
    }
    failuresByCandidate.get(failure.candidateId).push(failure);
  }

  return dossier.roster.map(rosterItem => {
    const materials = dossier.materials.filter(item => item.candidateId === rosterItem.candidateId);
    const variants = materials.map(material => {
      const capture = fieldBytes.get(material.captureField);
      const elf = fieldBytes.get(material.elfField);
      check(Buffer.isBuffer(capture) && Buffer.isBuffer(elf), 'invalid-round-proof',
        `档案缺少候选 ${rosterItem.candidateId}/${material.variantId} 的原始材料`);
      const sourceDeliveryIds = material.sources.map(source => source.deliveryId);
      const extras = sourceDeliveryIds.flatMap(deliveryId => {
        const extra = dossier.deliveryExtras?.[deliveryId];
        return extra ? [{ deliveryId, ...extra }] : [];
      });
      try {
        const pair = comparePair(planSnapshot, baselineBytes.capture, baselineBytes.elf, capture, elf);
        const collection = extractCollection(pair);
        return {
          variantId: material.variantId,
          materialIndex: material.index,
          status: 'compared',
          fingerprint: {
            captureSha256: material.captureSha256,
            elfSha256: material.elfSha256,
            build: material.build
          },
          sources: material.sources,
          collapseReason: material.collapseReason,
          collapsedDeliveryIds: material.collapsedDeliveryIds,
          archiveFields: { capture: material.captureField, elf: material.elfField },
          independentPlans: extras.flatMap(entry => entry.independentPlans.map(plan =>
            ({ deliveryId: entry.deliveryId, ...plan }))),
          attachments: extras.flatMap(entry => entry.attachments.map(attachment =>
            ({ deliveryId: entry.deliveryId, ...attachment }))),
          collection,
          pair,
          summary: {
            verdict: pair.decision.verdict,
            counts: pair.decision.counts,
            firstDivergence: extractFirstDivergence(pair),
            cycleVerdicts: pair.decision.cycles.map(cycle => ({
              lane: cycle.lane, cycle: cycle.cycle,
              verdict: cycle.verdict, firstDifference: cycle.firstDifference,
              baselineState: cycle.baselineState, candidateState: cycle.candidateState
            })),
            envelope: {
              baseline: pair.envelope.baseline.status,
              candidate: pair.envelope.candidate.status
            }
          }
        };
      } catch (error) {
        return {
          variantId: material.variantId,
          materialIndex: material.index,
          status: 'inadmissible',
          fingerprint: {
            captureSha256: material.captureSha256,
            elfSha256: material.elfSha256,
            build: material.build
          },
          sources: material.sources,
          collapseReason: material.collapseReason,
          collapsedDeliveryIds: material.collapsedDeliveryIds,
          archiveFields: { capture: material.captureField, elf: material.elfField },
          independentPlans: [],
          attachments: [],
          error: { code: error.code ?? 'compare-failed', message: error.message }
        };
      }
    });

    const compared = variants.filter(variant => variant.status === 'compared');
    const deliveryErrors = failuresByCandidate.get(rosterItem.candidateId) ?? [];
    let status;
    let endState;
    if (variants.length === 0) {
      status = deliveryErrors.length ? 'inadmissible' : 'missing';
      endState = status === 'missing' ? 'missing' : 'inadmissible';
    } else {
      status = compared.length ? 'compared' : 'inadmissible';
      endState = compared.length ? aggregateEndState(compared) : 'inadmissible';
    }
    const firstDivergence = compared
      .map(variant => variant.summary.firstDivergence)
      .filter(Boolean)
      .sort((a, b) => rankOf(a) - rankOf(b) || a.lane - b.lane || a.cycle - b.cycle)[0] ?? null;
    const envelopeCandidate = compared.length ? aggregateEnvelope(compared) : null;
    return {
      candidateId: rosterItem.candidateId,
      claimedName: rosterItem.claimedName,
      group: rosterItem.group ?? null,
      note: rosterItem.note ?? null,
      status,
      endState,
      deliveryErrors,
      variants,
      firstDivergence,
      envelopeCandidate
    };
  });
}

function addFinding(findings, finding) {
  findings.push(finding);
}

/* 汇总面板、同名来源核对、去重台账与全部审计发现；纯函数，构建与重放共用 */
export function composeRoundReport(dossier, candidates) {
  const findings = [];
  const duplicateResubmissions = [];
  const unexplainedCollections = [];
  const independentPlans = [];

  for (const candidate of candidates) {
    if (candidate.status === 'missing') {
      addFinding(findings, {
        code: 'roster-candidate-missing', severity: 'audit',
        candidateId: candidate.candidateId,
        message: `已列入本轮评审选定集合的候选 ${candidate.candidateId}（${candidate.claimedName}）没有任何送达材料；漏交一侧不得记为无异常`,
        details: { claimedName: candidate.claimedName, group: candidate.group }
      });
    }
    for (const failure of candidate.deliveryErrors) {
      addFinding(findings, {
        code: 'candidate-material-unreadable', severity: 'evidence',
        candidateId: candidate.candidateId, deliveryId: failure.deliveryId,
        message: `送达材料无法读取或身份不符（${failure.stage}/${failure.code}）：${failure.message}`,
        details: failure
      });
    }
    for (const variant of candidate.variants) {
      if (variant.status === 'inadmissible') {
        addFinding(findings, {
          code: 'candidate-inadmissible', severity: 'evidence',
          candidateId: candidate.candidateId, variantId: variant.variantId,
          message: `候选 ${candidate.candidateId}/${variant.variantId} 证据不足，不能参加本轮对照：${variant.error.message}`,
          details: { code: variant.error.code }
        });
        continue;
      }
      if (variant.collapsedDeliveryIds.length) {
        const record = {
          candidateId: candidate.candidateId, variantId: variant.variantId,
          reason: variant.collapseReason,
          primaryDeliveryId: variant.sources[0]?.deliveryId ?? null,
          collapsedDeliveryIds: variant.collapsedDeliveryIds,
          fingerprint: variant.fingerprint
        };
        duplicateResubmissions.push(record);
        addFinding(findings, {
          code: variant.collapseReason === 'registered-resend'
            ? 'registered-resend-collapsed' : 'identical-submission-collapsed',
          severity: 'info', candidateId: candidate.candidateId, variantId: variant.variantId,
          message: variant.collapseReason === 'registered-resend'
            ? `已登记提交 ${variant.sources[0]?.submissionId ?? ''} 的重送（${variant.collapsedDeliveryIds.join(', ')}）与首件内容完全一致，已折叠，未成为第二个候选`
            : `不同送达记录提交了完全相同的运行映像与输入（${variant.collapsedDeliveryIds.join(', ')}），按同一候选运行折叠`,
          details: record
        });
      }
      for (const plan of variant.independentPlans) {
        independentPlans.push({ candidateId: candidate.candidateId, ...plan });
        if (!plan.valid) {
          addFinding(findings, {
            code: 'independent-plan-unreadable', severity: 'evidence',
            candidateId: candidate.candidateId, deliveryId: plan.deliveryId,
            message: `候选随包误交的计划 ${plan.sourcePath} 无法解析（${plan.code}）；本轮仍只使用登记的共同计划`,
            details: { sourcePath: plan.sourcePath, code: plan.code }
          });
        } else if (!plan.sameAsRound) {
          addFinding(findings, {
            code: 'independent-plan-declined', severity: 'notice',
            candidateId: candidate.candidateId, deliveryId: plan.deliveryId,
            message: `候选 ${candidate.candidateId} 误交独立计划 ${plan.sourcePath}（campaign=${plan.campaign}）；该计划未参与对照，本轮所有候选共用计划 ${dossier.plan.digest.slice(0, 12)}`,
            details: {
              sourcePath: plan.sourcePath, campaign: plan.campaign,
              digest: plan.digest, roundPlanDigest: dossier.plan.digest, used: false
            }
          });
        }
      }
      const collection = variant.collection;
      const unexplainedAttachments = (variant.attachments ?? []).filter(item => !item.explanation);
      const hasCollectionIssue = collection.unmanagedCandidate > 0 ||
        collection.attribution.length > 0 || collection.timing.length > 0 ||
        Object.keys(collection.issueReasons).length > 0 ||
        unexplainedAttachments.length > 0;
      if (hasCollectionIssue) {
        const record = {
          candidateId: candidate.candidateId, variantId: variant.variantId,
          unmanaged: collection.unmanagedCandidate,
          attribution: collection.attribution,
          timing: collection.timing,
          issueReasons: collection.issueReasons,
          affectedCycles: collection.affectedCycles,
          unexplainedAttachments: unexplainedAttachments.map(item => item.path)
        };
        unexplainedCollections.push(record);
        addFinding(findings, {
          code: 'unexplained-collection',
          severity: collection.affectedCycles.some(cycle => cycle.state === 'uncertain') ? 'evidence' : 'notice',
          candidateId: candidate.candidateId, variantId: variant.variantId,
          message: `候选 ${candidate.candidateId}/${variant.variantId} 含未完全解释的采集（计划外线 ${collection.unmanagedCandidate} 条、地址归属异常 ${collection.attribution.length} 处、校时问题 ${collection.timing.length} 处、无说明附加文件 ${unexplainedAttachments.length} 个）；受影响周期判为证据不足，其余完整周期结论保留`,
          details: record
        });
      }
    }
  }

  const byName = new Map();
  for (const candidate of candidates) {
    if (!byName.has(candidate.claimedName)) byName.set(candidate.claimedName, []);
    byName.get(candidate.claimedName).push(candidate);
  }
  const nameCollisions = [];
  for (const [claimedName, list] of byName) {
    if (list.length < 2) continue;
    const fingerprintKeys = new Set(list.flatMap(candidate =>
      candidate.variants.map(variant => `${variant.fingerprint.captureSha256}|${variant.fingerprint.elfSha256}`)));
    const collision = {
      claimedName,
      distinctContent: fingerprintKeys.size > 1,
      candidateIds: list.map(candidate => candidate.candidateId),
      candidates: list.map(candidate => ({
        candidateId: candidate.candidateId,
        group: candidate.group,
        status: candidate.status,
        variants: candidate.variants.map(variant => ({
          variantId: variant.variantId,
          build: variant.fingerprint?.build ?? null,
          captureSha256: variant.fingerprint?.captureSha256 ?? null,
          elfSha256: variant.fingerprint?.elfSha256 ?? null,
          sources: variant.sources.map(source => ({
            deliveryId: source.deliveryId,
            submissionId: source.submissionId,
            role: source.role,
            sourcePath: source.sourcePath,
            provenance: source.provenance
          }))
        }))
      }))
    };
    nameCollisions.push(collision);
    addFinding(findings, {
      code: 'same-name-distinct-content', severity: 'notice',
      message: `同名构建“${claimedName}”对应 ${list.length} 个已登记候选${collision.distinctContent ? '，且提交内容不同' : '，内容指纹相同'}；各份材料的实际来源、构建 ID 与摘要见 nameCollisions`,
      details: { claimedName, candidateIds: collision.candidateIds, distinctContent: collision.distinctContent }
    });
  }

  const panel = candidates.map(candidate => ({
    candidateId: candidate.candidateId,
    claimedName: candidate.claimedName,
    group: candidate.group,
    note: candidate.note,
    status: candidate.status,
    endState: candidate.endState,
    variantCount: candidate.variants.length,
    firstDivergence: candidate.firstDivergence,
    envelopeCandidate: candidate.envelopeCandidate,
    deliveryIds: dossier.deliveries
      .filter(delivery => delivery.candidateId === candidate.candidateId)
      .map(delivery => delivery.deliveryId)
  }));

  const countsByEndState = { different: 0, equivalent: 0, inconclusive: 0, missing: 0, inadmissible: 0 };
  for (const candidate of candidates) countsByEndState[candidate.endState] += 1;
  const comparedCandidates = candidates.filter(candidate => candidate.status === 'compared');
  const comparedVariants = candidates.flatMap(candidate =>
    candidate.variants.filter(variant => variant.status === 'compared'));
  const missing = candidates.filter(candidate => candidate.status === 'missing')
    .map(candidate => ({ candidateId: candidate.candidateId, claimedName: candidate.claimedName, group: candidate.group }));
  const inadmissible = candidates.filter(candidate => candidate.status === 'inadmissible')
    .map(candidate => ({
      candidateId: candidate.candidateId, claimedName: candidate.claimedName, group: candidate.group,
      reasons: [
        ...candidate.deliveryErrors.map(failure => `${failure.stage}/${failure.code}: ${failure.message}`),
        ...candidate.variants.filter(variant => variant.status === 'inadmissible')
          .map(variant => `${variant.variantId}: ${variant.error.message}`)
      ]
    }));
  const reviewStatus = missing.length ? 'incomplete'
    : inadmissible.length ? 'partial' : 'complete';

  return {
    format: roundReportFormat,
    version: 1,
    kind: 'multi-candidate-review',
    round: dossier.round,
    campaign: dossier.campaign,
    title: dossier.title ?? null,
    issuedAt: dossier.issuedAt ?? null,
    plan: dossier.plan,
    baseline: dossier.baseline,
    roster: dossier.roster,
    candidates,
    panel,
    nameCollisions,
    findings,
    audit: {
      reviewStatus,
      rosterCount: dossier.roster.length,
      deliveryCount: dossier.deliveries.length,
      deliveredCandidateCount: new Set(dossier.deliveries.map(delivery => delivery.candidateId)).size,
      comparedCandidateCount: comparedCandidates.length,
      comparedVariantCount: comparedVariants.length,
      countsByEndState,
      missing,
      inadmissible,
      nameCollisions: nameCollisions.map(collision => ({
        claimedName: collision.claimedName,
        candidateIds: collision.candidateIds,
        distinctContent: collision.distinctContent
      })),
      duplicateResubmissions,
      independentPlans,
      unexplainedCollections
    }
  };
}

export function assembleRound(intake, baseDir) {
  const built = buildDossier(intake, baseDir);
  const candidates = evaluateCandidates(
    built.dossier, built.plan.snapshot(), built.baselineBytes, built.fieldBytes);
  const report = composeRoundReport(built.dossier, candidates);
  const archive = produceRoundArchive({
    dossier: built.dossier,
    planBytes: built.planBytes,
    baselineCapture: built.baselineBytes.capture,
    baselineElf: built.baselineBytes.elf,
    materialBytes: built.materialByteList,
    extraFiles: built.extraFiles,
    report
  });
  const receipt = buildRoundReceipt({ digest: archive.digest, report });
  return {
    digest: archive.digest,
    bytes: archive.bytes,
    report,
    dossier: built.dossier,
    receipt,
    plan: built.plan,
    planBytes: built.planBytes,
    baselineBytes: built.baselineBytes,
    materialByteList: built.materialByteList
  };
}

export function buildRoundFromManifest(manifestPath) {
  const resolved = resolve(manifestPath);
  const intakeBytes = loadFile(resolved, intakeLimit);
  const intake = parseIntake(jsonBytes(intakeBytes, '轮次受理清单'));
  return assembleRound(intake, dirname(resolved));
}

/* 异机复核：从 LRR1 全部来件重新计算报告，并与封存判定逐字节比对 */
export function replayRoundArchive(bytes, expectedDigest) {
  checkRoundDigest(bytes, expectedDigest);
  const decoded = decodeRoundArchive(bytes);
  const { fields } = decoded;
  const dossier = jsonBytes(fields.get('round-manifest'), '轮次档案清单');
  check(dossier?.format === 'lockscope-round-dossier' && dossier.version === 1,
    'invalid-round-proof', '轮次档案清单格式未知');

  const planField = fields.get('round-plan');
  const plan = new TrialPlan(jsonBytes(planField, '轮次计划'));
  check(Buffer.from(stable(plan.snapshot())).equals(planField),
    'round-plan-mismatch', '档案中的计划不是登记计划的规范化快照');

  const baselineBytes = { capture: fields.get('baseline-capture'), elf: fields.get('baseline-elf') };
  check(Buffer.isBuffer(baselineBytes.capture) && Buffer.isBuffer(baselineBytes.elf),
    'invalid-round-proof', '档案缺少共同基准原始材料');
  check(sha256(baselineBytes.capture) === dossier.baseline.captureSha256 &&
    sha256(baselineBytes.elf) === dossier.baseline.elfSha256,
    'round-registry-mismatch', '共同基准字节与轮次清单钉扎摘要不符');

  const fieldBytes = new Map([
    ['baseline-capture', baselineBytes.capture],
    ['baseline-elf', baselineBytes.elf]
  ]);
  for (const material of dossier.materials) {
    const capture = fields.get(material.captureField);
    const elf = fields.get(material.elfField);
    check(Buffer.isBuffer(capture) && Buffer.isBuffer(elf), 'invalid-round-proof',
      `档案缺少材料字段 ${material.captureField}`);
    check(sha256(capture) === material.captureSha256 && sha256(elf) === material.elfSha256,
      'round-registry-mismatch',
      `候选 ${material.candidateId}/${material.variantId} 的字节与清单指纹不符`);
    fieldBytes.set(material.captureField, capture);
    fieldBytes.set(material.elfField, elf);
  }
  for (const extras of Object.values(dossier.deliveryExtras ?? {})) {
    for (const descriptor of [...(extras.independentPlans ?? []), ...(extras.attachments ?? [])]) {
      if (!descriptor.field || !descriptor.sha256) continue;
      const field = fields.get(descriptor.field);
      check(Buffer.isBuffer(field) && sha256(field) === descriptor.sha256,
        'round-registry-mismatch', `随包文件 ${descriptor.field} 与清单摘要不符`);
    }
  }

  const candidates = evaluateCandidates(dossier, plan.snapshot(), baselineBytes, fieldBytes);
  const report = composeRoundReport(dossier, candidates);
  const storedReport = fields.get('round-report');
  check(Buffer.from(stable(report)).equals(storedReport),
    'round-report-mismatch', '档案保存的轮次判定与从全部来件独立重放的结果不一致');
  return { digest: decoded.digest, dossier, report };
}

export function inspectRoundArchive(bytes, expectedDigest) {
  checkRoundDigest(bytes, expectedDigest);
  const decoded = decodeRoundArchive(bytes);
  const dossier = jsonBytes(decoded.fields.get('round-manifest'), '轮次档案清单');
  check(dossier?.format === 'lockscope-round-dossier' && dossier.version === 1,
    'invalid-round-proof', '轮次档案清单格式未知');
  return { digest: decoded.digest, dossier };
}
