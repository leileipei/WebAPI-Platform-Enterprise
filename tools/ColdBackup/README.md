# 一致冷备交接工具 v2

用于已完成干净停机捕获和源端复验的加密备份。只处理交接包。服务控制、密钥签发、现场配额和正式验收仍由部署流程负责。旧包继续使用与其摘要匹配的原接收器。

## 源端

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
