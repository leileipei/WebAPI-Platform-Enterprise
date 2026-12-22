# 真实观测与告警运行手册

本手册记录当次本机 Linux ARM64 业务链路与桌面 UI 交付；4180/4181、首期源码包及未重配原控制面数据源均为当时记录，不代表当前安装身份。当前代码与安装状态见[当前项目状态](current-project-status.md)，历史验收资格不因本文整理而提升。浏览器只访问Control Plane，不持有源凭证。

## Tempo 内存与查询复验

本机安装和独立观测栈均为 Tempo 单独设置 `GOMEMLIMIT=420MiB`。容器内存上限仍为 768 MiB。Go 运行时按软目标管理内存，容器仍需为查询峰值、页缓存等留出空间。现有容器需在维护窗口按新配置重建后才能生效。

`./scripts/check-observability.sh smoke` 通过 Collector 写入两组共 24 条带前导零的追踪，按应用和后端交替查询最近一小时。检查回执中的 `tempoQueries`，应有 12 次查询、144 次详情匹配和 `sameProcess=true`。对已有数据的站点，另需在隔离副本上观察驻留内存、查询延迟、采集丢失和容器重启情况。若发生内存耗尽，保留退出码及 `OOMKilled` 记录并暂停切换。

## 构建与可销毁验证

需要Docker Compose、Node22+与pnpm，后端固定SDK10.0.405/Runtime10.0.16由镜像提供。前端在console执行pnpm install --frozen-lockfile，然后从工程根目录执行 scripts/check-console.sh（可用WEBAPI_NODE/WEBAPI_PNPM指定工具路径）。迁移包含原核心加告警增量，无演示规则或自动扩大原管理员权限。

工程根目录的验证入口：

```bash
./scripts/check-observability.sh smoke
./scripts/check-observability.sh e2e
./scripts/check-observability.sh faults
./scripts/check-observability.sh browser
```

smoke是合成OTLP协议证据；e2e是真实发布、业务请求和三源/规则闭环；faults在完整e2e基础上停止和恢复实际容器，检查代理、发布/回滚/LKG和租约接管；browser保持该随机夹具供浏览器操作。不得并发执行后端构建，因为共享bin/obj。不得设置WEBAPI_OBS_EXPECT_EMPTY或WEBAPI_OBS_ONLY_BOUNDARIES后把调试命令当完整验收。

browser输出本次observability-context.json位置，文件含各随机loopback入口；同目录context.json包含临时业务对象ID，password是0600合成临时账号密码（不要输出到共享日志或截图）。临时管理账号e2e-admin，独立审核账号e2e-approver/e2e-security；不是原持久local-admin。在浏览器使用本次console入口，按需要把查询窗口缩为已收录范围：新栈的1h包含缺历史，Partial是正确表现。结束只删除这个随机目录的browser.wait，等待父脚本退出并核验cleanup。不要删除整个.runtime或其他项目。

脚本使用随机项目标签webapi-enterprise-e2e-observability-<UUID>、预分配本机端口、独立PG/Redis/LKG及源卷、0600秘密。正常EXIT清理精确本项目；Compose无效overlay时使用同一精确标签后备，卷额外受已知名称白名单约束。若终端被强杀，先核对该次UUID及docker项目标签，再仅清理该项目容器/网络/已知卷及其合成秘密；禁止全局prune、删除全部e2e或触碰持久数据。最终需容器0、卷0、秘密文件0；退出失败不能据ready或局部PASS宣称验收通过。

## 实际部署配置

部署使用同一网络中可达的Collector/Prometheus/Loki/Tempo地址，或分别提供明确可达的内网地址。配置来自服务端，不接受浏览器URL或原生查询。镜像摘要固定在deploy/images.lock.json；compose.observability.yml是单进程本机配置，Loki/Tempo各1GiB tmpfs，不可当作生产持久栈。

|服务|配置|
|---|---|
|Gateway|Observability:Enabled=true；CollectorEndpoint；IpHmacSecretFile；TraceSampleRatio；可选CredentialSecretFile|
|Control Plane|Enabled=true；PrometheusUrl/LokiUrl/TempoUrl；IpHmacSecretFile；CursorSigningSecretFile；TraceSampleRatio与Gateway一致；Alerts:IntervalSeconds和QueryDelaySeconds与Worker一致；可选CredentialSecretFile|
|Worker|Enabled=true与PrometheusUrl等源配置；Alerts:IntervalSeconds/QueryDelaySeconds/LeaseSeconds/MaxConcurrentEvaluations|
|所有配置|JSON用冒号层级；环境变量用双下划线，例如Observability__Enabled|

IP HMAC与游标签名文件分别为至少32字节随机值的标准Base64文本，文件权限0600，挂载只读；节点注册秘密独立且唯一。不要复用真实业务凭证作为采集密钥，不把秘密写入源码/URL/截图。CredentialSecretFile是可选源Bearer文本；此本机无鉴权源只绑定127.0.0.1，目标企业部署必须另验TLS、认证与网络控制。

默认Gateway队列2048、每批最多512、批等待1000ms、指标导出15000ms、根Trace采样0.1；合法QueueCapacity1–2048、BatchDelayMs10–5000、MetricExportIntervalMs100–60000、TraceSampleRatio0–1。指标和日志不随Trace采样削减；远端父节点采样决定仍有效。不能因100%本机采样声称每条企业日志均有Trace。

默认Worker槽15秒、源查询延后30秒、租约30秒、并发4；合法范围分别1–60/0–120/15–120/1–16。多个Worker共用同一PG并使用一致设置；PG时钟决定slot与过期。业务发布/Outbox与告警评估/静默到期是独立循环。

规则试算读取 PostgreSQL 当前评估槽，后台使用其认领的槽。两者均从槽起点减去查询延迟，再按规则窗口长度向前取数。本地运行时可通过 `Alerts__IntervalSeconds` 和 `Alerts__QueryDelaySeconds` 同时配置控制面及 Worker。

## 源异常、队列与覆盖

普通源查询超时/超8MiB/协议失败503 observability_source_unavailable，返回安全sourceType与重试信息；UI清除旧数值/详情，恢复后重新查询。监控、API详情、日志和Trace每30秒自动重验固定查询窗口，服务端权限或范围撤销后清除结果；会话刷新失败也不能继续展示旧值。API/应用后端健康维度暂不支持，显示—。无权限403/资源404/Scope停用409不是源异常。规则只读测试源故障返回200 Unknown，必须检查EvaluationState/Condition而不是只看HTTP200。

Collector不可用不阻断代理；队列满丢弃遥测，webapi_telemetry_dropped_total、webapi_telemetry_export_failures_total及webapi_telemetry_last_loss_timestamp_seconds提供诊断。三信号预先导出零基线，首次丢失时间使短中断也可识别。修复网络/凭据/源容量并检查webapi_telemetry_last_observed_timestamp_seconds是否持续推进。启用节点的Ready/NotReady/Degraded均期待采集，缺节点或45秒过期显示Partial；不得通过忽略故障节点制造完整覆盖。首尾与15秒离散的中间年龄检查不能代替毫秒级SLA。

已有缺口在相应历史窗口中保持Partial，当前采集恢复不补造丢失日志或Trace。Prometheus近似增量、histogram估计与逐请求账本不同。没有启用采集节点为NoData，不是空集合完整。大批量同纳秒Loki关键词格式化查询可超过10秒应用预算而503；缩小时间/资源范围，不能据本机5k边界查询宣称容量通过。

日志下一页使用绑定范围与固定end的签名游标；超过源5000条或同纳秒64边界ID不能完整翻页，明确truncated且停止nextCursor。导出当前过滤CSV，截断与掩码保留。IP密钥轮换改变精确HMAC过滤覆盖期，需向使用者说明旧期不可由新密钥匹配。

## 持续告警与人工处理

Collector接收200不证明日志/Trace已持久化。必须保留collector.yaml内8888的内部诊断reader及prometheus.yaml中的webapi-collector-diagnostics job；发送失败/拒绝/入队失败和诊断采集中断使对应信号Partial。共享Collector缺环境归属时保守影响所有查询环境，短暂重试失败也可能标为Partial；独立Collector可缩小影响。

源Unknown/缺样本中断Pending，下一次有效true重新开始forSeconds；Firing在Unknown保持原事件并标数据状态，不当Recovered。采集完整新鲜时RPS=0为Known，低流量规则可成立，高流量规则可恢复；比例/时延无样本仍Unknown。默认只评估当前槽，不补追历史槽。规则宽范围逐Active环境独立评估，未来环境也纳入，不放宽Scope。

Ack保留故障事件；Silence15m/1h/4h/24h必填原因，到期由独立DB时钟循环推进一次transition/审计。Silenced期间真实恢复仍Resolved。人工Resolve进入SuppressedUntilRecovery：持续true不重复创建，只有处理后的有效false解除抑制，之后新true达到forSeconds生成新occurrence。旧观测不能提前解除抑制。

修改名称/通知只增加revision，不清空逻辑评估。逻辑/Scope/目标/级别/持续或启停改变会推进logic_revision并结束旧逻辑活动事件；先看确认面板影响。提交需If-Match，412保留输入并显式采用新版本，不自动重试覆盖。事件revision用于生命周期命令并发；最新评估元数据由行锁/lease token保护。

Worker停机超过2个槽间隔显示Unknown，保留历史有效观测但当前值/条件为空。重启允许PG租约过期后接管，旧进程迟到不能改新token或已禁用规则。不要直接编辑lease/event表“修复告警”；用规则/事件管理命令保留审计。

站内告警中心使用持久 PG 事件。当前 Email/Webhook 已有投递、尝试记录与重试，需平台渠道配置及受控部署策略；规则不接受任意 URL 或密钥。EnterpriseIm 仍仅意向。Accepted 仅表示传输端接受，不是最终到达或已读；渠道条件与状态见[数据字典](../observability-data-dictionary.md)，目标环境验收边界见[通知恢复手册](notification-approval-recovery-runbook.md)。

## 证据与交付边界

verification.json是最终门槛；fault-run.json保留独立完整故障项目和零清理结果。browser-qa.json记录真实六页1440px、正常错误0、故障会话分开及精确清理。UI协议测试证据与真实源证据分开命名。Domain49/API184/Gateway25/前端35是Task14结果，最终审查修正后的新增计数见final-review和verification。

本机短E2E设置：窗口60/持续4秒/槽2秒/延后5秒/租约30秒/导出1秒/采样1/队列64；原阈值错误>0.05/P95>1000/健康>0保留。300/600/120秒原持续语义用领域时钟验证，未实际等长运行。在该次验收中，生产TLS/容量/SLA/HA/持久7天/AMD64/企业数据库备份恢复/企业端点/外部通知均未验收；后续本机通知验收不能提升为企业端点或生产验收。

用 `bash scripts/package.sh observability <源码提交>` 打包。回执单独封存时，可加 `--evidence-revision <证据提交>`。ZIP 的 `enterprise/` 保存所选源码、锁文件、迁移、配置、手册、原有证据和用该提交重建的静态页面。单独指定的验收材料位于 `package-evidence/`。

打包先在临时目录内生成和校验 ZIP，再以内容 SHA-256 命名归档，最后原子替换清单。下载端按同一份清单的 `file` 字段取包，旧清单仍可读取先前的完整版本。构建固定使用 production 模式。验包会从指定源码独立重建前端并对照全部静态文件，需提前安装对应锁文件的依赖。原版已封存清单可直接对照 Git 中的归档。

`deliverables/manifest-observability.json` 的 `sourceRevision` 标识打包源码。`acceptanceEvidence` 中，`revision` 是读取回执及附件的提交，`receiptRevision` 是最近一次修改该回执的提交，`testedSourceRevision` 是被测产品提交。清单列出回执、附件、静态文件和 ZIP 的 SHA256。打包器核对三源闭环、基线故障、浏览器、最终审查与封存前回执，并对照被测提交的产品代码、依赖、部署、测试脚本和夹具。仅补录封存记录可沿用同一产品的验收。

重新验收时，使用干净的独立检出，分别保留 e2e、faults、browser 各随机项目的运行回执。每次收尾写入该项目目录的 `verification.json`，原始场景结果保存在同目录的 `observability-evidence/`。正式证据将本次故障场景产生的 `faults.json` 原字节另存为 `faults-run-output.json`，在 `baselineFaultEvidence.fixtureFile` 引用该附件。故障、浏览器、权限变化、采集丢失和独立审查记录都需要关联本次实测产品提交。

完成实测和审查后，将这些证据提交为预封版本。用 `bash scripts/package.sh observability <产品提交> --evidence-revision <预封提交>` 生成包，运行 `python3 scripts/verify-observability-delivery.py --provisional` 独立读回。将实测的预封 ZIP 摘要、文件数、产品提交和预封证据提交写入最终回执，用最终证据提交重新打包，再运行默认验包命令。预封和正式两个按内容命名的 ZIP 应保存在同一交付目录，供默认验包入口复核。

代码或测试输入改变后仍可取得归档，清单显示 `acceptanceComplete=false`。只待归档校验的临时包也保留此状态。另有验收项目待办或秘密文件清理未通过时，打包命令报错。运行 `python3 scripts/verify-observability-delivery.py` 核对完成包。校验器从本地 Git 对象重算验收结论，未验收、来源不符或文件损坏时返回非零。请在包含相关源提交和证据提交的仓库中执行。

首期核心 ZIP、清单和 40 页原型保存在原交付记录中。按本手册重新生成临时夹具，或为目标部署显式提供真实配置。账号密码、业务库、依赖缓存和 `.git` 均在交付范围以外。
