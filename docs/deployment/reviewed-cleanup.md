# 隔离流水线和跨环境演练的受控清理

仅用于已结束、业务执行成功且保留待审的两套测试夹具，包括源环境和冷恢复副本。原始 `proof.json`、保留目录、备份、快照和所有卷始终保留。清理范围限于已停止、已核实的测试容器和空的项目默认网络。清理结果单独记录，原始 `isolatedAcceptance` 不变，`formalAcceptance` 始终为 `false`。

## 1. 只读预览

先在受控目录中设置 `umask 077`。下文的路径均为规范绝对路径，输出包含私有路径和资源标识，只在受控位置保管。

```bash
node scripts/delivery/reviewed-cleanup.mjs plan "$proof" "$docker"
```

此命令只读本地回执和显式 Unix socket 上的项目资源。它仍返回 `Blocked`。只提供摘要的旧执行命令仍会拒绝。历史失败、恢复未完成、迁移待核对、身份或独占性不明的现场应保留原样。

## 2. 准备独立复核

1. 在原[专用 Linux 硬配额验收机](restore-quota-verifier.md)上核对固定源码、构建与运行观察、冷备来源、恢复和原环境保护记录。需要原 Docker 和独立配额服务的两个受保护 socket、原机启动身份、存储与配额身份。执行进程须能直接读取本机卷内容。共享 Docker、远程代理、桌面虚拟卷和普通生产安装均不适用。
2. 独立运维方在获准的窗口内先隔离其他写入者、自动重启和调度任务，仅停止该次演练的两个测试项目。直到复查结束前持续保持独占。工具不执行停机。若无法维持隔离，请停止操作。目录锁只能协调本工具和遵守相同锁的恢复操作。
3. 由受信运维方预置独立复核方的 Ed25519 公钥 PEM 文件 `/etc/webapi-enterprise/reviewed-cleanup.pub`。文件及所有上级目录须由 root 持有，组和其他用户不能写入。私钥始终由独立复核方保管，执行机、项目目录及回执中均不存放私钥。
4. 生成待审计划。计划、独立审查记录和签署文件均放在夹具与证明目录以外。

```bash
node scripts/delivery/reviewed-cleanup.mjs review "$proof" "$docker" "$quota" > "$plan_file"
```

`review` 检查业务数据与附件、源发布清单和备份逐文件摘要、冻结输入索引及副本、双向恢复引用、完成记录、三阶段配额链，并用新挑战核对实际守护进程和配额身份。它检查专用引擎中全部容器、自定义网络和卷，核对两套项目和 owner、挂载、镜像、迁移证据卷身份、恢复卷标识及实际文件内容。无法读取、不安全链接、跨设备、未知服务、其他项目、在运行或仍连接的资源都会阻止执行。匿名卷只能保留，不能列为删除目标。演练构建使用的 `webapi-enterprise-core-test_nuget-test` 缓存卷只允许在没有容器挂载时一并核验并保留。

`AwaitingApproval` 表示可交独立复核。计划中 `actions` 应逐项列出容器或网络种类、完整 ID、服务、所属项目范围与摘要。未签署前 `canExecute=false`。两类演练均应复查真实执行来源、所有截图的逐张审阅结果、源与副本的冷恢复链、停写隔离和原环境保护。签署只可覆盖本次计划，不能用本地一致性检查代替独立核验。

## 3. 签署与执行

复核方在可信副本上调用 `cleanupStatement` 构造待签声明。`approvedPlanSha256` 是复核通过的 `planSha256`，`recordSha256` 是独立审查记录原始字节的 SHA-256，均为 64 位小写十六进制。`issuedAt` 和 `expiresAt` 为 Unix 毫秒整数，有效期最多一小时且不能超过独占窗口。以下示例仅输出待签字节。

```js
import {cleanupStatement} from './scripts/delivery/reviewed-cleanup.mjs';
const statement = cleanupStatement({approvedPlanSha256,recordSha256,issuedAt,expiresAt});
process.stdout.write(JSON.stringify(statement));
```

复核方用独立签名设施对上述 UTF-8 字节执行 Ed25519 签名，不加换行。交回的审批文件是包含 `statement` 原对象及 `signature` 标准 Base64 签名的 JSON 对象，不改变字段顺序。执行端核对审批与计划来源后使用下列命令。程序不会读取审批文件指定的公钥。

```bash
node scripts/delivery/reviewed-cleanup.mjs execute "$proof" "$docker" "$quota" "$plan_sha256" "$approval_file"
node scripts/delivery/reviewed-cleanup.mjs verify "$proof" "$docker" "$quota"
```

程序按固定顺序锁定两个目录，重算计划、验证签名并排他持久化 `reviewed-cleanup.started.json`。每次只按计划中的一个完整 ID 执行普通 `container rm` 或 `network rm`，不使用强制移除、不删除卷。每步重新检查剩余资源、内容、密钥与签名有效期。任何偏差立即停止。若有效期不足，请在开始前重新安排，不能延长正在执行的审批。

## 4. 复查与异常处置

- `reviewed-cleanup.completed.json` 仅在两边剩余容器和网络均为零、所有保留卷内容和目录身份均相符后写入。`secretFilesRemaining` 统计每个夹具 `secrets`、`delivery-private`、`pipeline-private`、`notification-secrets`、`demo`、`pipeline-idp` 中实际保留的普通文件数。该数不含冷备、冻结输入或卷中的副本。保留资料仍须按敏感资料管理。
- `verify` 重新核对原证明、审批签名和当时的有效期、清理前记录、回执及当前保留内容。它不调用删除命令。复查前勿移动夹具、切换信任密钥、恢复写入或更换守护进程。保留独立审查记录和外部见证，便于以后核验。
- 有 `reviewed-cleanup.failed.json`、仅有开始记录、记录损坏、命令返回异常或复查不通过时，保持隔离并交人工复核。`confirmedRemovals` 只统计已复查确认的移除次数。逐项比对最后一次确认后的实际资源、保留卷、原环境和外部记录。不得清除标记或重复执行。断电或存储写满时可能只有开始记录。
- 本地回执只反映检查时的状态。它不能证明独立方履职、事后没有回退或生产验收通过。先前封存的失败、未知和待复核状态均不追溯改写。
