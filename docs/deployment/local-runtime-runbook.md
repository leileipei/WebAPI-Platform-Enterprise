# 本机运行工具与固定安装维护

按[当前状态页](current-project-status.md)列出的源码解释本仓库工具。早期 `webapi-enterprise-local` 安装结果仍保留在[历史资料](current-local-status.md)；本页不据此声明今天的安装版本、账号、入口或健康。

## 先区分工具和运行目录

已有安装应使用其运行目录中固定的维护入口，同时核对 `release.json`、维护工具身份、owner/project 和实际资源。历史安装曾使用 `manage.sh`、`manage-pipeline.sh`、`manage-idp.sh` 等不同入口；不能仅凭文件名选工具，也不能从新工作树无参数 `init` 或覆盖旧脚本。

本仓库[local-runtime.sh](../../scripts/local-runtime.sh)调用[CLI](../../scripts/runtime/cli.mjs)，要求 Node 22+。包装脚本会先切换到其所在仓库根目录；默认 `.runtime/local` 和相对 `--directory` 均按这个仓库根目录解析，不是调用者原先所在目录。已有安装应使用明确的绝对 `--directory`，工具不会自动找到另一工作树中的既有安装。

已确认工具与安装匹配后，状态读取的形式为：

```bash
./scripts/local-runtime.sh status --directory "<已确认的绝对运行目录>" --json
```

日常状态需要同时区分节点当前实例、实际版本/序列、期望目标、发布 ACK 和重启后的运行确认，不能用 HTTP 200 或心跳单独代替。

两台网关都必须确认本环境当前序号的成功发布和已发布快照。发布时的冻结实例可以使用与发布、节点、版本、序号及快照摘要匹配的成功 ACK，重启后的实例可以使用与同一部署匹配的运行确认。发布超时后补齐的 ACK 不能恢复就绪。重试后核对新序号及两台网关的实际确认。

若状态为 `Degraded`，可在 `nodes[].confirmationIssue` 查看缺少的证据。`NoSuccessfulRelease` 表示当前序号没有成功发布，`NoPublishedSnapshot` 表示缺少已发布快照或有效摘要，`NoMatchingConfirmation` 表示该实例的两种确认均不匹配。旧库缺少相应表或列时先核对 `errors` 和安装版本，保留原始记录。

## 构建、初始化与普通操作

| CLI 命令 | 源码行为 | 适用限制 |
| --- | --- | --- |
| `build --revision <固定提交>` | 从明确提交构建，输出到 `.runtime/local-build` | 不自动替换已运行版本；CLI 的 `--directory` 不改变这个构建输出位置 |
| `init --admin <名称>` | 显式初始化或按已保存身份处理；可提供受限密码文件 | 新环境与已有安装分别核对，不用它重建账号或回填丢失秘密；迁移预算和待核对状态见数据库说明 |
| `configure --environment ... --origins-file ...` | 重新验证实际环境与 origin 列表，维护配置提案和已应用绑定 | 需要显式身份；不能据配置存在推断已注册或 Ready |
| `start`、`up`、`stop`、`restart` | 按保存的项目与资源操作 | 会影响实际服务，须使用对应安装的固定维护入口；不是资料整理命令 |
| `complete-bootstrap --credentials-saved` | 确认凭据已保存后移除一次性引导文件 | 不重新生成管理员密码，不删除其他长期秘密 |

初始化不会替真实业务自动填组织、环境、API、审批人员或身份源。秘密只在受限文件中保存，不复制到共享日志、截图或交付包。新 build、保存工作配置和实际发布是不同动作。

配置失败可以留下待核对提案和部分实际应用状态，不能宣称自动回滚。恢复/迁移标记及 owner 不一致时保留现场；不要通过删除标记、改写状态或更换目录接管资源。

## 传统网关第一次升级的停机交接

新网关正常退出时会向控制面提交当前实例的停机回执，节点事件记录来源 `gateway-process`。传统网关如 `d337b4b` 没有这个上报能力。计划升级时，先部署带交接命令的控制面、RuntimeTool 和配套维护脚本，保留旧网关原容器运行。每个网关须独占自己的本地 LKG 卷，且凭据使用日志的检查点持续写入。分别使用各节点的 `lkg-a`、`lkg-b`，保持原卷和节点凭据的私有权限。

1. 在上游入口摘除目标节点，等待已接收的业务请求完成。从控制台节点详情取得已登记的节点 ID，在原 Docker 主机运行以下命令。工具从原网关正在更新的检查点读取实例 ID，并向控制面核实这个实例当前属于该节点。保存返回的 `handoffId` 和完整 `containerId`。

   ```bash
   ./scripts/local-runtime.sh prepare-gateway-stop --directory "$RUNTIME_DIR" --service gateway-a --node-id "$NODE_ID"
   ```

2. 停止返回的确切容器，保留已退出容器供核对。使用相同运行目录、节点服务和交接编号提交证明。

   ```bash
   docker stop "$CONTAINER_ID"
   ./scripts/local-runtime.sh confirm-gateway-stop --directory "$RUNTIME_DIR" --service gateway-a --handoff-id "$HANDOFF_ID"
   ```

   工具核对 Docker 引擎、Linux 启动标识、容器及其启动代次、私有卷和退出时间。确认后，命令返回 `reported: true`、原实例 ID、来源 `managed-compose` 和 `evidenceSha256`。可用 `gateway-stop-handoffs/<handoffId>/stopped.json` 文件的 SHA-256 对照控制面的 `traffic.instance.stopped` 节点事件。保留该目录内的 `prepared.json`、`stopped.json` 和 `delivered.json`，随后才移除旧容器。

3. 控制面暂时不可用时，工具先在原主机写入经过校验的 `stopped.json`。恢复后以同一命令重交。若需迁移管理宿主，应按原安装的私有资料迁移流程保留原 owner、项目、节点登记凭据和两份签名文件。若原主机已重启、容器已移除且没有经过核验的停机证明，或检查点无法证明原实例，控制面继续保留待确认状态。

标准冷恢复会创建新的安装 owner 和 Compose 项目。需要让传统网关的停机记录随冷备恢复时，先在原安装完成交接，核对控制面节点事件的实例 ID 与文件摘要，再制作数据库备份。宿主上的 `gateway-stop-handoffs` 签名文件属于原安装；恢复到新安装后，以备份内已持久化的节点事件为准。

旧版按原快照和它支持的凭证协议处理请求。降级前必须先在上游入口摘流，恢复接流前验证应用停用及节点隔离的实际效果。日常 CI 在隔离项目中验证交接逻辑。

## 冷备份的实际范围和服务状态

当前[备份实现](../../scripts/runtime/acceptance-backup.mjs)依据实际 context 计算范围，不是永远只有七个卷。基础业务库、两份 LKG、会话密钥和观测存储之外，通知、交付、流水线、报告、缓存秘密及迁移证据等可能带来额外卷、回执和配置。

`createBackup` 要求已初始化、身份一致、没有待应用配置，并检查所需自有卷。它会暂停对应服务进行备份，结束路径会尝试恢复声明的服务并等待状态；不能再写成“备份后保持停止、必须另行 start”，也不能仅因存在恢复步骤就断言所有服务已成功恢复。

`50d6fb9`中的修复会保留只读控制台代理运行，以稳定代理信任地址；暂停其余声明的业务写入服务。备份时启动PostgreSQL、账户兼容性预检启动PostgreSQL及结束时恢复服务，均禁止因Compose配置差异自动重建已有容器。若备份前代理信任已经失配，安全同步仍可能重建管理端；这些参数不构成整个备份路径绝不改变容器身份的保证，也不能解释此前原因Unknown的共享容器缺失。当前本地已整合该修复，仅通过离线模拟测试，未重新执行真实冷备份或恢复。

备份需使用新的私有目标目录，包含清单中的归档、逻辑 dump、运行/发布身份及必要秘密。物理 PostgreSQL 归档与逻辑 dump 是两种替代恢复方式，不应叠加导入。版本、镜像、实际卷名和摘要须与该次清单对应，源码 ZIP 不是业务备份。

[SSO 备份辅助实现](../../scripts/runtime/sso-deployment.mjs)会在存在时复制三份已知演示凭据：`local-demo-api-approver.password`、`local-demo-security-reviewer.password`、`consumer-api-key`。这不等于任意 `demo/` 内容都会自动备份；逐项以清单为准，不能沿用“demo 完全不会复制”的旧结论。

### 单独升级过控制台的安装

通用冷备份会核对本项目唯一的控制台容器，在清单中记录实际的 `consoleImageId`。若前端镜像不同于平台镜像，备份内的 `runtime.json` 还会保存 `consoleRelease`，包含平台镜像 ID、控制台镜像 ID、源码提交和静态文件摘要。控制台宿主程序要与平台版本一致。采集期间如发现控制台容器或镜像被替换，应在切换完成后用新目录重新备份。

恢复前应另行保管并在目标主机载入两份原镜像。通用备份记录镜像身份，未包含镜像层。预检会核对独立控制台镜像与构建清单，镜像缺失、绑定冲突或展开的 Compose 配置不一致时停止恢复。后续启动和重建继续使用该前端，控制面、任务进程和网关沿用平台镜像。恢复后应复核管理页静态资源和业务请求。

没有上述字段的历史备份仍按原平台单镜像处理。若历史安装曾单独切换控制台，须根据切换记录和另存的镜像核对前端，旧备份本身无法还原未记录的版本。

## 恢复目前的阻断条件

`restoreColdBackup` 是模块 API，不是 `local-runtime.sh` 子命令。当前入口要求显式 `restoreBudget` 和可信 `storageVerifier`，其四个预算字段为：

| 字段 | 范围含义 |
| --- | --- |
| `maxSnapshotBytes` | 恢复输入快照的字节上限 |
| `minHostFreeBytes` | 宿主机需保留的可用空间 |
| `maxTargetBytes` | 目标写入范围的字节上限 |
| `minTargetFreeBytes` | 目标存储需保留的可用空间 |

字段须为有效的正安全整数；没有生产默认值。除数值外，还需核验目标身份、全部写入卷与实际硬配额，按预检、初始化前、解包前保留关联证明。仅检查剩余磁盘、构造普通 JSON 或使用测试中的合成 provider，不能证明真实硬配额。

运行验收入口可显式接入部署方提供的独立本地验证服务。源测试夹具创建前先只读核验 daemon、后备挂载和强制项目配额，恢复的三个阶段继续逐次核验。缺少可信服务时仍会阻断，真实后端资格及冷恢复验收须现场取证。[硬配额接入与运行参数](restore-quota-verifier.md) · [恢复预算](../../scripts/runtime/restore-storage-budget.mjs) · [数据库与恢复约束](../database-core.md)

恢复必须保留原项目，目标为全新、带独立 owner 的受控测试项目及不存在的目录；原始字节、来源覆盖、卷范围、证据与数据库回执均需核对。未决迁移、身份不明、证明不连续时保持待核对，不把一次成功业务响应或回执缺失解释成完整恢复或已回滚。

## 验收入口的区别

| 入口 | 范围 | 当前说明 |
| --- | --- | --- |
| `check-console.sh` | 前端测试及构建 | 无持久环境验收结论 |
| `check-contracts.sh domain/integration/gateway` | 随机独立后端测试项目 | 退出时按归属清理自己的测试资源 |
| `check-local-runtime.sh unit` | 运行工具及控制台脚本测试 | 不替代真实恢复、浏览器或安装验收 |
| `check-local-runtime.sh integration` | 串行的运行工具容器测试 | 属于有实际资源的隔离验证，不用于原环境 |
| `check-local-runtime.sh e2e/browser` | 包含恢复与浏览器步骤的运行验收入口 | 需显式传入四项预算、独立验证服务 socket 和专用 Docker socket，按核验结果阻断或继续 |
| `check.sh e2e`、`e2e.sh --browser` | 另一套核心闭环 E2E | 使用固定端口及随机项目，与上述运行验收不是同一套流程；不并发占用共享端口 |

当前[运行验收实现](../../scripts/runtime/acceptance.mjs)在结束时保留夹具供调查或复核，不自动清理后宣告完整验收。需独立核对现场、身份和后续清理，不能仅用业务执行成功、浏览器等待文件或进程退出码填成 `complete: true`。旧版本已经封存的验收结果保留原身份，不改标为今天的运行结果。

## 清理与历史资料

临时项目清理必须核对本次精确项目、owner、目录及卷清单。当前 `cleanupFixture` 可为迁移证据保留目录和卷，不代表所有资源都应归零；保留状态须另行核对。失败、Unknown、待复核标记或证据卷不能当作垃圾删除，不执行全局 prune 或长期项目 `down -v`。

早期的 4190→4192 端口迁移、`3c038e7` 镜像、尚未绑定业务等说明属于当次历史安装，今天的实际入口和维护工具须现场核对。对应记录从[运维目录](README.md)查找。真实企业 TLS/HA、容量、跨架构及灾备验收保持独立。
