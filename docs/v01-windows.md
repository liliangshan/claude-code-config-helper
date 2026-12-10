# V01｜Windows 受控进程复核

**当前结论：Windows 未验。** 本次使用的是 macOS arm64，没有可用的已授权 Windows 测试宿主。下面是供授权测试机执行的离线夹具和判定标准，不是 Windows 通过报告。

### 在授权的 Windows 测试机上复查

1. 使用本地 Windows 桌面测试账号和测试工作副本。需要已有 Node.js、项目依赖、桌面版 VS Code、Windows PowerShell 及 `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`。若编译器缺失或机器策略禁止本地 `.ps1`，记录该步骤未验；不要下载替代 CLI、提升权限或更改执行策略来取得通过结果。
2. 在工作副本根目录的 PowerShell 中执行 `npm.cmd run compile`。夹具调用当前编译出的启动器、版本探测和 MCP 服务；不安装扩展，也不使用已配置的 Claude CLI。
3. 执行 `node .\fixtures\windows-v01\check.cjs --windows`。这层使用真实 Windows 管道和进程、内存 VS Code 配置替身。核对 `platform=win32`、`mode=windows-node` 和各项结果。**仅这一层通过不等于扩展宿主通过。**
4. 在同一测试副本执行 `node .\fixtures\windows-v01\check.cjs --host 'C:\Program Files\Microsoft VS Code\Code.exe'`。将路径替换为测试机已安装的本地 `Code.exe`，不用 `code.cmd`。这会新开独立开发宿主，使用临时用户目录、扩展目录和空工作区；加载的是测试扩展，不重载现有窗口。只有实际宿主写回 `status=pass`、`platform=win32`、VS Code 版本，且启动命令正常退出，才算宿主通过。
5. 在验收记录中分别填写两次结果、Windows 版本/架构、VS Code 与宿主 Node/Electron 版本（未提供的字段记为未提供）、失败阶段及未测项。不要粘贴环境变量、完整参数、聊天内容或原始日志。失败或超时不自动重跑：先检查**本轮临时目录和测试句柄**，不要按进程名终止系统里的 Node、PowerShell 或 VS Code。

### 用例与预期

| 检查 | 受控操作 | 判定 |
| --- | --- | --- |
| 含空格路径与首帧 | 临时编译 `Fixture CLI.exe`，复制 `Fixture CLI.ps1`；先试不存在的文件，再启动夹具；在 `beforeSpawn` 订阅输出。 | 不存在的程序返回 `ENOENT`，不报告运行；可用程序版本为 `0.0.1`，首个完整输出行为 `ready:argv-ok`，`--model` 的含空格值仍是一个参数。 |
| 可安全传参的批处理 | 将同一份只输出固定标记的文件分别作为 `.cmd` 和 `.bat`；通过生产启动器运行探测和简单 stream-json 参数。 | 两者版本均为 `0.0.1`；每个启动读到 `ready:batch-ok`，接收一个测试行后输出 `ack:batch` 并以 0 退出。 |
| 批处理不能保真的参数 | 在批处理仍等待读取时，向同一 `CliProcess` 提交带有空格和引号的合成 MCP JSON 参数。 | 新启动在 `beforeSpawn` 前拒绝；原句柄和运行状态不变，原进程仍能应答。不是通过拼接或放宽 shell 引用来实现兼容。 |
| stdin 背压 | `.exe`、`.ps1` 延迟读取；各写入一条 1 MiB 合成记录，再写 3 个字符。 | 首次 `write()` 返回 `false`，仍然只写一次；观察到 `attempted → confirmed`，子进程依次报告 `ack:1:1048576`、`ack:2:3`。不能把 `drain` 当成再次写入的理由。 |
| 拒绝终止与确认退出 | 无 PID 替身对两次终止均返回 `false`；真实启动的进程则使用本轮捕获的 `ChildProcess` 句柄。 | 替身未退出时 `stop()` 拒绝，保留所有权；注入退出证据后可关闭。真实句柄必须有 `exitCode` 或 `signalCode`，不能以 `killed=true` 判成功。**拒绝场景是故障注入，不是实测 Windows ACL 拒绝。** |
| 内置 MCP | 使用生产配置生成的 `llsccaiVscode` 启动条目，检查宿主可执行文件、固定入口和 `ELECTRON_RUN_AS_NODE=1`；仅发送 `initialize`、`notifications/initialized`、`ping`、`tools/list`，再结束 stdin。 | 三个请求各收到匹配 ID 的响应，通知无响应；工具列表含 `get_errors`，EOF 后进程正常退出。不会调用该工具、启动 Relay 或连接模型服务。 |

### 本次证据与边界

在非 Windows 上，`--windows` 返回 **Windows 未验**；`node fixtures/windows-v01/check.cjs --portable` 只验证终止拒绝的故障注入及本机 Node 下的内置 MCP 握手，不执行 Windows 启动矩阵，也不能替代 Electron 宿主。本次相关隔离测试 19/19 通过。夹具只处理直接持有的进程句柄；不枚举、终止或声称清理整棵进程树。测试文件位于 `fixtures/windows-v01/`，不作为产品运行资源分发。
