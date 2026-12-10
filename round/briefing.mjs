const stageLabels = new Map([
  ['drive', '驱动阶段'],
  ['settle', '稳定阶段'],
  ['level-at-settle', '稳定前水位'],
  ['finish', '完结阶段'],
  ['completion', '完成状态']
]);

const endStateLabels = new Map([
  ['different', '已证实分歧'],
  ['equivalent', '对照等价'],
  ['inconclusive', '证据不足'],
  ['missing', '漏交材料'],
  ['inadmissible', '材料不合格']
]);

const severityLabels = new Map([
  ['audit', '复核缺陷'],
  ['evidence', '证据问题'],
  ['notice', '需知会'],
  ['info', '登记动作']
]);

function cell(value) {
  if (value === null || value === undefined) return '—';
  return String(value).replaceAll('|', '/').replaceAll('\n', ' ');
}

function shortSha(value) {
  return value ? String(value).slice(0, 12) : '—';
}

function divergenceText(d) {
  if (!d) return '无已证实分歧';
  const parts = [`线 ${d.lane}/周期 ${d.cycle}`, stageLabels.get(d.stage) ?? d.stage];
  if (d.baselineDelayNs !== null && d.candidateDelayNs !== null) {
    parts.push(`延迟 ${(Number(d.baselineDelayNs) / 1e6).toFixed(3)}→${(Number(d.candidateDelayNs) / 1e6).toFixed(3)}ms`);
  }
  if (d.baselineMm !== null && d.candidateMm !== null) {
    parts.push(`水位 ${d.baselineMm}→${d.candidateMm}mm`);
  }
  if (d.baselineSeq !== null || d.candidateSeq !== null) {
    parts.push(`原序号 #${d.baselineSeq ?? '?'} / #${d.candidateSeq ?? '?'}`);
  }
  return parts.join('；');
}

function sourceText(variant) {
  return variant.sources.map(source => {
    const role = source.role === 'primary' ? '首件'
      : source.role === 'resubmission' ? '重送折叠' : '同内容副本折叠';
    return `${cell(source.sourcePath.capture)} + ${cell(source.sourcePath.elf)}（${role}，${cell(source.submissionId)}，构建 ${shortSha(variant.fingerprint.build)}）`;
  }).join('<br>');
}

export function renderBriefing(report, receipt = null, dossier = null) {
  const lines = [];
  lines.push(`# 同一轮台架评审多候选对照简报`);
  lines.push('');
  lines.push(`- 轮次：\`${report.round}\`${report.title ? `（${report.title}）` : ''}`);
  lines.push(`- 试验代号：\`${report.campaign}\`${report.issuedAt ? `；清单时间：${report.issuedAt}` : ''}`);
  lines.push(`- 评审选定候选：${report.audit.rosterCount} 个；实际送达登记 ${report.audit.deliveryCount} 件；可对照变体 ${report.audit.comparedVariantCount} 个`);
  lines.push(`- 轮次办理状态：**${report.audit.reviewStatus === 'complete' ? '材料齐备' : report.audit.reviewStatus === 'incomplete' ? '存在已列入但漏交的候选' : '存在材料不合格候选'}**`);
  if (receipt) {
    lines.push(`- 档案收据摘要：\`${receipt.archiveSha256}\``);
  }
  lines.push('');

  lines.push('## 1. 对照所依据的唯一基准运行与验收计划');
  lines.push('');
  const b = report.baseline;
  lines.push(`| 项目 | 内容 |`);
  lines.push(`| --- | --- |`);
  lines.push(`| 基准标识 | ${cell(b.id)}：${cell(b.label)}（${cell(b.group ?? '未分组')}） |`);
  lines.push(`| 实际运行映像 ELF | \`${cell(b.sourcePath.elf)}\`，SHA-256 \`${b.elfSha256}\`，Build ID \`${b.build}\` |`);
  lines.push(`| 实际输入采集 | \`${cell(b.sourcePath.capture)}\`，SHA-256 \`${b.captureSha256}\`，${b.records} 条记录 / ${b.rate} Hz |`);
  lines.push(`| 来源说明 | ${cell(b.provenance?.source ?? '清单未提供')}${b.provenance?.runId ? `；运行号 ${cell(b.provenance.runId)}` : ''} |`);
  lines.push(`| 共用验收计划 | \`${cell(report.plan.sourcePath)}\`，摘要 \`${report.plan.digest}\`，tickHz=${report.plan.tickHz} |`);
  lines.push('');
  lines.push('所有候选均与**这一次基准运行**、**这一套计划**配对；候选随包夹带的独立计划不参与对照。');
  lines.push('');

  lines.push('## 2. 各候选按结束状态并排对照');
  lines.push('');
  lines.push('| 候选 | 提交组 | 结束状态 | 对共同基准判定 | 首次可证实分歧 | 候选绝对验收 | 各份材料实际来源 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  const failedDeliveryById = new Map((dossier?.deliveryFailures ?? []).map(item => [item.deliveryId, item]));
  for (const candidate of report.candidates) {
    const headline = candidate.firstDivergence;
    const verdictText = candidate.status === 'compared'
      ? (candidate.variants.length > 1
        ? candidate.variants.map(v => `${v.variantId}:${v.summary.verdict}`).join('<br>')
        : candidate.variants[0].summary.verdict)
      : endStateLabels.get(candidate.endState) ?? candidate.endState;
    const envelope = candidate.envelopeCandidate
      ? ({ 'within-envelope': '在范围内', 'outside-envelope': '超范围', 'insufficient-evidence': '证据不足' })[candidate.envelopeCandidate]
      : '—';
    let sources;
    if (candidate.variants.length) {
      sources = candidate.variants.map(sourceText).join('<br>');
    } else {
      const deliveries = (dossier?.deliveries ?? [])
        .filter(delivery => delivery.candidateId === candidate.candidateId);
      sources = deliveries.length
        ? deliveries.map(delivery => {
          const failure = candidate.deliveryErrors.find(error => error.deliveryId === delivery.deliveryId);
          return `${cell(delivery.paths.capture)} + ${cell(delivery.paths.elf)}（送达 ${cell(delivery.deliveryId)}，材料不合格：${cell(failure ? `${failure.code} ${failure.message}` : '无法对照')}）`;
        }).join('<br>')
        : '无送达文件（roster 已列入但未交材料）';
    }
    lines.push(`| ${cell(candidate.candidateId)}<br>${cell(candidate.claimedName)} | ${cell(candidate.group ?? '—')} | **${endStateLabels.get(candidate.endState) ?? candidate.endState}** | ${cell(verdictText)} | ${divergenceText(headline)} | ${cell(envelope)} | ${sources} |`);
  }
  lines.push('');

  const headlineDrivers = report.candidates.filter(c => c.firstDivergence?.stage === 'drive');
  const headlineSensors = report.candidates.filter(c => c.firstDivergence?.stage === 'level-at-settle');
  if (headlineDrivers.length || headlineSensors.length) {
    lines.push('### 会上两类最早现象的定位');
    lines.push('');
    for (const candidate of headlineDrivers) {
      lines.push(`- 驱动延迟最早：${candidate.candidateId}（${candidate.claimedName}，${candidate.group ?? ''}）——${divergenceText(candidate.firstDivergence)}。`);
    }
    for (const candidate of headlineSensors) {
      lines.push(`- 传感器读数变化最早：${candidate.candidateId}（${candidate.claimedName}，${candidate.group ?? ''}）——${divergenceText(candidate.firstDivergence)}。`);
    }
    lines.push('');
  }

  lines.push('## 3. 同名构建与来源核对');
  lines.push('');
  if (report.nameCollisions.length === 0) {
    lines.push('本轮没有同名候选标签。');
  } else {
    for (const collision of report.nameCollisions) {
      lines.push(`### 同名“${collision.claimedName}”（${collision.distinctContent ? '提交内容不同，已分别建档' : '内容指纹相同'}）`);
      lines.push('');
      for (const item of collision.candidates) {
        lines.push(`- ${item.candidateId}（${item.group ?? '未分组'}，状态 ${item.status}）：`);
        for (const variant of item.variants) {
          lines.push(`  - 变体 ${variant.variantId}：Build ID \`${variant.build ?? '—'}\`；采集 \`${shortSha(variant.captureSha256)}\`；ELF \`${shortSha(variant.elfSha256)}\``);
          for (const source of variant.sources) {
            lines.push(`    - 实际来源：\`${source.sourcePath.capture}\` + \`${source.sourcePath.elf}\`；送达 ${source.deliveryId} / 登记提交 ${source.submissionId}（${source.role}）${source.provenance?.source ? `；${source.provenance.source}` : ''}`);
          }
        }
      }
      lines.push('');
    }
  }

  lines.push('## 4. 登记去重与漏交台账');
  lines.push('');
  const collapsedIds = new Set(report.audit.duplicateResubmissions.flatMap(item => item.collapsedDeliveryIds));
  if (dossier?.deliveries?.length) {
    lines.push('| 送达记录 | 登记提交 | 候选 | 材料路径 | 办理处置 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const row of dossier.deliveries) {
      let disposition;
      if (failedDeliveryById.has(row.deliveryId)) {
        const failure = failedDeliveryById.get(row.deliveryId);
        disposition = `材料不合格（${failure.stage}/${failure.code}），不参加本轮对照`;
      } else if (collapsedIds.has(row.deliveryId)) {
        disposition = '与首件内容一致，折叠为同一候选的重送，不另立候选';
      } else {
        disposition = `计入候选 ${row.candidateId}`;
      }
      lines.push(`| ${cell(row.deliveryId)} | ${cell(row.submissionId)} | ${cell(row.candidateId)}<br>${cell(row.claimedName)} | ${cell(row.paths.capture)}<br>${cell(row.paths.elf)} | ${disposition} |`);
    }
    lines.push('');
  }
  const missing = report.audit.missing;
  if (missing.length) {
    lines.push('已列入 roster 但零送达的候选：');
    lines.push('');
    for (const item of missing) {
      lines.push(`- **${item.candidateId}（${item.claimedName}，${item.group ?? '未分组'}）**：漏交材料；保留为复核缺陷，不得当作“没有异常”。`);
    }
    lines.push('');
  }

  lines.push('## 5. 审计发现（复核必须逐项确认）');
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('无发现。');
  } else {
    for (const finding of report.findings) {
      lines.push(`- [${severityLabels.get(finding.severity) ?? finding.severity}] \`${finding.code}\`${finding.candidateId ? `（${finding.candidateId}${finding.variantId ? `/${finding.variantId}` : ''}）` : ''}：${finding.message}`);
    }
  }
  lines.push('');

  lines.push('## 6. 异机审核人复核方法');
  lines.push('');
  lines.push('档案 `.lrround` 为 LRR1 密封容器，内含轮次清单、规范化计划、共同基准原始采集与 ELF、每个候选变体的原始采集与 ELF、随包计划/附件及封存报告。在装有 Node.js 24 且无第三方依赖的机器上：');
  lines.push('');
  lines.push('```bash');
  lines.push('# 仅用档案与可信渠道保存的 64 位摘要重算全部报告');
  lines.push('node bin/lockscope.mjs round-verify review/' + report.round + '/round.lrround <档案外部SHA-256>');
  lines.push('# 或用独立收据核对候选集合、唯一基准与全部材料指纹');
  lines.push('node bin/lockscope.mjs round-verify review/' + report.round + '/round.lrround round-receipt.json');
  lines.push('node bin/lockscope.mjs round-inspect review/' + report.round + '/round.lrround <档案外部SHA-256>');
  lines.push('```');
  lines.push('');
  lines.push('复核输出中的 `audit.findings` 会显式列出少交候选（`roster-candidate-missing`）、基准替换（`receipt-baseline-mismatch`）、他轮报告（`round-report-mismatch` / `receipt-round-mismatch`）等情形；每个候选的成对细节仍可用既有 `explain`、`window`、`summary` 命令按原始记录序号追查。');
  lines.push('');
  return lines.join('\n');
}
