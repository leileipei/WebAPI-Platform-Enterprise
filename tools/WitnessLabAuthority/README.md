# 隔离见证复验

## 独立观测进程的本机常驻站

见证与观测进程通过同一份 `observations.json` 协作。宿主机共享目录在文件替换期间可能短暂丢失路径，导致同一个挑战的历史请求成功、时间请求返回 503。带有独立 `observer` 的常驻站使用项目专用的 Docker 本地卷。新文件和正在生效的文件都位于此卷，只有观测进程能写入。见证仍按原规则拒绝缺失、失效或不匹配的登记。

对原来在 `/isolated-observations` 挂载同一宿主目录的常驻站，在项目根目录运行

```sh
python3 -B tools/WitnessLabAuthority/legacy_observations.py \
  "$SITE/aux/compose.json" "$SITE/owner-check.json" "$PRIVATE_DIR/compose.observations.json"
```

该命令只生成一份新的私有部署文件，保留源文件和运行服务。部署前核对项目、卷归属及原有初始化记录。已有站点在获准的维护窗口迁移已核验的初始登记 `origin.json`，保持原见证状态和账本。由观测进程重新采集实时登记，禁止将历史观测作为当前证明。挂载变更需要重建对应容器。保留可回退的旧部署文件与原目录。

使用 `legacy_observations.verify(volume, mounts, project, owner, writer="observer")` 核对实际卷和挂载。传入卷检查结果以及按服务名索引的挂载列表。确认所有者、项目、卷驱动、见证只读、观测进程读写，其他服务不挂载该卷。最后逐一核对双网关的历史及时间挑战、签名和有效租约。已归档的失败记录保持原样。

## 2.0 双网关接管

旧版演练在宿主共享目录替换 `observations.json` 时，读方可能短暂找不到文件。同一挑战的历史见证已经成功，时间见证仍可能返回 503。2.0 接管脚本现在将临时文件和实时登记放在本次演练独占的本地卷。演练进程可写，见证只读。登记、签名和时效检查沿用原规则，文件缺失时不读取旧副本。

在项目根目录执行下列命令。输入是 2.0 接管演练包中含 `source/tools` 和 `scripts` 的目录，输出路径须尚不存在。程序仅复制两个演练项目的源码与相关脚本，不会复制密钥、历史回执或已编译的程序。

~~~sh
python3 -B tools/WitnessLabAuthority/prepare_legacy.py "$LAB_BASE" "$LAB_NEW"
python3 -B -m unittest discover -s tools/WitnessLabAuthority -p 'test_*.py'
~~~

沿用配套演练包的依赖、构建流程和独立测试身份，重建见证与场景程序。使用生成的 `scripts/prepare-preprod.py` 及 `scripts/run-preprod.py`。外层启动和回收脚本需要识别本次项目的三个卷，分别为 `postgres-data`、`redis-data`、`observations`。保留归属核查，回收时将场景容器退出码与 `logs/orchestrator.jsonl` 的 `scenario-exited` 事件比对。成功时以 `phase/last-observations.json` 留存末次观测，归档副本不参与运行决策。

接管场景退出成功后，入口还会核对每个挑战的时间、历史应答是否成对且成功。只有通过检查并写入 `challenge-pairs-verified` 回执后，才会在 `logs/exit-code` 记录成功。验收时同时核对入口退出码和该回执。可以单独复查旧记录。

~~~sh
python3 -B tools/WitnessLabAuthority/check_legacy_challenges.py "$RUN/authority/wire-audit.jsonl"
~~~

此项只判断该演练的双路请求可用性，配套验签与审计链核对仍需执行。故意发送无效时间或历史挑战的负向测试要分开记录。2.0 未登记 2.4 部署证明时，部署证明的拒绝单独统计。演练数据不用于正式见证登记。

## 2.4 专用卷演练

本目录供单独交付的双网关预生产演练程序使用。平台运行程序不加载这些源码。输入采用 2026-12-13 的 2.4 专用卷演练版本，包含 `WitnessLabAuthority`、`WitnessLabScenario` 两个源码目录。不要修改已归档的演练材料。

在项目根目录执行下列命令，两个参数依次为原演练包的 tools 路径和新演练副本中尚不存在的 tools 路径。命令只复制项目源码，校验需修改的文件并应用两份差异。请沿用隔离演练包的构建入口和独立测试身份。

```sh
python3 tools/WitnessLabAuthority/prepare.py "$LAB_BASE/source/tools" "$LAB_NEW/source/tools"
```

- 部署证明按已确认的直接撤销意图逐个核对原实例和挑战。见证登记表禁止退役实例重新登记，签发租约时也会校验同一份当前登记表。纳入所有代次的预留记录后，见证时间下界超过最晚到期时间至少两秒，才会提交旧实例的证明。没有推断网络隔离，也没有把新实例的确认当作原实例确认。
- 冷启动时两台网关可能先后取得租约。新版部署证明客户端向 `/deploy` 发送 `Prefer: wait=7`，单次请求限时 10 秒。已有部署且没有待确认写入时，见证可在审计队列外等待双节点就绪，最多 7 秒，为最终探测、签名和传输预留 3 秒。旧客户端、其他偏好值及轮换接口仍采用原有的 3 秒只读等待和 5 秒客户端时限。
- 进入审计队列后重新核实两个网关、登记范围、账本位置和签发条件。持续未就绪、登记失效或范围不符时仍须拒绝签发。空响应不能记作成功。部署时先更新见证，再更新控制面和工作进程。验收时让第二台网关在首轮请求发出 5 秒后才就绪，核对两份首轮回执的签名和部署范围，同时确认等待期间其他见证请求仍可完成。
- 网关会提交已完成的业务请求。验收轮换证明时，需检查签名、请求摘要和 `stored`。请求通过当前节点、部署和租约等校验，且该凭证没有适用的开放轮换计划时，见证应返回 HTTP 200 和签名的 `stored=false`，证明条数保持不变。匹配有效计划的证明应返回签名的 `stored=true`，重复提交不增加条数。无效证明、计划不匹配或见证故障仍须报错。需要确认证明已保存的调用方须使用 `StoreAsync`。
- 验收应分别核对 A 和 B 的替换。到期前旧目标保持 `Pending`，其后旧目标为 `SafeSuperseded`，当前实例为 `Applied`。还需检查见证短暂和长时间中断、退役及未知实例拒绝、双侧业务响应，以及更换后连续五分钟的签名和有效期。
- 运行 `bash scripts/check-contracts.sh domain --filter FullyQualifiedName~WitnessLabContinuityTests` 可单独复验租约边界和等待行为。隔离演练的原始身份、密钥、日志和数据库留在本机。
