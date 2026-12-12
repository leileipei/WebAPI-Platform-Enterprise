# 当前源码与验证状态

## 2026-12-13 需求验收

按原需求编号去重，40 页共 454 项已分批通过隔离验收，待复验 0 项。此前公开 18 项，本次补录 435 项既有验收结果，并复验 P01-S03。各项保留实际受测版本，未将历史验收改记为同一提交的全量复跑。后文数字为对应日期的快照。

P01-S03 按现行账号临时锁定规则验收。默认 300 秒内可尝试 10 次，成功也计数。超限后同一账号跨浏览器受限，窗口到期自动恢复。P01-C04 的页面连续错误提示独立计数。原型演示中的五次失败和重置操作不在本次验收范围内。

[逐项台账](requirements-acceptance-current.json) · [脱敏验收摘要](../evidence/product-acceptance/2026-12-13-isolated/README.md)。生产目标、独立见证和现场准入按各自记录评定。

## 2026-11-21 API 授权矩阵隔离验收

产品候选 `9f45b97` 完成原第 21 页 11 项隔离验收。API 与环境矩阵支持跨页选择、批量授权、有效期、撤权和旧版授权原子移动。所有矩阵变更有影响预览，生产环境需要确认。真实 HTTP 定向回归 34 通过，固定源码浏览器观察点和截图复核 14 通过。首批项目计数和本批合计 14 项隔离验收通过，其余 440 项待复验。分支全量和 GitHub 检查单列回执。[矩阵验收](../evidence/product-acceptance/2026-11-21-permission-matrix/README.md) · [当前逐项台账](requirements-acceptance-current.json)

## 2026-11-21 本地主线同步与归档核对

PR #19–#23 已合入，合并身份、实际主线复跑和旧未提交资料的取舍见[合并归档](main-merge-archive-20261121.md)。本地主线先从 `b569add` 快进到 `3b8a672`，再接续 P12 合并提交 `323e0dc`，旧工作树、两份 stash、通知恢复桥及性能对照分支均保留。后续同步及本次文档 PR 的结果按各自运行回执追加到本机最终报告。

P12 专属会话通过 [PR #24](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/24) 发布已核验的项目主管批准结项记录。该 PR 于 2026-11-21 22:19:19（北京时间）合入主线 `323e0dc9f4066570b0c050097bb318a288ba758a`，本次保留其完整正文接续；技术资格仍绑定候选 `6b0cf2c` / 主线 `1ead23c`，实际生产仍为 `awaiting_target`。审批原文、OA 编号及私人证据留在本地封存。

### 原安装：2026-11-20 的后续现场记录

2026-11-20 的原 4192 现场记录绑定安装镜像对应的 `5ca458a`。同一发布在双网关 4196、4197 验证有效短期 Key 返回 200、过期与匿名请求返回 401、上游未收到 Key，两台实例达到 v6/seq6。该短期凭证已经到期；这是当次现场结果，不代表当前凭证可用。

原 4194 已使用 2026-10-14 23:01（北京时间）的同源冷备恢复。2026-11-20 16:27 的 Chrome 复验记录确认：已绑定 Viewer 登录 200、授权环境读取 200、用户管理 403；退出后会话 401；未绑定身份被拒绝且用户成员与授权保持一致。原安装镜像、14 个原平台容器、配置和 31 个旧交付包核对保全。冷备之后的身份数据变化仍为未知。首轮 Cookie 探针失败及浏览器退出等待超时保留。

依据为本地封存 `original-onsite-acceptance-20261120.sLJK6i` 与 `original-onsite-cutover-20261120.9FlBsL` 的网关回执、浏览器复验和保全回执。本次仅归档这些后续记录，未升级原安装或重新进行现场登录；下文 11 月 18 日“4194 待恢复”等状态仍保留原版本与时点。

### G14：新离线基线与正式验收边界

活动登记已指向 `g14-baseline-20261121.1gtDbmxy`，阶段为 `OFFLINE_INPUTS_VERIFIED`。该基线的产品输入仍绑定主线 `b569addb6bec037119be0ddd3c1976c24832abdb` 与留存源码 `1cef73b93e7813a2f4eceb8470b0e9586b241466`，两者文件树为 `c6f2a2d0a2f0e863f39c95ed1ae5ff22e89671dc`。旧 checkpoint-908 已退出活动路线，其历史 `PAUSED`、旧 A/B 拒绝、失败与 Unknown 均保留；907 的历史独立全链记录不提升为新基线资格。

已封存的离线准备回执仍记录候选未冻结、共享费用及完整收口未闭合、正式验收未通过，正式独审和现场尝试为 0。后续 Node 身份补记已登记 `APPROVED_IDENTITY_BOUND_FOR_OFFLINE_CANDIDATE`，只解决新离线候选的身份绑定；不授予现场准入。可执行候选及依赖闭包、费用分类和完整成功/失败/归档收口证书、正式独审与对应修复、冻结以及本基线确认窗口继续分别核验。

后续费用复核已形成 `g14-fee-audit-20261121.qwxzbufj` 和离线补额送审方案 `g14-minimum-supplement-20261121.da6koca1`。送审回执状态为 `PROPOSED_NOT_APPROVED`，额度和正式账本保持原登记，正式独审和现场执行仍为 0 次。费用估算及证据包封存不等同于补额批准、候选冻结或现场准入。

本次引用并校验了本机活动登记、新基线与退役回执、离线准备、Node 身份补记及后续费用复核和送审回执。G14 后续结果以专属会话的新回执为准。本次同步未运行 G14 采集、资源、native 或 A/B 阶段；旧费用、held/pending、952 B 未入账预留及 Unknown 未解除。

## 2026-11-21 PR #22 合并后主线复跑及 P12


PR #22 于 2026-11-21 14:33:31（北京时间）合入 `main`。受测候选为 `6b0cf2c9be7a03d8e03042fb5188f5db4a438b0f`，合并提交为 `1ead23c6f8f2778f1547264533622a759962b729`，两者的文件树一致。该修订补齐了撤销回执的退役实例覆盖，以及一致备份恢复时网关对已验证拒绝状态的正常交接。 [PR #22](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/22) · [合并提交](https://github.com/leileipei/WebAPI-Platform-Enterprise/commit/1ead23c6f8f2778f1547264533622a759962b729)

合并前本机全量 **5,199 项通过、0 项失败、0 项跳过**，包括 Domain 1,426、Gateway 639、PostgreSQL Integration 2,671 和 Console 463 项。实际运行记录位于本机 `deliverables/credential-preproduction-followup-20261121.ugh4tZ/final-ci/local-gates.json`。

以下两条工作流由 `main` 的 push 触发，均绑定合并提交 `1ead23c6f8f2778f1547264533622a759962b729`。四项必需检查均在首次执行中通过。最后一个作业于 2026-11-21 15:36:03（北京时间）完成。 [Console CI 44876113139](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113139) · [Contracts CI 44876113132](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113132)

| 必需检查 | 结果 | 通过项 | 失败项 | 跳过项 | GitHub 原始日志 |
| --- | --- | ---: | ---: | ---: | --- |
| `console` | 通过 | 463 | 0 | 0 | [作业 136761053418 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113139/job/136761053418) |
| `contracts-domain` | 通过 | 1,426 | 0 | 0 | [作业 136761053447 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113132/job/136761053447) |
| `contracts-gateway` | 通过 | 639 | 0 | 0 | [作业 136761053253 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113132/job/136761053253) |
| `contracts-integration` | 通过 | 2,671 | 0 | 0 | [作业 136761053648 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44876113132/job/136761053648) |

### P12 项目主管批准结项

本轮凭证治理专属预生产 P01–P11 技术复验通过。项目主管于 2026-11-21 直接批准 P12 结项，P12 登记为 `completed_by_project_supervisor_approval`，本轮预生产整体验收为 `accepted_preproduction`。

运维和业务两角色的可核验具名确认仍为 **0/2**。双方同意的转达、OA 流程编号和项目主管的直接批准已随本地结项回执归档。纸质原件、签名附件和重签均已免除。

回执绑定本节所列候选提交及 PR #22 合并提交。原技术资格 SHA-256 为 `b47cacad1cae23cbddf01bb4f7761b763a7f2c7512316db3bca97e5a1e7b4582`，结项回执 SHA-256 为 `d6db4673c32040bc70f1659c92693ee37f03ee4d8a14bfade9021dbaa710b2d0`。结项时逐项校验了原技术封存的 34,068 项文件，并引用本节所列四项必需检查的主线复跑记录。

实际生产登记为 `awaiting_target`。

## 2026-11-21：项目计数首批隔离验收

[PR #23](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/23) 已合入 main `3b8a672a99d84e17ea9ff887b35267bdaf326eba`，与已检查 PR 提交文件树一致。main 自动复跑四项共 5,204 通过、0 失败、0 跳过。本批产品浏览器证据仍绑定原产品提交。[主线复跑回执](../evidence/product-acceptance/2026-11-21-project-counts/post-merge-main.json)

本轮从已核对的 GitHub main `1ead23c6f8f2778f1547264533622a759962b729`（PR #22）建立独立分支。该主线的 console、contracts-domain、contracts-gateway、contracts-integration 四项 Actions 均已通过；本批分支的合并门槛另行执行。

`P04-C03`、`P04-C04`、`P04-C05` 已补齐真实后端与 1440px 浏览器证据：现有 HTTP 回归 10 项通过，10 类账号/范围组合的 13 个浏览器观察点通过，13 张截图逐张复核。覆盖三类计数、0 与无权限空值、共享应用排除、多版本和重叠 Scope、仅环境范围、其他项目隔离及已有会话撤权。运行容器的 1,077 份后端输入及实际返回的 3 份静态资源均已核对摘要。[首批验收记录](../evidence/product-acceptance/2026-11-21-project-counts/README.md)

新建 [454 项当前验收台账](requirements-acceptance-current.json)，本轮三项记录为“隔离验收通过”，其余 451 项当前资格为“待复验”。**历史 36/40/18/360 台账保持原字节**，这两个统计描述不同版本和验证层，不能相加或换算项目完成率。首轮运行器及测试夹具准备失败均保留，不回填通过。客户/生产部署验收仍待目标环境完成。

后续顺序为 API 授权矩阵、配置快照差异、节点 LKG 与运维操作、角色治理、API 目录、后端集群与实例；每批按原需求 ID 分别记录。强制环境凭证切换、MonitorOnly 日/月监控配额、专用安全操作告警保持候选范围待确认。

核对日期：2026-11-20。本页按固定提交分别记录主干与候选的验证状态；下文历史轮次仍绑定各自版本。源码合并不表示已更新原安装环境。 [c65a0c0 合并与复跑补记](#2026-11-19-核对pr-18-已合并main-复跑全部通过)

历史本地验证和“尚未公开”“未推送”等表述仍绑定`9d01066`及各轮具名输入时点；新增GitHub运行单列真实提交与运行号，不回填旧记录。实际发布及合并状态应核对本仓库PR和对应CI，历史失败、Unknown及累计保全incomplete不会因发布而解除。

## 2026-11-19 核对：PR #18 已合并，main 复跑全部通过

PR #18 于 2026-11-19 20:44:23（北京时间）将 `4374afd12c4479e3235877f324558da772712b7f` 合入 `main`。合并提交 `c65a0c0a45bcb8895246bb0558ac24e96bb3d33d` 与该修订的文件树一致。[PR #18](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/18) · [合并提交](https://github.com/leileipei/WebAPI-Platform-Enterprise/commit/c65a0c0a45bcb8895246bb0558ac24e96bb3d33d)

合并自动触发的两条 GitHub 工作流均在首次执行中成功。最后一项 `contracts-integration` 于当日 21:46:44（北京时间）完成。四项必需检查共 **5,072 项通过、0 项失败、0 项跳过**。[Contracts CI 44526685383](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685383) · [Console CI 44526685389](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685389)

| 必需检查 | 通过 | 失败 | 跳过 | 作业日志 |
| --- | ---: | ---: | ---: | --- |
| `console` | 433（Node 339，Python 94） | 0 | 0 | [Console 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685389/job/135569001917) |
| `contracts-domain` | 1,426 | 0 | 0 | [Domain 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685383/job/135569002676) |
| `contracts-gateway` | 631 | 0 | 0 | [Gateway 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685383/job/135569001864) |
| `contracts-integration` | 2,582 | 0 | 0 | [Integration 日志](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44526685383/job/135569002492) |

### PR #18 合并后的凭证治理

下文台账所写的“签发入口固定返回 `503 security_evidence_unavailable`”和“网关安全准入未接线”是 PR #18 前的旧版状态，对应 `97be653` 等旧基线。以下以合并提交 `c65a0c0` 为准。

- **检查点、租约与网关准入。** 控制面已有独立时间、历史和日志见证客户端。签发会核验独立证据，在见证侧预留租约并持久记录发行事实后返回签名。网关已有按实例获取和复验安全状态、续租及治理 2.4 请求准入的接入扩展。缺少所需可信证据时，签发仍返回 `503 security_evidence_unavailable`。治理请求缺少有效安全状态时拒绝。[签发实现](../../src/WebApi.Infrastructure/CredentialSecurity/SecurityLeaseIssuer.cs) · [网关接入](../../src/WebApi.Gateway/Security/WitnessedGatewaySecurity.cs)
- **全局撤销与正式轮换。** 已实现经见证的跨环境撤销落账及后续环境继承，以及正式轮换的预检、确认、硬截止、人工完成与中止。当前公开撤销查询仍显示 `Unconfirmed`，节点目标为 `Pending`。可信完成判定还需联合核验独立日志与实际入口覆盖。[治理入口](../../src/WebApi.ControlPlane/Applications/CredentialGovernanceEndpoints.cs) · [回执实现](../../src/WebApi.Infrastructure/CredentialSecurity/SecurityOperationStatusReader.cs)
- **治理 2.4 交付与恢复。** 已实现按环境启用的治理发布、晋级与回滚，以及历史环境初始化和受治理数据库的恢复连续性核验。[治理交付与恢复](credential-governance-witness.md#2026-11-19-人工轮换与治理交付)

**现场接入与联验仍待完成。** 目标部署须接入真实的独立可信时间、完整历史（含恢复历史）及持久日志见证，固定服务与签名身份。控制面、Worker 和网关须使用同一部署的证据来源和发布范围，并显式接入网关准入和 Worker 截止处理所需服务。随后须在两个真实网关实例上核对签发、续租、撤销传播、轮换硬截止及重启和恢复后的连续性，保留逐实例签名和业务请求证据。现有 CI 与隔离测试的结果仅覆盖其验证环境。[独立见证接入说明](credential-governance-witness.md)

## 2026-11-20 凭证治理接入与回执

控制面、Worker 和网关可显式配置独立信任来源。运行入口、封存、租约期限、正式轮换新钥请求证明及历史初始化停写清单通过各自核验后使用。缺少真实来源或配置不匹配时继续保护性拒绝。公开撤销回执按原授权范围复核独立账本、当前入口和每个网关实例的有效 ACK 与租约。可核验覆盖充分时显示 `FullyApplied`，部分或证据不足时显示 `Partial` 或 `Unconfirmed`。真正的独立服务、双网关和现场恢复连续性仍需目标环境验收。[生产接入与证明合同](credential-governance-witness.md)

## 2026-11-19 G14 证据复核补记

42 份恢复副本的长度和 SHA-256 均与恢复清单的登记值匹配。其中一处文件身份误标。登记为 `g14-sdk-synthetic-fixture-provenance-unknown-01.json` 的 977 字节副本，实际是 `g14-sdk-synthetic-fixture-unknown-approval-01.json` 批准回执。恢复清单（本地存档 `deliverables/maintenance-acceptance-20261118/g14-recovered/manifest.json`）

真正的事件原文可从原会话的写入记录恢复。已在内存核对原文为 16,087 字节，SHA-256 `4da0f09b923989856858879cd8cbee16fc6d1372f5ad4a666b9158218ea17355` 与历史固定值一致。候选校验器的文件与摘要要求（本地存档 `deliverables/maintenance-acceptance-20261118/g14-recovered/staging/sdk_verifier_candidate_v1.py`）

907 仅有历史独立全链通过记录。当前严格复验仍缺原暂存目录的文件系统身份及旧宿主证据。908 已核对找到的副本、链接和账目，独立全链认证、已批准的 952 字节预留入账及冻结仍待完成。历史失败与 Unknown 继续保留。历史验收记录（本地存档 `deliverables/maintenance-acceptance-20261118/acceptance-report.md`）

## 2026-11-20 原 4192/4194 安装与 SSO 补记

**4192 在 2026-11-18 的现场验收仅部分通过。** 实际运行镜像对应 `5ca458a`。控制台及 4196、4197 两台网关的基础检查通过，两台网关均为 v5/seq5。两个本机演示账号均能登录，访问用户管理均被拒绝，退出后会话均失效。两台网关的匿名订单请求均返回 401。现场响应（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-live.json`） · 本机登录原始记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-demo-login.json`） · 匿名订单响应记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-observers-and-idp.json`）

**4194 冷备已完成隔离恢复，原 Keycloak 尚未恢复。** 11 月 18 日现场记录显示原 4194 无监听，原 Keycloak、PostgreSQL 和三个必需卷缺失。2026-10-14 23:01（北京时间）的同源冷备在隔离网络恢复了四个卷，并核对了 PostgreSQL 就绪、原登录回调、两枚测试身份、OIDC 发现和签名公钥。备份时点之后的原身份数据状态仍待确认。原服务与卷记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-idp-resources.json`） · 冷备核验原始记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-idp-backup-verify.json`） · 隔离恢复原始记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-idp-restore-rehearsal.json`）

**原现场仍待验收。** 原控制台接回身份服务后，需核对 SSO 正常登录、无绑定身份的拒绝与权限结果。历史测试 Key 已到期，两台网关均需使用有效测试凭证验证订单调用成功。11 月 18 日验收报告（本地存档 `deliverables/maintenance-acceptance-20261118/acceptance-report.md`）

## 2026-11-20 平台恢复工具与验收缺口（`c65a0c0` 基线）

**`restoreColdBackup` 仍缺真实硬配额接入。** 按 `c65a0c0` 源码，调用方必须显式传入 `restoreBudget` 的四项预算。`maxSnapshotBytes` 限制输入快照字节数，`minHostFreeBytes` 规定宿主机须保留的空间，`maxTargetBytes` 限制目标写入字节数，`minTargetFreeBytes` 规定目标存储须保留的空间。调用方还须提供 `storageVerifier`，在预检、初始化前和解包前核验目标身份、全部写入卷及实际生效的硬配额。当前缺少可验证真实硬配额的默认实现。[恢复源码](../../scripts/runtime/acceptance-backup.mjs) · [预算和验证器门禁](../../scripts/runtime/restore-storage-budget.mjs) · [本机运行手册](local-runtime-runbook.md#恢复目前的阻断条件)

**运行验收入口未传入恢复依赖。** `runAcceptance` 会先校验 `restoreBudget` 和 `storageVerifier`。现有命令行包装调用时未传入两者，因此 `check-local-runtime.sh` 的 `e2e` 与 `browser` 模式受该前置校验阻断。[运行验收源码](../../scripts/runtime/acceptance.mjs) · [验收入口说明](local-runtime-runbook.md#验收入口的区别)

**平台恢复及 RPO/RTO 仍待验收。** 4194 冷备隔离恢复验证的是 Keycloak 身份服务。平台完整恢复仍需在目标环境单独实测，并核对实际恢复点和恢复耗时是否满足 RPO/RTO。4194 隔离恢复记录（本地存档 `deliverables/maintenance-acceptance-20261118/onsite-idp-restore-rehearsal.json`） · [备份与恢复运维要求](../operations.md)

**后续恢复工具接线。** `e2e` 和 `browser` 入口支持显式传入四项预算、独立验证服务和专用 Docker socket。恢复预检、初始化前及解包前继续核对配额、挂载及全部写入卷。隔离验证与真实硬配额及恢复点验收分别记录。[运行参数与信任边界](restore-quota-verifier.md)

## 2026-11-20 历史通知与企业环境验收补记

**历史通知本机验收已完成。** `cf2b470` 的 N8 最终记录通过了 16 项协议、权限和竞态检查及 8 项必需界面检查，旧检查点缺少的撤权清空已补齐。`adbcbed` 的 D2 联验与 D3 历史安装验收均有通过记录。11 月 18 日复核了五份清单中的 192 个登记项，通知与审批定向回归 138 项通过、0 项失败、0 项跳过。[N8 最终记录](external-notifications-local-result.md) · [D2 联验](notification-approval-pre-install-result.md) · 证据复核（本地存档 `deliverables/maintenance-acceptance-20261118/notification-evidence-recheck.json`） · 定向回归日志（本地存档 `deliverables/maintenance-acceptance-20261118/notification-offline-tests.log`）

**真实企业 SMTP 和 Webhook 仍待验收。** D3 原安装当时未保存通知设置，两类渠道的自动通知开关关闭，投递和尝试均为 0。本机或隔离环境的 SMTP 250、Webhook 202 与 `Accepted` 回执证明测试端点接受。企业环境仍需用实际目标渠道核对真实收件、Webhook 下游业务处理及失败恢复结果。[D3 安装原始状态](../evidence/notification-approval/d3-installed-adbcbed/installed-status.json) · [历史安装结果](notification-approval-upgrade-result.md) · 11 月 18 日验收记录（本地存档 `deliverables/maintenance-acceptance-20261118/acceptance-report.md`）

**企业部署与运营仍待目标环境验收。** 待核对的现场证据包括企业 IdP 和真实上游、DNS/TLS 和负载均衡、反向代理与会话信任边界、AMD64 运行、容量与 SLA、数据库高可用和故障切换、备份恢复与 RPO/RTO，以及实际运行周期内的观测和保留。[企业 SSO 交付边界](sso-oidc-capability.md) · [运维要求](../operations.md) · [观测验收范围](observability-runbook.md#证据与交付边界)

## 2026-11-20 产品缺口与 454 项需求验收补记

以下按 `c65a0c0` 的页面、管理接口和测试源码核对。

| 范围 | 已有实现 | 剩余缺口 | 源码依据 |
| --- | --- | --- | --- |
| API 授权矩阵 | 已支持单条授权和路由方法选择，后端已有撤权入口。 | 页面仍缺按环境展开的完整矩阵、跨条目批量操作和撤权入口，授权专用影响预览与生产环境风险确认也待补齐。 | [授权页面](../../console/src/pages/ApplicationPermissions.tsx) · [授权接口](../../src/WebApi.ControlPlane/Applications/ApplicationEndpoints.cs) |
| 配置快照比较 | 已有快照列表、单份脱敏管理视图和 JSON 下载。 | 快照页面缺选取两个快照并查看差异的入口。 | [快照页面](../../console/src/pages/Snapshots.tsx) |
| 节点 LKG 管理视图 | 可查看当前与目标配置及注册、心跳和 ACK 事件。最后可用配置（LKG）的底层重启恢复与损坏回退已有测试。 | 管理接口和详情页缺完整 LKG 状态。节点资源指标、手动重载或重试、诊断包下载仍缺页面入口。 | [节点数据](../../src/WebApi.Contracts/Gateway/GatewayReadContracts.cs) · [节点列表](../../console/src/pages/GatewayNodes.tsx) · [节点详情](../../console/src/pages/GatewayNodeDetail.tsx) · [运行恢复测试](../../tests/WebApi.Gateway.Tests/GatewayRuntimeTests.cs) |
| 角色治理 | 页面已有新建、编辑及查看和配置角色权限，服务端有角色删除及引用保护。 | 页面缺角色复制、删除流程与用户数、权限数汇总。 | [治理页面](../../console/src/pages/Governance.tsx) · [角色服务](../../src/WebApi.Infrastructure/Governance/GovernanceService.cs) |
| API 目录 | 支持分页、分组、当前页按名称或编码搜索，以及新建和进入详情。 | 缺跨页多字段检索、批量导出及目录中的请求方法、版本、负责人、标签与健康信息。 | [API 目录源码](../../console/src/pages/ApiCatalog.tsx) |
| 后端集群与实例 | 支持集群及实例配置、负载均衡、实例权重和主动健康检查配置。 | 页面缺集群复制、路由引用数量和列表、运行健康汇总及立即探测。 | [集群与实例页面](../../console/src/pages/Clusters.tsx) |

**项目三个资源计数已实现。** `P04-C03` 环境数、`P04-C04` API 数和 `P04-C05` 项目应用数已由 `e3bae92` 实现，项目列表按权限展示并有 HTTP 集成测试。旧台账的“缺失”描述对应当时的版本，当前版本需按这三个需求逐项补齐界面验收证据。[项目计数接口](../../src/WebApi.Infrastructure/Governance/GovernanceService.cs) · [计数回归](../../tests/WebApi.Integration.Tests/ProjectResourceCountsTests.cs)

**454 项需求的历史台账口径。** 40 页原需求台账登记 **36 已关闭、40 部分、18 缺失、360 待复验**。这些状态绑定历史版本和原有证据。`c65a0c0` 的 454 项逐项验收仍待完成。[历史台账](../evidence/work-package4/requirements-status.md) · [逐项记录](../evidence/work-package4/requirements-closeout.json) · [需求追溯复核](requirements-current-review.md)

## 2026-11-20 三项旧治理迁移候选

旧侧依据是 `credential-governance-20261009` 工作区的未提交文件，工作区基线为 `40759aac`。主线按 `c65a0c0` 核对。治理 2.4 设计已覆盖环境绑定与可信策略校验，以下三项独立功能的交付范围仍待确认。旧工作区手册（本地存档 `work/credential-governance-20261009/docs/deployment/application-governance-runbook.md`） · [旧资料审计](local-material-audit-20261114.md) · [治理 2.4 设计依据](../superpowers/specs/2026-11-04-governance-snapshot-24-integration-design.md)

| 候选 | 旧实现 | `c65a0c0` 的现状与缺口 | 待确认的交付范围 |
| --- | --- | --- | --- |
| 强制环境凭证切换 | 旧 `CutoverAsync` 在核对严格授权快照、当前节点确认和迁移证明后，可把环境凭证要求切为启用，使用旧治理 2.3 安全下限。旧切换服务（本地存档 `work/credential-governance-20261009/src/WebApi.Infrastructure/CredentialSecurity/EnvironmentSecurityPolicyService.cs`） | 已有环境凭证要求字段和账本策略校验。全局撤销继承按需提升快照下限至 2.4，并保留原 `RequireEnvironmentCredentials` 值。未见独立生产入口把已有环境切为强制使用环境绑定凭证。[当前策略规则](../../src/WebApi.Infrastructure/CredentialSecurity/SecurityPolicyRules.cs) · [当前撤销继承](../../src/WebApi.Infrastructure/CredentialSecurity/GlobalCredentialInheritance.cs) · [环境管理合同](../../src/WebApi.Contracts/Governance/GovernanceContracts.cs) | 是否交付从旧全局凭证迁移到强制使用环境绑定凭证的独立切换流程，以及相应的 2.4 发布和验收条件。 |
| `MonitorOnly` 日/月凭证配额 | 旧服务按凭证和环境保存可选日上限、月上限，模式限于 `MonitorOnly`，仅监控且不因额度阻断请求。旧配额服务（本地存档 `work/credential-governance-20261009/src/WebApi.Infrastructure/Applications/CredentialQuotaPolicyService.cs`） | 现有凭证用量查询。当前源码未见等价的日/月配额保存、读取或控制台配置入口。[当前应用与用量接口](../../src/WebApi.ControlPlane/Applications/ApplicationEndpoints.cs) | 是否交付按凭证和环境配置及展示日/月监控配额，以及用量证据不足时如何呈现未知余额。 |
| 专用安全操作告警 | 旧规划器按环境检查未确认或部分确认的安全操作，并按默认 10 秒告警、30 秒升级生成专用记录。旧告警规划器（本地存档 `work/credential-governance-20261009/src/WebApi.Infrastructure/CredentialSecurity/SecurityOperationAlertPlanner.cs`） | 保留 `SecurityOperationAlert` 实体与 EF 数据库映射。当前业务源码未见对应的告警生成、Worker 调度及通知入口。[当前告警实体](../../src/WebApi.Infrastructure/Persistence/Entities/CredentialSecurityEntities.cs) · [当前数据库映射](../../src/WebApi.Infrastructure/Persistence/Configurations/CredentialSecurityConfiguration.cs) | 是否将安全操作的超时告警和升级纳入交付。触发阈值、通知渠道和处理归属仍待确认。 |

## 2026-11-20 保留分支、stash 与备份核对

以下以 `c65a0c0` 的源码和可达历史为基线。

- **通知恢复桥 `feature/notification-recovery-bridge`（`cf41823`）。** 保留的两个独有提交用于让旧版在恢复过程中只读访问扩展通知设置。主线已有原生九字段设置合同及通知接口。直接合入会引入重复路由、旧字段投影和旧版的写入锁定语义，仍按旧版恢复工件保留。[恢复桥手册](notification-approval-recovery-runbook.md) · [主线通知设置源码](../../src/WebApi.Infrastructure/Settings/SettingsValues.cs)
- **性能对照 `perf/pkcs-baseline-20261016`（`f380385`）。** 该分支有四个独有提交，作为性能对照刻意使用线性扫描、全量加载和逐项查询。主线已有网关索引和数据库分页。保留该分支用于复现历史对照，合入会把相应查询退回到对照实现。[原分支比对](local-material-audit-20261114.md) · [主线网关索引](../../src/WebApi.Gateway/Configuration/RuntimeLookupIndex.cs) · [主线目录分页](../../src/WebApi.Infrastructure/Catalog/CatalogService.cs)
- **两份 stash。** `1af7f31530dbba8d3253c3ce78f4bb0ca7ed4422` 的 664 个文件（9 个跟踪、655 个未跟踪）的内容对象均可追溯到 `c65a0c0` 可达历史。`c886bca7065b04d28ed956e7e585dfab2078b14a` 的六份文件均为文档，其中四份的内容在主线历史中，独有差异只在 `README.md` 和 `architecture-review.md` 的历史说明中，无独有产品代码。历史 stash 文件比对（本地存档 `outputs/remaining-content-audit-20261114/audit-root-stashes-20261114.json`）
- **历史导航补丁。** 在内存中按原基线 `0b42f9e` 应用补丁，所得六份文件与保留副本逐字节相符，其 Git 内容对象均在 `c65a0c0` 可达历史中，其中两份与 `c65a0c0` 的对应文件相同。补丁 SHA-256 为 `72a120d6e9f19c292fe87168583cec817a5842ae534463cbacf0abd73ab39c84`。原导航补丁（本地存档 `navigation-restore/navigation-restore.patch`） · 补丁来源与基线（本地存档 `navigation-restore/README.md`）
- **备份 bundle。** `all-refs-before-final-cleanup.bundle` 重新计算的 SHA-256 为 `5a19c828508b8319c388379dd115b7bed69d1f4e68ad739fc608957e4a33c675`，与登记一致。47 个引用与登记清单相符，包含两条保留分支和两份 stash 的归档引用。只读 `git bundle verify` 通过。bundle 摘要与引用（本地存档 `outputs/remaining-content-audit-20261114/bundle-identity.json`） · 历史验证记录（本地存档 `outputs/remaining-content-audit-20261114/bundle-verification.txt`）

## 2026-11-18 历史验收事项复核

**历史通知本机验收已完成。** `cf2b470` 最终记录包含 16 项协议、权限及竞态检查和 8 项必需界面检查，旧检查点缺失的撤权清空已有通过证据。`adbcbed` 的 D2 联验及 D3 历史安装验收也已归档。本轮复核五份清单共 192 个登记项，并通过 138 项本机定向回归。真实企业 SMTP、Webhook 投递及收件仍待企业目标环境验收。[N8 最终记录](external-notifications-local-result.md) · [D2 联验](notification-approval-pre-install-result.md) · [D3 安装结果](notification-approval-upgrade-result.md)

**G14 恢复了部分原始证据，正式独立核验仍暂停。** 本机以历史长度和 SHA-256 校验了 42 份副本，共 2,787,072 字节，另复核 906 份检查点 JSON、904 条相邻父哈希和 07/08 压缩桥接。907 有历史全链通过记录。当前严格复验仍缺完整暂存原件及旧宿主证据，908 的完整认证、952 字节预留入账、独立审查和冻结仍待完成，历史失败与 Unknown 保留。[G14 历史故障矩阵](governance-g14-fault-matrix.md)

**原 4192 安装现场验收部分通过。** 实际镜像对应 `5ca458a`，控制台和双网关在线，两个网关均为 v5/seq5，匿名订单请求返回 401，四个观测源最终可达。两个本机演示账号均成功登录，访问用户管理均被拒绝，退出后会话均失效。4194 的原 Keycloak 容器及三个必需卷缺失。已校验 2026-10-14 的同源冷备并在隔离环境恢复 PostgreSQL、OIDC 发现和签名公钥，确认原回调及两个测试身份仍在备份数据库内。原控制台 SSO 恢复与登录、双网关带凭证调用仍待现场复验。[本机安装历史](current-local-status.md) · [Keycloak 恢复手册](local-keycloak-demo.md)

本轮原始复核、运行记录与冷备演练证据在本机 `deliverables/maintenance-acceptance-20261118/`。下文各 PR 记录保留各轮当时的判断。

## 历史核对：PR #17 已合并，main 复跑全部通过

当前主干见 [c65a0c0 合并与复跑补记](#2026-11-19-核对pr-18-已合并main-复跑全部通过)。

PR #17 于 2026-11-18 将 `56e69ac8ca9fe7e6794432e17c6e9c9501c2a970` 合并为 `97be653eb94f175f21ab7f23288d52e412b6285a`。本机全量和 GitHub 四项必需检查通过后才合并。main 的文件树与候选一致，合并后独立完成了两条工作流。[PR #17](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/17)

| 验证轮次 | Console / Python | Domain | Gateway | Integration | 合计 |
| --- | --- | ---: | ---: | ---: | --- |
| 本机 `56e69ac` | 325 / 94 | 1251 | 576 | 2266 | 4512 通过，0 失败，0 跳过 |
| PR `56e69ac` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44263568779) | 1251 | 576 | 2266 | [4512 通过，0 失败，0 跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44263568884) |
| 合并后 main `97be653` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44272792372) | 1251 | 576 | 2266 | [4512 通过，0 失败，0 跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44272792446) |

三轮前端类型检查和构建均通过。集成套件覆盖原来的 2265 项和新增的 1 项数据库分组身份检查。首次本机控制台检查遇到临时端口权限错误，取得所需权限后以原命令通过，首次日志已保留。

本机完整集成脚本用时 24 分 55 秒。GitHub 的 PR 集成任务用时 60 分 47 秒，main 复跑用时 59 分 43 秒。两轮测试框架计时分别为 58 分 23 秒和 57 分 30 秒。固定 149 项用例四组对照均缩短了包含启动、构建、清理的总耗时，配对降幅中位数为 5.64%，删库检查点等待的估算降幅中位数为 94.12%。全量任务的稳定提速仍待同条件对照。[PostgreSQL 分组对照](postgres-checkpoint-topology-20261118.md)

集成检查仅为三个已测测试类启用独立 PostgreSQL，其他集成用例沿用共享实例，完整套件仍在一个测试进程中执行。四项必需检查、严格同步、管理员保护、超时及测试断言沿用原设置。分支备份已在临时仓库验证恢复后清理 GitHub 和本地的分支引用，既有工作目录、两份历史暂存和原始测试记录均保留。

## 历史核对：PR #16 已合并，main 复跑全部通过

PR #16 于 2026-11-18 将 `03ea8d6694afa42c716b346dd2e25b984b80ea7e` 合并为 `8dd156a7f15ccb01dd54984b5bfff6da7b09d22c`。合并后的文件树与已验证候选一致。本机全量和 GitHub 四项必需检查均通过后才合并，随后 main 又独立执行了两条工作流。[PR #16](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/16)

| 验证轮次 | Console / Python | Domain | Gateway | Integration | 合计 |
| --- | --- | ---: | ---: | ---: | --- |
| 本机 `03ea8d6` | 325 / 94 | 1251 | 576 | 2265 | 4511 通过，0 失败，0 跳过 |
| PR `03ea8d6` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44216062165) | 1251 | 576 | 2265 | [4511 通过，0 失败，0 跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44216062228) |
| 合并后 main `8dd156a` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44223625845) | 1251 | 576 | 2265 | [4511 通过，0 失败，0 跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44223625743) |

三轮前端类型检查与构建均通过。集成测试的本机脚本耗时 1930.479 秒。GitHub 上 PR 集成任务耗时 58 分 42 秒，main 复跑耗时 1 小时 3 分 49 秒，两轮测试框架分别报告 56 分 25 秒和约 1 小时 1 分钟。首次观察 main 时 GitHub API 连接中断，重新连接后确认同一轮执行成功，未触发重跑，观察日志已保留。

四个测试类中的 26 项原有用例改用已迁移模板，每例仍使用独立数据库，另新增 11 项隔离、并发和失败清理回归。同机对照的 81 项原有用例平均测试耗时从 102.951 秒降至 84.696 秒，下降 17.7%，整段检查耗时下降 13.0%。全量集成测试提速仍待对照验证。[迁移模板与性能试点记录](migration-template-results-20261118.md)

四项必需检查、严格同步与管理员保护保持原有设置，集成检查的超时、测试断言和跳过策略均未调整。本轮合并分支已完成可恢复备份并清理，旧资料、两份暂存、原始测试及历史失败日志均已归档。

本机两轮定向计时各通过 149 项，共定位到两个下一步优化点。删库命令的活跃观测约 96% 在等待 PostgreSQL 检查点，首次 CSRF 请求约 300 毫秒在服务端接收请求到匹配路由之间。连接池对照确认全局清理会影响其他夹具的连接复用，单次重连差异约 2 毫秒。[数据库销毁与登录准备分析](integration-fixture-cleanup-login-timing-20261118.md)

## 历史核对：PR #14、#15 已合并，main 复跑全部通过

[PR #14](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/14) 将 `4acea080e073efe265cdbfc6a67e9f42a1eb79d2` 合并为 `287b0a3143f295d13a689e3e4a39f3a8b1c560b4`，实现凭证创建幂等与仅含元数据的秘密回执。同键同请求只创建一次，重试不再返回 Secret/API Key，并重新核对当前授权与应用状态。20并发、丢失响应、服务重启、冲突、权限变化、事务回滚与秘密边界已有真实 HTTP/PostgreSQL 回归。该批另修复网关记录测试与后台 Reporter 竞争消费队列的问题，原失败、复现及修复日志保留。

[PR #15](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/15) 将 `62315349f1cefe447b7d14db694ee53bb6085729` 合并为当前已验证主线 `da230b6d464bde3e18c396c98fa5b90cb13ad31d`。新增12项真实治理撤权与创建重试的确定性并发测试：权限、角色、范围三类撤销，两个锁顺序，同进程及独立控制面进程。撤销先行必须拒绝；重试先行只返回无秘密元数据；撤销后旧键重试和新键创建均拒绝。临时把授权移到锁前的错误变体被6个撤销先行用例明确捕获，恢复原件后全量通过；错误变体未提交。

以下各行是独立执行轮次，不能相加为一次测试总数：

| 固定输入 | Console / Python | Domain | Gateway | Integration | 合计与结果 |
| --- | --- | --- | --- | --- | --- |
| PR #14 `4acea08` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44077460893) | 1251 | 576 | 2242 | [4488，0失败/跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44077460762) |
| 合并后 main `287b0a3` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44086235399) | 1251 | 576 | 2242 | [4488，0失败/跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44086235878) |
| PR #15 `6231534` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44137671249) | 1251 | 576 | 2254 | [4500，0失败/跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44137671446) |
| 合并后 main `da230b6` | [325 / 94](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44149215095) | 1251 | 576 | 2254 | [4500，0失败/跳过](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44149214904) |

各轮前端类型检查与构建通过。PR #15对应源码在本机也完整执行4500项，零失败、零跳过；完整集成脚本用时1860.423秒。main复跑的集成测试摘要为59分48秒，脚本总时长与测试摘要是不同统计范围，不混用。测试阶段拆分及优化建议见[集成测试耗时分析](integration-test-timing-20261118.md)。

主分支四项必需检查、严格同步、管理员保护及其他保护设置保持不变，未放宽产品期限、测试断言或跳过策略。合并后的测试分支引用已在可恢复备份验证后清理，工作区、两份stash、433项旧治理输入、3份G14状态及所有历史失败记录保留。通知恢复桥和性能对照分支保留为历史资料，不代表待直接合并的产品改动。

凭证创建幂等、秘密回执和撤权/重试并发回归已经完成；独立安全证明与准入、即时撤销、正式轮换等旧治理运行链仍未开启。历史通知资格缺口、G14缺失原件及独立核验、历史CI失败的Unknown不因当前通过而解除。上述源码工作未部署到原安装环境，也不替代企业IdP、DNS/TLS/LB、容量/HA、真实上游或外部通知验收。

## 历史：PR #11 已合并，固定主干四项检查通过

[PR #11](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/11) 的 `51114608eb7fea5bda345ed8c5ea3ca52ce203e1` 于 2026-11-14 合并为 `48741be7904accce7795dce3827f2971e6de7847`。以下两轮分别实际执行，不能相加为一次测试总数：

| 固定输入 | Console / Python | Domain | Gateway | Integration | 合计 |
| --- | --- | --- | --- | --- | --- |
| PR #11 `5111460` | [321 / 24](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43581516559) | [1251](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43581516561/job/132407059893) | [565](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43581516561/job/132407059723) | [2225](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43581516561/job/132407059820) | 4386，0失败/跳过 |
| 合并后 main `48741be` | [321 / 24](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43587046737) | [1251](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43587046607/job/132423686936) | [565](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43587046607/job/132423687064) | [2225](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43587046607/job/132423687073) | 4386，0失败/跳过 |

两轮前端类型检查和构建均通过。主分支四项必需检查、严格同步、管理员保护与会话解决要求保持，禁止强推和删除；原产品预算和测试断言没有放宽。历史两次失败缺少关键阶段日志，根因仍为 Unknown；本轮成功不回填失败原因或解除历史资源保全 incomplete。此次合并未部署。

随后逐项核对剩余 8 个本地分支与原先保全的未提交资料，处置依据见[本地资料审计](local-material-audit-20261114.md)。旧治理运行链、历史恢复桥、性能对照和当前产品分别判断，不以文件旧或分支未合并推断功能缺失。下文所有“当前”“尚未公开”等用语保留各次历史时点。

## 历史：2026-11-13 第二次CI停止，两个本地定向用例通过

公开PR #10当前输入为`35c4c2a`（37提交、61文件），尚未合并，main为`50d6fb9`。[第二次Console](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43360477373)321通过、0失败/跳过，类型与构建通过；[第二次Contracts](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/43360477377)的Domain1250通过、1失败、0跳过。失败是既有`QueueDeadlineStartsBeforeSlotAcquisition`的1秒断言；预期timeout返回已验证，之后的PID数量断言未执行。按照该次失败即停授权，Integration与Gateway已取消，无完整汇总，不计通过或跳过。首次23136fb的Integration2188通过/1失败及两轮原日志均保留，不自动重跑。

随后明确批准的一次本地离线诊断，以35c4c2a源码和两份私有插桩副本，在固定Linux ARM64 SDK10.0.401、真实xUnit下顺序运行两个筛选用例：排队截止202.275ms（原门槛1秒）、登录限流1002.131ms（原门槛2秒），共2通过、0失败/跳过，43.957秒。两项目构建0警告/0错误，排队timeout及最终PID数量、登录Unavailable与预取消断言均通过。该运行只有两个用例，不授予1251项Domain或2189项Integration全套通过，也不与其他尝试混加。

排队调用返回前0.205ms、调用方恢复201.692ms、随后结果断言0.584ms；登录ValueTask返回前11.730ms、等待/续体989.240ms、结果断言1.161ms。上述为本地观测，调用方恢复时间不是生产者精确完成时间。两次远端失败未复现，原因仍Unknown，不能归因断言开销、并发调度、冷启动或主机负载。没有证据支持放宽1秒/2秒门槛或修改产品预算。

本次仅新建1容器、0卷、0网络，禁网且无下载；8次运行中资源观察及763条白名单事件保留，唯一自有容器已销毁。起始与结束262容器/553卷/43网络的标识及记录的身份元数据一致，原目录14份未提交内容和历史证据保持。该保全结果不证明既有数据、服务健康，也不解除历史共享资源Unknown、累计incomplete或主机证书/工作负载Unknown。

当前本地候选仅把这两份已执行的诊断源码落回测试文件：保留原计时读取位置，先冻结耗时再输出；追加排队阶段信息及两个用例的ITestOutputHelper日志，不新增用例、预热或串行隔离，产品、脚本、工作流和依赖均未改。现有托管默认日志不保证显示通过用例的输出，不能承诺获得通过用例的远端阶段数据；失败时保留诊断输出和断言消息。候选尚未公开、未追加CI，不是已验证修复。新增需求关闭0，454项需求及既有资格保持。

## 历史：PR #10首次CI失败，尚未合并（当时状态）

固定`23136fb`的36个提交、60个文件已公开至[PR #10](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/10)，main仍为`50d6fb9`。Console321、Domain1251、Gateway560通过；首轮Integration2188通过、1失败、0跳过、共2189，测试55分2秒。四类共4320通过、1失败，不能写成四项全绿。失败日志、作业与原始运行号`43341776589`/`43341776718`保留，未合并、未自动重跑。

唯一失败为固定输入的`LoginRateStoreTests.UnavailableFailsClosedAndCancellationPropagates:56`。返回`Unavailable`断言已过，随后`DateTime.UtcNow`测得的总时长小于2秒断言失败，因此本例末尾的预取消断言未执行。测试和`RedisLoginRateStore`相对固定主干未改；设计要求Redis操作预算1000ms，但当前测试计入首次惰性工厂同步初始化、异步等待、续体及断言开销。日志未给精确总耗时/阶段时长，不能归因CI负载、冷启动或墙钟调整，也不能排除同步工厂未被期限抢占的问题；原因保持Unknown，不预热或直接放宽门槛取绿。

本地诊断补丁仅改该测试：以Stopwatch记录总耗时、ValueTask返回前/等待完成/返回值断言三个阶段，先捕获耗时、再验证预取消、最后执行原2秒断言；产品1000ms、连接超时和异步超时未变，没有新增用例。它是诊断准备，不是已验证修复；未运行新测试或追加公开，须在明确新范围后执行一次完整GitHub检查，全绿才能合入main。

补丁以已有SDK403编译器、真实xUnit/Redis元数据做独立C#14编译检查通过，不是原项目SDK401构建/运行证明。临时工程锁文件和直接编译引用统一准备失败均分别保留。SDK首次使用输出了开发证书提示，公开证书只读查询未成功，且缺少先前基线，因此主机证书/工作负载状态另记Unknown；未执行信任、工作负载更新或清理。受保护源码和原目录文件不变不能证明整台主机环境不变。

原资源Unknown、首次远端失败、旧恢复失败与累计保全incomplete继续保留。新增需求关闭0；原目录14份未提交内容未发布，原始本地证据未发布，本轮不部署或恢复资源。

## 前轮：只读排查与独立Integration完整验证

缺失容器`044fcb6…`在Domain起始清单中不存在、结束清单中出现，随后在Gateway结束清单中缺失，不属于本轮自有六个容器。只读扩大至14:17—14:28:01 UTC的缺失ID及全部类型事件查询均为空，现存容器无法回补历史名称/归属；在本次检索的本机日志和已有项目证据中，未找到独立创建/删除记录。旧记录中的运行窗口不是精确删除时刻，历史也未绑定daemon身份；当前可观察实时事件不能解释历史空记录。名称、归属、原因仍Unknown，不将后来新增的两个容器视为替代，不恢复或接受资源丢失。

随后为剩余Integration单独冻结`62f90b4`，与`155de03`仅五份资料不同，1802份后端输入字节/模式一致。保护全部新起始256容器、549卷、43网络，不因缺少保留的归属标签而排除；绑定当前context/endpoint/daemon ID，运行中持续检查引擎/观察器，并定期核对全部起始标识与卷身份（周期包含只读查询耗时），完成时强制复核。异常仅停止已精确绑定的自有SDK；身份不明禁止远端操作。12项离线保护检查通过，属于运行保护验证，不计产品测试数。保全核对覆盖资源标识及卷创建元数据，不读取或证明既有卷数据、业务进程状态和服务健康，也不保证外部并发操作者的行为。

本次原Integration项目在固定Linux ARM64 SDK10.0.401构建及无过滤测试通过：2189通过，0失败/跳过，完整日志/TRX保留。起始256/549/43全部标识和549份卷元数据保留，自有3容器/2卷/1内部网络已精确清理，临时数据库口令文件已删除；源码/私有81包只读，无旧卷或Docker socket挂载，无宿主端口、下载、原安装变更或自动重试。337次运行中资源观察及48263条白名单事件保留；结束容器数258，另外2个新增容器不在本轮创建绑定内，未触碰。

与前轮Console321、Domain1251、Gateway560构成相同产品/测试源码的四类本地覆盖，合计4321通过、0失败/跳过；前端类型/构建也已通过。这是两次独立冻结尝试的覆盖汇总，原`155de03`尝试仍为资源门禁停止、其中Integration未启动，不改标为四套全绿；累计共享资源保全仍incomplete，历史Unknown、前端两次环境失败、恢复失败及C08原样保留。2374份旧证据、8份只读证据、其余4370份跟踪文件及原目录14份文件/状态保留，454需求数组与旧验证对象不变，新增需求关闭0，未推送或部署；这些结果不是GitHub托管运行或生产验收。

## 前轮本地完整检查：三套通过，资源门禁停止

固定输入`155de03`执行无过滤检查。Console最终321通过，类型检查与构建通过；Domain1251、Gateway560通过，均0失败/跳过。三个成功套件合计2132，不是四套全绿，也不与旧定向62/20相加。Console先有320通过/1失败（HTTP夹具监听EPERM），更正权限后321通过但构建被pnpm副本迁移元数据阻断；仅在私有副本用已有store离线锁定重建后，完整脚本成功。两次环境失败日志保留，源码、断言、版本及锁文件未改，依赖检查未关闭，旧依赖目录未改。

Domain起始253个容器标识均保留，结束254；Gateway起始/结束容器数都是254，但缺失起始ID `044fcb6ccc18fe0197cb4866543e984c1a7f00fd574c2e69130202628c1b9f88`。该ID不属于本轮六个自有容器，缺失发生于2026-11-12 14:19:23.112046—14:26:15.856008 UTC，精确窗口events查询exit0、events空，当前inspect不存在；名称、归属、原因仍Unknown，不归因或恢复。卷549与网络43的起始标识均保留，两个已执行后端的自有资源均0/0/0。

Gateway测试进程exit0、560项通过，但保全检查失败使编排exit1并触发冻结门禁。Integration未启动，无TRX，其2189项只是此前静态投影；未使用的准备密码已删除，不自动续跑或重试。旧Unknown/incomplete不解除，并追加本次未解释的资源差异。2307份旧证据、原目录14文件/状态及五份资料之外4370份跟踪文件保持原样，全部454需求及旧验证对象保留，新增需求关闭0。

本轮是本地等效无过滤检查，不是GitHub托管运行；未推送、部署或修改远端规则。完整四套资格仍不成立，后续须先明确共享资源保全边界，再另行冻结剩余Integration执行范围，不能用旧62项代替。

## 前轮网关补验与完整CI范围准备

固定输入`b605cf1`、Linux ARM64 SDK10.0.401，原Gateway项目锁定恢复及构建通过，0警告/0错误；定向20项通过、0失败/跳过。包含5项窗口/再次发布和15项既有鉴权边界，覆盖精确起止tick、四种工作配置变化再次发布后生效、14种鉴权组合及真实等待到期准入。两个网关和后端为测试进程内HTTP服务，不是独立部署节点、SDK E2E或生产验收；原Integration62项及所有旧轮次分开保留。

私有81包离线源和源码只读，无下载、旧缓存挂载或宿主端口；3容器/2卷/1内部网络已精确清理，自有资源0/0/0。250个起始容器、549卷、43网络标识、2281份既有证据、原目录14文件/状态和五份资料外4370份跟踪文件均保留。旧恢复失败、C08、需求资格与资源Unknown/incomplete不解除。

在`b605cf1`网关补验结束时，完整候选检查尚未开始。该轮核对四套无过滤命令及预算：Console15分钟、Domain/Gateway45分钟、Integration90分钟，不改变工作流。公开main凭证影响类11项到本地48项增加37，再加清理14及Gateway窗口5，静态投影Console321、Domain1251、Integration2189、Gateway560，总4321。该数不是实际发现或通过数；后续`155de03`实际完成三套，Integration未启动，见本页最新记录。未触发GitHub运行、推送或新增需求关闭。

## 版本与事实来源

下表为当轮的历史版本口径。当前主干见 [c65a0c0 合并与复跑补记](#2026-11-19-核对pr-18-已合并main-复跑全部通过)。

| 层次 | 已核实的版本或状态 | 说明 |
| --- | --- | --- |
| [GitHub main](https://github.com/leileipei/WebAPI-Platform-Enterprise/tree/50d6fb9c71dc45f965461c04191cc2107308037c) | `50d6fb9c71dc45f965461c04191cc2107308037c` | PR #7/#8/#9在旧`5192415`后合入14份文件，涉及产品、测试、脚本、工作流及资料；新提交四项CI实际通过4265项，0失败/跳过 |
| 本地主分支 | `3774ccc7fd97a59ff4851d3a9f55179c4635c61f` | 本轮未同步新主干；原目录14份未提交文件及状态相对本轮起始记录保留，早前差异不覆盖或倒填归因 |
| 本地整合工作树 | 合并提交`e1e880c`，定向Integration输入`3d23c13`、Gateway输入`b605cf1`、完整Integration输入`62f90b4`；产品、脚本、工具、部署、依赖与工作流已对齐main，另保留六份本地测试差异 | 固定SDK401原Integration构建及48凭证＋14清理共62项通过；网关20项已在`b605cf1`通过，前三套及后续独立Integration2189已形成同源码四类本地覆盖，旧尝试仍停止、累计保全incomplete；后续资料链未公开 |
| 其他本地目录和分支 | 含未提交文档、补验资料及不同阶段的工作目录 | 不自动并入本页结论，不推断分支名对应功能未实现或已交付 |
| 持久本机安装 | 本轮未现场核对 | 当前源码不能代替镜像、维护工具、数据和健康的实际身份 |
| 生产验收 | 无本轮新增验收 | 企业 TLS/网络、HA、AMD64、容量/SLA及业务验收仍需目标环境证据 |

### 已通过 PR #5 合入的五个提交

| 提交 | 内容 | 作用范围 |
| --- | --- | --- |
| `536efe1` | 前端自动检查配置与本地验证说明 | 新增 `console` 工作流，未改变产品实现 |
| `8b75524` | 三套后端自动检查配置与说明 | 新增 `contracts-*` 工作流，未改变产品实现 |
| `b73357e` | 纠正安全能力、安装和验证状态的文档 | 不启用安全准入、不部署 |
| `00f45a8` | 修复授权迁移审计越界与 Outbox 恢复阻塞 | 三个实现文件、两个回归测试文件 |
| `7694c4a` | 将 Integration 作业总上限从 45 分钟调为 60 分钟 | 仅工作流一行；Domain/Gateway 仍为 45 分钟，产品及测试限制不变 |

两项修复的直接入口是[审计范围查询](../../src/WebApi.Infrastructure/Governance/AuditAccessQuery.cs)、[Outbox 分发器](../../src/WebApi.Infrastructure/Messaging/OutboxDispatcher.cs)与[后台分发任务](../../src/WebApi.Worker/Workers/OutboxWorker.cs)。历史审计原文保持不变，读取时逐快照校验真实环境及项目权限；单个环境恢复失败与消息分发分别处理。

## 源码能力及关闭边界

下表记录 PR #18 前的源码状态。“固定 503、网关未接线”适用于 `7626115` 等旧版本。后续接入记录见 [c65a0c0 凭证治理补记](#pr-18-合并后的凭证治理)。

| 能力 | 源码依据 | 该阶段的解释 |
| --- | --- | --- |
| API、路由、策略、应用、审批与跨环境交付 | [控制面](../../src/WebApi.ControlPlane/)、[网关](../../src/WebApi.Gateway/)、[控制台](../../console/src/) | 有对应实现；功能入口不等于全部需求或生产验收通过 |
| 普通凭证轮换和撤销 | [ApplicationService](../../src/WebApi.Infrastructure/Applications/ApplicationService.cs)、[ApiKeyMiddleware](../../src/WebApi.Gateway/Security/ApiKeyMiddleware.cs) | 保存工作配置后须再次审批发布，不能承诺即时拒绝旧 Key |
| 安全检查点/租约签发 | [SecurityLeaseIssuer](../../src/WebApi.Infrastructure/CredentialSecurity/SecurityLeaseIssuer.cs) | 入口仍固定返回 `503 security_evidence_unavailable` |
| 网关安全准入 | [GatewayApp](../../src/WebApi.Gateway/GatewayApp.cs) | 尚未接入安全状态存储及准入链路，不能宣称正式轮换硬截止已上线 |
| G01–G13 安全组件 | [独立评审记录](../evidence/governance-merge/p2-4-crypto-review.md)、[数据字典](../credential-security-data-dictionary.md) | 历史合并与附条件评审保留；不能由表结构、组件或测试存在推导生产路径启用 |

现行部署条件、节点证明和 503 排查见[凭证安全操作手册](credential-security-operations.md#治理启用条件)。完整资料按[总目录](../README.md)和[运维目录](README.md)查阅。

## 固定版本验证

以下按固定输入分开记录：整合后的离线Node24项、独立SDK401清理14项、`555cd4e`离线恢复失败，以及补齐私有离线源后`3d23c13`的原Integration构建与62项定向通过。最后一轮执行真实本地HTTP/PostgreSQL和子控制面进程；截至该轮未升级原安装或运行完整候选CI；随后Gateway20项复验见下，各轮不相加。

| 输入与记录 | 实际结果 | 不能外推的结论 |
| --- | --- | --- |
| `3d23c13`原Integration项目及定向62项 | 固定SDK10.0.401、Linux ARM64，锁定恢复成功；原项目构建0警告/0错误；48项凭证＋14项清理共62通过，0失败/跳过，完整TRX保留 | 包含4项跨进程撤权顺序和原项目内14项清理验证；不是全部Integration用例、网关20项、全量CI、浏览器或部署验收。81个离线包的核对是输入准备，不算额外测试 |
| `555cd4e`原Integration及定向62项的冻结尝试 | 固定SDK10.0.401实际启动；离线恢复报NU1101/NU1102，涉及8个包/版本。恢复失败，构建未开始、测试执行0，无TRX | 计划48项凭证＋14项清理不是已执行数；通过/失败/跳过数不授予，不能写成62项测试失败。已停止且无自动重跑，不改锁文件或改用旧版本 |
| `e1e880c`三份清理源码的独立测试项目 | 固定SDK10.0.401、Linux ARM64、Microsoft.NET.Test.Sdk18.10.1、xUnit2.9.3、VS适配器3.1.5；14通过、0失败/跳过，完整TRX保留 | 编译清理支持及两份测试类，没有最小断言适配器；不是原Integration项目构建或48项回归。单个无网络容器、依赖/源码只读、无新增卷或网络，工作负载校验提示保留且未更新 |
| 本地整合候选，输入`41c84ba`与`50d6fb9` | 备份/兼容性离线Node测试24通过、0失败/跳过；TypeScript检查与Vite构建通过，保留大chunk提示 | Node24.22.1及已有依赖，无下载；模拟命令调用与私有临时目录，不是实际备份、HTTP或固定401后端验收 |
| 最新 main `50d6fb9`，push触发；[Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42995380808)、[Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42995381080) | Console321、Domain1251、Gateway555、Integration2138，合计4265通过，0失败/跳过；类型检查与构建通过，保留大chunk提示 | 四项均实际执行且日志head一致；新增10项项目计数回归，不包含本地六份测试改动，不能代替固定401清理修复复验 |
| 历史 main `5192415`，push 触发；[Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42877359801)、[Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42877359762) | Console 321、Domain 1251、Gateway 555、Integration 2128，合计4255通过，0失败/跳过；类型检查及前端构建通过 | 该提交四项均实际执行，非路径跳过；与新旧主干结果分别记录，不代表完整需求或生产验收 |
| 合并后 main `3774ccc`，push 触发；[Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42839001626)、[Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42839002248) | Console 321、Domain 1251、Gateway 555、Integration 2128，合计 4255 通过，0 失败/跳过；前端类型检查和构建通过 | 是该提交在托管 runner 上的四套检查，不代表 E2E、AMD64 或生产验收 |
| PR 修正候选 `7694c4a`；[Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42828796307)、[Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42828796227) | 同样 4255 通过，0 失败/跳过；之后才合并 | PR 与 main 是两次独立验证，不相加为一个总数 |
| [前端首批](console-ci-phase1.md)，`536efe1` | 321 通过，0 失败/跳过；类型检查与构建通过 | 本机 macOS 结果，不是 GitHub runner 结果；SSR 端口及大 chunk 告警保留 |
| [后端第二批](contracts-ci-phase2.md)，配置阶段产品基线 `7626115` | Domain 1251、Gateway 555、Integration 2115，合计 3921 通过，0 失败/跳过 | 固定 SDK 10.0.401、Linux ARM64 容器；Integration 本身耗时 34 分 21 秒 |
| 本地代码 `00f45a8` 的 P2 修复回归 | 50 通过，0 失败/跳过；含 13 个新增回归场景 | 定向验证，不是修改后全量重跑 |
| 同一 `00f45a8` 的关联路径复核 | 29 份源码检查；通知、凭证、导入和流水线相关 94 项通过，0 失败/跳过 | 有限范围复核，不是全仓库安全审计 |
| [网络策略固定交付](../evidence/network-policies/2026-11-10-c946bbb/delivery-index.md)，`c946bbb` | 五组 4540 通过；SDK E2E 1 通过；[45 项工件清单](../evidence/network-policies/2026-11-10-c946bbb/delivery-manifest.json) | 属于该固定版本，不改标为本地修复后的完整验收 |

50/94 项的原日志在本地忽略目录保存；修复对应的回归入口为[审计测试](../../tests/WebApi.Integration.Tests/AuditPermissionMoveScopeTests.cs)与[分发隔离测试](../../tests/WebApi.Integration.Tests/OutboxFailureIsolationTests.cs)。最新`50d6fb9`的4265项、历史`5192415`与`3774ccc`各自4255项均有独立日志；不改写旧记录，也不与本地定向或离线结果相加。

## GitHub 实际状态

- 最新main为`50d6fb9`，开放PR为0。[PR #7](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/7)加入项目资源计数与10项集成用例；[PR #8](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/8)保留冷备份中的只读代理并禁止因配置差异自动重建已有容器；[PR #9](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/9)将Integration作业上限设为90分钟、输出超限测试的调用期限从2秒改为已有5秒上限。其余后端作业仍45分钟，未改变产品输出预算。
- 新main公开需求台账仍为36已关闭/40部分/18缺失/360待复验，blob与此前`5192415`相同。三项公开新增资格来自已有`c946bbb`证据；原复核33/40/18/363保持原样。本轮不新增关闭，项目计数的代码进展另列，不能把旧静态缺口全部视为当前缺失。

- PR #5 已合并。2026-11-12只读读取确认 `main` 的 `protected` 为 `true`，`console`、`contracts-domain`、`contracts-integration`、`contracts-gateway` 四项状态检查均列为必需，接口报告 `enforcement_level: everyone`。规则集为空属于前次观察，本轮未重读规则集；完整保护接口返回403，未能核实完整配置，没有写入远端规则。
- [前端工作流](../../.github/workflows/console-ci.yml)和[后端工作流](../../.github/workflows/contracts-ci.yml)已公开，修正后的 PR 及 main push 检查均完成。Console 使用 `ubuntu-24.04`，后端三套使用 `ubuntu-24.04-arm`。
- 首次 [Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/42820580697) 的 Integration 因超过 45 分钟作业上限被取消，无完整测试汇总；该次不算通过。经明确授权追加 `7694c4a` 后，PR Integration 测试耗时 55 分 9 秒，main 为 52 分 44 秒；两次均在 60 分钟作业上限内完成。测试耗时不等于整个作业耗时。
- 新main的Integration测试耗时53分59秒，使用90分钟作业上限；本地整合已采用同一工作流，保留原60分钟固定记录。`437b7d8`的Contracts运行记录为cancelled，未读取其失败/取消原因，不计为通过，也不推断原因。
- [主干保护方案](github-quality-gates-proposal.md)中的真实运行及四项必需检查均已有实际记录；PR 入口、分支新鲜度、审批、强推/删除和管理绕过等完整设置仍未由本轮分支摘要接口核实，不能推断整份提案已经实施。
- 原批准范围的五个提交、21 个文件已发布并合入。本聊天后续资料链及原始本地日志未推送；PR #6及后续三项PR是另行公开的进展，不归因于本聊天发布。本轮GitHub部分仅作只读核对，本地完成整合与离线检查；不推送、修改规则或部署。

## 目前进度与下一步

当前处于核心实现、CI和局部回归已具备，需求对齐与完整验收未完成的阶段，不能给出可靠完成百分比。新main项目列表已实现按权限展示环境数、API数及项目应用数，对应P04-C03/C04/C05；包含停用资源，组织共享应用不计入项目应用数，无读取范围返回null，只有环境范围时不暴露项目级业务计数。10项HTTP集成用例已进入主干CI，本轮未做新界面验收，不调整台账资格。冷备份修复也不构成此前共享容器缺失的因果解释，Unknown仍保留。

固定主干已整合，原Integration项目及定向62项的固定SDK401复验现已完成。准备时发现旧种子与宿主缓存合并只覆盖74/81，另从已存在的项目计数缓存取得7个缺失版本，复制成独立私有离线源；81包身份及NuGet内容哈希均匹配21份锁文件，实际SDK401锁定恢复也通过。没有下载或改旧缓存，`555cd4e`的恢复失败原样保留，不改标为通过。

Gateway20项、`155de03`三套无过滤检查及后续`62f90b4`独立Integration2189项均已分别保留。原尝试因资源差异停止的资格不改标；接下来审查公开差异，并补浏览器窗口更新、实际部署节点及逐项需求验收。既有Unknown及累计保全incomplete保持，新增需求关闭0，不代表整个项目或生产验收完成。

此前已完成源码层的两项 P2 修复、两批 CI 接入、PR 全量验证、主干合并及主干四套复跑。2026-11-11 对固定`3774ccc`完成[454 项需求追溯与 58 项历史缺口的静态复核](requirements-current-review.md)：当时50项有实现或呈现差距、6项缺针对性验收、1项需澄清语义、1项与发布模型冲突；该统计未对新main全部重算。随后核对23个重点单元，完成39项本地离线测试及20方法/26用例的隔离HTTP/PostgreSQL定向回归，均零失败/跳过；从固定源码构建临时镜像，完成17个1440px真实页面检查点，五组场景部分实测通过，完整验收仍待补齐；首次测试启动遗漏参数的失败及待核验标记保留，测试服务已停止。

随后继续凭证页面补验：12个执行检查点中11个通过、1个一小时期限读回失败，另保留1条提交前表单记录。一次性展示与风险门禁部分实测成立；日期自动化填写未提交到表单状态的失败保留，唯一新测试凭证已撤销、无API授权。临时服务再次停止，原4枚凭证未变。

后续7个不提交凭证写入的页面观察全部通过，覆盖重登录不重显、真实日期按键后的取消保护、焦点循环及只读直接链接门禁；该阶段仅验证未提交表单；C08失败保留。原目录14份摘要相对该阶段起始记录未变，早前4份资料差异继续保留。LKG 管理视图缺口的分类已据源码更正。未新增需求验收关闭，不能将上述完成项表述为整个项目已交付。

随后完成自定义一小时有效期的实际保存验证：北京时间2026-11-11 01:55—02:55，两个读取接口与刷新页面一致，差值3600秒；仅创建1枚并立即撤销，最终修订2且窗口不变。4个定向检查点通过，C08原失败及37份历史证据不改，新增需求关闭仍为0。更多时间边界、窗口更新及完整权限矩阵不在该成功样本内。

随后补验14个有效期接口边界，14个通过：5种无效窗口在创建和影响预览接口均明确拒绝，4个合法跨日/偏移样本仅做只读预览。没有新增或修改凭证，原失败及一小时保存成功的55份历史证据不变。该14项检查阶段未做跨日/时区实际保存，后续跨日结果另见下段。本轮自有服务已停止，另发现1个不在本次自有清单中的起始容器标识缺失、原因Unknown；该资源未被恢复或归因，不能宣称全部资源原样保留。

随后按明确确认完成北京时间跨日和UTC跨日两项实际保存验证，各3600秒，创建后两个接口及刷新页面一致，逐枚立即撤销且最终均为修订2。66份历史证据、C08失败与既有资源Unknown保持不变；本轮未新增非自有资源缺失，自有测试服务已停止。该结果只覆盖未来窗口的保存与读回，尚未等待未来生效/到期或验证完整时区、窗口更新及权限矩阵。

随后完成已有六类身份的48项凭证接口权限检查，48项通过；允许11次读取/预览、31次授权拒绝、2次过期修订拒绝、4次授权后无效窗口拒绝。未新增账号或凭证，4个应用/8枚凭证及身份权限Scope均未变，98份历史证据与Unknown保留，临时服务停止。它不替代有效写入、完整角色/Scope或数据面验收。

随后在临时隔离fixture上完成另6个Integration方法/7个具名用例，7通过、0失败/跳过，覆盖通用Scope与窗口更新风险门禁。三个窗口更新用例主要断言HTTP成功，未新增持久化读回断言；凭证专门的manage加只读Scope身份、完整页面及数据面验收仍待补齐。自有资源清理为0，起始207容器/508卷/39网络均保留，111份历史证据与原失败/Unknown不变。另核对PR #6公开的5个c946bbb工件及3张截图，没有新增登录/SSO执行或需求关闭。

随后补齐三个窗口更新场景的独立GET和PostgreSQL读回，以及可管理凭证但只有只读Scope时的创建、预览和更新拒绝。凭证影响整类14项通过、0失败/跳过，仅一份本地测试文件变化；原CI仍对应原提交。拒绝后凭证数量、有效期及应用/凭证修订均未改变。自有资源已清理，132份历史证据、C08和原Unknown保留，新增需求关闭0。完整页面、发布及网关生效验收仍待补齐。

随后完成5个新增网关用例及15个既有回归，20项全部通过。可控时钟验证两节点精确生效/到期边界；延长、缩短、推迟和撤销保存后原快照及两台网关仍执行旧配置，fixture再次审批发布并应用后才按新配置改变结果。另保留既有真实约5秒到期测试结果。该隔离双网关验证不代替浏览器、实际部署节点或生产验收。142份历史证据、4004份受保护文件和原目录14份文件/状态未变，自有资源清理为0，原失败与Unknown保留，新增需求关闭0。

随后补验5类身份×3种合法凭证操作，15个新组合及原14项回归全部通过，整类29通过、0失败/跳过。项目级可写及无app.read的管理者可安全写入，环境级范围不扩大为应用管理；无Scope或无管理权限的合法请求被拒绝。实际使用事实先证明可读，再验证无app.read时更新响应不返回LastUsedAt。成功写入的持久化/修订/审计，以及预览/拒绝后窗口、数量、状态及应用/凭证修订不变均已核对。152份历史证据、原失败和Unknown保留，临时自有资源已清理，新增需求关闭0；15个组合不代表完整权限矩阵。

随后新增4个凭证范围并集和3个预览后撤权用例，原29项同时回归，整类36项全部通过。项目可写可覆盖凭证但不扩大到组织；环境/其他项目可写不提升为应用写权限。已拿到影响预览后失去管理权限、全部范围或项目范围，旧确认信息也无法提交更新；原窗口、修订、审计及已存发布快照均按断言保持不变。164份历史证据、原失败与Unknown保留，自有资源已清理，新增需求关闭0。

随后补验4个真实HTTP并发撤权顺序，原36项同时回归，整类40通过、0失败/跳过。锁表确认同一治理锁有1个、再2个等待请求后放行：撤权先完成则更新403，更新先完成则只保存/审计一次，随后撤权仍拒绝后续更新。窗口、修订、治理审计及原发布快照均已按顺序核对。仅覆盖同一fixture身份的四种受控顺序，不代表全部竞态；180份历史证据、原失败和Unknown保留，自有资源已清理，新增需求关闭0。

随后新增4项双身份并发用例，原40项名称/参数均保留并回归，整类44通过、0失败/跳过。独立管理员与写入用户使用不同ID和Cookie，管理员无credential.manage，目标用户无平台管理角色；两种撤权在两种顺序下均符合预期，治理/凭证审计分别归属正确用户，管理员原权限和范围未被牵连。192份历史证据、原失败和Unknown保留，临时自有资源清理完毕，新增需求关闭0；跨进程/缓存、崩溃和页面/部署验收仍待独立证据。

随后补验4项真实跨进程用例，原44项回归通过，整类48通过、0失败/跳过。原进程管理员与另启dotnet控制面进程中的旧会话共享临时数据库；PID/监听地址不同，锁表确认子进程专属数据库连接确在等待。两种撤权顺序、后续拒绝和审计归属符合预期，子进程及私有目录已清理。204份历史证据、原失败和两个既有资源Unknown保留；另新增1个起始共享容器缺失、原因Unknown，自有资源剩余0，保全资格为不完整，未恢复或归因，新增需求关闭0；这不是多机HA、共享Cookie故障切换或实际部署验收。

随后离线修复子进程退出/清理竞态：旧逻辑9场景中2通过7失败，修复后9通过；释放进程与清理目录分别记录，只有确认退出才容忍停止竞态，失败后可重试。独立本机SDK10.0.403和最小断言适配器的结果单列，项目10.0.401未变，原48项仍绑定b4ef092且未重跑。本轮无Docker/数据库/HTTP现场操作，220份历史证据、原目录14文件及既有Unknown/保全不完整资格保持不变，新增需求关闭0。

随后补验原生System.Diagnostics.Process与真实私有目录：4项生命周期检查加1项准备失败回归、原9项回调场景，共14项离线通过。准备失败的新增回归先复现13通过1失败，修正测试准备分支后14通过，原13通过及失败记录保留；三例实际自有子进程的退出、释放和目录删除已核对。仍为独立SDK403/最小适配器，固定401/48项未重跑；270份历史证据、4008源码及原目录14文件不变，既有Unknown和保全不完整资格不变，新增需求关闭0。

下表保留该轮历史待办口径。凭证安全准入的当前实现见 [c65a0c0 凭证治理补记](#pr-18-合并后的凭证治理)。

| 未完成项 | 当前依据与处理边界 |
| --- | --- |
| 候选验证与公开 | `23136fb`已公开至PR #10，首轮GitHub三项通过、Integration1失败，main未合入；旧本地4321保留但不能替代远端失败。本地另有未运行的计时诊断补丁，追加范围待确认 |
| 验证资格与目标环境 | 后续独立原Integration2189项已完成，不由旧62项代替；主干4265项仍只绑定公开main，本地4321不代表浏览器、部署节点、HA或生产验收 |
| 共享资源差异 | 原两个Unknown、b4ef092阶段新增Unknown及前轮`044fcb6…`继续保留；只读扩大查询及日志未解释名称/归属/原因，新Integration256/549/43保全通过不回填旧缺失，累计保全仍不完整；不自动恢复或归因 |
| 主干完整规则核对 | 四项必需检查已只读确认启用；其余 PR/审批/严格同步/强推等配置仍需完整管理接口核实 |
| 资料公开同步 | 已获确认的36提交/60文件公开至PR #10；本地新增诊断未追加，原目录14份内容未包含。历史“未公开”仍绑定原验证时点，不回写 |
| 凭证安全准入 | 签发入口仍关闭、网关准入未接线；既有设计与组件不能代替生产路径验证 |
| 需求逐项验收 | 454项追溯及328/126引用差异属于固定`3774ccc`复核。新main三个项目计数ID已有实现和CI，完整界面验收及其余差距仍需复核；历史资格保留，不换算完成百分比 |
| 实际安装与生产验收 | 本轮未升级；目标环境身份、TLS/HA/AMD64、容量及业务验收仍需各自证据 |

此前独立SDK401清理测试前后只读核对250个起始容器、549个卷和43个网络的标识，全部保留；唯一自有无网络容器已移除，无新增卷或网络。测试执行期间4375份跟踪文件均未变；随后只更新五份资料，其余4370份文件、373份历史证据及原目录14份文件/状态与当时起始摘要一致。它不解除b4ef092新增或更早的资源Unknown，累计保全仍不完整。

此前`555cd4e`的Integration准备尝试仅创建3个自有容器、2个卷和1个内部网络，无宿主端口；依赖种子和源码只读，没有外部包源。恢复失败后按精确归属清理，自有资源剩余0，250/549/43个起始标识全部保留，随机密码文件已移除。404份旧证据与原目录14份文件/状态未变，五份资料之外4370份跟踪文件未变；没有新增需求关闭，旧Unknown不解除。

此前只读诊断区分两个范围：旧种子实际报告8类包/版本缺口；宿主缓存对21份锁文件共81个包版本，38个归档与其摘要旁文件一致且缓存元数据contentHash匹配锁文件，43个未找到包文件。该阶段未重算NuGet内容哈希或重新restore，也不能将宿主缺43推断为旧卷同样缺43；后续补齐与实际复验另列。

后续通过本机只读卷映射核对既有缓存，旧种子66、宿主8、项目计数缓存7个版本组成完整81包离线源；使用已安装SDK403的NuGet.Packaging库核对包身份及规范化内容哈希，工具只验证输入，不代替SDK401产品构建。新尝试仅挂载私有包副本和冻结源码，创建3容器/2卷/1内部网络，不发布宿主端口；62项后子进程目录0、自有资源0/0/0，起始250/549/43标识均保留。2249份此前证据及原目录14份文件/状态未变，所有旧Unknown与累计保全incomplete保留。

此前恢复阶段仅自身control-plane因代理信任同步替换为同镜像容器，其余195个起始容器、508个卷和38个网络均保留。原目录14份文件相对更早摘要已有4份资料差异，来源与时间未确认，本次不覆盖或归因。原4192未升级，旧资源Unknown及迁移失败标记保留。

## 历史记录与待处理项

- [需求台账](../evidence/work-package4/requirements-status.md)的 454 单元及其原关闭状态属于历史基线，不能直接换算当前项目完成率。其他目录中的未提交补验不能冒充 GitHub 已收录的事实。
- [G14 故障矩阵](governance-g14-fault-matrix.md)、原失败及 `Unknown` 保持原版本和原资格；第 2 包暂停状态不因本轮整理解除。
- 原 4192 安装记录从[运维目录](README.md)查找；仅凭源码提交或旧 `Ready` 记录不能推断今天的运行状态。
- 四个旧 ZIP 下载入口的文件当前缺失，已改成不可用的历史包名；历史归档和计划中其余失效引用在[资料清单](../documentation-index.json)登记，不补造文件。
- 旧资源清单中的一个历史容器缺失，原因及发生时间未确认；后续关联验证以自己的起始清单核对 185 个容器、473 个卷和 36 个网络均保留，不倒填旧清单。


## 2026-11-21 PR #23、#24 合入与主线复跑

PR #23 于 2026-11-21 21:07:31（北京时间）合入 `3b8a672`。PR #23 的主线复跑和 PR #24 的四项必需检查均通过后，PR #24 于 2026-11-21 22:19:19（北京时间）合入 `323e0dc`；合并提交与受测候选 `404321b` 的文件树一致。[PR #23](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/23) · [PR #24](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/24)

| 验证 | 提交 | 完成时间（北京时间） | 通过 | 失败 | 跳过 | GitHub Actions |
| --- | --- | --- | ---: | ---: | ---: | --- |
| PR #23 合并后 main | `3b8a672` | 2026-11-21 22:17:27 | 5,204 | 0 | 0 | [Console](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44907282212) · [Contracts](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44907282252) |
| PR #24 合并前必需检查 | `404321b` | 2026-11-21 22:18:25 | 5,204 | 0 | 0 | [Console](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44907548884) · [Contracts](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44907548907) |
| PR #24 合并后 main | `323e0dc` | 2026-11-21 23:26:03 | 5,204 | 0 | 0 | [Console](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44913320422) · [Contracts](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44913320430) |

三轮均为首次执行通过。每轮通过数为控制台 468（Python 94、运行工具 35、前端 339）、Domain 1,426、Gateway 639、Integration 2,671。合并后的主线四项复跑绑定 `323e0dc9f4066570b0c050097bb318a288ba758a`。P12 的批准依据及实际生产状态见本页对应记录。

## 2026-11-22 PR #25 合并后的主线复跑

PR #25 于 2026-11-21 23:31:43（北京时间）合入 `39bf3f1ee518c1d7da399cf58f01841b8fb32d3b`。合并提交与受测候选 `7469dd6505c4bb8cd150a41065e3d43f1e57c96f` 的文件树一致。两条 `main` push 工作流首次执行即通过，最后一项于 2026-11-22 00:40:27（北京时间）完成。四项必需检查合计 **5,204 项通过、0 项失败、0 项跳过**。[PR #25](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/25) · [Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654355) · [Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654305)

| 必需检查 | 通过 | 失败 | 跳过 | GitHub 作业 |
| --- | ---: | ---: | ---: | --- |
| `console` | 468 | 0 | 0 | [作业 136892703960](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654355/job/136892703960) |
| `contracts-domain` | 1,426 | 0 | 0 | [作业 136892703878](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654305/job/136892703878) |
| `contracts-gateway` | 639 | 0 | 0 | [作业 136892703648](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654305/job/136892703648) |
| `contracts-integration` | 2,671 | 0 | 0 | [作业 136892703889](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44919654305/job/136892703889) |


## 2026-11-22 PR #26 合并后的主线复跑

API 授权矩阵与逐项验收由 PR #26 于 2026-11-22 04:30:29（北京时间）合入 `13a7724f3ddd8b97bd27ae4289cbae936e34c8ab`。合并提交与受测候选 `6a6a07382e855c5123471cca50bd1f1376cc4571` 的文件树一致。两条 `main` push 工作流首次执行均通过，最后一项于 2026-11-22 05:35:40（北京时间）完成。共 **5,225 项通过、0 项失败、0 项跳过**。[PR #26](https://github.com/leileipei/WebAPI-Platform-Enterprise/pull/26) · [Console CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638533) · [Contracts CI](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638524)

| 必需检查 | 通过 | 失败 | 跳过 | GitHub 作业 |
| --- | ---: | ---: | ---: | --- |
| `console` | 475 | 0 | 0 | [作业 136975295350](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638533/job/136975295350) |
| `contracts-domain` | 1,426 | 0 | 0 | [作业 136975295167](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638524/job/136975295167) |
| `contracts-gateway` | 639 | 0 | 0 | [作业 136975295464](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638524/job/136975295464) |
| `contracts-integration` | 2,685 | 0 | 0 | [作业 136975295250](https://github.com/leileipei/WebAPI-Platform-Enterprise/actions/runs/44946638524/job/136975295250) |

第 21 页 11 项需求的隔离验收证据见[权限矩阵验收记录](../evidence/product-acceptance/2026-11-21-permission-matrix/README.md)，当前逐项状态以[454 项台账](requirements-acceptance-current.json)为准。
