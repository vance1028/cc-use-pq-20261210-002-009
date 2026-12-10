import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileBuild, plan as basePlan, sample } from './bench-fixture.mjs';
import { encodeCapture } from '../capture/frames.mjs';

export const ROUND_ID = 'pq-20261210-002-009';
export const ROUND_OUTPUT_DIR = join('review', ROUND_ID);

export const roundPlan = {
  ...basePlan,
  cycles: basePlan.cycles.map(item => ({ ...item })),
  feedback: {
    drive: [...basePlan.feedback.drive],
    settle: [...basePlan.feedback.settle],
    finish: [...basePlan.feedback.finish]
  },
  envelope: { ...basePlan.envelope }
};

/* 在真实基准运行轨迹上注入“未解释采集”：一条地址无法归属的重复 drive，
   以及一条计划线别之外的传感器样本；其余记录保持原运行顺序与时钟单调性。 */
export function wildCollectionPacket(baseBuild) {
  const records = sample(baseBuild).records.map(row => ({ ...row }));
  const realDrive = records.find(row => row.type === 'drive' && row.lane === 1);
  const driveIndex = records.indexOf(realDrive);
  records.splice(driveIndex + 1, 0, {
    source: 'firmware', type: 'drive', lane: 1, cycle: 1,
    tick: realDrive.tick + 1n, pc: 1n, argument: 0, reference: 0n
  });
  const laneTwoLevel = records.find(row => row.type === 'level' && row.lane === 2 && row.argument === 117);
  const levelIndex = records.indexOf(laneTwoLevel);
  records.splice(levelIndex + 1, 0, {
    source: 'sensor', type: 'level', lane: 7, cycle: 1,
    tick: laneTwoLevel.tick + 1n, pc: 0n, argument: 200, reference: 0n
  });
  return encodeCapture(baseBuild.image.buildId, roundPlan.tickHz, records);
}

function writeMaterial(root, slot, build, packet) {
  const directory = join(root, 'materials', slot);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'capture.ltx'), packet);
  writeFileSync(join(directory, 'image.elf'), build.bytes);
  return {
    capture: join('materials', slot, 'capture.ltx'),
    elf: join('materials', slot, 'image.elf')
  };
}

/*
 * 生成 pq-20261210-002-009 同一轮评审的完整受理包：
 *  - 1 个共同基准（base 构建 + 正常轨迹）
 *  - C-DRIVE：驱动延迟候选（SHIFT=5），同一登记提交重送两次（折叠）
 *  - C-SENSOR：传感器读数偏置候选（LEVEL_BIAS=-10），首次分歧在稳定前水位
 *  - C-NAME-A / C-NAME-B：同名 gate-v3 但不同构建内容与不同首次分歧
 *  - C-STRAY：材料与基准同内容，却误交一份独立计划（不被采用）
 *  - C-WILD：含未知地址/计划外线的未解释采集，二线完整结论保留
 *  - C-MISSING：已列入 roster 但完全没有送达材料
 */
export function writeRoundScenario(root) {
  mkdirSync(root, { recursive: true });
  const buildsDir = join(root, 'builds');
  mkdirSync(buildsDir, { recursive: true });

  const base = compileBuild(buildsDir, { tag: 'base', shift: 0, levelBias: 0 });
  const driveLate = compileBuild(buildsDir, { tag: 'drive-late', shift: 5, levelBias: 0 });
  const sensorBias = compileBuild(buildsDir, { tag: 'sensor-bias', shift: 0, levelBias: -10 });
  const gateA = compileBuild(buildsDir, { tag: 'gate-v3-a', shift: 4, levelBias: 0 });
  const gateB = compileBuild(buildsDir, { tag: 'gate-v3-b', shift: 0, levelBias: 8 });

  const basePacket = sample(base).packet;
  const drivePacket = sample(driveLate).packet;
  const sensorPacket = sample(sensorBias).packet;
  const gateAPacket = sample(gateA).packet;
  const gateBPacket = sample(gateB).packet;
  const wildPacket = wildCollectionPacket(base);

  const planPath = join(root, 'plan.json');
  writeFileSync(planPath, `${JSON.stringify(roundPlan, null, 2)}\n`);

  const baselinePaths = writeMaterial(root, 'baseline', base, basePacket);

  const driveInbox = writeMaterial(root, join('C-DRIVE', 'inbox'), driveLate, drivePacket);
  const driveResend = writeMaterial(root, join('C-DRIVE', 'resend'), driveLate, drivePacket);
  const sensorPaths = writeMaterial(root, 'C-SENSOR', sensorBias, sensorPacket);
  const nameAPaths = writeMaterial(root, 'C-NAME-A', gateA, gateAPacket);
  const nameBPaths = writeMaterial(root, 'C-NAME-B', gateB, gateBPacket);
  const strayPaths = writeMaterial(root, 'C-STRAY', base, basePacket);
  const wildPaths = writeMaterial(root, 'C-WILD', base, wildPacket);
  /* C-BROKEN：采集来自基准构建，ELF 却是另一个变体，构建身份不符，材料不足以参加对照 */
  const brokenPaths = writeMaterial(root, 'C-BROKEN', gateA, basePacket);

  const independentPlan = {
    ...roundPlan,
    campaign: 'independent-canal-07',
    maxPhaseDeltaNs: '9000000'
  };
  const independentPlanPath = join('materials', 'C-STRAY', 'independent-plan.json');
  writeFileSync(join(root, independentPlanPath), `${JSON.stringify(independentPlan, null, 2)}\n`);

  const extraExportPath = join('materials', 'C-WILD', 'extra-export.txt');
  writeFileSync(join(root, extraExportPath), [
    '# 采集三组随台架导出附带的额外文本',
    'batch=WILD-EXTRA-20261210 operator=unknown',
    'note: 该附加导出未在交接清单中说明来源与对应序号范围',
    ''
  ].join('\n'));

  const intake = {
    version: 1,
    round: ROUND_ID,
    title: '2026-12-10 船闸台架评审会·同一轮多候选对照',
    campaign: roundPlan.campaign,
    issuedAt: '2026-12-10T10:00:00+08:00',
    plan: 'plan.json',
    baseline: {
      id: 'B0-common-run',
      label: '共同基准运行 B0（基准组同一段台架运行）',
      group: '基准组',
      ...baselinePaths,
      provenance: {
        source: '台架导出 LSC1 采集与受审 ELF，评审会前冻结',
        runId: 'B0-20261210-009',
        operator: '基准组',
        note: '本轮全部候选对照所依据的唯一次基准运行与同一套验收计划'
      }
    },
    roster: [
      { candidateId: 'C-DRIVE', claimedName: 'drive-latency-probe', group: '驱动一组·甲', note: '会上报告最早出现驱动延迟' },
      { candidateId: 'C-SENSOR', claimedName: 'sensor-reading-probe', group: '传感一组·乙', note: '会上报告最先出现传感器读数变化' },
      { candidateId: 'C-NAME-A', claimedName: 'gate-v3', group: '控制二组·甲' },
      { candidateId: 'C-NAME-B', claimedName: 'gate-v3', group: '控制二组·乙', note: '与 C-NAME-A 同名但提交内容不同' },
      { candidateId: 'C-STRAY', claimedName: 'plan-package-07', group: '计划协同组', note: '误交一份独立验收计划' },
      { candidateId: 'C-WILD', claimedName: 'wild-collection-09', group: '采集三组', note: '含未解释采集' },
      { candidateId: 'C-BROKEN', claimedName: 'broken-material-12', group: '材料核验组', note: '送达采集与 ELF 构建身份不符' },
      { candidateId: 'C-MISSING', claimedName: 'not-delivered-11', group: '漏交组', note: '已列入本轮选定集合但未送达材料' }
    ],
    submissions: [
      {
        deliveryId: 'DLV-DRIVE-01',
        submissionId: 'SUB-DRV-01',
        candidateId: 'C-DRIVE',
        ...driveInbox,
        provenance: { source: '评审会收件箱原始提交目录', runId: 'DRV-RUN-01', operator: '驱动一组·甲' }
      },
      {
        deliveryId: 'DLV-DRIVE-02-RESEND',
        submissionId: 'SUB-DRV-01',
        candidateId: 'C-DRIVE',
        ...driveResend,
        provenance: { source: '会后重送的同一次提交（resend 副本）', runId: 'DRV-RUN-01', operator: '驱动一组·甲' }
      },
      {
        deliveryId: 'DLV-SENSOR-01',
        submissionId: 'SUB-SNS-01',
        candidateId: 'C-SENSOR',
        ...sensorPaths,
        provenance: { source: '传感一组台架导出', runId: 'SNS-RUN-01', operator: '传感一组·乙' }
      },
      {
        deliveryId: 'DLV-NAME-A-01',
        submissionId: 'SUB-GATE-A',
        candidateId: 'C-NAME-A',
        ...nameAPaths,
        provenance: { source: '控制二组·甲 提交目录', runId: 'GATEV3-A', operator: '控制二组·甲' }
      },
      {
        deliveryId: 'DLV-NAME-B-01',
        submissionId: 'SUB-GATE-B',
        candidateId: 'C-NAME-B',
        ...nameBPaths,
        provenance: { source: '控制二组·乙 提交目录', runId: 'GATEV3-B', operator: '控制二组·乙' }
      },
      {
        deliveryId: 'DLV-STRAY-01',
        submissionId: 'SUB-STRAY-07',
        candidateId: 'C-STRAY',
        ...strayPaths,
        independentPlans: [independentPlanPath],
        provenance: { source: '计划协同组提交（随包夹带独立计划）', runId: 'PLAN-07', operator: '计划协同组' }
      },
      {
        deliveryId: 'DLV-WILD-01',
        submissionId: 'SUB-WILD-09',
        candidateId: 'C-WILD',
        ...wildPaths,
        attachments: [{ path: extraExportPath }],
        provenance: { source: '采集三组台架导出（附加文本来源未说明）', runId: 'WILD-09', operator: '采集三组' }
      },
      {
        deliveryId: 'DLV-BROKEN-01',
        submissionId: 'SUB-BROKEN-12',
        candidateId: 'C-BROKEN',
        ...brokenPaths,
        provenance: { source: '材料核验组交来的候选包（采集与映像不配套）', runId: 'BROKEN-12', operator: '材料核验组' }
      }
    ]
  };
  const intakePath = join(root, 'intake.round.json');
  writeFileSync(intakePath, `${JSON.stringify(intake, null, 2)}\n`);

  return {
    root,
    intakePath,
    planPath,
    intake,
    builds: { base, driveLate, sensorBias, gateA, gateB },
    packets: { base: basePacket, drive: drivePacket, sensor: sensorPacket, gateA: gateAPacket, gateB: gateBPacket, wild: wildPacket },
    paths: {
      baseline: baselinePaths,
      driveInbox, driveResend, sensor: sensorPaths,
      nameA: nameAPaths, nameB: nameBPaths, stray: strayPaths, wild: wildPaths,
      broken: brokenPaths,
      independentPlanPath, extraExportPath
    }
  };
}
