# 一致冷备交接工具 v2 和 v3

用于已完成干净停机捕获和源端复验的加密备份。接收端只处理交接包。服务控制、密钥签发、现场配额和正式验收仍由部署流程负责。旧包继续使用与其摘要匹配的原接收器。

## 源端预检

使用 Python 源端预检的部署应将 `prepare_batch.py` 放在本批次受控目录内。启动器先独立核对入口、共享依赖和配置文件的摘要，以绝对路径加载入口。在现场在线检查完成后调用 `prepare(expected_images, modules)`。镜像列表取自 `cold.check_roles`，`modules` 为事先核准的文件名到 SHA-256 的映射，须含 `prebackup.py` 和 `image_archive.py`。不得使用接收包内的程序或从待执行文件临时计算信任值。

入口只执行同目录下经过核对的源码。无论新建还是复用 `preflight.json`，导出前都要核对历史清单摘要、角色文件摘要、镜像标识和数量。遇到旧回执、文件缺失或摘要不符时，保留现场并按新批次重新预检。预检入口不加入交接包。

## 源端封装

1. 先由已核准的部署资料生成完整的角色到镜像 ID 的映射。用 `cold.check_roles` 核对实际服务和解密后的配置，用 `cold.check_export` 核对实际导出清单、原始字节数和连续分片。前端可以使用独立镜像。每片为 48 MiB，末片按余量写入。
2. `cold.bind(batch, approved, evidence, source)` 绑定批号、角色、源清单 SHA-256 和同批冻结、归档、账本、双库、凭证与镜像复验记录。字段见 `test_cold.py`。源清单应覆盖本批加密材料和经审核的恢复工具。在封装前独立核对这些材料，禁止以接收结果反填预期。
3. 将 `cold.encode(profile)` 写入 `check1/batch.json`。工具白名单见 `cold.TOOLS`。恢复工具需在执行业务前重新核对实际镜像、账本与批次，最后一行输出包含 `binding` 及实测字段的 JSON。用 `cold.check_result` 核对独立恢复结果。
4. `cold.pack(root, target, profile, limit, reserve)` 流式生成新包，保留旧包。将返回值按 `cold.encode` 写入独立回执，经可信渠道单独登记其 SHA-256 及接收程序版本。所有路径使用绝对物理路径，源目录仅含 `images`、`renewed` 与 `check1`，文件为单链接私有普通文件。
5. 以实测包大小和另计的余量调用 `cold.disk_bytes` 规划空盘。格式化后以实际可用字节调用 `cold.require_space` 再确认。单包上限、保留空间和设备总容量分别设置，目标端继续执行自身的硬配额。

## 接收端

使用已核准的本地工具和独立取得的回执摘要。只从同一未核验介质读取工具、回执和摘要无法建立信任。以下命令默认只读核对，不执行包内程序。

~~~sh
python3 -IB tools/ColdBackup/receive.py --file "$ARCHIVE" --receipt "$RECEIPT" \
  --trusted-sha256 "$PIN" --max-bytes "$MAX_ARCHIVE_BYTES"
~~~

仅在已授权的隔离环境，信任本批工具且已核对资源后，加上 `--reserve-bytes` 和 `--verify-key-file` 做解密复验，或改用 `--restore-key-file` 做实际恢复。两种模式均会运行已核验的包内程序。密钥文件应在交接目录之外，权限仅限当前用户。恢复依赖本机 Docker、预置镜像及 Node。`transfer`、`ciphertext`、`restore` 分别记录，均不自动授予异机验收。

~~~sh
python3 -IB -m unittest discover -s tools/ColdBackup -v
~~~

## 分段账本交接 v3

v3 保留同一停机点的镜像、配置、数据库和卷，使用单独的加密索引和分段替代整块账本。v2 仍按原白名单校验。接收端继续要求经独立核对的回执摘要和本机资源限额。分段不能替代停写、一致性检查或异机保管。

1. 从已认证的冻结清单取得完整文件名、长度和摘要。构造上下文，至少包含原批次绑定值 `origin`、序号 `sequence`、加密清单摘要和原账本摘要。调用 `ledger.seal(target, sizes, read, expected, context, protect)`，其中 `read(name)` 只读取本批次的一份冻结文件，`protect` 使用已审核的加密库和密钥文件。单个文件与每段明文上限均为 128 MiB，超出时拒绝。按租约、审计和控制文件分组，原清单与原密文另存不变。
2. 复制经验证的原批次配置，指定新的批号，设置 `version=3` 和 `ledger` 为上一步的返回值。目录增加 `segments`，删除候选清单中的 `renewed/ledger.enc`，恢复工具增加 `ledger.py` 和 `NativeStream.cs`。源端使用 `cold.source_digest` 计算输入摘要，再生成批次清单和工具摘要。封装与接收都会复核分段索引和整套输入。配额仍按整个交接包计算。
3. 现场恢复程序须实现 v3 接口。由独立认证的加密清单重建上下文和文件摘要，用 `ledger.Reader` 完整读取一次，复核两条历史链、控制文件、尾序号以及原有业务签名。每次迭代都要读到结尾。启动原生复验前调用 `working_set` 核算控制文件、程序、管道清单和其他临时输入，另行核对宿主机与 Docker 可用资源。
4. 原生验证仅用于 Linux 隔离容器。在私有内存盘中放置控制文件和只读清单，清单每行为文件名、字节数和 SHA-256，以空格分隔。仅列不可变历史块，按租约、审计和各自递增序号排列。调用 `NativeStream.Replay` 两次打开同一组原生存储，生产端为每次打开重新按清单顺序发送已认证的字节。历史文件由私有命名管道提供。要求原生程序顺序读取且每轮每个历史块只打开一次。设置独立进程超时，异常即终止并清理本次容器。不用于在线服务、随机读取或回写。
5. 接收回执须报告 `segmentIndex`、`segmentCount`，还原模式还需报告 `coldOpens=2`。双库比对、镜像、凭证、网关快照和清理要求继续执行。若现场工具未适配 v3，使用原 v2 套件与原完整冷备恢复。
