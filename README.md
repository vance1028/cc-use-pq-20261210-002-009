# Lockscope 船闸台架取证

在独立试验机上对照两次自有软件构建的运行轨迹，确认哪一线、哪个试验周期最先出现可证实差异。工具接收台架导出的采集和 ELF，用程序相对地址核对执行反馈的来源。项目基于合成试验，不向设备发送动作。周期、水位、预算和构建都为演示资料。

## 执行与验收

采用 Node.js 24.22.2、npm 11.19.1，无第三方 JavaScript 依赖。运行已存在的采集和映像只需要 Node.js。自建样机测试使用 Linux 的 Clang 14、readelf 和 objcopy。

- `npm test` 编译并运行本地样机，检查二进制解析、符号来源、两路校时、周期对照及档案并发写入。
- `npm run build` 检查 JavaScript 语法与运行时声明。
- `npm run acceptance` 在临时目录启动三个场景，从实际 ELF 运行取得采集，比较、封存并独立复验。
- `node bin/lockscope.mjs --help` 查看命令。

## 证据办理

1. 用 `image` 读取受审核的 ELF 构建身份及 `ls_` 函数区间。输入格式为带 20 字节 GNU 构建 ID 的小端 ELF64 PIE。
2. 如采集器输出文本，用 `record` 和对应 ELF 生成固定的 LSC1 文件，收据包含不明地址统计。可以直接使用合规的 LSC1 文件。
3. 用 `compare` 提交计划、两份采集及对应构建，创建一个档案。已存在的相同档案可重试，内容不同会拒绝覆盖。两路记录分别用各自的短时间校准段投影到实验时钟，只采信被有效校时点围住的证据。
4. 按试验线和周期读取是否发现差异，以及每一侧是否独立落在验收范围内。即使两次都延迟，结果仍可能相互等价并均超预算。存在缺失证据时可查看受影响周期、原始记录序号和候选的程序地址。
5. 独立保存收据摘要后，将档案交给复核人。使用 `verify` 从全部来件重新生成报告；`manifest` 读取来件的身份和摘要；`explain` 能找到指定原始序号；`window` 从每侧请求时点开始并排看同周期的局部窗口；`summary` 按线汇总缺失、冲突等证据。

档案包含原始采集及完整 ELF 文件，权限应与试验记录一致。外部 SHA-256 摘要应由可信交接渠道提供。它可以核对字节与重算报告，采集来源的真实性由试验台的日志交接流程确认。

## 同一轮评审的多候选对照（LRR1 轮次档案）

一次台架评审只承认**一套登记验收计划**和**一次共同基准运行**（基准采集 + 基准 ELF）。轮次受理清单 `intake.round.json` 登记评审时选定的候选集合 `roster`（候选标识、同名标签、提交组）与全部送达记录 `submissions`（送达标识、登记提交标识、候选外链、采集/ELF 相对路径、来源说明、误交计划与附加采集）。`round` 命令据此：

1. 严格校验清单与路径（相对包内路径、候选外链、重复标识），计划 `campaign` 必须与清单一致；
2. 读取并核对共同基准的 LSC1 采集与 ELF 构建 ID，钉扎其 SHA-256；
3. 按“采集 SHA-256 + ELF SHA-256”对同一候选的送达材料归并：**已登记提交的重送（或完全相同的材料副本）折叠为一个候选变体**，不变成第二个候选；
4. 同名标签对应不同候选且内容不同时，保留为各自独立的候选，报告 `nameCollisions` 逐份给出 Build ID、双摘要与实际来源路径；
5. 每个可对照变体都用**同一个计划、同一份基准字节**走既有 `compare` 判定，保留各自的首次分歧（如某组最早在 `drive` 出现延迟、另一组最早在 `level-at-settle` 出现读数变化）与独立验收结论；
6. 漏交（roster 有、零送达）记 `roster-candidate-missing`；材料读不出或构建不符记 `candidate-material-unreadable`/`candidate-inadmissible`；误交的独立计划只登记摘要且**绝不采用**；含计划外线、未知地址、校时问题或无说明附件的采集记 `unexplained-collection`，受影响周期判证据不足，其他完整周期结论仍保留；
7. 生成自包含的 LRR1 密封档案（内含清单、规范化计划、基准与全部变体的原始采集/ELF、随包计划与附件、封存轮次报告）和 `round-receipt.json` 收据。

命令：

```bash
node bin/lockscope.mjs round <轮次清单.json> <输出.lrround>
node bin/lockscope.mjs round-verify <轮次档案.lrround> <档案外部SHA-256|round-receipt.json>
node bin/lockscope.mjs round-inspect <轮次档案.lrround> [档案外部SHA-256]
# 既有 verify/manifest 遇到 LRR1 魔数会自动路由到轮次重放/身份读取
```

`round-verify` 从档案内全部来件重新计算轮次报告并与封存报告逐字节比对；给收据时还会核对评审选定候选集合、唯一基准、计划与全部材料指纹，显式识别少交候选、替换共同基准（`receipt-baseline-mismatch`）、附上另一轮报告（`round-report-mismatch`、`receipt-round-mismatch`）等情形。

`npm run round` 会用真实编译的多个台架构建生成任务 `pq-20261210-002-009` 的完整示范档案包 `review/pq-20261210-002-009/`（含 `round.lrround`、`round-report.json`、`round-receipt.json`、`评审对照.md`、`SHA256SUMS`、六份成对 LPR1 档案与复核记录），并在临时目录自证基准替换与跨轮报告两类攻击均被识别。规则测试见 `tests/round.test.mjs`（`npm test` 全量运行）。轮次清单与 LRR1 布局见 [采集和计划格式](protocol.md) 的“同轮评审清单与 LRR1”一节。

[采集和计划格式](protocol.md)
