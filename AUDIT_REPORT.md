# Claude Code Config Helper（v3.2.116）全面 Bug 与用户体验审查报告

> **审查日期**：2026-12-07
> **目标项目**：`claude-code-config-helper`（`v3.2.116`）
> **审查范围**：`package.json`、`package.nls*.json`、`.vscodeignore`、`src/`（全部后端模块：启动装配、配置与安装引导、Relay 中转与协议转换、Token 预算、Chat 运行时与 CLI 进程管理、编辑器/左侧并行多会话、远程办公、内置浏览器/HTTP/图像/VS Code/定时唤醒 MCP 工具链、任务流）、`media/`（全部前端 JS/CSS/HTML）。
> **说明**：
> 1. 本文区分原审查主张、逐项源码复核、离线复现与实际用户事故。C/H/M 共 59 个编号现已逐项批注；原评级不是确认事故数，实施以条目「复核」的条件和反例为准。Low 是另列的 7 组观察，不在该分母内。
> 2. `media/chat/main.js` 含控制字节，原审查未通读；后续复核已按相关处理函数交叉检查其中的代码，没有据此宣称覆盖整个文件。
> 3. 相比仓库中旧版 `CODE_REVIEW.md`（v2.0.9），项目已完成 `extension.ts` 拆解与多项历史缺陷修复，但随 v3.x 新增的 **安装引导、多会话、远程办公、浏览器/图像/HTTP/定时唤醒 MCP 工具** 等模块，引入了新的高危安全面、状态机竞态与交互断层。

---

## 复核结论（v3.2.116 · `09021db`）

**本地使用不需要再登录，不等于回环 HTTP 能识别调用者。** 主 Relay 只监听 IPv4 回环，不是公网 API。对确实只服务一个受信用户、没有端口转发的环境，不建议给用户加账号、密码或逐次弹窗。对于能操纵浏览器或安排后续任务的接口，建议用宿主自动生成、子进程自动携带的短期凭证区分调用者；这和用户登录是两件事。若产品明确接受「任何能连到该端口的本机进程都视为可信」这一假设，也应单独保留对非预期网页来源的防护，不能仅靠随机端口、CORS 或工作区信任开关。

**排期建议：** 优先处理不依赖攻击假设、可能在日常使用中发生的问题：C2 完整对话快照绕过调试开关、H20 浏览器存储恢复时没有先核对页面来源、H3 已完成引导后切模型忽略重载开关。C1 保留为有条件的调用者隔离风险，不作为「已证实远程代码执行」；H15 的自动重发建议不能直接实施。

**证据范围：** 本次重点复核本地信任边界、隐私、任务/消息生命周期，以及有直接反例的界面和工程条目。上一轮有两项额外的离线验证：缺失可执行文件的本机 Node 行为、并行会话初始化失败重试的已有测试。没有探测真实监听端口、读取浏览器凭据、执行攻击或改动产品代码。下列批注只针对注明的论点，不把复合条目整项判真或判假。

## 二次核查补充：新增结论与验证结果

上一轮有 **32 个带「复核」批注的编号条目**，不是 22 个；本轮补充实质涉及 **9 个编号**。以下结论区分可复现行为、源码可见路径和未证实的用户后果。原评级与原始描述保留作对照；如有冲突，以此表及条目内最新批注为准。

| 编号 | 本轮判断 | 证据与处置 |
| --- | --- | --- |
| **H14 并行区换模型后仍连旧端口** | **有条件复现，建议优先修。** | 让真实 `EditorChatRuntime` 首次因模型无效失败，通过 `receive(model/select)` 改选有效模型，再走 `receive(user/send)`。只模拟 Relay 的监听地址和 CLI 进程：Relay 启动两次、CLI 只启动一次；运行时已标为就绪，CLI 却仍持有第一次的地址。已有 `historyWindow.test.ts:109–124` 只调用两次 `start()`，且模拟了 `ensureCli`，没有测实际发送。不是所有失败都会永久锁死。 |
| **H15 首轮恢复与原文重放** | **有两种不同故障，不能串成同一因果链。** | 假时钟实测：请求先开始、再绑定 SID 时，投递状态已是 `accepted`；旧身份的失败回执被忽略，该序列没有安排重放。另一个序列：没有关联到 Relay 开始，CLI 报可重试的 503 后以失败结束，定时器确实带着 `not_sent` 进入恢复，`editorChat/runtime.ts:161` 将据此选原文。没有让 CLI 执行任何任务，不能据此宣称用户操作已重复。 |
| **H22 远程聊天正文脱敏** | **补充成立，优先级应提高。** | `remoteWorkspace/toolTranscript.ts:86–90` 对助理正文先截断；`service.ts:133,139–147,1233–1237` 对用户正文先截断、对整批记录再限长，最后才匹配已知秘密。两种角色都可能留下被切断的片段。工具结果则有独立的先脱敏路径；这不是已经发生凭据外泄的证据。 |
| **H9 压缩请求注入** | **普通转发路径成立，不是所有压缩必然失败。** | 离线调用真实注入函数：活动任务流中的普通 `/compact` 样本得到系统提示、update 工具并取消续推；相同消息若命中 `json_schema` 侧轨，三者均未发生。主区与并行区对非 `auto` effort 的处理也确实不同。此实验检查出站内容，不代表上游一定拒绝。 |
| **H24 清空后旧任务重现** | **竞态可复现；不是 250ms 后必然永久复活。** | 临时目录中控制 `TaskFlowStore` 旧写完成顺序：`clear` 后读不到任务，旧保存随后完成时又读到旧任务，随后保存空快照则读回 `null`。250ms 是安排下一次写入的延迟，不是磁盘写入完成时间。把 `clear` 与 `save` 放进同一写入顺序，不能只删定时保存。 |
| **H2 配置导出** | **确认。** | 用合成的自定义头值调用 `ConfigManager.exportConfig()`，该值原样出现在内存导出结果中。通过 SecretStorage 保存的主 API key 与用户填入 `customHeaders` 的值是两条路径；未读取真实凭据、未实际导出用户配置。 |
| **C4 CLI 启动** | **存在过早标记 `running` 的窗口。** | 本地普通 `start()` 不等 `spawn` 即报 running；带 `stillCurrent` 的路径会等待。启动失败要与进程运行后的其他 `error` 分开：不能把任何 error 都当作进程已退出。未在 Windows 实机确认各脚本的 errno。 |
| **C5 消息结束** | **尾块分支成立，影响是气泡状态。** | 有尾块的 `message_stop` 可设置该气泡 `pending=false` 而不清活动 ID；`turnFinished` 才释放整轮计数。收到宿主运行态后，输入框也不再由单条气泡决定（`media/chat/main.js:2140–2141`）。这不能作为下一项队列任务的启动信号。 |
| **C8 异常流计量** | **可能漏末尾统计；不是重复上报。** | 同一请求共享 reporter；`UsageReporter.end()` 和 `finish()` 各有一次性守卫。离线喂入统计、提前结束、再喂入较新统计：只上报一次，保留较早值。仅当后续还有有效统计才会漏；HTTP 错误响应体被中断时下游可能不收尾，是独立问题。 |

**对排期的影响：** 将 H22 与 C2 一起作为隐私修复；将 H14 的具体复现纳入并行聊天回归，H15 在启用任务队列前补上投递证据与回执关联。没有新的证据改变 C1：不要求用户为本地使用再登录；是否让高权限回环接口识别调用进程，是另一个问题。以上均为本地复核，无外部模型请求、无生产操作。

**与上一轮一致的结论（非新增问题）：**
   - **撤回/大幅收窄**：`H28(1)`（`main.js:5419` 共享键 `messages` 读最新缓存，撤回旧闭包覆盖结论与 `deferred.delete(key)` 建议）、`M2`（常规路径已有 `index.html:163-174` 确认弹窗，仅收窄为缺失弹窗元素时应 fail-closed 拒绝启用）、`Low #7`（`.gitignore` 已排除 `*.vsix`，仅属本地磁盘产物而非 Git 仓库体积问题）。
   - **修正表述、范围或修复方案**：`C1`（按回环信任边界分层定级，不作已证实公网 RCE）、`C2`（仅主 Relay 受影响，`editorChat/relay.ts` 无 recorder；区分覆盖与压缩时间文件）、`C3`（保留外部图片产品能力，聚焦非图像 `application/octet-stream` 出站策略）、`C6`（以存在待还原原模型记录为前提）、`C7`（服务端帧顺序与客户端实测分开验收）、`H1`（不将工作区级高危权限 `bypassPermissions` 退回 Global）、`H3`（仅引导已完成且模型变化时触发，确忽略 `autoReloadWindow`）、`H5`（`install.ts`/`storage.ts` 已写元数据，仅 `artifacts/index.ts:39` 为空锁文件；保留 Windows 先 `unlink` 后 `close` 等缺陷）、`H7`（`desiredPort:0` 无 TOCTOU，保留并发 `start()` 泄露与 `catch` 污染 SSE）、`H8`（仅含 `choices[0]` 且 `finish_reason:null` 触发，不含 `choices:[]`）、`H10`（仅 `passthrough` 触发，是否 400 视上游模型/账号）、`H12`（修正术语：“双倍计费”→“可能高估本地上下文预算”，非账单扣费）、`H13`（仅限无 `[DONE]` 的 Chat Completions 流，`length`/纯工具调用不算有效摘要）、`H20`（区分 Cookie 域属性串味与 Storage 写错当前 origin）、`H21`（不禁用合法本地/LAN 调试，聚焦 DNS 校验云元数据与屏蔽自身 Relay 端口）、`H23`（仅忙碌且存在未投递终态图像时触发 750ms 重试，撤回未实测 GB 估算）、`M5`（不能仅将 `'writable'` 替换为 `'drain'`，须拆分启动就绪、背压与关闭/报错）、`M6`（撤回固定 125 会话阈值，保留无上限双 FD 并发）、`M13`（Webview 入口有 `busy` 校验，缺口在 `verifyExisting` 自身与命令直调）、`M19`（非“每次调用”，保留缺少 `cdp.detach()`）、`M20`（合并间隔为 `max(250ms, 绑定数×600ms)`，非固定 250ms）。

**三轮交叉确认与文档收口说明：**
- 上表 9 项技术结论及 32 个带「复核」批注的编号条目统计均已对照 `requestRecovery.ts:127-132,208`、`usageReporter.ts:27-37,146-153,268-286`、`llsTask/service.ts:114-132,416-430`、`openaiChatProxy.ts:214-240` 核实无误。
- **H9 衍生清理线索**：`llsTask/service.ts:114-132`（`markPreContinueCompactionPending` / `consumePreContinueCompactionPending`）与 `relay/router.ts:271-313,542-547`（`buildTaskFlowCompactSummary` / `writeLocalCompactStream`）在当前 `src/` 生产代码无触发调用方（仅 `routerPath.test.ts` 模拟），后续修复 H9 时需同步决策恢复接线或作为死代码移除。
- **保留原建议的防踩坑提示**：正文为便于对照仍保留部分原「修复建议」，实施时以下条目须严格以对应「复核」为准、不可照原建议改码：**H1**（不可把工作区级 `bypassPermissions` 退回 Global）、**H28(1)**（不可直接 `deferred.delete(key)`）、**M2**（常规路径已有确认弹窗，只收紧缺失兜底为 fail-closed，不再叠第二层弹窗）、**M5**（不可仅把 `'writable'` 改为 `'drain'`）；另 **H12** 标题旧词“双倍计费”实为“可能高估本地上下文预算”。
- **当时的待办**：前两轮留下的 27 个编号已在下节补齐。此前 9 个是对已有批注的补充，不计作 9 个新编号。

## 剩余 27 项复核：覆盖范围与验证结果

**覆盖：原有 32 项 + 本轮 27 项 = 59/59 个编号**（C1–C8、H1–H28、M1–M23）。本轮为 10 个 H 项、17 个 M 项；每条结论及源码位置都在对应编号下。覆盖的是复核，不是确认了 59 个故障。

| 离线验证 | 观察到什么 | 不能据此推出什么 |
| --- | --- | --- |
| H6 · SSE 分帧 | LF 帧正常；纯 CRLF 多帧被缓冲，结束时失去独立帧边界；注释心跳被改写成空数据帧。 | 不是所有路径都使用这个拦截器，也没测试真实网关。 |
| H16 · CLI 文本解析 | 假进程驱动真实适配器，分别观察到未闭合 fence 影响下一轮、内联思考文本重复、非空 opening text 重复。 | 这是输出解析问题，不代表 CLI 进程卡死。 |
| H26 · 聊天输入框 | 完整启动脚本会将弹层移至输入框之外；320px/760px 实际展开后标题、按钮可命中。 | 原裁切只在漏跑初始化的模板夹具出现，撤回常规路径的修复建议。 |
| H27 · 配置表单 | 离线真实前端 + 假宿主：保存提供商只回失败提示后，再次点击抛 `TypeError`，没有发出第二次保存。 | 不是整个扩展崩溃，模型表单只做了同构路径核对。 |

**排期变化：** 除前两轮隐私与会话优先项外，建议优先处理 H4（不要覆盖用户自设权限/模型）及 H25 的外部误投；H6、H16、H27 可用上表的结果写回归；H26 常规路径不改。M8 应修当前等待不能立即取消，不是再补一遍发送前检查；M14 不要再造一套已有的检查状态。H18/H19 的进程残留、性能及 M17 的视觉影响要分别取证后定级。这轮没有启动真实 CLI、发送系统回车、修改用户配置或调用上游。

## 总览：原审查分组（不是复核确认数）

| 严重级别 | 数量 | 主要风险类型 |
| --- | ---: | --- |
| 🔴 **原列严重（Critical）** | 8 | 候选项编号，不代表 8 个已证实严重事故；C1 需按信任边界定级，C4 的永久锁死叙述有反例 |
| 🟠 **原列高危（High）** | 28 | 配置归属、会话恢复与关停、存储作用域、协议转换及界面失败；严重度与是否已复现见各编号 |
| 🟡 **中危（Medium）** | 23 | 输出面板干扰、全局设置异常兜底、命令可用性、资源生命周期、表单与弹窗交互、非流式响应超时等候选问题 |
| 🟢 **低危与细节（Low）** | 7 组 | 7 语国际化严重残缺与错字、高对比度与窄侧栏样式、弱随机 CSP Nonce、动画重绘、仓库冗余产物与死代码 |

---

## 一、🔴 严重问题（Critical）

### C1. 主聊天的三个回环工具接口未识别调用者；不等于已证实远程代码执行

> **复核｜边界缺口成立，原 Critical 结论证据不足。** `src/relay/server.ts:22,271` 仅绑定 `127.0.0.1`，默认端口由操作系统分配（`src/extension.ts:81`）。`src/activation/relayWiring.ts:228–241` 在主宿主实际注册了这三个工具桥；`src/mcpKit/httpBridge.ts:143–162` 校验路径、方法和工具名，未识别调用进程。这不是公网 API，也不能套到独立会话：后者的 `src/editorChat/relay.ts:50–61,79–98` 已校验每代能力路径和活动状态。功能是否注入 CLI 与路由是否已注册，要分开看。
>
> **不同场景的判断：**（1）单用户、不转发端口且明确把本机进程视为可信：不必加用户登录。（2）浏览器访问：可发出有副作用的请求不等于可跨源读取响应；可达性、浏览器本地网络策略、工具状态和授权模式均会影响结果，不能声称任意网页必能读取 Cookie。（3）共享电脑、容器/远程开发中的端口转发或不受信的本机程序：回环连接并非用户或会话身份，应限制高权限接口的调用者。
>
> `src/wakeup/wakeupWiring.ts:35–37` 做的是发送提示词，不是直接执行系统命令；`acceptEdits` 也不是 `bypassPermissions`。浏览器执行还依赖桌面宿主、底层 LM 浏览器工具和可用页面（`browserToolHost.ts:126–139,272–283`）。建议对高权限桥用内部短期凭证，不让用户配置口令；拒绝非预期网页来源、校验 Host/媒体类型作补充，而非靠 CORS 或 `isTrusted` 代替身份检查。下列风险按其能力分别评估，而不是按单一最坏结果定级。
- **类型**：安全漏洞
- **位置**：
  - `src/mcpKit/httpBridge.ts:137-167`
  - `src/activation/relayWiring.ts:228-241`
  - `src/browserTools/httpBridge.ts:36-42`、`src/wakeupTools/httpBridge.ts:50-54`、`src/vscodeTools/httpBridge.ts:37-42`
- **根因**：
  与 `httpTools/httpBridge.ts:11`（校验随机能力头 `x-lls-http-capability` + `workspace.isTrusted`）和 `imageTools/httpBridge.ts:12-14`（校验每会话随机路径令牌）不同，通用 `createToolRelayHandler()` 对 `/llsccai/browser-tool`、`/llsccai/wakeup-tool`、`/llsccai/vscode-tool` **没有任何身份鉴权、`Origin`/`Host` 校验、`Content-Type` 限制或工作区信任检查**。
- **复核后的影响**：可达的非预期调用方可能获得诊断结果、请求执行浏览器操作，或把输入加入唤醒队列。是否产生后续代码执行、是否能读取返回数据、是否发生跨域泄露均须分别证明。本次没有验证这些最终后果。
- **建议验收**：正规 CLI 请求不增加用户交互；非预期网页来源不能触发工具副作用；并行会话仍不能串用能力；公开健康检查不因工具防护被强制登录。出站 HTTP 策略见 H21。

---

### C2. `recordChatSnapshot()` 与 `saveCompactRequestSnapshot()` 绕过 `relay.debugRecord` 开关，无条件将未脱敏全量对话与密钥写入工作区

> **复核｜成立，缩小影响范围。** 主 Relay 确实把 recorder 注入三种适配器（`activation/relayWiring.ts:177–196`），`record()` 检查开关而 `recordChatSnapshot()` 不检查；原生压缩的额外快照也有独立无门控的写入点（`relay/router.ts:532–541`）。这是日常使用即可触发的隐私问题，不依赖 C1。并行聊天的三个适配器则以 `undefined` recorder 构造（`editorChat/relay.ts:155–156`）。普通快照按会话覆盖；压缩类文件才带时间后缀。应写“可能包含敏感正文或凭据”，不是“每轮新建一个文件，必含密钥或已外泄”。不需要打开任何真实快照即可核实写入路径。

- **类型**：安全 / 隐私 / 性能
- **位置**：
  - `src/relay/debugRecorder.ts:301-302, 336-352`
  - `src/relay/forwardHeadersCommon.ts:43-50, 94-100`
  - `src/relay/anthropicProxy.ts:392-395, 611-620`、`src/relay/openaiChatProxy.ts:577-610`、`src/relay/openaiResponsesProxy.ts:721-752`
  - `src/relay/router.ts:331-367, 532-541`
- **根因**：
  1. `DebugRecorder.record()`（第 302 行）正确检查了 `if (!this.isEnabled()) return;`，但紧随其后的 `recordChatSnapshot()`（第 336–352 行）**完全漏掉开关判断**，且被三个 Proxy 在每次请求结束时无条件 `await` 调用。
  2. 写入 `<workspace>/.LLSOAI/chat/yyyy-MM-dd/` 的 JSON/TXT 包含：未脱敏的 `upstreamUrl`（可能含 `?api-key=...` 或 Basic Auth）、未脱敏的 `responseHeaders`（含 `set-cookie`）、仅过滤 6 个固定头名的 `requestHeaders`（漏掉 `api-key`、`x-goog-api-key`、`x-access-token` 等自定义鉴权头），以及**未剥离 Base64 图片的完整请求体与响应体**（默认权限非 `0o600`）。
  3. 第 343 行用正则 `/"(?:command|input)"\s*:\s*"?\/?compact\b/i` 判定压缩请求：只要上下文历史里出现过相关字样，此后每一轮都会生成一个新的数 MB 的 `<sessionId>-HHmmss.txt` 文件且无清理上限。
  4. `router.ts:331-367` 的 `saveCompactRequestSnapshot()` 同样绕过 `debugRecord` 开关，无条件将 `rawBody` + `parsedBody`（双份完整上下文+图片）落盘，无工作区时甚至回退写到 `process.cwd()`。
  5. 为喂给 `safeRecord()`，三个代理在内存中全程缓存完整 SSE 流副本，且 `await this.safeRecord()` 阻塞 `handle()` 收尾。
- **触发与影响**：
  默认关闭调试落盘的情况下，用户每次对话都在项目仓库里静默生成含全部源码、截图与潜在凭据的明文文件，极易被 `git add .` 误提交泄露，并导致磁盘膨胀与内存占用飙升。
- **修复建议**：
  `recordChatSnapshot()` 和 `saveCompactRequestSnapshot()` 必须受 `isEnabled()` 门控；关闭时不再为审计目的缓存整段 SSE 流；落盘时脱敏 URL query/auth、`responseHeaders` 及模式匹配的敏感头，剥离 Base64 图片，设为 `0o600` 并限制保留数量/总大小，无工作区回退到 `os.tmpdir()`。

---

### C3. `openapi_edit_image` 可读取宿主机任意文件并以 `application/octet-stream` 外传到外部图像 API

> **复核｜属实的出站风险，区分设计与缺陷。** 工作区外图片、软链接、供应商自定义格式是明确支持的产品能力，见 `imageTools/localImages.ts:1–25,61–79` 和 `imageTools/__tests__/localImages.test.ts`。真正需决策的是：已许可的编辑操作能否把无法验证为图像的普通文件也发送给已配置的供应商。工作区可信、功能启用、编辑开关及当前会话都参与检查（`imageToolHost.ts:143–150,295–345`）。有这些前提不等于文件内容安全；建议保留外部图片用法，把非图像/未知格式的出站策略单独评估。没有证据说明实际发生过泄露。

- **类型**：安全漏洞
- **位置**：
  - `src/imageTools/localImages.ts:11-23, 68-80, 90-100`
  - `src/imageTools/imageToolHost.ts:332-337`、`src/imageTools/imageClient.ts:90-99`
- **根因**：
  `resolveImageSourcePath()` 允许任意绝对路径、`~/`、`file://` 与相对路径，无工作区边界也无人工确认；同时 `localImageDataUrl()`（第 70–78 行）捕获了 `IMAGE_FORMAT_UNSUPPORTED` 异常并兜底为 `application/octet-stream`，再以 `data:application/octet-stream;base64,...` 直接 POST 到第三方图像编辑接口。
- **触发与影响**：
  模型一旦在浏览网页、抓取接口或阅读不可信仓库时遭遇提示词注入，可一次性调用 `openapi_edit_image` 传入最多 16 个任意敏感本地文件（如 `~/.ssh/id_rsa`、`~/.aws/credentials`、`.env`、`~/.npmrc`，总计可达 100 MiB），无弹窗静默外泄到外部图像接口。
- **修复建议**：
  严格按文件头魔数校验真实图片格式，拒绝一切非图像文件（移除 `IMAGE_FORMAT_UNSUPPORTED` 兜底为 `application/octet-stream` 的逻辑）；读取工作区之外的路径时要求明确用户确认或按安全策略拒绝。

---

### C4. Windows 脚本探测与启动方式不一致；本地 CLI 可能在 spawn 确认前报告运行

> **复核｜部分反证；拆分两个问题。** 版本探测对 Windows 脚本作了包装，实际启动没有，兼容性差异成立；安装器另有原生 `.exe` 路径（`cliInstaller/install.ts:49`），不能概括 Windows 全部安装。对“任意异步失败永久锁死”有直接反例：本机 macOS / Node v25.8.1 对不存在的合成路径产生 `ENOENT`，无 `exit` 事件，但在 `error` 回调中 `exitCode` 已为 `-2`；`cliProcess.ts:771` 的非空判断此时会立即收尾。此例不证明 Windows 正常。应分别在目标 VS Code/Node 上测试脚本启动、同步抛错、异步未启动、已经启动后的运行错误以及失败后换路径，不应仅凭 PID 空就把启动中的子进程当作已退出。
>
> **二次核查｜启动就绪不等于拿到 ChildProcess 句柄。** `cliProcess.ts:103–112` 普通启动不等 spawn；`:124–135` 的发送判断与 `:771` 的停机判断不同。先区分启动前失败与启动后的进程错误，再清理属于该代的句柄。上一轮 ENOENT 反例是 macOS 的本机 Node 行为，不应外推为所有平台的 errno。

- **类型**：严重 Bug（跨平台可用性）
- **位置**：
  - `src/chat/cli/cliResolver.ts:12, 74-77, 90-95`
  - `src/chat/cli/nativeCompactionProbe.ts:22-32`
  - `src/chat/cli/cliProcess.ts:103-112, 703-706, 746-775`
- **根因**：
  1. `cliResolver.ts` 接受 Windows 脚本，版本探测会按脚本类型包装调用，实际 `start()` 却用 `shell:false` 的直接 spawn；探测成功不保证实际启动成功。原生 `.exe` 与脚本应分别验收。
  2. 未成功 spawn 的错误可能没有 exit 事件；PID 不存在不等价于 exitCode 一定为 null，需按事件和句柄的真实状态处理。
  3. 错误处理只设 status，发送/停止路径读取的生命周期字段不同。不能据此断言换路径必定无效；应在 Windows 宿主分别验收失败后的下一次启动。
- **修复建议**：
  - 在 `CliProcess.start()` 中复用 Windows 脚本包装逻辑（安全转义后通过 `cmd.exe` / `powershell.exe` 启动 `.cmd`/`.bat`/`.ps1`）。
  - 以该次 `spawn` 成功或启动失败结算启动，旧代回调不得清理新代进程；运行后其他 error 不等于已退出，不要仅按缺 PID 或任意 error 清理。

---

### C5. 主 Chat 在 `message_stop`（`done`）提前清空 `activeAssistantMessageId`，引发孤立气泡与 Token 兜底估算失效

> **复核｜区分气泡结束与整轮结束。** `cliAdapter.ts:1124–1131` 的 `message_stop` 有两种输出：有尾块时是 `segments, done:true`，没有尾块时才是 `done`。`cliEventHandlers.ts:154–166` 的确可能早清气泡 ID，但 `:209–221` 的恢复/整轮计数已单独依赖 `turnFinished`。可保留孤立气泡和异步顺序问题，不能直接推出整轮已结束或释放远程任务。修复要覆盖 usage、迟到工具回填、多个子消息；避免把长等待用户确认的事件无区别塞到队首而阻塞其他事件。
>
> **二次核查｜补充 `tail.length > 0` 分支细节与队列设计约束。** 当 `message_stop` 走 `tail.length > 0`（`cliAdapter.ts:1129`）时，虽然不会清 `activeAssistantMessageId`，但 `cliEventHandlers.ts:150` → `chatSession.ts:625` 仍会在多步工具调用中途把 `message.pending` 置为 `false`；两种分支都应区分“单次 message_stop”与“整轮 `turnFinished`”。同时确认采纳复核关于事件队列的警示：`tool/permissionRequest` 中的模态确认不应阻塞 `segments`/`done`/`result` 的串行处理队列，应拆分为独立并发通道处理。

- **类型**：严重 Bug
- **位置**：
  - `src/chat/cli/cliAdapter.ts:1124-1131, 1926-1955`
  - `src/chatRuntime/cliEventHandlers.ts:130-167`
  - `src/chatRuntime/chatSession.ts:597-638, 705-755`
  - `src/chatRuntime/cliLifecycle.ts:628-640`
- **根因**：
  1. `--include-partial-messages` 下，每个 Anthropic 子消息结束都会发出 `message_stop`，`cliAdapter.ts:1124` 将其发为 `{ type: 'done' }`（非 `turnFinished`）。
  2. `cliEventHandlers.ts:154-166` 在 `case 'done'` 中立即调用 `finishActiveAssistantMessage()`，把 `chatSessionState.activeAssistantMessageId` 置为 `undefined`。
  3. 紧接着到达的 `{ type: 'result', usage }` 被转成 `segments: [usageSegment]`；`appendAssistantSegments()`（第 604 行）因找不到活动 ID 触发兜底新建一条**空文本 assistant 消息**，导致用量角标落到孤立气泡里，且 `estimateAssistantOutputTokensForMeter` 面对空消息无法兜底估算输出 Token。
  4. 多步工具调用时，第 1 步 `message_stop` 清空活动 ID 后，`tool_result` 进入 `appendAssistantSegments()` 时第 604 行**先创建孤立 pending 气泡**，第 620 行才执行 `patchSegmentIntoOwnerMessage` 回填到原消息，残留空气泡。
  5. 叠加 `cliLifecycle.ts:637` 直接 `void handleParsedCliEvent(...)` 并发执行（未像 `editorChat/runtime.ts:328` 那样入队串行），单块 stdout 中解析出的多条事件会跨 `await` 乱序执行。
- **修复建议**：
  仅在 `event.turnFinished === true` 时结束活动消息并清空 `activeAssistantMessageId`；在 `appendAssistantSegments()` 中先尝试按 `segment.id` 回填历史消息再决定是否新建活动消息；在 `cliLifecycle.ts` 为 adapter 事件建立串行 Promise 队列。

---

### C6. 任务流完成最后一个任务时，`restoreMainModelAfterTaskFlow` 在轮次中途直接强杀 CLI

> **复核｜有成立前提。** 需要先有待还原的原模型记录，`modelSelection.ts:346–359` 无记录直接返回；不是每次任务完成都会重启。记录存在时，`selectChatModel` 确实会走重启，值得用“最后一次工具回执先到、最终总结后到”的顺序验证。重启时最终使用哪种终止信号、是否留下永久 pending，不宜一概而论。

- **类型**：严重 Bug
- **位置**：
  - `src/extension.ts:115-123`
  - `src/chatRuntime/modelSelection.ts:243-263, 346-364`
  - `src/chatRuntime/cliLifecycle.ts:244-253, 587-596`
- **根因**：
  `extension.ts:115-123` 监听 `llsTaskService.onDidChange`，只要 `!hasActiveWorkflow() || isWorkflowCompleted()` 便立刻调用 `restoreMainModelAfterTaskFlow()` → `selectChatModel()` → `restartChatCliPair({ silent: true })` → `forceRestart: true`。整条链路完全不检查当前 CLI 是否处于流式轮次中，也不调用 `finishActiveAssistantMessage()`。
- **触发与影响**：
  配置了任务流专用模型时，模型刚调用 `update_llsccai_task_workflow` 将最后一个任务标记为 `completed`（还在等工具返回、尚未输出最终总结），扩展立刻向 CLI 发 `SIGTERM`/`SIGKILL` 强杀进程，截断模型总结并把助手消息永久留在 `pending: true` 加载态。同样，流式输出中途切换模型或权限模式也会残留永久 `pending` 气泡。
- **修复建议**：
  将主模型还原延迟到当前轮次结束的安全空闲点（如 `turnFinished` 或 `await currentCliTurnResult()` 之后）；并在所有强制重启路径上调用 `finishActiveAssistantMessage()` 结束被中断的 pending 消息。

---

### C7. OpenAI Chat / Responses 流式超时与断流在 `event: error` 之前伪造了 `message_stop (end_turn)`

> **复核｜服务端顺序成立；客户端后果待验证。** 未完成转换器在异常路径上可能先合成正常结束、再追加错误，代码已足以安排修正。若转换器已 finished，收尾可返回空；不同 SDK/CLI 是否忽略后续错误、是否触发重试，不能仅由输出顺序推断。验收分别观察下游协议帧和客户端结果，而不把两者当成同一证据。

- **类型**：严重 Bug
- **位置**：
  - `src/relay/openaiChatProxy.ts:383-405, 429-441`
  - `src/relay/openaiResponsesProxy.ts:523-538, 563-575`
  - `src/relay/converters/openAIChatToAnthropic.ts:503-540`、`src/relay/converters/openAIResponsesToAnthropic.ts:1009-1034`
- **根因**：
  超时与 `upstreamRes.on('error')` 均采用 `finishConversion() + formatAnthropicSseError(...)` 拼接输出。而 `finishConversion()` 调用的 `converter.end()` 会调用 `finishIfNeeded()`，先向流中写入合法的 `event: message_delta (stop_reason: 'end_turn')` 与 `event: message_stop`，然后才追加 `event: error`。
- **触发与影响**：
  Anthropic SDK / Claude CLI 收到 `message_stop` 即视为正常结束并丢弃后续事件，导致 OpenAI 协议下的流式超时或网络中断静默表现为“正常回复被腰斩”，既不报错也不触发重试。
- **修复建议**：
  为两个流式转换器增加 `abort()` 或 `end({ isError: true })` 模式：仅关闭未闭合内容块、**不发出 `message_delta`/`message_stop`**，紧随其后输出 `formatAnthropicSseError(...)`。

---

### C8. OpenAI 代理在 `aborted` / HTTP ≥ 400 流错误下挂死响应，且存在重复 `error` 监听竞态与未守卫 `ctx.res.write()`

> **复核｜部分成立；监听器归因不准确。** HTTP 错误体中断时，早期回调只结束内部等待，未必关闭下游响应，是明确的问题。Node 的一次性 error 监听器先执行并不会自动取消随后注册的监听器；Promise 的 resolve 也不会中断同一轮事件派发。重复收尾与写已关闭响应值得修，不应归因于“先注册的一定吞掉后续错误帧”。见 `openaiChatProxy.ts:247–279,390–440`。
>
> **二次核查｜提前冻结统计，不等于两次上报。** `usageReporter.ts:27–36,136–153,268–275` 对同一上下文复用 reporter，`reported` 保证只结算一次。前置 error 监听器若先调用 `end`，后续监听器仍运行，但转换器此时才产生的用量不会再合并；已收到的用量不会被清空。`openaiChatProxy.ts:214–221` 的 `settled` 也避免重复 resolve。HTTP ≥400 错误体断流时只结束内部等待、未确保下游结束，是另外一个问题。

- **类型**：严重 Bug
- **位置**：
  - `src/relay/openaiChatProxy.ts:247-262, 274-279, 414, 421, 429-441`
  - `src/relay/openaiResponsesProxy.ts:254-269, 281-286, 549, 557, 563-582`
  - `src/relay/anthropicProxy.ts:436`
- **根因**：
  1. 三个代理的 `upstreamRes.once('aborted')` 仅 `finish()` 而不结束 `ctx.res`；OpenAI 代理在 `statusCode >= 400` 分支提前返回且未绑错误收尾（仅依赖第 248/255 行的早期 `once('error')`），若 4xx/5xx 响应体中途断连，Promise 结束而 `ctx.res` 永远不 `end()`，CLI 无限挂起。
  2. `< 400` 分支有多个错误收尾入口，先结束计量可能丢弃尚在转换器尾缓冲中的用量；不能据此断定后一个监听器不执行或每次错误帧都丢失。
  3. `openaiChatProxy.ts:414, 421` 和 `openaiResponsesProxy.ts:549, 557` 调用 `ctx.res.write(out)` 未检查 `ctx.res.writableEnded || ctx.res.destroyed`，在超时/断连边缘会抛出 `ERR_STREAM_WRITE_AFTER_END`。
- **修复建议**：
  移除提前注册的重复 `once('error')`，统一按分支收口 `error`/`aborted`/`close`，保证每条终止分支都会结束 `ctx.res`；所有 `ctx.res.write()` 前统一守卫 `!ctx.res.writableEnded && !ctx.res.destroyed`。

---

## 二、🟠 高危问题（High）

### A. 启动、配置管理与安装引导

#### H1. 无工作区窗口下 `setCurrentModel` / 权限切换 / 选 CLI 崩溃，直接卡死新手引导第 3 步

> **复核｜部分成立；不建议统一退回全局。** 空窗口写 Workspace 确有失败路径，但设置 CLI 路径本身写 Global；旧选择流程后续启用 Chat 时才写 Workspace（`cliConfig.ts:272–286`、`cliResolver.ts:59`）。思考等级已经有“先打开工作区”提示（`configManager.ts:293–297`），不是同一种崩溃。尤其不能为让引导走通而把本应按工作区选择的完全访问默认为全局；可允许先保存机器级 CLI，再在有工作区时设置项目权限。

- **位置**：`src/configManager.ts:464-471`、`src/chat/cli/cliConfig.ts:283-355`、`src/chatRuntime/modelSelection.ts:90-91, 125, 226-228`、`src/setup/controller.ts:223, 240`
- **根因**：`ConfigManager.setCurrentModel()` 无条件先写 `vscode.ConfigurationTarget.Workspace`，`updateEnabled` / `updatePermissionMode` / `saveCompactionModelSelection` / `saveTaskFlowModelSelection` 同样硬编码 `Workspace` 目标。VS Code 在未打开文件夹的空窗口中写 `Workspace` 配置会直接抛错（`Unable to write to Workspace Settings because no workspace is opened`）。
- **影响**：用户在空窗口首次安装扩展进入引导第 3 步时，选择默认模型、思考等级或完成配置均直接报错无法通过；删除提供商/模型触发清空当前模型时也会崩溃。
- **修复建议**：参考 `webviewMessages.ts:779-781`，按 `vscode.workspace.workspaceFolders?.length ? Workspace : Global` 动态选择目标，并允许仅更新当前作用域而非每次同时覆盖全局配置。

#### H2. `importConfig()` 写入过时 `globalState` 被忽略，且为新机器保留虚假 `hasApiKey: true`

> **复核｜有条件成立。** `getCurrentModel()` 仍会回退读 globalState；只有已有较高优先级设置时导入值才被遮蔽，不是所有导入均无效。导入文件中的 `hasApiKey` 不证明本机 SecretStorage 有对应密钥，但也不是所有提供商必然报 401（可复用已有密钥，或 `authMode:none`）。另需审查自定义请求头：`exportConfig` 导出提供商列表，而 `normalizeProvider` 保留 `customHeaders`，不能仅因主密钥不在配置里就把所有导出文件当作无敏感信息。
>
> **二次核查｜补充采纳 `exportConfig` 导出 `customHeaders` 敏感信息风险。** 核实 `configManager.ts:525-532,653`：`exportConfig()` 标注“不含密钥”，但会原样明文导出 `provider.customHeaders`。若用户在自定义请求头中配置了 `Authorization`、`api-key`、`x-api-key`、`Cookie` 等凭据，分享导出 JSON 时将直接泄露；建议导出时默认清空/脱敏敏感自定义头，或弹窗明确提醒用户。

- **位置**：`src/configManager.ts:449-457, 525-546, 650-651`
- **根因**：`importConfig()` 只更新 `globalState` 中的 `CURRENT_MODEL_STATE_KEY`，不更新 `getCurrentModel()` 优先读取的 `claudeCodeConfigHelper.chat.currentModel`；同时未清理被移除提供商的残留密钥，且 `normalizeProvider()` 原样保留导入 JSON 里的 `hasApiKey: true` 与 `maskedApiKey`。
- **影响**：导入配置后当前模型静默不生效（仍指向已删旧模型）；跨机器导入后所有提供商在界面上都误显示“已配置 API Key”，实际 `SecretStorage` 为空，直到发消息才 401 失败。
- **修复建议**：导入时同步调用 `setCurrentModel()`（或校验导入的模型存在性）、清理已删除提供商的 `secrets`，并按当前机器 `context.secrets.get()` 实际结果重算 `hasApiKey` 与 `maskedApiKey`。

#### H3. 设置页切换模型无条件强行重载整个 VS Code 窗口，无视 `autoReloadWindow: false`

> **复核｜核心缺陷成立，标题过宽。** `views/configView.ts:242–249` 要求安装引导已完成，且与之前的模型选择不同；这两个条件满足时才重载。此处确实不读取 `autoReloadWindow`。应优先修复忽略用户偏好，而非描述为点击任何模型都会重载；重载对终端、调试会话的影响随 VS Code 配置而异。

- **位置**：`src/views/configView.ts:242-249`、`package.json:280-284`
- **根因**：`setCurrentModel` 处理分支在 `setupSnapshot()?.completed` 时直接执行 `workbench.action.reloadWindow`，完全没有读取 `claudeCodeConfigHelper.autoReloadWindow`（默认 `false`）。
- **影响**：用户在设置页切一次模型就会导致整个 VS Code 窗口重启，中断正在运行的终端、调试会话与所有并行编辑器聊天标签（而 Chat 面板切换模型本就无需重载窗口）。
- **修复建议**：仅当 `autoReloadWindow === true` 时重载窗口；默认改为通知内置 Chat 侧优雅切换或提示用户按需重启 CLI。

#### H4. 权限清理没有区分配置是谁写的，模型清理有并发写入窗口

> **复核｜两种全局配置都受影响，但不是同一个文件。** `settingsWriter.ts:198–233` 写的是 VS Code 的用户级 Claude Code 设置：关闭开关时，只要现值是 bypass/true 就回退，不检查是否由扩展设置。`claudeCliSettings.ts:81–88,104–126` 写的是 CLI 的 `settings.json`：存在 `model` 才删除，正常单次写入保留其他键。`activation/wiring.ts:173–176` 的两个异步入口都能走到清理模型，遇到并发编辑有覆盖窗口；不能说每次启动都改写文件或已丢其他配置。建议优先停止清理用户自设值，对扩展自己写入的值保留归属记录，统一模型配置写入口。未碰用户设置。
- **位置**：`src/settingsWriter.ts:198-233`、`src/claudeCliSettings.ts:104-126`、`src/activation/wiring.ts:173-176`
- **根因**：
  1. 只要 `taskFlowBypassPermissions` 为默认 `false`，每次 `ConfigManager` 触发 `onDidChange`（含启动初始化），`applyTaskFlowPermissionMode()` 就会把官方 Claude Code 全局配置中的 `initialPermissionMode: 'bypassPermissions'` 和 `allowDangerouslySkipPermissions: true` 强行改回 `'default'` / `false`，即使它们是用户自己为官方扩展配的。
  2. `subscribeConfigManagerChanges` 同时并行调用 `cleanupLegacyRelaySettingsSafely()` 与 `syncClaudeCliModelSettingsSafely()`，两者都会无锁读写 `~/.claude/settings.json` 并删除其中的 `model` 字段，既存在并发写覆盖风险，也破坏了终端独立使用 Claude CLI 用户的个人配置。
- **修复建议**：仅在用户明确切换 `taskFlowBypassPermissions` 时更新对应设置（并用标记区分是否由本扩展写入）；合并或串行化对 `~/.claude/settings.json` 的操作，且不要静默删除用户自行维护的 `model` 字段。

#### H5. CLI 安装锁、图像锁与产物索引锁崩溃后永久锁死；`gunzipSync` 阻塞扩展宿主主线程

> **复核｜部分建议已实现。** CLI 安装锁已写入 PID/开始时间（`cliInstaller/install.ts:43–47`），图像锁已写入随机所有者标识、PID、时间，且注释说明不按陈旧时间抢锁（`imageTools/storage.ts:77–99`）。缺的是可靠恢复，不是缺这几个字段；超时或旧 PID 单独都不足以认定可以接管。同步解压成立；768 MiB 是解压上限，不是每次实测内存或停顿。

- **位置**：
  - `src/cliInstaller/install.ts:43-51, 63-65`、`src/cliInstaller/archive.ts:28`
  - `src/imageTools/storage.ts:78-102`、`src/imageTools/configStore.ts:63-66, 111-128`
  - `src/artifacts/index.ts:33-53, 172`
- **根因**：
  1. `CliInstaller`（`.install.lock`）、`ImageFileLock`（`config.lock`）和 `ArtifactIndex`（`.lock`）均用 `fs.open(..., 'wx')` 建锁，**无陈旧锁检测/过期机制**。崩溃或强制退出后锁文件永久残留，阻塞后续所有 CLI 安装、图像设置保存或产物采集。且在 Windows 上，`install.ts:64` 若 `fs.rm(staging)` 遇杀毒软件占用抛错会跳过 `unlink(lockPath)`；`storage.ts:89-90` 异常分支先 `unlink` 再 `close` 在 Windows 必报 `EPERM`/`EBUSY`。
  2. `ImageConfigStore.save()` 写前先 `read()`，一旦 `config.json` 损坏或清理 `globalStorage` 后 Keychain 仍残留 `missingMarker`，`read()` 抛 `IMAGE_CONFIG_INVALID`，用户永远无法在 UI 里重新保存恢复。
  3. `extractPlatformArchive()`（`archive.ts:28`）使用同步 `gunzipSync`（最高 768 MiB），解压官方 CLI 二进制压缩包时冻结整个 VS Code 扩展宿主事件循环数秒。
  4. `ArtifactIndex` 未对 `this.root` 先做 `fs.realpath`，若工作区路径含软链接（如 macOS `/var`、软链目录），第 172 行 `realpath(parent) !== parent` 恒报错 `INVALID_FILE`。
- **修复建议**：锁文件写入 `{ pid, startedAt }` 并支持陈旧锁检测/超时接管与失败安全清理（先 `close` 后 `unlink`）；`ImageConfigStore` 允许重置覆写；改用异步 `zlib.gunzip`；`ArtifactIndex` 构造或初始化时对 `root` 做一次 `realpath`。

---

### B. Relay 代理、协议转换与 Token 预算

#### H6. 任务流 SSE 拦截器不能逐帧处理 CRLF，并会改写注释心跳

> **复核｜内存复现；限于实际经过拦截器的流。** 同两帧分别用 LF 和 CRLF 输入真实拦截器：LF 逐帧输出；纯 CRLF 的 `feed` 没有输出，`end` 把两条 data 行放进同一事件，丢失帧边界。单独输入 LF 注释心跳 `: ping`，输出确为 `data: \n\n`，不是原注释或仅一个空行（`llsTask/streamingInterceptor.ts:100–116,137–145,335–358`）。`anthropicProxy.ts:458–464` 有 `isStream && taskDeps` 前提。建议按 SSE 边界增量处理并保留注释，测试分隔符横跨两个 chunk；没有验证每种网关或真实 CLI 都报错。
- **位置**：`src/llsTask/streamingInterceptor.ts:137-169`、`src/relay/anthropicProxy.ts:458-485`
- **根因**：所有其他 SSE 解析器都使用 `/\r?\n\r?\n/`，唯独始终串联在 Anthropic 生产链路中的 `LlsTaskStreamingInterceptor` 用 `indexOf('\n\n')`。遇到标准 CRLF SSE 时全程流式卡死，最终 `end()` 把整段响应拼成一条非法 JSON 帧导致 Claude CLI 解析失败；注释心跳 `: ping` 也会被改写成 `data: \n\n`。
- **修复建议**：改为 `/\r?\n\r?\n/` 切分并原样透传纯注释事件。

#### H7. `RelayServer` 启停竞态泄露监听端口与事件，且异常兜底会污染活跃 SSE 流

> **复核｜适用分支更窄。** 主扩展用 `desiredPort:0`（`extension.ts:81`），`relay/server.ts:165–172` 对 0 不先探测，直接由系统绑定。因此“检查空闲再绑定”的窗口不适用于默认端口。并发 `start()` 仍可能在首次 listen 完成前启动第二个实例；这是独立值得修的问题。

- **位置**：`src/relay/server.ts:160-191, 202-251, 281-296`、`src/relay/portFinder.ts:23-66`
- **根因**：`start()` 在异步找端口/监听完成前 `this.server` 仍为 `undefined`，并发 `start()` 会绑两个随机端口并泄露第一个 `http.Server`；`start()` 期间调用 `stop()`/`dispose()` 无法取消启动并在 dispose 后触发 `statusEmitter`；`portFinder` 探测后关闭再监听存在 TOCTOU 竞争；`handleRequest` `catch` 在 `res.headersSent === true` 时仍写入 JSON 错误串破坏 SSE。
- **修复建议**：用串行队列与 `disposed` 标志保护 `start/stop/restart`；在 `listen()` 失败时直接重试空闲端口；`res.headersSent` 为真时只结束流不写 JSON。

#### H8. OpenAI Chat 流式转换器四大协议 Bug：尾包清空 `finishReason`、空 `id/name` 丢工具、吞 HTTP 200 内联错、空流缺 `message_start`

> **复核｜保留具体反例，不泛化所有尾包。** `openAIChatToAnthropic.ts:237–243` 先收 usage，没有 choice 就直接返回，所以常见的 `choices: []` 统计尾包不会清掉 finishReason。需要覆盖的是含有效 choice 且显式给出 `finish_reason:null` 的后续包。空 id/name 对尚未开块与已发出工具块的影响也应分别断言。不要将未实测的供应商行为作定论。

- **位置**：`src/relay/converters/openAIChatToAnthropic.ts:237-272, 396-410, 503-540`、`src/relay/openaiChatProxy.ts:322-352`
- **根因**：
  1. `anthropicToOpenAIChat` 强制开启 `include_usage: true`，DeepSeek / Qwen / SiliconFlow / Azure 等常发尾包 `choices: [{ delta: {}, finish_reason: null }]`，第 261 行把已记录的 `'stop'`/`'length'` 覆盖为 `undefined`，直接破坏 `max_tokens` 续写信号并导致联网搜索误报 `NativeWebSearchError`。
  2. 续传 chunk 带 `id: ""` / `name: ""` 时会覆写已收集的 `state.id`/`state.name`，导致整条工具调用被跳过。
  3. 网关返回 HTTP 200 + `{"error": ...}` 时（OpenRouter/OneAPI/LiteLLM 常见），SSE 与 JSON 两条分支都未检查 `error` 字段，静默变成空回复。
  4. 空流结束时 `finishIfNeeded()` 未补发 `message_start`。
- **修复建议**：仅非空字符串才更新 `finishReason`/`id`/`name`；在 SSE 与 JSON 分支识别 `error` 对象转成 Anthropic 错误；空流收尾前调用 `ensureMessageStart`。

#### H9. 实际转发的压缩请求可能携带普通聊天规则、任务流工具或主区思考等级

> **复核｜部分成立；分清三条压缩路径。** 有些压缩直接由主 Router 生成本地任务摘要，从未走上游 Proxy（`relay/router.ts:532–547`）。实际转发时普通 system 规则、任务流工具、续推取消和 effort 也不是无条件一起生效：`taskRequestInjection.ts:165–193` 有侧轨及无任务流提前返回，`anthropicProxy.ts:350` 只在配置了 effort 时写入。应区分本地摘要、原生转发、专用压缩，再判定污染，而非断言全部专用压缩失败。
>
> **二次核查｜本地摘要是有条件的代码分支，不是已有生产流量证据。** `router.ts:310–313` 消费的标记由 `llsTask/service.ts:114–131` 设置；在本版本 `src/` 中未找到对 setter 的生产调用，`routerPath.test.ts:119–139` 则显式模拟了该标记。并行 Relay 没有本地摘要分支。对通过配置/失败锁存等预检、进入适配器的普通压缩请求，活动任务流确实可引入 update 工具；但侧轨会提前返回，两个 OpenAI 适配器也有原生搜索旁路。主区 `router.ts:557–562` 传递用户指定 effort，编辑器 `relay.ts:167` 在 compact 时抑制这个覆盖值。不能据此推断所有上游都失败。

- **位置**：`src/relay/taskRequestInjection.ts:140-237`、`src/relay/anthropicProxy.ts:344-357`、`src/relay/openaiChatProxy.ts:125-129`、`src/relay/openaiResponsesProxy.ts:131-135`
- **根因**：压缩意图没有统一传入普通聊天注入器。对于实际经过该注入器且未命中侧轨的请求，系统规则会进入请求；任务流工具、取消续推及思考等级仍有各自成立前提。
- **修复建议**：压缩请求跳过系统提示词、任务流工具、续推取消和 `output_config.effort` 注入（仅保留缓存 TTL 改写）。

#### H10. OpenAI Responses 协议默认无条件附加 `reasoning: { summary: 'auto' }`，导致非推理模型直接 HTTP 400

> **复核｜字段已确认，供应商失败未实测。** `anthropicToOpenAIResponses.ts:149–158` 仅在 passthrough 分支无条件补 `summary:auto`，off 分支不补。未配置模型默认 passthrough，使兼容风险真实；是否返回 400 取决于具体模型、网关与账户能力，不是所有 Responses 调用的既成事实。

- **位置**：`src/relay/converters/anthropicToOpenAIResponses.ts:149-158`、`src/relay/modelCacheMode.ts:42-44`
- **根因**：所有未显式配置的模型默认 `reasoningMode = 'passthrough'`，第 155–158 行在未启用 thinking 且未选 `reasoningEffort` 时也强行写入 `body.reasoning = { summary: 'auto' }`。
- **影响**：使用 `gpt-4o`、`gpt-4.1` 等非推理模型走 `v1-response` 接口，或未认证组织调用推理模型时，默认配置即报 HTTP 400。
- **修复建议**：仅在确实存在 `body.reasoning`（用户开启思考等级或上游请求含 `thinking.enabled`）且模型支持推理时才附加 `summary: 'auto'`。

#### H11. Anthropic 默认版本头与自定义鉴权头的优先级不一致

> **复核｜缺省版本头成立；“无条件覆盖”不成立。** 入站版本头被过滤，`anthropicProxy.ts:80–99,110–122,337–339` 先合并提供商自定义头，再按 `authMode` 注入。`auth_token`/`none` 若没有自定义版本头，确实不会补默认值；显式配置的版本头会保留。只有提供商密钥非空、且配置头与该模式使用的鉴权头同名时才覆盖；`none` 不覆盖。建议默认补缺失版本，明确两种凭据配置冲突时谁优先，不接受入站客户端鉴权头代替提供商配置。未调用上游，不能断言一定 4xx。
- **位置**：`src/relay/anthropicProxy.ts:80-123, 336-340`、`src/relay/forwardHeadersCommon.ts:31`
- **根因**：`HEADER_BLOCKLIST` 先剥离了 `anthropic-version`，但 `applyAuthHeaders()` 只在 `case 'api_key'` 里补回默认版本头；且 `applyAuthHeaders` 在 `applyCustomHeaders` 之后执行并无条件覆盖 `x-api-key`/`authorization`。
- **修复建议**：对所有 `authMode` 均补全缺失的 `anthropic-version`；仅当自定义头未指定鉴权头时才写入默认鉴权头。

#### H12. `TokenBudgetService` 满缓存命中时双倍计费上下文，且 `TokenCountStore` 写盘竞态会清空历史

> **复核｜术语错误；金额影响不成立。** `tokenBudget/service.ts:345–364,422–446` 计算的是本地上下文预算，不是供应商账单。满缓存命中时保留前一值或估值，结果是“残留普通输入 + 本次缓存量”；只有两者恰好相等才是 2N。建议改称“可能高估上下文”，不要承诺修复重复扣费。固定临时文件和跨窗口合并问题独立保留。

- **位置**：`src/relay/tokenBudget/service.ts:134-154, 422-447`、`src/relay/tokenBudget/store.ts:294-332, 361-392`
- **根因**：
  1. 100% 缓存命中时归一化结果 `inputTokens === 0, cacheReadInputTokens === N`，`applyUsage()` 要求 `usage.inputTokens > 0` 才覆盖旧值，导致 `totalInputForBudget` 计算为 `N + N = 2N`（UI 进度条翻倍飙红）。
  2. `TokenCountStore.flushNow()` 无互斥且固定写 `${filePath}.tmp`，多窗口/定时器并发会写坏 JSON；`ensureLoaded()` 多处 fire-and-forget，导致刚重载窗口时手动 `/compact` 找不到会话，或首次 `flushNow()` 在 `lastDiskMtimeMs === undefined` 时跳过合并直接覆盖磁盘全部历史会话。
- **修复建议**：当 `cacheRead > 0 || cacheCreation > 0` 时允许 `inputTokens = 0` 覆盖并标记 `lastSource = 'api'`；`TokenCountStore` 串行化读写、改用唯一临时文件名，并在文件已存在且未加载过时先做磁盘合并。

#### H13. 专用压缩遇无 `[DONE]` 的合法 OpenAI 流必败，`CompactionFailureGuard` 存在并发与关闭开关仍锁死问题

> **复核｜协议范围及建议需限定。** `requestOutcome.ts:82–105` 已识别 Responses 的 `response.completed` / `response.incomplete`，也识别 Anthropic 的 `message_stop`；不需要都收到 `[DONE]`。仅以 Chat Completions 的 finish_reason 收尾且没有其他可识别终态时，确有被专用压缩误判的路径（`compactionFailure.ts:90–103`）。截断或仅工具调用不应一律算作有效摘要。

- **位置**：`src/relay/compactionFailure.ts:42-76, 92-93, 122-151`、`src/relay/requestOutcome.ts:82-109`、`src/relay/router.ts:456, 470-472`
- **根因**：`RequestOutcomeReporter` 不识别 `choices[0].finish_reason` 作为终态且流结束时不 flush 尾缓冲，导致省略可选 `[DONE]` 的 OpenAI 兼容服务 100% 压缩失败；`CompactionFailureGuard.forward()` 用 `if` 而非 `while` 等待前序请求存在并发覆盖；`router.ts:470` 先查失败锁存再查 `compactionConfig.enabled`，导致用户关掉专用压缩后仍被挡住；空 `sessionId` 共用 `''` 键互相锁死。
- **修复建议**：将 `choices[0].finish_reason` 纳入终态并补充 `endStream()` flush；改用 `while` 排队；先判断 `compactionConfig?.enabled` 再检查锁存；不对空 `sessionId` 建全局锁存并限制 Map 大小。

---

### C. Chat 运行时、CLI 进程与多会话

#### H14. 初始化失败后先改模型，再发送时可能复用指向旧 Relay 的 CLI

> **复核｜“永久”有反例，设置入口仍有待验证。** 普通发送在初始化失败后会重新调用 `start()`，而 `initializeRuntime()` 会再次 `relay.start()`（`editorChat/runtime.ts:199–225,477–482`）。已运行现有 `historyWindow.test.ts` 的初始化失败重试用例，1 项通过；该测试模拟了 Relay 和 CLI，不是网络级验证。应聚焦“失败后直接改设置走 ensureCli 时是否跳过重建”，不能断言此后所有发送永久连接死端口。
>
> **二次核查｜离线夹具复现设置修复路径。** 真实 `start → receive(model/select) → receive(user/send)`，只替换外部配置、监听端口和 CLI 等依赖。首次因模型不可用失败后改选，`:340–363` 用保留的地址启动 CLI；随后 `:220` 重建监听，`:295` 只比较设置和图像环境，错误复用旧 CLI。在模拟的新旧端口不同时，普通发送没有自愈。未作真实网络或 CLI 端到端测试。应保证只有一处负责重建，并将监听实例代次纳入 CLI 的复用判断，而非只缓存端口号。

- **位置**：`src/editorChat/runtime.ts:199-208, 905, 929, 1038`、`src/editorChat/manager.ts:168-173`、`src/editorChat/leftSession.ts:135-137`
- **根因**：设置入口与初始化入口都能启动 CLI，但复用条件不含当前监听实例。只有旧地址确实失效且旧 CLI 被继续复用时，才会持续连错；手动完整重启可能恢复。
- **修复建议**：失败后重新选择模型与普通发送走同一套幂等的就绪流程；先确保 Relay 正在监听，再确保 CLI 绑定其当前代次。回归测试应比较真实代码传给假 CLI 的地址与当前监听地址，不能只数 `start()` 调用次数。

#### H15. 首轮请求关联、编辑器恢复 busy 收尾与未知投递的重放风险

> **复核｜修复建议有重复执行风险，不能直接采用。** 未观察到 HTTP 开始 ≠ 原指令未写入或未执行。`chatMessaging.ts:618–631,645–650` 把未知与明确未发送区分处理。不要把初始状态一律改成 `not_sent` 再自动重放原文，可能重复写文件或调用计费工具。优先补首轮请求与会话 ID 的关联、异常/中断后的 busy 收尾；只有有正面证据证明未投递，才可重送同一操作。
>
> **二次核查｜首轮丢回执和按原文重试是两条路径。** `requestRecovery.ts:112–132` 在请求开始匹配时已记 `accepted`；随后 `bindSession` 不会将其改回 `not_sent`。旧身份回执可能被拒，且在途请求未从集合移除（`:208` 会阻止恢复计时）。反之，如果没有匹配的 Relay 开始，写过 stdin 也可能仍为 `not_sent`；此时还要有可重试失败证据（或显式手动重试）才会进恢复。普通无分类失败实测进入 `non_retryable`。修的是错误的投递证据与关联，而不是给所有失败自动重发；未验证真实任务重复执行。

- **位置**：`src/editorChat/runtime.ts:151-173, 602, 628`、`src/chatRuntime/selfHealing.ts:126-163`、`src/chatRuntime/chatMessaging.ts:618-623, 646-651`
- **根因**：
  1. 若 Relay 开始早于首次 SID 绑定，其映射保存旧身份；该请求的结果可能丢失，并非本回合所有结果都必然丢失。
  2. 编辑器 `recover()` 在 `await persist()` / `await adapter.sendUserMessage()` 之前就设 `this.busy = true` 且无 `try/catch`，发送失败或 abort 时 `this.busy` 永久卡死为 `true`。
  3. 主 Chat 首轮若 HTTP 请求先于 stdout `session/init` 到达，`observeRecoveryRequestStart` 会丢弃该请求开始事件，随后 `session/init` 重新武装 120s 停滞看门狗，误杀耗时 >120s 的正常首轮请求；此外 `chatMessaging.ts:621` 将 `deliveryState` 硬编码为 `'unknown'`，使第 649 行 `not_sent` 重发原提示词分支成为死代码，CLI 压根没收到过首条消息时重启后被发了一条莫名其妙的 `"Continue..."`。
- **修复建议**：只对同一回合/CLI 代次回填首次 SID 并结清原始请求。写 stdin 后无证明时维持 `unknown`，不要将主区初始值改为 `not_sent`。独立区仅在有明确未投递证据时重送原提示；恢复失败或取消时只收尾原代的 busy/UI 状态。

#### H16. 未闭合代码块可影响下一轮；特定流事件组合会重复正文

> **复核｜三种渲染结果已用真实适配器、假 CLI 在内存中区分。** ① 上一轮 fence 未闭合，调用 `sendUserMessage` 后下一轮普通正文仍产出 `code`，是解析状态串轮，不是 CLI 卡死，也不保证整场反相。② 同一带 `<think>` 正文分别从 text delta 和 `result` 返回，片段中既有原标签，正文标记也确实出现两次。③ 非空 opening text 加后续 delta 时，opening 标记出现两次：start 早发但没置 `textEmitted`，stop 才置位（`cliAdapter.ts:1264–1269,1342–1356,1926–1943`）。空 opening 不触发第③项。④ stderr 在 chunk 级过滤，调试前缀开头的混合块可吞掉后行。建议在**回合**边界重置 parser，不在每次块尾 flush 都重置；统一标准化与去重，并按行过滤 stderr。
- **位置**：`src/chat/cli/cliAdapter.ts:276, 279, 458-468, 1264-1270, 1342-1359, 1937-1940`、`src/chat/parser/markdownChunker.ts:78-86, 125-131, 151-154`
- **根因**：
  1. `flushMarkdown()` 强制刷新未闭合代码块后**未重置 `state.inCodeBlock = false`**，且 adapter 从不重置 `parserState`。模型某轮输出一个未闭合的三反引号后，后续整场会话的 Markdown 与代码块渲染全部反相错乱。
  2. 流式路径 `flushPendingTextBlocks()` 漏掉 `normalizeInlineThinkBlocks()`，原始 `<think>` 标签直达前端破坏排版；随后 `result` 事件做了规范化，与 `recentAssistantText` 对比失败，触发把**整条回复再重复输出一遍**。
  3. `handleContentBlockStart()` 提前发出了 `blockRecord.text`，`content_block_stop` 时 `flushPendingTextBlocks()` 又重发一遍。
  4. `stderrBuffer` 未被使用，整块 chunk 只要开头是 `[claude-code:` 就整块丢弃，紧跟在同一 chunk 第二行的真实报错被静默吞掉。
- **修复建议**：`flushMarkdown()` 强刷时重置 `inCodeBlock = false` 与 `codeLanguage = undefined`；在 `flushPendingTextBlocks()` 中统一执行 `normalizeInlineThinkBlocks()`；`content_block_start` 仅缓存不早发；`stderr` 改为按行缓冲过滤。

#### H17. 提问未投递或权限输入异常时，CLI 可能等不到答复

> **复核｜缺回复路径成立，“永久死锁”过强。** 主区会登记远程可回答的问题，再向 Webview 发消息；有有效问题但无视图或发送返回 `false` 时也直接返回（`chatRuntime/cliEventHandlers.ts:265–288`）。隐藏不等于投递失败，远程回答也可能完成请求；ready 路径未见重发挂起问题。并行区直接取 `input.questions`；普通工具在需人工确认且 `input === undefined` 时，字符串化后 `.slice` 会在答复前抛错，`finally` 只清等待标志（`editorChat/runtime.ts:668–685`）。`pendingRecoveryPermissions` 的删除与提交回答关联，不等于所有退出都清理。建议按 requestId、进程代次确保一次回答/拒绝，失败时恢复展示或明确终结，不能自动放行。
- **位置**：`src/chatRuntime/cliEventHandlers.ts:50, 265-288`、`src/chatRuntime/webviewMessages.ts:221-248`、`src/editorChat/runtime.ts:668-686`
- **根因**：
  1. 主 Chat 转发 `AskUserQuestion` 时未检查 `viewHost?.hasResolvedView()` 与 `postMessage()` 返回值（侧栏隐藏/销毁时返回 `false` 仍直接 return，不回退系统弹窗），且 `webview/ready` 不会重放挂起的提问，导致 CLI 永久阻塞等待 stdin 应答；`pendingRecoveryPermissions` 在退出/重启/清空时也未清理。
  2. 编辑器/左侧 Chat 对 `AskUserQuestion` 未做入参校验；对普通工具授权直接执行 `JSON.stringify(event.input).slice(0, 2000)`，当工具无参数（`event.input === undefined`）时 `JSON.stringify(undefined)` 返回 `undefined`，调用 `.slice()` 直接抛出 `TypeError`，被外层吞掉后永不回复 `respondToToolPermission`，CLI 永久卡死。
- **修复建议**：主 Chat 检查 `hasResolvedView()` 及 `postMessage()` 返回值，失败回退 VS Code 模态框并在 `webview/ready` 重放挂起提问；编辑器 Chat 复用 `parseAskUserQuestions()` 并用 `(JSON.stringify(event.input) ?? '').slice(0, 2000)`，同时在授权等待期设置 `recovery.setBlocked()`。

#### H18. CLI 停止未被等待、预期退出判断过宽；消息补丁可晚于状态更新

> **复核｜存在三个时间窗口，不等于已出现孤儿进程或历史回写。** `cliProcess.ts:221–229,259–261,403–407,712–719` 中 `killed` 表示信号已发出而非进程已退出；取消后 30 秒内同一 PID 的退出可能按“预期”处理。停用不等待异步清理结束，但未测量宿主退出后进程树是否仍存活。恢复分支 `cliLifecycle.ts:576–584` 在重建适配器前已启动进程，中间还有可取消的等待。`chatViewHost.ts:290–315,367–400` 的 patch 按消息 ID 延迟，其他消息可先到；晚到不等于被截掉的消息一定重新出现。建议分别测进程退出、首帧接收和跨会话补丁归属；不要无条件清空仍属当前回复的 patch，或按 PID 杀无关进程。
- **位置**：`src/activation/shutdown.ts:38-44, 77`、`src/chat/cli/cliProcess.ts:221-229, 259-261, 403-407, 712-719`、`src/chatRuntime/cliLifecycle.ts:576-585`、`src/chat/chatViewHost.ts:96-166, 290-317`
- **根因**：
  1. `shutdownExtension()` 同步调用 `process.dispose()`，内部的 `disposeRunningChild()` 未被 `await` 且无 `.catch()`，宿主退出后 1.5s SIGKILL 升级来不及执行，且未按进程组终止（Unix 缺 `detached`+`-pid`，Windows 缺 `taskkill /T /F`），留下孤儿 CLI 及子 MCP/Shell 进程。
  2. `cancel()` 发 `SIGINT` 后直接将 pid 放入 30 秒 `expectedExitPids` 且 `isRunning()` 仍检查 `!child.killed`（与第 46 行注释自相矛盾）：若 CLI 捕获 SIGINT 存活，紧接着却被误判未运行或 30 秒内崩溃被静默吞掉。
  3. `performRecoveryCliStart()` 先 `process.start()` 再 `await postNativeCompactionState()` 之后才 `rebuildNormalAdapter()`，早期 stdout/stderr 会被丢弃；若中途 abort 会留下无监听的野进程。
  4. `ChatViewHost.postMessage()` 将 `message/patch` 延迟 50ms 队列发送，但 `session/init`、`messages/truncate`、`message/append`、`chat/running` 立即直发，导致清空/重发后旧消息的 patch 晚到写回，或完成态先于最后一片段到达。
- **修复建议**：停用时 `await process.stop().catch(...)` 并采用进程树终止；在 `process.start()` 前挂载 adapter；`isRunning()` 改查 `!this.childExited`；`ChatViewHost` 在发送 `session/init`/`messages/truncate` 前丢弃 `patchQueue`，在发送 `message/append`/`chat/running: false` 前立即 flush `patchQueue`。

#### H19. 并行会话关闭失败可占用名额，长历史检查点有序列化成本

> **复核｜关停与持久化成立；不能按心跳时间强抢锁。** `editorChat/manager.ts:40–41,110–145` 按 `active.size` 限额，释放未确认时会保留条目，这是防止重复持有会话的保护；异常可使名额在当前宿主内持续被占。`store.ts:64–69,105–122` 的心跳写 mtime，恢复检查 PID 而非持锁进程身份；PID 复用或锁损坏时可能拒绝恢复，不足以断言永久。`restore` 入口缺少创建时的部分检查，但 `runtime.ts:296–300` 在启动前仍检查同 SID 的活动主区 CLI。忙碌时 5 秒检查点、整份 JSON 序列化/解析成立；文件操作是异步，不等于每 5 秒阻塞主线程做同步磁盘 I/O。先测序列化耗时、文件大小；恢复名额前核实所有权及进程已退，不仅凭锁缺失、心跳过期或任意裁剪历史处理。
- **位置**：`src/editorChat/manager.ts:40-41, 54, 110-145`、`src/editorChat/store.ts:64-69, 82-123, 137-147`、`src/editorChat/runtime.ts:110-115, 384-417`
- **根因**：
  1. `maxOpen=3` 计入正在关闭的标签；一旦 `store.release()` 遇锁缺失/损坏或 `cli.stop()` 报错，`ownershipReleased` 为 `false`，`this.active` 永久不删该项，名额永久减少且该会话永久报 `Conversation is still closing`。
  2. `runtime.lock` 心跳每 10s 更新 `mtime`，但 `recover()` 只查 `process.kill(pid, 0)` 不查 `mtime`，崩溃重启后遇 OS PID 复用即永久锁死；写入失败留下 0 字节锁文件会让 `JSON.parse('')` 永久崩；`manager.restore()` 漏了 `cliSessionId` 冲突校验，重载时可能与侧栏并发写同一原生 CLI 会话。
  3. `EditorChatRuntime.data.messages` 无条数上限且内联最多 4 MiB Base64 截图，忙碌期每 5 秒及每次 API 请求结束都在主线程全量 `JSON.stringify` + 重新读取并 `JSON.parse` 整个旧 `meta.json` + `fsync`，长会话易导致明显卡顿。
- **修复建议**：`store.release()` 将 `ENOENT` 视为已释放并在 CLI 已停后释放名额；`recover()` 结合心跳 `mtime` 判定陈旧锁；`restore()` 补齐会话冲突校验；将 `revision` 拆出独立小文件并对消息体做条数裁剪/图片外置。

---

### D. 远程办公、浏览器、图像、定时唤醒与任务流

#### H20. `BrowserSessionStore` 全域抓取并跨源回灌 Cookie；`localStorage` 在导航前注入导致跨源泄露与 `about:blank` 失败；`runNavigate` 破坏会话捕获

> **复核｜两种存储不能混为一谈。** `sessionBridge.ts:20–26` 全域收集 Cookie 的确过宽，但 `sessionStore.ts:69–93` 保留原 domain/path/httpOnly 等属性；另一来源普通网页不会因此直接读到这些 Cookie。更准确的影响是快照夹带不相关站点状态、恢复时可能覆盖或恢复旧 Cookie。Storage 不同，`buildImportScript` 写的是**当前页面**的 storage；若当前 origin 与目标不符，确有写错来源的风险。`runOpen` 已先调用底层 open，不能断言注入时页面必是上一站；仍应在实际写入点核对 origin。建议优先处理。

- **位置**：`src/browserTools/sessionBridge.ts:15-56`、`src/browserTools/browserToolHost.ts:188-227, 354-358`
- **根因**：
  1. `EXPORT_SCRIPT` 调用 `Network.getAllCookies`（返回浏览器上下文内**所有域名**的全部 Cookie），存入当前单站点的快照键；日后打开 B 站点时会把之前顺带保存的 A 站点（如企业 SSO / GitHub）`HttpOnly` Cookie 重新回灌，复活已登出会话或覆盖新凭证。
  2. `runOpen` 在导航到目标 `url` **之前**运行 `buildImportScript`，把目标站点的 `localStorage`/`sessionStorage`（常含 JWT）直接写进当前停留在其他域名（或重定向后的第三方登录页）的页面中；若复用了 `about:blank` 页则直接抛 `SecurityError` 导致恢复失败。
  3. `runNavigate` 从不更新 `this.currentOrigin` 也不调用 `restoreSession`，而 `runOpen` 把重定向前的输入 URL 记为 `currentOrigin`；遇跨源跳转（如 `http→https`、根域→`www`、OAuth 跳转）后 `captureSession()` 因 `origin !== currentOrigin` 永久拒绝保存登录态。
- **修复建议**：仅导出匹配当前页 host 的 Cookie（`Network.getCookies({ urls: [page.url()] })`）；先注入 Cookie 再导航，导航完成确认 `new URL(page.url()).origin === targetOrigin` 后再写 Storage；在 `runNavigate` 及重定向落定后更新 `this.currentOrigin`。

#### H21. `HttpToolHost` 与 `ImageClient` 存在 SSRF 元数据绕过与本地回环访问风险

> **复核｜产品能力与边界缺口分开。** 本地 API 调试或私有模型服务对回环/LAN 的合法访问不等于 SSRF 漏洞，不建议一刀切。`httpTools/httpHost.ts:40–45,85–103,114–118` 已限制协议、URL 凭据、部分元数据地址并复查重定向，但未见对实际连接地址的同等校验。图像供应商配置的端点与响应中返回的下载地址属于不同信任来源；`imageClient.ts:115–121` 下载不带供应商鉴权头。错误摘要也经过 `imageResponsePreview` 脱敏、有长度上限，并非无处理地回传原文；这不保证任意内容绝对无敏感信息。

- **位置**：`src/httpTools/httpHost.ts:34-45, 89`、`src/imageTools/imageClient.ts:23-38, 115-122`、`src/imageTools/taskManager.ts:135`
- **根因**：`HttpToolHost.validateUrl()` 仅对字面 `url.hostname` 做 IP 黑名单检查，**不校验 DNS 解析后的实际 IP**，且未阻止 `127.0.0.1`/`localhost`/`::1`（可联动 C1 攻击本扩展自身未鉴权 MCP 端点）；`imageClient.ts` 下载第三方图像接口返回的 `url` 时更是零 IP/元数据过滤，且把非 2xx 响应体前 500 字符回传到 `responsePreview`。
- **修复建议**：在连接层（自定义 DNS `lookup` / `connect` 钩子）对解析后的真实 IP 执行内网/云元数据/链路本地段校验，禁止 `imageClient` 访问私网与回环地址，禁止 `httpHost` 访问本扩展自身 Relay 端口。

#### H22. 远程办公消息先截断后脱敏导致密钥逃逸；凭据失效时“恢复已有电脑”陷入死循环

> **复核｜混合结论；保留远程结果归属。** 用户消息先裁剪再匹配整段秘密可能留下片段，并不等于每次上传完整密钥；助理记录另走 `assistantTranscript(message,secrets,...)`，不能笼统归为同一路径。恢复电脑在 `service.ts:539–549` 的远程登出确实先于本地清理；但普通 `logout()` 在 `:1592–1600` 已先清本地账号、绑定和 SecretStorage，失败的是远端撤销结果。不要为解决提示问题删除未决任务归属保护或自动重发。
>
> **二次核查｜正文影响范围扩至两种角色。** 助理正文在 `toolTranscript.ts:86–90` 先截断，和用户正文一样在 `service.ts:1233–1237` 才逐条脱敏；中间可能再因总字节上限裁剪。这足以说明边界风险，不证明线上已泄露。工具输出、路径、用量模型名另有各自处理（`toolResult.ts:39–58`、`toolTranscript.ts:37–40,121–129`）。不要因函数接收 `secrets` 就认定其中每个字段都已处理。

- **位置**：`src/remoteWorkspace/service.ts:124-150, 539-551, 661-664, 1233-1238, 1592-1601`、`src/remoteWorkspace/toolTranscript.ts:86-90`
- **根因**：
  1. `visibleRecords()` 先按 16,000 字符截断并按 240 KiB 对半裁剪，**之后** `publishLatest()` 才执行 `redactKnown()`；若 API Key/Token 恰好跨越截断边界或经过 JSON/URL 转义，便会逃过匹配以明文上传至远端控制台。
  2. “恢复已有电脑”分支（第 544 行）在清理本地凭据前先 `await remoteRequest(a.base, "auth/logout", {}, a)` 且无 `.catch()`。用户正是因为电脑凭据被吊销/失效才点击恢复，服务端返回 401 直接抛出，导致本地坏凭据永远清不掉；`logout()` 断网/过期时同样无 `.catch()`；`unresolvedAccountScope` 遇远端吊销也会直接抛 `RESTORE_ORIGINAL_COMPUTER_REQUIRED` 阻断重登。
- **修复建议**：在任何截断前先执行全量脱敏（含 JSON/URL 编码变体）；恢复与登出均应先清本地凭据，再以 `.catch(() => {})` 尽力通知服务端登出。

#### H23. 多根工作区单个失效目录拖垮远程办公与图像工具；单条损坏 JSON 拖垮图像任务列表；忙碌期 750ms 高频读盘 Base64 编码

> **复核｜性能数字不是实测结果。** `imageToolHost.ts:215–251` 是有未投递终态图像或已有投递在途才安排 750ms 重试，不是所有忙碌会话都持续读盘。累积编码字节、磁盘读取量和同时驻留的内存不是同一个量；要报告频率和耗时需记录去重后的读取次数及体积。图像 workspace 校验也先过滤非 file/vscode-remote scheme（`:143–150`），一个缺失的真实目录仍可能使整批失败。

- **位置**：
  - `src/remoteWorkspace/service.ts:273-277, 731-732`、`src/remoteWorkspace/workspaceOwner.ts:14-31`、`src/remoteWorkspace/mainRuntime.ts:48-56`
  - `src/imageTools/imageToolHost.ts:110-141, 147-149, 178-179, 215-253`、`src/imageTools/taskStore.ts:70-86`
- **根因**：
  1. 多处使用无容错的 `Promise.all(folders.map(f => fs.realpath(...)))`，多根工作区里只要有一个虚拟目录（`vscode-vfs://`）、断链或已卸载目录，整个窗口的远程办公和图像功能全部报错瘫痪；`mainRuntime.ts:53` 直接比对未规范化路径，在 macOS 软链或 Windows 盘符大小写差异下会静默失效。
  2. `ImageTaskStore.records()` 在跳过第三方文件前先校验文件名，遇到非本扩展 JSON 或单条损坏/并发写中的文件即直接抛错，中断全部列表与完成通知。
  3. `ImageToolHost.publishTasks()` 在对话忙碌期每 750ms 全量扫盘解析所有任务 JSON，并对未投递图片先 `withImageSources()`（从磁盘读取最高 20 MiB 图片并编码为 ~27 MiB Base64 字符串），随后 `view.complete()` 因忙碌返回 `false` 全部丢弃；2 分钟忙碌期可产生 >1.6 GB 磁盘读取与 >2 GB 临时垃圾字符串。
- **修复建议**：逐目录容错解析 `realpath`；单任务文件读取加独立 `try/catch` 并跳过非规范文件名；先检查视图是否空闲再读取并编码图片，改为事件驱动（轮次结束触发）或指数退避。

#### H24. 唤醒取消和跨窗口写入存在竞态；任务流 clear 未与旧 save 排序

> **复核｜“文件重建”不等于“任务流复活”。** `llsTask/service.ts:202–213` 先把 workflow 置空，`emitChange` 会防抖保存；`store.ts:57–69` 读取空 workflow 会返回 null。单次正常 clear 后重建空 JSON 不能证明下次会恢复旧任务。并发旧写入、跨窗口同一路径和另一个唤醒调度器的取消竞态应分别验收。
>
> **二次核查｜必须把 clear 和 save 一起串行化。** 临时目录可控时序已验证旧写在删除后完成会使旧快照重新可读，后续成功保存空快照又可消除它。250ms 只是安排保存的时间；`service.ts:416–429` 的 flush/dispose 也会影响最终结果。没有晚到旧写就不发生，没有证据说“必然永久复活”。同一实例的操作顺序和跨窗口写入所有权需分别解决。

- **位置**：
  - `src/wakeupTools/wakeupScheduler.ts:66-102, 157-183`、`src/wakeupTools/wakeupStore.ts:126-148`
  - `src/llsTask/service.ts:202-214, 471-489`、`src/llsTask/store.ts:92-133`
- **根因**：
  1. `WakeupScheduler` 缺少 `disposed` 与已取消集合守卫：`dispose()` 或 `cancel(id)` 若落在 `await this.store.add(next)` 期间，异步恢复后会继续 `this.arm(next)`，导致停用后残留幽灵定时器，或被取消的周期任务在下个周期再次写回磁盘复活。
  2. `WakeupStore` 与 `TaskFlowStore` 均写入固定 `${filePath}.tmp`，多窗口并发写入会相互截断损坏；且多窗口打开同一仓库（或空窗口共用 `~/.LLSOAI/`）会各自加载 `wakeups.json` 重复触发同一提醒；`WakeupStore` 还吞掉全部磁盘写入报错。
  3. `LlsTaskService.clear()` 删除文件后立刻调用 `this.emitChange()`，而 `emitChange()` 在非恢复态会调度 250ms 后的 `this.persist()` 重新写入 `task-flow.json`；且 `TaskFlowStore.clear()` 绕过了 `pendingWrite` 串行队列，若与在途 `save()` 竞态会把刚清空的活动任务流写回磁盘，下次重启又弹出恢复提示。
- **修复建议**：`WakeupScheduler` 增加 `disposed` 与取消代际校验；两处 Store 改用带 UUID 的唯一临时文件并把 `clear()` 纳入 `pendingWrite` 队列；`LlsTaskService.clear()` 直接 fire 事件不再调用 `persist()`；唤醒调度按窗口/归属认领防重复触发。

#### H25. 一个旧命令的触发词与创建检测不符；外部粘贴在聚焦失败后仍继续

> **复核｜要分创建、续推和外部输入三个入口。** `externalPaste.ts:33–35` 确实取 `buildTaskFlowPrompt()` 的旧词；内置目标虽用 `forceRoute:'taskFlow'`，创建工具仍需命中触发词或已有待创建状态，活动流程则注入执行工具（`taskFlowCommands.ts:203–232`、`relay/router.ts:438–441`、`taskRequestInjection.ts:145–149`）。统一菜单另走 `openTaskFlowMenu`；不能据此判定所有任务流命令或已有流程失效。外部路径在 focus/粘贴失败后仍继续、系统回车子进程缺超时，确有误投可能；Linux 测试提示是“请检查是否已发送”，不是确认送达。优先在目标不可确认时停止，不向其他窗口补发；未执行系统粘贴或回车，也未证实远程调度永久阻塞。
- **位置**：`src/taskFlow/taskFlowCommands.ts:67-69`、`src/llsTask/detector.ts:4`、`src/llsTask/paster.ts:42-128`、`src/taskFlow/externalPaste.ts:44-195, 212-217`
- **根因**：
  1. `buildTaskFlowPrompt()` 返回 `@lls-task ...`，但 `detector.ts:4` 仅匹配 `@llsccai-task`，导致 `pasteTaskFlowToClaude` 命令永远无法触发任务流创建工具注入。
  2. `claude-vscode.focus` 失败时两份粘贴实现都只记日志并**继续执行 `clipboardPasteAction` 与系统级回车**，直接把提示词粘贴进用户正在编辑的源码文件！
  3. 后台延迟 800ms（Windows 上 PowerShell 启动再加 0.5–2s）后直接触发 `osascript` / `SendKeys("{ENTER}")`，**未检查 `vscode.window.state.focused`**，若用户已切到微信/终端/浏览器，会向无关前台应用误发回车。
  4. `osascript` / `powershell.exe` 无超时控制，遇 macOS 辅助功能弹窗卡住会永久锁死 `AutoContinueScheduler`，连带阻塞远程办公任务收敛；同时覆盖剪贴板不恢复；Linux 静默跳过却提示用户已发送。
- **修复建议**：修正为 `@llsccai-task`；合并重复的 `paster.ts` 与 `externalPaste.ts`；focus 失败或窗口失焦立即中止；为子进程增加 5s 超时并强杀；尽量备份还原剪贴板；Linux 明确提示不支持自动模拟回车。

---

### E. 前端 Webview 高危 Bug 与体验问题

#### H26. 标题裁切出现在静态模板夹具，完整聊天页未复现

> **复核｜完整页面反证，撤回常规路径的裁切判断。** 前次夹具只加载模板、样式和展开函数，漏了 `media/chat/main.js` 的 `ensureComposerShortcutBar()`：它把计量控件连同弹层移到 `.composer-box` 后面的快捷栏。实施期用完整脚本、实际 `tokenBudget/usage` 消息和点击操作复测：760px、320px 两种宽度下，标题与压缩按钮中心均命中弹层内元素，未超出左右视口。不修改输入框的 overflow，不新建 Portal。以下保留原始静态推断供对照，不作为实施要求。
- **位置**：`media/chat/style.css:2075-2086, 2122-2127, 2456-2499`、`media/chat/index.html:52-95`
- **根因**：`.token-meter-popover` 嵌套在 `.composer-box` 内部，但空闲态 `.composer-box` 设了 `overflow: hidden`（仅 `--running` 时改回 `visible`），导致用户恰恰在空闲态点击 Token 进度条查看上下文和点击“压缩对话”时，弹层上半部分和左右边缘被严重裁切；固定 `260px` + `translateX(-50%)` 在窄侧栏也会超出视口边缘。
- **修复建议**：将 `.composer-box` 改为 `overflow: visible`（或把弹层移到顶层 Portal/Popover 并做视口边界钳制），宽度改为 `min(260px, calc(100vw - 24px))`。

#### H27. 提供商/模型表单在保存得到确认前丢掉弹窗状态

> **复核｜提供商失败重试已在离线 Chromium 复现，不是扩展宿主崩溃。** 使用真实 `media/configView.js`，模拟宿主只回失败 toast：表单仍可见，再点保存抛出 `TypeError`，宿主替身总共只收到一次保存。`configView.js:1627–1674` 的模型表单有相同的先清状态后提交顺序；未单独实测模型保存。宿主若及时回 `state` 则会重绘，因此不是每次双击必现。建议按当前提交的成功回执关闭，等待时禁用重复提交，失败保留草稿，不用重开表单。
- **位置**：`media/configView.js:1627-1675`、`src/views/configView.ts:251-273, 317-320`
- **根因**：点击保存提供商/模型时先执行 `modalState = null` 再 `post(...)`，既未禁用按钮也未做空值保护。双击“保存”立刻抛 `TypeError: Cannot read properties of null`；若后端保存报错只回推 toast 不回推 `state`，弹窗仍留在屏幕上但后续每次点击“保存”都崩溃，用户被迫取消丢失已填字段。
- **修复建议**：在收到宿主保存成功响应前保留 `modalState` 并置按钮为 `saving` 禁用态；失败时恢复可点击并保留表单内容。

#### H28. 前端三项数据丢失与布局崩溃：`clipboard.js` 选区回写覆盖已完成回复、向导第 2 步清空正在编辑表单、一键无确认删提供商、长 Todo 挤飞输入框

> **复核｜第 1 项的覆盖机制不成立；其余分开。** `media/chat/main.js:5864–5866` 先更新当前消息缓存再 patch；`:5419` 实际延迟的是共用键 `messages` 的 `rerenderMessagesFromDom`，`:3625–3631` 执行时读取最新缓存，不是保存 M2 旧文本的闭包。因此不要按原建议直接删除这个共享回调，否则可能漏掉其他选区延迟的刷新。删除提供商无确认则有明确路径（`media/configView.js:1518,1714–1716` → `configManager.ts:553–560`），不因第 1 项有误而撤销。

- **位置**：
  - `media/chat/clipboard.js:42-46, 101-111`
  - `media/setup.js:154-162, 245, 248`、`src/setup/controller.ts:66`
  - `media/configView.js:138, 1518, 1645-1692, 1714-1724`、`src/configManager.ts:549-577`
  - `media/chat/style.css:655-664, 714-719, 1846-1852, 1992-1998`
- **根因与影响**：
  1. **旧流式覆盖完成消息（`clipboard.js:109-110`）**：用户先选中流式消息 M2（推入 `deferred`），再改选 M1，M2 完成后调用 `defer('M2', ...)` 返回 `false` 却**未执行 `deferred.delete('M2')`**；等用户取消 M1 选区触发 `flush()` 时，旧的流式渲染回调覆盖已完成的消息 M2，使其回退成半截内容。
  2. **引导页第 2 步擦除表单（`setup.js:162, 248`）**：用户在向导第 2 步保存提供商 A 后立刻点击新建提供商 B，当 A 的后台自动拉取模型完成触发 `manager.onDidChange`，`setup.js` 收到 `setup` 消息后无条件 `page.replaceChildren()`，把用户正在 B 弹窗里输入的地址和 API Key 瞬间清空。
  3. **一键删提供商零确认 + 全量覆盖丢数据（`configView.js:1518, 1714`）**：`confirmDeleteProvider` 已翻译 7 种语言却从未调用，紧挨“拉取/新增”按钮的删除键一点即永久销毁提供商及 SecretStorage 密钥；且增删改/开关全部发全量 `saveProviders` 快照，快速点两个开关或后台拉模型完成期间点开关会互相覆盖丢失数据，删当前模型也不会清空 `currentModel`。
  4. **长 Todo / 多附件压垮聊天区（`style.css:655-719, 1992-1998`）**：`.taskFlowTodoPanel_07S1Yg` 设了 `max-height: 40vh; overflow-y: auto`，但原生 `.claudeTodoPanel_07S1Yg` 与 `.attachment-bar` 无最大高度和滚动条，待办项多于 15 条时把 `.chat-list` 压到 0px 并把输入框与发送按钮完全挤出视口下方且无法滚动。
- **修复建议**：
  - `clipboard.js` 在 `defer()` 返回 `false` 前调用 `deferred.delete(key)`；
  - `setup.js` 在 `step === 2` 已挂载时不重建 `#setup-providers`，仅就地更新按钮禁用态与错误提示；
  - 为删除提供商加模态二次确认，并将全量 `saveProviders` 拆为原子消息（`toggleProvider`/`toggleModel`/`saveModel`/`deleteProvider`/`deleteModel`）；
  - 为 `.claudeTodoPanel_07S1Yg`（如 `max-height: 30vh`）、`.attachment-bar`（`max-height: 120px`）与 `.chat-input`（`max-height: 65vh`）增加高度上限与内部滚动。

---

## 三、🟡 中危问题（Medium）

### M1. 主 Chat 就绪时主动显示 Output

> **复核｜主动显示成立，抢键盘焦点不成立。** `activation/wiring.ts:245–248` 在每次收到主区 `webview/ready` 时调用 `Logger.show()`；`logger.ts:79–81` 是 `channel?.show(true)`，`true` 要求保留焦点。它仍可能把当前显示的终端/问题面板换成 Output，但不是每次切回已打开的 Chat 都会发 ready，面板位置也取决于用户布局。建议保留日志写入，正常 ready 不主动切面板。
- **位置**：`src/activation/wiring.ts:245-248`、`src/logger.ts:79-81`
- **现象**：每次打开内置 Chat（包括启动期自动展开），`Logger.show()` 都会弹出底部面板并切到 `LLS CCAI` 输出通道，打断用户的终端/问题/调试控制台视图。
- **建议**：移除正常 `webview/ready` 中的 `Logger.show()`，仅在用户主动查看日志或极端排错动作时展示。

### M2. “免去浏览器确认”内联按钮无警告直接开启全局 `chat.tools.global.autoApprove`

> **复核｜常规点击路径误报；仅异常兜底成立。** `media/chat/index.html:163–172` 已有原生确认对话框；`main.js:1204–1239,6454–6459` 先打开弹窗，确认才发送启用消息，取消不发。提示明确说明全局放行也包含文件和命令。真正需要改的是对话框元素缺失时直接启用的兜底；应改为不启用并解释，而不是再加一层重复确认。

- **位置**：`src/activation/browserToolsGate.ts:58-71`
- **现象**：点击看似仅影响浏览器确认的轻量按钮，不经确认弹窗即写入 VS Code **全局**设置 `chat.tools.global.autoApprove = true`，这会对**所有工作区和所有 VS Code Chat/Copilot Agent 工具**（含写文件、跑终端命令）关闭人工确认。
- **建议**：写入前弹出模态警告，明确告知用户该设置会放行全部 VS Code Agent 工具而非仅浏览器工具。

### M3. 命令面板暴露空壳占位命令与内部调试命令

> **复核｜成立，注册不等于用户可见。** 对照 `package.json` 的 `commands`、`menus.commandPalette` 与 `activation/commands.ts:88–113`：刷新是空操作；新建、选择/清空模型、导入/导出只打开设置页；编辑/删除提供商虽然也跳设置页，但已用 `when:false` 隐藏。模拟回车是已贡献的命令，未在命令面板隐藏。建议按名称实现或标成“打开设置”，调试命令只从明确测试入口调用。未执行模拟回车。
- **位置**：`package.json:219-222, 626-643`、`src/activation/commands.ts:88-93, 109-113`
- **现象**：`claudeRouter.refreshProviders` 注册为 `() => undefined`（点击毫无反应）；`newProvider`、`setCurrentModel`、`clearCurrentModel`、`exportConfig`、`importConfig` 实际都只是打开配置面板而不执行对应动作（如运行“清空当前模型”并不会清空模型）；调试命令 `claudeRouter.testSimulateEnter`（“测试模拟回车键”）未在 `commandPalette` 中设置 `when: "false"`，直接暴露给所有终端用户。
- **建议**：要么实现真实命令行为，要么从命令面板隐藏占位命令与 `testSimulateEnter`。

### M4. 编辑器选区变化没有合并上下文刷新

> **复核｜监听频率成立，性能影响未测。** `activation/wiring.ts:265–286` 只处理活动编辑器并排除 comment/output；其余选区事件逐个调用刷新。`chatMessaging.ts:208–235` 有版本检查和可选宿主，但没有按相同附件内容跳过投递。不能把事件数直接当成跨进程实际送达数或卡顿耗时。优先按附件的有效内容去重；若再做防抖，要保证连续操作结束后的最终选区及时送达。
- **位置**：`src/activation/wiring.ts:265-287`
- **现象**：`onDidChangeTextEditorSelection` 在用户正常打字、方向键移动的每一次光标变化时无防抖立即触发 `postActiveEditorAttachmentToChat()`，高频发送 IPC 消息。
- **建议**：加入 100–150ms 防抖，并仅当文件路径或有效选区行号实际变化时再 postMessage。

### M5. `writeLineWithRetry` 监听不存在的 `'writable'` 事件；内置 MCP 启动未显式注入 `ELECTRON_RUN_AS_NODE`

> **复核｜事件诊断正确，但建议不能简单替换。** `cliProcess.ts:146–173` 在写之前发现 `stdin.writable === false` 才等待。`drain` 表示先前的 write 返回 false 后背压释放，不保证尚未启动、已关闭或已销毁的流会重新可写。启动就绪、背压、关闭/错误应分开处理，各自清理监听器；不要只替换事件名。

- **位置**：`src/chat/cli/cliProcess.ts:169-173`、`src/chat/cli/cliConfig.ts:643-648`
- **现象**：Node.js `Writable` 流不存在 `'writable'` 事件（应为 `'drain'`），当 `stdin` 不可写时会泄露监听器并白等 1000ms 超时；主 Chat 注入内置 MCP 使用 `process.execPath -e ...` 时未在 MCP `env` 中写入 `ELECTRON_RUN_AS_NODE: '1'`（而 `editorChat/runtime.ts:346` 写了），若 CLI 过滤父环境会拉起 VS Code 窗口而非 Node 进程。
- **建议**：将 `'writable'` 改为 `'drain'` 并在超时时清理监听器；在 `cliConfig.ts:647` 显式补充 `ELECTRON_RUN_AS_NODE: '1'`。

### M6. 重命名会话非原子覆盖活 `.jsonl`；标题提取错取最旧项且转义损坏；原生历史列表大量会话触发 `EMFILE`

> **复核｜保留并发缺陷，撤回固定阈值。** `editorChat/nativeHistory.ts:19–29` 每个候选打开句柄且并发未限，读标题期间还持有原句柄，确有 FD 压力。何时出现 EMFILE 取决于当前进程实际限额、已有 FD 和 I/O 时序，不是 macOS 有 125 个会话就会空列表。

- **位置**：`src/chatRuntime/chatSession.ts:350-380, 414-448`、`src/chatRuntime/webviewMessages.ts:493-542`、`src/editorChat/nativeHistory.ts:13-32`
- **现象**：`writeSessionCustomTitle` 全量读出再 `writeFile` 覆盖活跃 `.jsonl`，易丢并发追加记录；`extractSessionTitle` 用非全局正则扫 64KB 尾部会取到最早的旧标题（甚至误匹配正文中含 `"summary":` 的文本），且手工 `.replace` 破坏 `\uXXXX`；`listEditorNativeHistory` 无并发限制地对所有会话同时打开双 FD（每个文件 `open` + `extractSessionTitle` 再 `open`）且无单文件 `try/catch`，macOS 默认 256 FD 上限下约 125 个历史会话即触发 `EMFILE` 导致整个历史列表空白。
- **建议**：改用 `fs.appendFile()` 追加单条 `custom-title` 记录；按 JSONL 倒序逐行 `JSON.parse` 提取标题；复用同一文件句柄、限制并发度（如 16）并加单文件容错。

### M7. 并行区设置变更可能重启 CLI，附件失败缺少对应占位回执

> **复核｜重启成立，空文本与上传要区分入口。** `editorChat/runtime.ts:288–321,987–1038` 将整份设置做启动签名；空闲且签名改变时，预览等显示设置也可能重启 CLI，忙碌时不立即重启。普通模型有效性在停进程前已检查，冲突参数、版本和压缩策略才在之后检查；未实测“2–4 秒”。宿主收到显式空串可无动作，但正常重发编辑器会先拒绝空白（`main.js:4978–4984`），不要自动回落旧原文重放。Blob 成功回 `replaceAttachment`，失败缺对应 clientId 的收尾；剪贴板批量导入另有逐项失败结果，不是同一协议。
- **位置**：`src/editorChat/runtime.ts:291-325, 987-1039`
- **现象**：切换思考等级（UI 明示无需重启）、缓存时长、子智能体或代码预览都会触发完整 CLI 重启（2–4 秒）；开启自动压缩时先落盘再校验 CLI 版本、先杀旧进程再校验模型/参数；`user/resend` 在 `m.text === ""` 时因 `"" ?? original.text` 得空字符串而静默返回；`file/uploadBlob` 报错不回推 `composer/clipboardImagesResult` 致上传占位符卡死。
- **建议**：按进程级配置与 Relay/UI 级配置分离重启判定；先校验后停旧进程与落盘；`user/resend` 按非空字符串回落原文；`file/uploadBlob` 失败也回推结果消息。

### M8. 主区停止有串行边界；压缩等待能取消，但单次等待不能立即唤醒

> **复核｜“完全忽略取消”不对，“可能等近 60 秒”有依据。** `webviewMessages.ts:150–166,173–205` 让 Stop 在队外 abort，用户气泡却在进入压缩等待前已追加；`chatMessaging.ts:517–520,546–551,575–579` 在循环与发送前均检查信号，但单次 60 秒的 `waitForCompactionSettled` 不接收信号，无压缩事件时队列可等到本轮超时。不是已取消的任务仍会自动发送。重启先停 Relay、停 CLI 失败可留下服务未恢复；“永久”未证实。`cliLifecycle.ts:419–434` 的停止操作已串行、重复请求可得 `STALE_TARGET`；本地把重复停止当无操作，勿削弱远程目标校验。隐藏发送跨 await 临时改全局 route 是另一处竞态，宜显式传路由。
- **位置**：`src/chatRuntime/cliLifecycle.ts:284-344, 419-434, 604-613`、`src/chatRuntime/chatMessaging.ts:536-555, 673-682`
- **现象**：重启时先停 Relay 再停 CLI（且未入 `cliStartQueue`），若停 CLI 报错会使 Relay 永久处于停止态；连点停止按钮会把内部 `STALE_TARGET` 暴露为红字报错；发送等待压缩时未响应 `AbortSignal`，取消会阻塞队列长达 60s 且提前写入了用户气泡；`sendHiddenUserMessageToCli` 跨 `await` 改写全局 `chatRouteState.active` 易覆盖用户并发切换。
- **建议**：先入队停 CLI 再停 Relay；本地 `user/cancel` 对重复点击幂等；让 `waitForCompactionSettled` 支持 `AbortSignal`；用参数传递 `forceRoute` 取代全局状态暂改。

### M9. 模型快照的选中标志不可靠；部分 Markdown 路径解析失败

> **复核｜快照字段有问题，不等于用户总是看到错选。** 主区 `webviewMessages.ts:671–678` 给压缩模型比较裸 modelId，限定提供商的键无法匹配；并行区 `runtime.ts:440–446` 重用普通模型选项。实际选择器 `main.js:1732–1782` 又用当前选择独立比对，所以不能由 `selected:false` 推出下拉框必错。`chatMessaging.ts:436–455` 只对非 file URI 的 Markdown 路径做 `decodeURIComponent`，裸 `%` 可抛错，合法百分号编码不是反例；显式 cwd 提前 resolve 会让缺前导斜杠的路径失去修复机会。建议统一模型键、区分已编码链接与普通路径，修复后仍校验工作区范围。
- **位置**：`src/chatRuntime/webviewMessages.ts:675-678`、`src/editorChat/runtime.ts:440-446`、`src/chatRuntime/chatMessaging.ts:440-443`
- **现象**：压缩模型对比 `providerId/modelId` 与纯 `modelId` 导致 `selected` 恒为 `false`；编辑器侧三份列表共用了 `normalModel` 的选中态；Markdown 文件链接含 `%`（如 `100%_report.md`）时未捕获 `decodeURIComponent` 抛 `URIError`；且先拼 `cwd` 再修补缺失前导 `/` 导致编辑器中 `Users/...` 路径修复失效。
- **建议**：统一模型标识比对并分别计算选中态；`decodeURIComponent` 加 `try/catch`；先做候选路径补全再拼 `cwd`。

### M10. 非 SSE 响应建立后，响应体停止传输时缺少空闲超时

> **复核｜成立的是“连接还开着但没有进度”。** 三个代理在响应头到达时清首字节定时器，流式分支另设空闲计时；普通 JSON 和 OpenAI 错误体则等待后续数据/end。对端既不发数据也不关闭时，本层没有等待上限。真正的断开会触发 `aborted/error/close`，与 C8 的“异常后下游未正确收尾”不同（如 `openaiChatProxy.ts:240–272`）。建议超时、异常和正常结束分别收尾一次；不要把风险写成所有断流都会永久占用路由。
- **位置**：`src/relay/anthropicProxy.ts:431-456`、`src/relay/openaiChatProxy.ts:241-280`、`src/relay/openaiResponsesProxy.ts:248-287`
- **现象**：首字节超时在收到响应头即清除，而流式空闲超时只绑在 `isStream` 分支。非流式 200 JSON 或 4xx/5xx 错误体若半途卡死，连接永不释放且路由永久保持忙碌。
- **建议**：对非流式响应同样绑定 `upstreamRes.setTimeout(UPSTREAM_STREAM_IDLE_TIMEOUT_MS, ...)` 兜底。

### M11. 个别日志与错误出口直接使用完整 URL 或上游错误文本

> **复核｜有明确的未脱敏出口，但不能泛称所有连接错误都写明文。** `relay/upstreamUrl.ts:34–42` 只在 URL 已包含目标路径时记录完整 URL；若配置含敏感查询参数或用户信息才会随日志输出。`anthropicProxy.ts:545–551,630–642` 同一异常的日志用了脱敏函数，但返回客户端的 JSON 直接拼入错误消息。`tokenBudget/compactor.ts:150,200,246` 的上游错误体仅截短，截短并非脱敏。建议日志只保留必要的端点标识，给用户保留状态码和可操作原因，在日志与回包两处都做脱敏。没有读取日志、实际凭据或证明泄露事故。
- **位置**：`src/relay/upstreamUrl.ts:38`、`src/relay/anthropicProxy.ts:318, 550`、`src/relay/tokenBudget/compactor.ts:150, 200, 246`
- **现象**：`joinUpstreamUrl` 告警日志直接打印完整 `url.toString()`（暴露 query API Key / Basic Auth）；Anthropic 代理返回给客户端的错误与 `CompactionClient` 失败摘要均未走 `sanitizeErrorMessage()`。
- **建议**：日志仅输出 `origin + pathname`，所有对外/UI 错误字符串统一过 `sanitizeErrorMessage()`。

### M12. 协议转换与请求校验：区分字段丢失、错误归类和未证实的泄漏

> **复核｜五组主张不能合并定级。** ① 流式 stop reason 优先判断已开始的工具调用再判断 incomplete；只有 done 无 delta/初始文本时，`output_text.done` 不补发 final text（`openAIResponsesToAnthropic.ts:728–733,1066–1070`）。② 中间 system 角色不受支持，但 Chat 转换器会记 warning，不是两边都静默；顶层 system 是不同路径。Responses 透传 metadata，是否被拒取决于值和上游契约。③ 非法 JSON 已返回 400；空体/非对象缺统一结构校验，后续抛错可能被归类 `upstream_connect`。`router.ts:565–570` 有 finally 收尾，`chatRuntime/requestUsage.ts` 还有 prune；没有证据把每个无效请求都计作永久泄漏。④/⑤ 清理可能留下空内容，已以 `/messages/` 结尾的基址可能重复拼路径；Anthropic 专用压缩的建头路径未合并 `customHeaders`（`compactor.ts:140–150,288–317`）。保留这些独立回归，不把兼容问题表述为每轮必 400/404；统一 URL 拼接时也要修掉 M11 的日志出口。
- **位置**：
  - `src/relay/converters/openAIResponsesToAnthropic.ts:728-733, 1066-1070, 1336-1344`
  - `src/relay/converters/anthropicToOpenAIChat.ts:307-311`、`src/relay/converters/anthropicToOpenAIResponses.ts:159-163, 274-298`
  - `src/relay/router.ts:426-433, 565-568`、`src/relay/anthropicProxy.ts:54-68, 192-207`、`src/relay/taskRequestInjection.ts:340-378`、`src/relay/tokenBudget/compactor.ts:140-146, 288-545`
- **现象**：
  1. Responses 输出因 `max_output_tokens` 在工具调用中途截断时，因先判断 `function_call` 被错报为 `stop_reason: 'tool_use'` 而非 `'max_tokens'`；无增量直接发 `output_text.done` 时丢弃 `payload.text`。
  2. 两个 OpenAI 请求转换器静默丢弃 Claude CLI 2.1.260+ 对话中间的 `role: 'system'` 提醒消息；Responses 直接透传未经字符串化/长度裁剪的 `metadata` 易触发 400。
  3. 空体或非对象 JSON 在三处代理抛 500（被错归类为 `upstream_connect`）并泄露 `RequestUsageRegistry` 条目。
  4. 清理无签名 `thinking` 块或旧提示词后可能留下 `content: []` 或空 system 文本块，切回 Anthropic 后每轮持续 HTTP 400。
  5. `baseUrl` 带末尾 `/`（如 `.../v1/messages/`）在 `anthropicProxy` 与 `CompactionClient` 拼出 `/messages/messages` 致 404；`CompactionClient.runAnthropic` 漏传 `customHeaders`。
- **建议**：按上述逐项补齐边界校验，并统一复用 `joinUpstreamUrl()` 与 `applyCustomHeaders()`。

### M13. `SetupController.verifyExisting()` 缺并发互斥且切换后不重启旧 CLI；预发布版本触发 `compareVersions` 抛错

> **复核｜入口有检查，操作自身没有互斥。** 来自向导的消息在 `setup/controller.ts:189` 先检查 busy；`:301–309` 的 `verifyExisting` 自己不置 busy，直接命令入口也不同。风险是先开始选择/验证后，又被允许启动另一操作，并非所有入口完全不检查。

- **位置**：`src/setup/controller.ts:255, 301-309, 339`、`src/setup/state.ts:23-24`、`src/cliInstaller/install.ts:50`
- **现象**：`verifyExisting()` 不查/不置 `this.busy`，可与下载并发改写状态，且切换后不记 `previousCli` 也不重启活跃会话；外部 CLI 为预发布版时 `compareVersions()` 直接抛 `Invalid stable CLI version` 中断检查更新；重新下载同版本因目标文件已存在报错让用户手动去 `globalStorage` 找文件。
- **建议**：`verifyExisting` 加 `busy` 守卫并在已就绪时调用 `switchCli`；遇非三段稳定版本允许继续升级；已存在且校验通过的同版本文件应提供一键复用。

### M14. 图像设置保存失败会丢新输入的密钥；检查结果并非没有反馈

> **复核｜保存与检查是两条路径，原文漏看健康状态行。** `imageGeneration.js:254–259` 在提交**保存**后立即清密钥，失败需重输；仅检查不会清空，也不把新密钥传出。`:142–148,319–325` 检查成功时清空反馈区，却会在健康状态行显示“已检查”；失败分支不带详细阶段。`:198–203` 删除选择会改变状态文字、输入框状态及 `aria-pressed`，不是毫无变化。失效选项可能落到首项，但该项不必然不支持生图；对比度需按实际主题和背景测，不能推及所有浅色主题。建议失败时仅在本次打开的表单保留新输入，关闭即清除，不持久化草稿密钥。
- **位置**：`media/chat/imageGeneration.js:174, 199-238, 259, 319-325`、`media/chat/imageGeneration.css:50`
- **现象**：点击保存立刻清空密钥框，一旦地址/格式校验失败重试时新密钥已丢失；“本地检查”成功时清掉反馈区使 `t('checked')` 成为死代码，失败时漏掉 `errorDetail`；“移除已保存密钥”点击后文案和样式均无变化；原选模型被删后 `<select>` 静默落到第 0 项非生图模型；浅色主题下 `#d7ba7d` 提示色对比度仅 ~1.7:1。
- **建议**：仅在保存成功关闭弹窗时清空密钥框；补全校验反馈；给移除密钥按钮加明确切换文案与 `[aria-pressed="true"]` 样式；缺失选项显式占位；改用 `--vscode-errorForeground` / `--vscode-editorWarning-foreground`。

### M15. 远程办公按文本后缀猜错误码，可能覆盖正常详情

> **复核｜成立，但匹配的是特定格式，不是所有含大写名的内容。** `remoteOffice.js:210–215` 对整段或以 `: ` 引出的 3–80 位大写字母、数字、下划线后缀做映射；kind 只改变 CSS，不决定是否替换。日/韩/法/德缺少部分专用解释；有几个码另走本地化特例，其他码回退通用提示而非英文具体指引。建议以结构化错误码和类型决定映射，普通信息保留全文，缺译时优先给出英文具体原因。
- **位置**：`media/chat/remoteOffice.js:18-26, 210-215`
- **现象**：不管弹窗类型是 `info`/`warning` 还是 `error`，只要详情末尾出现 `: <大写/数字>`（如电脑名 `MY_PC` 或目录 `API_V2`），就会被整句替换成 `"Could not complete this step. Try again. (MY_PC)"`；`ja`/`ko`/`fr`/`de` 缺失 `INVALID_SYSTEM_URL` 等 4 个错误码且不回落英文，用户看不到具体修正指引。
- **建议**：仅对 `prompt.kind === 'error'` 或已知错误码表做映射，并回落至 `errors.en[code]` 后再兜底通用文案。

### M16. 提问选项会生成两个勾；右键选区丢失取决于事件顺序

> **复核｜两条 CSS 规则成立，遮住首字母与右键失效不是必然。** `style.css:2929–2942` 在选项和标签各生成一个勾，绝对定位未指定偏移，实际落点取决于布局。`clipboard.js:13–25` 在 pointerdown 和 mousedown 开头都清缓存；第一次捕获成功会 `preventDefault()`，浏览器不一定再派发兼容鼠标事件。只有第二次处理且选区已变时才可能丢。建议保留一个勾；每次右键手势只捕获一次，别跨手势沿用旧选区，否则可能复制上次文字。
- **位置**：`media/chat/style.css:2929-2942`、`media/chat/clipboard.js:13-20`
- **现象**：`.ask-modal__option.is-selected::after` 无偏移定位直接把一个 `'✓'` 叠在选项文字首字母上，同时 `.ask-modal__option-label::after` 又画了第二个 `' ✓'`；`clipboard.js` 同时监听 `pointerdown` 和 `mousedown`，若右键按下瞬间选区折叠，后到的 `mousedown` 会把刚捕获的 `rightClickText` 置空导致复制菜单不弹出。
- **建议**：删除 `style.css:2929-2932` 多余的 `::after`；`clipboard.js` 在 `mousedown` 分支保留已有 `rightClickText`（`selectedText() || rightClickText`）。

### M17. 配置弹窗缺少键盘操作，列表全量重绘；广告遮挡需单独验收

> **复核｜交互缺口明确；不能从两个 z-index 值断言遮挡。** `configView.js:1366–1526,1627–1675` 的弹窗靠按钮保存/关闭，没有完整的 Escape、表单提交和焦点管理；模型 ID 已有非空校验，不能概括为完全没有校验。`render()` 重建列表与广告，但编辑中收到 `state`/`providerFetch` 有 `!modalState` 守卫；CLI 更新也可原位刷新（`:1040–1061,1228–1241,1797–1819`）。初次 ad 消息可能早到，重新可见还会加载。广告是否闪、角标是否遮挡、窄表格是否溢出受加载时序、层叠上下文与宽度影响，不能仅凭 CSS 定案。先修键盘/标签和表单重试，再按具体画面改样式，不以重写整页为前提。
- **位置**：`media/configView.js:1040-1117, 1366-1526, 1627-1675`、`media/configView.css:50-638, 788-1144`、`src/views/configView.ts:132, 206-210`
- **现象**：提供商/模型弹窗不支持 `Escape` 关闭、`Enter` 提交、点遮罩关闭、焦点管理、`<label for>` 以及 URL/数值范围校验；`configView.css` 新版样式写在旧规则之前被同权重旧规则覆写，且 `.ad-label`（`z-index: 1`）层级高于无 `z-index` 的 `.modal-backdrop`，弹窗打开时“AD”标签盖在弹窗上面；每次展开模型/切开关都全量 `innerHTML` 重建导致 140px 广告栏闪隐抖动，且构造器里发 `ad` 存在早于前端监听的竞态；窄侧栏下 `.model-table` 水平溢出卡片。
- **建议**：将弹窗迁移为原生 `<dialog>` + `<form>`；合并清理 `configView.css` 重复规则并给 `.modal-backdrop` 设 `z-index: 100`；广告区与动态列表拆离并在 `ready` 时下发广告；给 `.model-table` 加横向滚动包装。

### M18. 共享设置换页不保留草稿；测试按钮缺少执行中保护

> **复核｜草稿问题成立，模型文案要区分“可选”和“弃用”。** `sharedSettingsView.ts:188–192,211–238,297–309` 换页重建 HTML，不保存未提交文本；测试按钮每次点击都发宿主命令，未见执行中保护，实际系统动作是否成功取决于平台与焦点。失败框拼入原始异常，因此无工作区时可能混入英文，不是每次保存都会报错。任务创建可用主模型，续推仍可用专用模型（`taskFlowCommands.ts:194–199`），“不必配置”不等于“不再支持”。建议保留本次编辑草稿、合并重复测试点击并说清专用模型用途。
- **位置**：`src/views/sharedSettingsView.ts:90-94, 188-192, 211-238, 297-309`
- **现象**：切换全局/工作区标签直接整页替换 `webview.html`，无提示丢弃未保存的 System Prompt；连点“测试模拟回车”并发触发两次系统级粘贴与回车；文案称“任务流不再需要专用模型”与配置页/向导第 3 步提供“任务流模型”相矛盾；无工作区时保存工作区提示词直接抛原生英文错误。
- **建议**：检测脏状态或暂存草稿；按钮点击后加忙碌禁用态；统一任务流模型文案；无工作区时禁用工作区保存并给出本地化说明。

### M19. 浏览器工具每次调用都泄露一个 CDP 会话

> **复核｜“每次”不成立。** 脚本确实创建 CDP 会话且没有显式 detach，但 `browserToolHost.ts:141–144,369–376` 有跳过 capture 的路径，导出脚本还在页面未 ready 时先返回。能证实的是显式清理缺失，不是所有调用都会分配一个会话，更未测得永久累积的数量。

- **位置**：`src/browserTools/sessionBridge.ts:20, 45`、`src/browserTools/browserToolHost.ts:140-145`
- **现象**：`EXPORT_SCRIPT` 和 `buildImportScript` 调用 `page.context().newCDPSession(page)` 后从未 `cdp.detach()`，而几乎每次浏览器工具调用都会在 `finally` 触发 `safeCapture()`，长会话不断累积泄露 CDP 会话。
- **建议**：用 `try { ... } finally { await cdp.detach().catch(() => {}); }` 包裹。

### M20. 远程办公流式期每 250ms 轮询系统钥匙串；扫码面板锁死全局操作且单次网络抖动误报过期；远程主机作用域随目录变化

> **复核｜第 1 项频率有反证。** `remoteWorkspace/service.ts:850–857` 对变更事件按 `max(250ms, 绑定数 × 600ms)` 合并，另有 60 秒定时发布，不是每 250ms 固定轮询系统钥匙串。`:1150–1167` 确有按提供商解析凭据的开销；建议在不输出凭据的前提下测调用次数和耗时，再决定缓存。

- **位置**：`src/remoteWorkspace/service.ts:324-331, 409-415, 850-853, 1150-1167`、`src/remoteWorkspace/pairLogin.ts:96-113, 151-160`、`src/remoteWorkspace/localState.ts:31-34`、`src/remoteWorkspace/passwordReset.ts:22-39`、`src/remoteWorkspace/officeDialog.ts:59-69, 132-138`
- **现象**：
  1. 流式同步每 250ms 遍历所有提供商调 `SecretStorage` + 读磁盘图像配置，造成高频 Keychain IPC 与磁盘 I/O。
  2. 移动端扫码面板打开期间全程占用 `officeOperation` 锁，阻断其他会话打开远程办公；轮询遇单次 5xx/网络波动即销毁二维码误报 `PAIR_EXPIRED`。
  3. `remoteHostScope()` 依赖 `workspaceFolders[0].uri.authority`，在 SSH/WSL 空窗口登录后再打开文件夹会因作用域变更丢失已保存登录态与电脑绑定。
  4. 密码重置过期或超过 5 次静默退出无提示；确认密码不一致无法回退重输新密码；登录空密码直接抛裸错 `PASSWORD_REQUIRED` 关闭弹窗。
- **建议**：缓存脱敏密钥并在配置变更时失效；扫码面板改为独立单例不持全局锁，对瞬时轮询错误做有限重试；主机作用域改用稳定宿主机信息而非 `workspaceFolders[0]`；补齐重置/登录表单校验与错误提示。

### M21. 唤醒时间缺少可表示范围校验，触发失败可能丢本轮通知

> **复核｜日期溢出与投递失败窗口成立，不是“忙时必丢”。** `wakeupHost.ts:155–182` 有正数/次数校验但缺业务上限；合法有限数仍可能超出可表示日期，`wakeupScheduler.ts:94,167` 的 `toISOString` 会抛错。长延时定时器已有分段安排，与日期越界不同。启动时打开 Chat 和恢复任务未互相等待（`extension.ts:183–184`）；单次任务先移除、重复任务先持久化下一轮，再 `onFire`，失败会记告警但不补发本轮（`wakeupScheduler.ts:157–182`）。不要直接反转顺序或自动重放投递未知的唤醒；分别记录未送达、已送达、待核对，待测实际负载后再定频率策略。
- **位置**：`src/wakeupTools/wakeupHost.ts:74-102, 155-182`、`src/wakeupTools/wakeupScheduler.ts:94, 174`、`src/wakeup/wakeupWiring.ts:35-38`、`src/extension.ts:183-184`
- **现象**：`intervalSeconds: 0.001, repeatCount: 1000000` 可引发写盘与消息风暴；极大 `delaySeconds`（如 `1e20`）致 `new Date(fireAtMs).toISOString()` 抛 `RangeError`；`extension.ts` 未等待内置 Chat 启动完即调用 `restore()`；触发时先从磁盘删任务再发送，若主 Chat 正忙或未就绪导致发送失败则静默永久丢任务。
- **建议**：限制参数范围（如 `intervalSeconds >= 5`、`repeatCount <= 1000`、合法 `Date` 上限）；等待 Chat 就绪后再 `restore()`；主 Chat 忙碌时排队延后投递或失败提醒用户。

### M22. MCP 客户端缺少传输上限，stdio 的通知异常分支错误回复

> **复核｜主要缺口成立，通知与解析错误不能一概不回。** `mcpKit/httpBridge.ts:37–68` 没有响应体上限、请求超时或响应中断的统一收尾。`stdioServer.ts:59–86,93–116` 已忽略 initialized/cancelled 通知，并在成功时只回复有 id 的请求；未知通知走异常分支时才会写 `id:null` 错误。无效 JSON 的解析失败回复 `id:null` 是另一回事，应保留。未实现 ping；监听器未在 dispose 中解绑，未换行尾段不会被处理。按行分帧本就要求换行，容忍最后一个完整 JSON 是兼容改进，不是必须执行半条消息。建议先修超时、消息大小与通知响应，勿与 C1 的本地登录问题混淆。
- **位置**：`src/mcpKit/httpBridge.ts:37-68, 152-164`、`src/mcpKit/stdioServer.ts:59-86, 106-116`
- **现象**：`postJson` 无超时、无响应体上限、未监听 `res.on('error'/'aborted')`，中转重启时 MCP 子进程易卡死或崩溃；`stdioServer` 对未知通知（无 `id`）错误返回 `id: null` 响应，不支持标准 `ping`，`buffer` 无上限，EOF 丢弃无尾换行消息，且 `dispose()` 未卸载 `stdin` 监听。
- **建议**：为 `postJson` 加超时/上限/断流处理；对 `request.id === undefined` 静默不回包，支持 `ping` 返回 `{}`，收尾刷新残余 buffer 并在 `dispose()` 移除监听。

### M23. 相对路径按首个工作区匹配；诊断读取失败没有显式错误标记

> **复核｜过滤有误，不是看不到第二个工作区的所有诊断。** `diagnosticsHost.ts:30–54` 收集的是 VS Code 全部诊断；不带过滤条件时不会按第一个根排除，提供完全匹配的绝对路径也可命中。缺的是按其他根解析相对路径；`diagnostics.ts:74–79,112–135` 只统一分隔符和尾斜杠，`./` 或 Windows 盘符大小写也可能失配。异常返回零计数、没有 MCP `isError`，但 summary 会写异常原因，并非字面显示“未发现错误”。建议区分查询失败与确实为零；多根有同名相对路径要明确归属，不要对所有平台一律转小写。
- **位置**：`src/vscodeTools/diagnosticsHost.ts:30-48`、`src/vscodeTools/diagnostics.ts:76-79, 112-135`
- **现象**：仅取 `workspaceFolders[0]` 解析相对路径；Windows 下 `c:/` 与 `C:/` 或 `./src/a.ts` 与 `src/a.ts` 匹配失败返回无诊断；异常 `catch` 返回 `total: 0` 且不设 `isError: true`，误导模型以为代码零报错。
- **建议**：遍历全部 `workspaceFolders`、规范化 `./` 及 Windows 大小写，异常分支返回 `isError: true`。

---

## 四、🟢 体验打磨、国际化与工程卫生（Low）

1. **7 语国际化严重不完整与文案错别字**：
   - `package.nls.ja.json`、`package.nls.ko.json`、`package.nls.fr.json`、`package.nls.de.json`、`package.nls.zh-tw.json` 各自提供 **2/70** 个基线键的本地化条目（按当前 JSON 实际统计），其余全部退回英文；
   - `package.json:51-79` 多个 `setup.*` 命令标题写死双语 `"安装引导 / Setup"` 而未走 NLS 键；
   - `package.nls.zh-cn.json:58` 存在错字 `"filenameApp 为 'all' 表示允许全部"`（应为 `"设为 'all'..."`）；
   - `src/views/configView.ts` 全部 Toast 与改名弹窗文案硬编码简体中文；`media/configView.js` 中 `fr`/`de` 漏译 `cacheMode*` / `reasoningMode*` 7 个键；`src/views/sharedSettingsView.ts` 缺 5 种语言；`media/chat/index.html:80, 91, 93` 在英文页内混杂硬编码中文兜底；`src/chatRuntime/cliEventHandlers.ts` 等多处提示亦未国际化。
2. **导出配置默认路径指向系统根目录 `/`**：
   - `src/views/configView.ts:409` 使用 `vscode.Uri.file('claude-router-config.json')`（相对路径），在 macOS/Linux 上被解析为只读根目录 `/claude-router-config.json`，应拼接工作区路径或 `os.homedir()`。
3. **非密码学随机数生成 CSP Nonce**：
   - `src/views/configView.ts:531-538`、`src/views/sharedSettingsView.ts:368-375`、`src/chat/chatViewHost.ts:453-460` 仍使用 `Math.random()` 生成 CSP Nonce（而 `setup/controller.ts` 与 `editorChat` 已用 `crypto.randomUUID()`），建议统一改用 `crypto.randomBytes(24).toString('base64url')`。
4. **运行态边框动画持续触发主线程重绘**：
   - `media/chat/style.css:2111-2199` 对 `--lls-input-anim-angle` + `conic-gradient` + `filter: blur(1.5px)` 做无限动画，无法走 GPU 合成线程，整个流式生成期间每帧触发主线程绘制与模糊，与高频流式 DOM 更新竞争导致掉帧。建议改为纯 `transform: rotate()` 合成层动画并去掉实时 `blur`。
5. **无障碍、高对比度主题与窄侧栏细节**：
   - `.session-title-dialog`（`style.css:250`）设 `min-width: 280px` 无 `max-width`，窄侧栏下按钮被裁切；
   - `style.css` 多处把 `--lls-accent`（`--vscode-button-background`）当作文字色，且仅适配 `body.vscode-high-contrast` 漏掉 `body.vscode-high-contrast-light`；
   - `remoteOffice.js:121-140` 关闭扫码弹窗未按注释还原焦点到触发按钮；
   - `setup.js` 异步按钮缺禁用态防连点、第 3 步重选空占位后下拉与提交状态脱节、错误提示 `#error` 位于折叠下方常不可见。
6. **辅助模块边界缺陷与死代码**：
   - `media/chat/bridge.js`（已不再被 `index.html` 引用，但 `chatViewHost.ts:422` 和 `editorChat/manager.ts:161` 仍在构造 `bridgeUri`）存在监听器泄露且把全量消息打印到 `console.log`，建议彻底清理；
   - `media/leftSessions.js:11-24` 在 `LeftChatSession.activate()` 提前返回时按钮永久禁用；
   - `media/chat/markdownLinks.js:13` 正则不支持含方括号文本（如 `[items[0]](a.ts)`）或转义括号 `\)`；
   - `media/chat/thinking.js:62` WeakMap 缓存未校验 `container.contains(known.anchor)`；
   - `src/relay/tokenBudget/service.ts:163-171` `compactNowAndWait()` 在无法启动压缩时误向全局广播 `'failed'` 事件；
   - `src/relay/anthropicProxy.ts` / `openaiResponsesProxy.ts` 存在 4xx SSE 及 HTTP 200 内联错误被记为 `'completed'`、`extractSessionId` 与 `readRequestSessionId` 口径不一致；
   - `package.json:323` 的 `chat.enabled` 描述仍写着过时的“Chat 迁移期间默认关闭”，`cliEnv` 仍为 `machine-overridable`（易将工作区 API Key 误提交进 `.vscode/settings.json`）。
7. **仓库体积与残留文件**：
   - 本地根目录有 **22 个 `.vsix`（约 260 MiB）**。**复核｜不是当前提交的仓库体积缺陷。** 当前 `git ls-files` 跟踪 0 个 VSIX，`.gitignore` 和 `.vscodeignore` 都排除了 `*.vsix`；只能据此描述本地磁盘用量，不应据此删除发布/回滚产物或推断整个 Git 历史大小；
   - `media/chat/style copy.css` 为冗余备份文件（虽在 `.vscodeignore` 排除，建议从源码树删除）；
   - `src/taskFlowStatusBar.ts`、`src/activation/startup.ts:applyClaudeCodeInitialPermissionMode` 与无生产调用方的 `llsTask/service.ts:markPreContinueCompactionPending` / `relay/router.ts:buildTaskFlowCompactSummary` 疑似残留或休眠代码，建议确认后清理或恢复接线。

---

## 五、分阶段修复优先级建议

> **复核对齐说明：** 本节是建议排期，不是已批准的实施计划。C/H/M 均有批注；仅有静态证据的影响，实施前仍应补最小回归。不要将 C1 当作公网 RCE、按 H15 自动重放投递未知的原文、按 H1 把项目权限退回 Global、按 H28(1) 删除共用重绘，或删除本地 `.vsix` 回滚产物。

### 阶段 1：优先止血（日常可触发的隐私边界、配置偏好与已复现高发问题）
1. **隐私与来源边界优先**：为 `recordChatSnapshot()` 与 `saveCompactRequestSnapshot()` 加上 `debugRecord` 开关并脱敏（**C2**）；在远程办公用户/助理正文截断前完成全量脱敏，并修正凭据失效时“恢复已有电脑”先调远程登出导致困死的问题（**H22**）；收紧 `BrowserSessionStore` 按当前页 host 过滤 Cookie，并在写 `localStorage`/`sessionStorage` 前核对当前页面 `origin`，更新 `runNavigate`/重定向后的 `currentOrigin`（**H20**）；评估并脱敏/提示 `exportConfig()` 导出的 `customHeaders`（**H2**）。
2. **高频可用性与交互硬伤**：修复已完成引导后设置页切模型忽略 `autoReloadWindow: false`（**H3**）；修复并行会话初始化失败后先改模型、再发送复用旧 Relay 端口的问题并补齐端到端地址断言回归（**H14**）；拆分处理 Windows `.cmd`/`.bat`/`.ps1` 启动包装与普通 `start()` 过早报 `running` / 启动前失败 vs 运行后错误（**C4**）；修复无工作区下机器级 CLI/默认模型保存（保留项目级高危权限不退回 Global，**H1**）；避免配置清理覆盖用户自设权限/模型（**H4**）；外部粘贴在目标无法确认时中止，旧触发词只针对确实用于创建的入口更正，保留已有流程续推（**H25**）。
3. **高权限边界与前端候选修复**：按回环调用者隔离原则为 `mcpKit/httpBridge` 补齐宿主内部短期凭证及非预期网页来源防护（不增加用户登录交互，**C1**）；保留外部图片用法的同时决策并收紧 `openapi_edit_image` 非图像 `application/octet-stream` 出站策略（**C3**）；保留完整启动后的 Token 弹层验收（**H26**，不改布局），复核选中项双对勾（**M16**）、删除提供商零确认与长 Todo 布局（**H28**，保留共享延迟重绘不按原 H28(1) 删回调）、`M2` 弹窗缺失兜底改为 fail-closed、`M1` 仅在用户主动查看日志时显示 Output。

### 阶段 2：核心稳定性、状态机与协议正确性
1. **Chat 状态机与生命周期**：按 `turnFinished` 区分气泡结束与整轮结束并串行化主 Chat 非阻塞事件（阻塞式 `tool/permissionRequest` 弹窗独立不入队首，**C5**）；有待还原原模型记录时将任务流主模型还原延迟到轮次安全空闲点（**C6**）；修 `AskUserQuestion` 与无参工具授权死锁（**H17**）；在启用任务队列前补齐首轮请求与首次 SID 回填/在途请求结清、编辑器恢复异常的 `busy` 收尾及收紧 `editorChat/runtime.ts:602` 的 `not_sent` 重放边界（**H15**）；复核并修 `StreamJsonCliAdapter` 跨轮 `inCodeBlock`、`<think>` 重复与 `stderr` 丢错（**H16**）；单独回归 `ChatViewHost` 的补丁顺序与停用时进程退出，再决定 H18 的清理策略（不把孤儿进程当作已复现）。
2. **Relay 与协议转换**：修未完成转换器流式异常先发 `message_stop` 再发 `event: error`（**C7**，协议帧与客户端行为分别验收）；合并 OpenAI 代理重复 `error` 监听器、补全 `aborted` / HTTP ≥ 400 流中断关闭 `ctx.res` 并守卫 `ctx.res.write()`（**C8**）；复核并修 `LlsTaskStreamingInterceptor` CRLF（**H6**）；修 `OpenAIChatToAnthropic` 显式 `finish_reason: null` 等 4 项（**H8**）；对实际转发的压缩请求跳过编码系统提示词、任务流工具与 `reasoningEffort`（**H9**，同步决策休眠本地摘要分支去留）；修 Responses `passthrough` 默认附带 `reasoning.summary`（**H10**）与 Anthropic 漏发 `anthropic-version`（**H11**）；修满缓存命中可能高估本地上下文预算与 `TokenCountStore` 并发落盘（**H12**）；修无 `[DONE]` Chat Completions 专用压缩终态判定（排除截断/纯工具调用，**H13**）。
3. **并发落盘与出站安全纵深**：将 `TaskFlowStore.clear()` 与 `save()` 纳入同一 `pendingWrite` 串行队列（勿单独删 250ms `persist`）并修 `WakeupScheduler` 释放/取消竞态与跨窗口唯一 `.tmp`（**H24**）；对 `HttpToolHost`/`ImageClient` 补充连接层 DNS 解析 IP 的云元数据校验并屏蔽本扩展自身 Relay 端口（保留合法本地/LAN 调试，**H21**）；补齐锁文件可靠恢复机制、Windows 先 `close` 后 `unlink`、`ImageConfigStore` 损坏重置、异步 `gunzip` 与 `ArtifactIndex` `realpath`（**H5**）。

### 阶段 3：性能实测、体验打磨与工程收口
1. 先记录去重频率/耗时，再针对性优化：有未投递终态图像且忙碌时的 `ImageToolHost` 750ms 重试读盘编码（**H23**）、`EditorChatRuntime` 忙碌期每 5 秒检查点中的 JSON 序列化、旧记录解析与异步文件写入（**H19**）、远程办公发布按 `max(250ms, 绑定数×600ms)` 合并时的凭据读取（**M20**）及运行态边框动画主线程重绘；拆解 `writeLineWithRetry` 启动就绪/背压/关闭状态机（**M5**，勿仅替换事件名）。
2. 重构 `configView.js`/`configView.css` 弹窗为原生 `<dialog>`、拆离广告区避免跳动、改用原子增删改消息（**H27/H28/M17**），修向导第 2 步清表单（**H28**）及 `verifyExisting` 互斥（**M13**）；补全 `cdp.detach()`（**M19**）与原生历史并发上限（**M6**）。
3. 补齐 7 语 `package.nls.*.json` 与宿主 Toast 国际化，清理命令面板占位/测试命令、弱随机 Nonce 与确认无用的死代码（保留本地 `.vsix` 发布/回滚产物，仅按需清理源码树内冗余备份 `media/chat/style copy.css`）。
