# 采集和计划格式

LSC1 的所有多字节字段为小端。头长 40 字节，顺序为标记 LSC1、u16 版本 1、u16 头长、20 字节 GNU 构建 ID、u32 名义频率 Hz、u32 记录数、u32 保留零位。最多 75000 条记录，每条固定 40 字节。

| 偏移 | 字段 |
| --- | --- |
| 0 | u32 原始采集序号，自 1 连续增长 |
| 4 | u8 采集来源，1 传感器，2 台架程序 |
| 5 | u8 类型，1 sync、2 request、3 level、4 drive、5 settle、6 finish、7 loss |
| 6 | u16 试验线，1 至 32 |
| 8 | u64 来源本地时钟，按来源严格递增 |
| 16 | u64 执行函数的 PIE 相对地址 |
| 24 | u32 周期号 |
| 28 | i32 载荷，水位单位 mm，结束 0 完成或 1 取消 |
| 32 | u64 实验时钟读数，单位 ns，仅用于 sync |

校时记录其余业务字段为零。loss 为采集方声明的损失时点，载荷是正的丢失条数，线别和周期为零。不能校正的 loss 会保守影响所有候选周期。执行反馈需有 PIE 相对地址，其他记录该地址为零。文本采集为八列，用一个空格分开，依次为来源编号、类型名、线别、周期、本地时钟、相对地址、载荷和实验时钟。各数值以十进制写入，保留原记录顺序。

计划 JSON 版本为 1。用 campaign 标识试验，tickHz 给出频率，maxDriftPpm 和 maxAnchorSpanNs 约束校时，maxPhaseDeltaNs 和 maxLevelDeltaMm 给出两次运行的比较容差。纳秒预算用非负十进制字符串。cycles 中每项包括 lane、cycle、setpointMm 和方向 rise 或 fall。feedback 对应 drive、settle、finish，列出合法的执行符号名。envelope 规定各次绝对验收范围，driveNs、settleNs、finishNs 自请求起计，sampleGapNs 是整个周期允许的最大水位采样间隔，settleErrorMm 是稳定时采样相对目标的绝对误差上限。

比较按计划登记的线别和周期配对。在同一报告中，比较先查执行阶段，再基于稳定阶段之前的最近一个水位样本核对读数。证据不足与样本不达标分别表示。某一线处于不可判断的状态时，其他完整周期的结论仍会保留。

# 同轮评审清单与 LRR1 轮次档案（版本 1）

同一评审轮次用一份受理清单（UTF-8 JSON，`version` 固定 1）登记评审时选定的候选集合与全部送达材料。顶层字段为 `round`（轮次标识，`^[a-zA-Z0-9_-]{1,48}$`）、`campaign`（必须等于 `plan` 中计划的 campaign）、`plan`（清单目录内相对路径的计划 JSON）、`baseline`（唯一共同基准：`id`、`label`、可选 `group`、`capture`、`elf`、可选 `provenance`）、`roster`（1 至 64 项，每项 `candidateId` 唯一、`claimedName`、可选 `group`/`note`）与 `submissions`（0 至 128 件送达记录）。每条送达含唯一 `deliveryId`、`submissionId`（同一登记提交的原件与重送共用）、必须指向 roster 的 `candidateId`、`capture`、`elf`，以及可选 `claimedName`/`group`（缺省继承 roster）、`provenance`（至少含 `source` 文本）、`independentPlans`（随包误交的计划相对路径数组）和 `attachments`（`{path, explanation?}`）。所有路径必须是清单所在目录内的相对路径，禁止绝对路径、盘符与 `..` 越界。

办理时以“采集字节 SHA-256 + ELF 字节 SHA-256”为材料内容身份。同一 `candidateId` 下内容指纹相同的送达归并为一个变体：首件为 primary，其余为重送/同内容副本并记入 `duplicateResubmissions`，不产生第二个候选；不同指纹各为一个变体并分别对照。`claimedName` 相同但 `candidateId` 不同的候选始终分别保留，`nameCollisions` 给出每个变体的 GNU Build ID、双摘要与逐件来源路径。roster 中零送达的候选状态为 `missing`；已送达但文件不可读、超限或采集 Build ID 与 ELF 不符的候选状态为 `inadmissible`；其余候选均以同一计划快照与同一基准字节调用成对比较，候选状态为 `compared`，其结束状态取 `different`/`equivalent`/`inconclusive`。轮次报告 `audit.reviewStatus` 在存在 missing 时为 `incomplete`，否则存在 inadmissible 时为 `partial`，齐备时为 `complete`；这些参与状态与逐周期结论互不替代。

LRR1 档案是自包含密封容器：开头 8 字节为标记 `LRR1`、u16 版本 1、u16 字段数；其后为连续目录，每项是 u16 名字长度、ASCII 字段名、u32 载荷长度；目录之后按目录顺序拼接字段载荷；末尾 32 字节是对此前全部字节的 SHA-256 原始摘要。固定字段包括 `round-manifest`（规范化轮次清单/登记台账的稳定 JSON）、`round-plan`（`TrialPlan.snapshot()` 的稳定 JSON）、`baseline-capture`、`baseline-elf`、`round-report`（轮次报告稳定 JSON），每个材料变体一对 `material-capture-<n>`/`material-elf-<n>`，每个随包计划或附件一个 `extra-plan-<n>`/`attachment-<n>` 字段。`round-verify` 校验外部摘要（64 位小写十六进制或独立收据 JSON）与容器尾摘要，按清单指纹核对各字段字节，从全部来件重算轮次报告并要求与 `round-report` 逐字节一致。

轮次收据 `lockscope-round-receipt` v1 由签发方随档案独立保存，含 `archiveSha256`、`reportSha256`、轮次与 campaign、计划摘要、基准双摘要与 Build ID、roster 名单及全部材料指纹。收据核对的审计码包括：`round-digest-mismatch`（外部摘要不符）、`invalid-round-proof`/`round-report-mismatch`/`round-registry-mismatch`（容器或重放被破坏）、`receipt-digest-mismatch`、`receipt-round-mismatch`/`receipt-campaign-mismatch`（混入另一轮）、`receipt-plan-mismatch`（共同计划被换）、`receipt-baseline-mismatch`（共同基准被替换）、`receipt-roster-missing`/`receipt-roster-extra` 与 `receipt-material-missing`/`receipt-material-extra`（选定候选集合或缺交/多交）。现场业务发现码包括 `roster-candidate-missing`、`candidate-material-unreadable`、`candidate-inadmissible`、`registered-resend-collapsed`、`identical-submission-collapsed`、`same-name-distinct-content`、`independent-plan-declined`、`independent-plan-unreadable` 与 `unexplained-collection`。
