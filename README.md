# Claude Code Config Helper

[English](#english) · [简体中文](#简体中文) · [繁體中文](#繁體中文) · [日本語](#日本語) · [한국어](#한국어) · [Français](#français) · [Deutsch](#deutsch)

## English

### Install and send your first message

[Step-by-step installation guide with screenshots](https://www.zhineng.dev/en/guide.html#extension)

![Five steps from installing the VS Code extension to sending your first message](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-en.jpg)

**Downloading a `.vsix` file does not install it.** Open the VS Code desktop app and choose one method:

- **From the Marketplace:** Open **Extensions**, search for `liliangshan.claude-code-config-helper`, check that the publisher is **liliangshan**, then click **Install**.
- **From a downloaded file:** Press `F1`, type `VSIX`, choose **Extensions: Install from VSIX…**, and select your `.vsix` file. Reload the window if prompted.

1. **Check the installation.** If the extension page shows **Uninstall**, it is installed. Open your project with **File → Open Folder**. If a shield says the workspace is not trusted, use `F1` → **Workspaces: Manage Workspace Trust**. Trust only a project you know, or a parent folder if you trust all projects under it. If you manually disabled the extension, **Enable** applies across the current profile; **Enable (Workspace)** applies only here.
2. **Set up local chat.** Click **LLS CCAI** in the Activity Bar. In the wizard, select an existing Claude CLI or download it, configure your model provider, and choose a model.
3. **Try it.** Send “List the files in the project root without changing anything.” A reply that matches your project confirms local chat works. No LLS Workspace account is needed for local chat; the remote setup below is optional.

### Start the tests at your desk. Get the answer from your couch.

> **In VS Code:** “Run the tests. Don’t change any files yet.”
>
> **On your phone:** “Which assertion failed? Show me what it expected and what it got.”

That second question goes to **the same Claude Code session** that ran the tests. Read the reply in your phone’s browser, decide what to try next, or stop the task. No remote desktop. No pasting a terminal log into a fresh chat.

Tasks run on your computer, not your phone. Leave VS Code open and the computer awake and online.

### Watch the 7-second preview

https://github.com/user-attachments/assets/a15dd59b-eb30-4030-9bfd-c122e9216b1f

[Watch the full 30-second split-screen demo](https://www.zhineng.dev/en/demo.html)

[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [Remote setup guide](https://www.zhineng.dev/en/remote.html#tutorial)

![Remote voice commands: tap to speak, review or edit the text, then tap Send](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-en.jpg)

### Try it with your first workspace

1. **Set up VS Code.** Install **Claude Code Config Helper** by **liliangshan**. Open **LLS CCAI** in the Activity Bar. The setup wizard lets you reuse an existing Claude CLI or download it, connect your model provider, and choose a model for the workspace.
2. **Connect one project.** Open the project folder in VS Code, choose **Remote office** below the chat input, sign in to LLS Workspace, and link that folder. Leave the computer and VS Code running and online.
3. **Continue on your phone.** Open the [web workspace](https://www.zhineng.dev/workspace/login) and sign in with the same workspace account. Select your computer, project, and **Main workspace**. Try sending *“Which file should I read first to understand this project?”* and watch the question appear in VS Code and the reply come back to your phone.

The workspace account connects your devices. It is separate from your model provider account. An [Android app](https://www.zhineng.dev/en/remote.html#android) is also available; it is not required to use the web workspace.

### One chat to build it. Another to challenge it.

Keep the implementation in your main chat. In a parallel chat, ask a different model, *“Which edge case does this change leave untested?”* You get a second look without filling the first conversation with review notes.

Each chat keeps its own history and model settings, but both work on the **same files**. Review the diff before committing. If your provider reports token usage and cache statistics, you can inspect them alongside the reply.

### Where tasks run and what you pay for

Tasks run through the Claude CLI on your connected computer, with its workspace permissions. Remote access does not wake a sleeping computer or move execution to a cloud runner. Model requests go to the provider you configure; **model credits are not included**. [Workspace plans](https://www.zhineng.dev/en/pricing.html) cover the hosted remote workspace service, not model usage.

Provider secrets are stored in VS Code SecretStorage when inactive. Activating a provider can make its credentials available in the Claude Code environment settings. Only connect workspaces you trust, and review logs before sharing them. See the [privacy policy](https://www.zhineng.dev/en/privacy.html) for how the hosted service handles data.

### Recommended MCP Tools

If a task needs an external tool, these optional MCP servers work with the extension: [SSH](https://www.npmjs.com/package/@liangshanli/mcp-server-ssh), [MySQL](https://www.npmjs.com/package/@liangshanli/mcp-server-mysql), [SQL Server](https://www.npmjs.com/package/@liangshanli/mcp-server-mssqlserver), [Redis](https://www.npmjs.com/package/@liangshanli/mcp-server-redis), and [API Debug](https://www.npmjs.com/package/@liangshanli/mcp-server-apidebug). None is required for remote access or installed automatically. Start with read-only access where possible. [MCP setup guide](https://www.zhineng.dev/en/guide.html#mcp-config)

**Website: [www.zhineng.dev](https://www.zhineng.dev/)** · [FAQ](https://www.zhineng.dev/en/faq.html) · [Release notes](./CHANGELOG.md) · [MIT license](./LICENSE)

An independent project by **liliangshan**, not an official Anthropic or Microsoft product.

[Back to languages](#claude-code-config-helper)

---

## 简体中文

### 从安装到发出第一条消息

[查看图文安装教程：从安装扩展到第一次聊天](https://www.zhineng.dev/zh-cn/guide.html#extension)

![安装流程图：从安装 VS Code 扩展到发送第一条消息的五个步骤](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-zh-CN.jpg)

**下载了 `.vsix` 文件，还需要在 VS Code 里安装。** 打开桌面版 VS Code，任选一种方式：

- **从扩展商店安装：** 点击左侧「扩展」，搜索 `liliangshan.claude-code-config-helper`，确认名称是 **Claude Code Config Helper**、发布者是 **liliangshan**，点击「安装」。
- **从下载的文件安装：** 按 `F1`，输入 `VSIX`，选择 **Extensions: Install from VSIX…**（从 VSIX 安装），选中下载的 `.vsix` 文件。若出现「重新加载窗口」，点击它。

1. **确认已安装。** 扩展详情页出现「卸载」（Uninstall），说明安装成功，不必重装。用「文件 → 打开文件夹」打开自己的项目。若盾牌提示因工作区不受信任而禁用，按 `F1` 搜索 **Workspaces: Manage Workspace Trust**，只信任你确认安全的项目；若多个项目都在自己维护的开发目录下，可以信任该父目录。若只是手动禁用了扩展，选「启用」可供当前配置文件下的其他项目使用；「启用（工作区）」只对当前项目有效。
2. **完成首次配置。** 点击左侧活动栏的 **LLS CCAI** 图标，按向导选择已有的 Claude CLI 或下载 CLI，填写模型服务商的配置，再选择一个模型。
3. **发一条消息验证。** 在聊天框输入「请列出项目根目录里的文件名，不要修改文件」。收到与当前项目相符的回复，就可以开始使用了。**本地聊天不需要登录 LLS Workspace**；想从手机接着聊，再看下方的远程连接步骤。

### 测试留给电脑跑，下一句躺在沙发上问。

> **在 VS Code 里：**「跑一下测试，先别改文件。」
>
> **在手机上：**「第一条失败的断言，预期值和实际值分别是什么？」

你不用再解释「哪套测试」——接话的就是**刚才跑测试的那段 Claude Code 会话**。在手机浏览器里看完回复，再决定让它查哪一行；方向不对，也可以直接停下。不用开远程桌面，更不用把终端日志复制到新聊天里。

任务仍在你的电脑上执行。让电脑保持唤醒和联网，VS Code 和扩展保持运行即可。

[观看 7 秒预览](#watch-the-7-second-preview) · [观看 30 秒手机与 VS Code 分屏实录](https://www.zhineng.dev/zh-cn/demo.html) · [安装扩展](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [远程办公教程](https://www.zhineng.dev/zh-cn/remote.html#tutorial)

![远程办公语音指令：点一下说话，核对或修改文字，再点发送](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-zh-CN.jpg)

### 三步接上自己的项目

1. 在 VS Code 安装发布者 **liliangshan** 的 **Claude Code Config Helper**。打开侧栏 **LLS CCAI**，按引导选择已有的 Claude CLI 或下载 CLI，配置自己的模型服务，选好工作区模型。
2. 打开项目文件夹，点击聊天输入框下方的 **远程办公**，登录 LLS Workspace 并绑定当前目录。
3. 在手机上打开 [网页工作区](https://www.zhineng.dev/workspace/login)，用同一工作区账号登录，选中电脑、项目和主工作区。先试一句：「想看懂这个项目，我应该从哪个文件读起？先不要改文件。」对照两块屏幕看消息和回复。

手机不必装 App；也可以使用 [Android 客户端](https://www.zhineng.dev/zh-cn/remote.html#android)。工作区账号用于连接设备，和模型服务商账号不是一回事。

### 回到桌面，一边写，一边审

用主会话实现功能，在并行会话里问「这次改动漏测了哪个边界？」。两段对话的历史和模型设置相互独立，但操作的是同一套文件。你可以为审查选择不同的模型，提交前仍要检查差异。提供商返回用量时，扩展还会显示 token 和缓存统计。

### 主区和左侧并行区的请求快照

在受信任的工作区，主区和左侧并行区都写入 `.LLSOAI/chat/YYYY-MM-DD/<sessionID>/latest.json`。日期取请求开始时扩展宿主的本地日期。每个会话每天只更新自己的最新普通请求，跨天不覆盖前一天的文件。会话 UUID 可与同名 `.jsonl` 历史记录对照；未取得有效 UUID 时用 `fallback-<摘要>` 临时隔离。旧版 `main/`、`parallel/` 和摘要目录保留原位。标题生成不覆盖快照，独立编辑器未绑定左侧时不记录。`relay.debugRecord` 只控制额外的诊断摘要。

压缩时在当天的会话目录创建 `compact-<时间>-<编号>/`。`before.json` 备份同一会话上一份普通请求；当天还没有普通请求时，从较早的日期目录中查找最近一份。`request.json` 是送往压缩模型的输入；本地直接生成摘要时改用 `local-request.json`。这些文件不用于重放。

快照使用转换后的请求格式，不包含 HTTP 请求头或响应包。已知凭据、常见敏感字段和非图片二进制数据仍会遮盖。**最新请求和压缩备份都原样保留内嵌图片，包括工具返回的图片。** 图片中的文字不会脱敏，文件也可能含聊天、代码和工具结果。请勿提交、上传或让网站公开访问 `.LLSOAI/`。

### 费用、权限与隐私

任务由已连接电脑上的 Claude CLI 执行，沿用工作区权限；扩展不会唤醒睡眠中的电脑，也不会把任务搬到云端执行。模型请求发给你配置的服务商，**工作区套餐不含模型额度**。[工作区定价](https://www.zhineng.dev/zh-cn/pricing.html)

未启用的提供商凭据保存在 VS Code SecretStorage 中；启用后，Claude Code 的环境设置中可能包含对应凭据。只绑定可信项目，分享日志前先检查内容。[隐私政策](https://www.zhineng.dev/zh-cn/privacy.html)

需要连接外部工具时，可以按需配置 SSH、MySQL、SQL Server、Redis 或 API Debug；远程办公不依赖这些可选 MCP 服务，也不会自动安装它们。[MCP 配置指南](https://www.zhineng.dev/zh-cn/guide.html#mcp-config) · [常见问题](https://www.zhineng.dev/zh-cn/faq.html) · [更新日志](./CHANGELOG.md) · [MIT 许可证](./LICENSE)

本项目由 **liliangshan** 独立开发，不是 Anthropic 或 Microsoft 的官方产品。

[返回语言导航](#claude-code-config-helper)

---

## 繁體中文

### 安裝並送出第一則訊息

[查看圖文安裝教學：從安裝擴充套件到第一次聊天](https://www.zhineng.dev/zh-tw/guide.html#extension)

![安裝流程圖：從安裝 VS Code 擴充套件到傳送第一則訊息的五個步驟](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-zh-TW.jpg)

1. **安裝擴充套件。** 在桌面版 VS Code 的「擴充套件」搜尋 `liliangshan.claude-code-config-helper`，確認發行者是 **liliangshan**，按「安裝」。如果已下載 `.vsix`，請按 `F1`，搜尋 `VSIX`，選擇 **Extensions: Install from VSIX…** 並開啟該檔案。看到「解除安裝」就表示已裝好。
2. **開啟可信任的專案資料夾。** 若盾牌提示工作區不受信任，按 `F1` → **Workspaces: Manage Workspace Trust**，只信任你確認安全的資料夾，不必重新安裝。
3. **試用本機聊天。** 點側邊欄的 **LLS CCAI**，依照精靈選擇或下載 Claude CLI、設定模型服務商並選好模型。送出「請列出專案根目錄的檔名，不要修改檔案」。收到回覆就能開始使用；本機聊天不需要 LLS Workspace 帳號。

### 讓電腦跑測試，在沙發上接著問。

> **在 VS Code 裡：**「跑一下測試，先別改檔案。」
>
> **在手機上：**「第一個失敗的測試，預期值和實際值各是多少？」

你不必再解釋是哪一組測試，因為接話的就是**剛才執行測試的 Claude Code 對話**。在手機瀏覽器裡看完回覆，再決定要查哪一行；方向不對，也能直接停止工作。不必開啟遠端桌面，更不必把終端機輸出貼到新的聊天室。

工作仍在你的電腦上執行。請保持電腦連線、不進入睡眠，並讓 VS Code 和擴充套件持續執行。

[觀看 7 秒預覽](#watch-the-7-second-preview) · [觀看 30 秒手機與 VS Code 並排示範（英文）](https://www.zhineng.dev/en/demo.html) · [安裝擴充套件](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [遠端工作區教學](https://www.zhineng.dev/zh-tw/remote.html#tutorial)

![遠端辦公語音指令：輕點說話，確認或修改文字後再傳送](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-zh-TW.jpg)

### 連接第一個專案

1. 在 VS Code 安裝 **liliangshan** 發佈的 **Claude Code Config Helper**。開啟側邊欄的 **LLS CCAI**，依指示選擇現有的 Claude CLI 或下載 CLI，設定自己的模型服務並選擇工作區模型。
2. 開啟專案資料夾，在聊天輸入框下方選擇遠端工作功能，登入 LLS Workspace 並連結目前的資料夾。
3. 用手機開啟[網頁工作區](https://www.zhineng.dev/workspace/login)，以同一個工作區帳號登入，選擇電腦、專案與主工作區。試問：「要認識這個專案，該先讀哪個檔案？先不要修改。」兩邊都能看到同一段對話。

不必安裝手機 App；也可使用 [Android 用戶端](https://www.zhineng.dev/zh-tw/remote.html#android)。用來連接裝置的工作區帳號與模型服務帳號不同。

### 回到桌前，一邊開發，一邊審查

在主對話實作功能，再到平行對話問：「這次修改漏測了哪個邊界條件？」兩段對話各有自己的歷史紀錄和模型設定，但用的是同一份檔案。你可以用不同模型審查修改，提交前仍要核對差異。若服務商有回傳資料，也能查看 token 用量和快取統計。

### 費用、權限與隱私

工作由連線電腦上的 Claude CLI 依工作區權限執行，不會轉移到雲端，也不能喚醒休眠的電腦。模型請求會送到你設定的服務商；**工作區方案不含模型額度**。[工作區定價](https://www.zhineng.dev/zh-tw/pricing.html)

未啟用的服務商憑證會存放在 VS Code SecretStorage；啟用後，憑證可能出現在 Claude Code 的環境設定中。只連結可信的專案，分享記錄前先檢查內容。[隱私權政策](https://www.zhineng.dev/zh-tw/privacy.html)

SSH、MySQL、SQL Server、Redis 和 API Debug 是選用的 MCP 服務，不會自動安裝，也不是遠端連線的必要條件。[MCP 設定指南](https://www.zhineng.dev/zh-tw/guide.html#mcp-config) · [常見問題](https://www.zhineng.dev/zh-tw/faq.html) · [更新紀錄](./CHANGELOG.md) · [MIT 授權條款](./LICENSE)

本專案由 **liliangshan** 獨立開發，並非 Anthropic 或 Microsoft 的官方產品。

[返回語言導覽](#claude-code-config-helper)

---

## 日本語

### インストールして最初のメッセージを送る

[画像付きガイド：インストールから最初のチャットまで](https://www.zhineng.dev/ja/guide.html#extension)

![VS Code 拡張機能のインストールから最初のメッセージ送信までの5ステップ](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-ja.jpg)

1. **インストール。** デスクトップ版 VS Code の拡張機能画面で `liliangshan.claude-code-config-helper` を検索し、発行元が **liliangshan** であることを確認して「インストール」を選びます。`.vsix` をダウンロードした場合は、`F1` で `VSIX` を検索し、**Extensions: Install from VSIX…** でそのファイルを選びます。「アンインストール」が表示されればインストール済みです。
2. **プロジェクトを開く。** 信頼されていないワークスペースのため無効、と表示されたら、`F1` → **Workspaces: Manage Workspace Trust** で安全を確認したフォルダーだけを信頼します。再インストールは不要です。
3. **動作確認。** サイドバーの **LLS CCAI** を開き、ウィザードで Claude CLI を選択またはダウンロードし、プロバイダーとモデルを設定します。「ファイルを変更せず、プロジェクト直下のファイル名を教えて」と送ってみてください。ローカルチャットに LLS Workspace のアカウントは不要です。

### テストはデスクで開始。結果はソファで確認。

> **VS Code で：**「テストを実行して。ファイルはまだ変更しないで」
>
> **スマートフォンで：**「最初に失敗したテストの期待値と実際の値を見せて」

質問が届くのは、**そのテストを実行した Claude Code の会話**です。どのテストか説明し直す必要はありません。スマートフォンのブラウザーで返答を読み、次に調べる箇所を伝えたり、タスクを止めたりできます。リモートデスクトップも、別のチャットへのログの貼り付けも不要です。

実行は引き続きパソコン側です。パソコンをスリープさせず、ネットワークに接続したまま VS Code と拡張機能を起動しておいてください。

[7 秒のプレビューを見る](#watch-the-7-second-preview) · [スマートフォンと VS Code を並べた 30 秒のデモ（英語）](https://www.zhineng.dev/en/demo.html) · [拡張機能をインストール](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [接続ガイド](https://www.zhineng.dev/ja/remote.html#tutorial)

![音声コマンドの使い方：タップして話し、テキストを確認・編集してから送信](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-ja.jpg)

### 最初のプロジェクトを接続する

1. VS Code に **liliangshan** が公開している **Claude Code Config Helper** をインストールします。サイドバーの **LLS CCAI** を開き、既存の Claude CLI を選ぶかダウンロードし、利用するプロバイダーとモデルを設定します。
2. プロジェクトフォルダーを開き、チャット入力欄の下にあるリモートワークスペースの項目から LLS Workspace にサインインして、現在のフォルダーを紐付けます。
3. スマートフォンで [Web ワークスペース](https://www.zhineng.dev/workspace/login)を開き、同じアカウントでサインインします。パソコン、プロジェクト、メインの作業領域を選び、「このプロジェクトを理解するには、まずどのファイルを読めばいい？ 変更はしないで」と送ってみてください。

スマートフォンにはブラウザーだけで十分です。[Android アプリ](https://www.zhineng.dev/ja/remote.html#android)も利用できます。端末をつなぐワークスペースのアカウントは、モデルのプロバイダーアカウントとは別です。

### デスクに戻ったら、実装とレビューを別の会話で

メインの会話で機能を実装し、並列の会話で「今回の変更でテストしていない境界条件は？」と聞いてみてください。履歴とモデル設定は会話ごとに独立していますが、操作するファイルは共通です。コミット前に差分を確認してください。プロバイダーが情報を返す場合は、トークン使用量やキャッシュの統計も表示されます。

### 実行場所、料金、プライバシー

タスクは接続先のパソコンで、そのワークスペースの権限を使って Claude CLI が実行します。クラウドでの代行実行や、スリープ中のパソコンの起動は行いません。モデルへのリクエストは設定したプロバイダーに送信されます。**ワークスペースの料金にモデル利用料は含まれません。** [料金プラン](https://www.zhineng.dev/ja/pricing.html)

未使用のプロバイダーの認証情報は VS Code の SecretStorage に保存されます。有効にすると Claude Code の環境設定から利用可能になります。信頼できるプロジェクトだけを接続し、ログは内容を確認してから共有してください。[プライバシーポリシー](https://www.zhineng.dev/ja/privacy.html)

SSH、MySQL、SQL Server、Redis、API Debug は任意の MCP サーバーです。自動ではインストールされず、リモート接続にも必要ありません。[MCP 設定ガイド](https://www.zhineng.dev/ja/guide.html#mcp-config) · [よくある質問](https://www.zhineng.dev/ja/faq.html) · [変更履歴](./CHANGELOG.md) · [MIT ライセンス](./LICENSE)

**liliangshan** による独立したプロジェクトであり、Anthropic または Microsoft の公式製品ではありません。

[言語一覧に戻る](#claude-code-config-helper)

---

## 한국어

### 설치하고 첫 메시지 보내기

[스크린샷으로 보는 설치 안내: 설치부터 첫 채팅까지](https://www.zhineng.dev/ko/guide.html#extension)

![VS Code 확장 설치부터 첫 메시지 전송까지 다섯 단계](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-ko.jpg)

1. **설치하기.** 데스크톱 VS Code의 확장 보기에서 `liliangshan.claude-code-config-helper`를 검색하고 게시자가 **liliangshan**인지 확인한 뒤 **설치**를 누르세요. `.vsix`를 내려받았다면 `F1`을 누르고 `VSIX`를 검색한 뒤 **Extensions: Install from VSIX…**에서 파일을 선택하세요. **제거** 버튼이 보이면 설치된 상태입니다.
2. **프로젝트 폴더 열기.** 신뢰하지 않는 작업 영역이라 확장이 비활성화됐다는 안내가 나오면 `F1` → **Workspaces: Manage Workspace Trust**에서 안전하다고 확인한 폴더만 신뢰하세요. 다시 설치할 필요는 없습니다.
3. **채팅 확인하기.** 활동 표시줄에서 **LLS CCAI**를 열고 안내에 따라 Claude CLI를 선택하거나 다운로드한 뒤 모델 제공업체와 모델을 설정하세요. “파일은 수정하지 말고 프로젝트 최상위 폴더의 파일 이름을 알려 줘”라고 보내 보세요. 로컬 채팅에는 LLS Workspace 계정이 필요하지 않습니다.

### 책상에서 테스트를 돌리고, 소파에서 결과를 물어보세요.

> **VS Code에서:** “테스트를 실행해 줘. 파일은 아직 수정하지 마.”
>
> **휴대폰에서:** “처음 실패한 테스트의 기댓값과 실제 값을 보여 줘.”

두 번째 질문은 **방금 테스트를 실행한 Claude Code 대화**로 이어집니다. 어떤 테스트였는지 다시 설명할 필요가 없습니다. 휴대폰 브라우저에서 답변을 읽고 다음에 살펴볼 곳을 짚어 주거나 작업을 중지하세요. 원격 데스크톱을 열거나 새 채팅에 터미널 로그를 붙여 넣지 않아도 됩니다.

작업은 계속 컴퓨터에서 실행됩니다. 컴퓨터가 절전 모드로 전환되지 않도록 하고, 인터넷에 연결된 상태로 VS Code와 확장을 실행해 두세요.

[7초 미리보기](#watch-the-7-second-preview) · [휴대폰과 VS Code를 나란히 보는 30초 데모(영어)](https://www.zhineng.dev/en/demo.html) · [확장 설치](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [원격 연결 가이드](https://www.zhineng.dev/ko/remote.html#tutorial)

![원격 음성 명령: 탭하고 말한 뒤 텍스트를 확인하거나 수정하고 전송하세요](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-ko.jpg)

### 첫 프로젝트 연결하기

1. VS Code에서 게시자가 **liliangshan**인 **Claude Code Config Helper**를 설치합니다. 사이드바의 **LLS CCAI**를 열고 기존 Claude CLI를 선택하거나 다운로드한 다음, 사용할 모델 제공업체와 워크스페이스 모델을 설정합니다.
2. 프로젝트 폴더를 열고 채팅 입력창 아래에서 원격 작업 기능을 선택합니다. LLS Workspace에 로그인해 현재 폴더를 연결합니다.
3. 휴대폰에서 [웹 워크스페이스](https://www.zhineng.dev/workspace/login)에 같은 계정으로 로그인합니다. 컴퓨터, 프로젝트, 기본 작업 공간을 선택하고 “이 프로젝트를 이해하려면 어느 파일부터 읽어야 해? 파일은 수정하지 마”라고 보내 보세요.

별도 앱 없이 사용할 수 있으며 [Android 앱](https://www.zhineng.dev/ko/remote.html#android)도 지원합니다. 기기를 연결하는 워크스페이스 계정과 모델 제공업체 계정은 별개입니다.

### 책상으로 돌아오면 구현과 리뷰를 따로

기본 대화에서 기능을 구현하고 병렬 대화에는 “이 변경에서 테스트하지 않은 경계 조건은 뭐야?”라고 물어보세요. 대화 기록과 모델 설정은 각각 독립적이지만 두 대화가 다루는 파일은 같습니다. 커밋하기 전에 변경 내용을 확인하세요. 모델 제공업체가 관련 정보를 반환하면 토큰 사용량과 캐시 통계도 볼 수 있습니다.

### 실행 위치, 요금 및 개인정보

작업은 연결된 컴퓨터에서 해당 워크스페이스 권한으로 Claude CLI가 실행합니다. 클라우드에서 대신 실행하거나 절전 모드의 컴퓨터를 깨우지는 않습니다. 모델 요청은 직접 설정한 제공업체로 전송됩니다. **워크스페이스 요금제에는 모델 사용료가 포함되지 않습니다.** [워크스페이스 요금](https://www.zhineng.dev/ko/pricing.html)

비활성 제공업체의 인증 정보는 VS Code SecretStorage에 저장됩니다. 제공업체를 활성화하면 Claude Code 환경 설정에서 해당 인증 정보를 사용할 수 있습니다. 신뢰하는 프로젝트만 연결하고 로그는 내용을 확인한 후 공유하세요. [개인정보 처리방침](https://www.zhineng.dev/ko/privacy.html)

SSH, MySQL, SQL Server, Redis, API Debug는 선택 사항인 MCP 서버입니다. 자동으로 설치되지 않으며 원격 접속에도 필요하지 않습니다. [MCP 설정 안내](https://www.zhineng.dev/ko/guide.html#mcp-config) · [자주 묻는 질문](https://www.zhineng.dev/ko/faq.html) · [변경 이력](./CHANGELOG.md) · [MIT 라이선스](./LICENSE)

**liliangshan**이 개발한 독립 프로젝트이며 Anthropic 또는 Microsoft의 공식 제품이 아닙니다.

[언어 목록으로](#claude-code-config-helper)

---

## Français

### Installer l’extension et envoyer un premier message

[Guide d’installation illustré : de l’installation au premier message](https://www.zhineng.dev/fr/guide.html#extension)

![Les cinq étapes pour installer l’extension VS Code et envoyer un premier message](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-fr.jpg)

1. **Installer.** Dans la vue Extensions de VS Code sur ordinateur, recherchez `liliangshan.claude-code-config-helper`, vérifiez que l’éditeur est **liliangshan**, puis cliquez sur **Installer**. Si vous avez téléchargé un fichier `.vsix`, appuyez sur `F1`, recherchez `VSIX` et sélectionnez le fichier via **Extensions: Install from VSIX…**. Le bouton **Désinstaller** confirme que l’installation est terminée.
2. **Ouvrir un projet de confiance.** Si un bouclier indique que l’extension est désactivée car le dossier n’est pas approuvé, ouvrez **Workspaces: Manage Workspace Trust** via `F1`. N’approuvez que les dossiers que vous connaissez. Il est inutile de réinstaller l’extension.
3. **Essayer le chat local.** Cliquez sur **LLS CCAI** dans la barre d’activité. Suivez l’assistant pour sélectionner ou télécharger le CLI Claude, configurer votre fournisseur et choisir un modèle. Envoyez « Liste les fichiers à la racine du projet sans rien modifier ». Aucun compte LLS Workspace n’est nécessaire pour le chat local.

### Lancez les tests au bureau. Demandez le résultat depuis le canapé.

> **Dans VS Code :** « Lance les tests sans modifier les fichiers. »
>
> **Sur le téléphone :** « Pour le premier test en échec, montre-moi la valeur attendue et la valeur obtenue. »

La deuxième question arrive dans **la conversation Claude Code qui vient de lancer les tests**. Inutile de préciser de quels tests il s’agit. Lisez la réponse dans votre navigateur mobile, indiquez la prochaine piste ou arrêtez la tâche. Pas de bureau à distance ni de logs à recopier dans un nouveau chat.

Les tâches s’exécutent sur votre ordinateur. Laissez-le connecté et hors veille, avec VS Code et l’extension en cours d’exécution.

[Voir l’aperçu de 7 secondes](#watch-the-7-second-preview) · [Voir le téléphone et VS Code côte à côte (30 s, en anglais)](https://www.zhineng.dev/en/demo.html) · [Installer l’extension](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [Guide de connexion](https://www.zhineng.dev/fr/remote.html#tutorial)

![Commandes vocales à distance : dictez, vérifiez ou modifiez le texte, puis envoyez-le](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-fr.jpg)

### Connecter votre premier projet

1. Dans VS Code, installez **Claude Code Config Helper**, publié par **liliangshan**. Ouvrez **LLS CCAI** dans la barre d’activité. L’assistant permet de réutiliser le CLI Claude installé ou de le télécharger, puis de configurer votre fournisseur et de choisir un modèle.
2. Ouvrez le dossier du projet et sélectionnez l’option de travail à distance sous la zone de saisie du chat. Connectez-vous à LLS Workspace et associez le dossier ouvert.
3. Sur votre téléphone, ouvrez [l’espace de travail web](https://www.zhineng.dev/workspace/login) avec le même compte. Sélectionnez l’ordinateur, le projet et l’espace principal. Essayez : « Quel fichier devrais-je lire en premier pour comprendre ce projet ? Ne modifie rien. »

L’[application Android](https://www.zhineng.dev/fr/remote.html#android) est facultative. Le compte utilisé pour relier vos appareils est distinct de votre compte chez le fournisseur de modèles.

### De retour au bureau : une conversation pour coder, une autre pour relire

Implémentez une fonctionnalité dans le chat principal et demandez dans un chat parallèle : « Quel cas limite n’avons-nous pas testé ? » Chaque conversation conserve son historique et son modèle, mais les deux travaillent sur les mêmes fichiers. Vérifiez les différences avant de valider vos modifications. Si le fournisseur les communique, vous pouvez aussi consulter la consommation de jetons et les statistiques du cache.

### Exécution, coûts et confidentialité

Le CLI Claude exécute les tâches sur l’ordinateur connecté, avec les autorisations de votre espace de travail. Le service ne réveille pas un ordinateur en veille et ne déporte pas les tâches dans le cloud. Les requêtes sont envoyées au fournisseur que vous configurez. **Le forfait de l’espace de travail n’inclut pas de crédits de modèle.** [Tarifs](https://www.zhineng.dev/fr/pricing.html)

Les identifiants des fournisseurs inactifs sont conservés dans SecretStorage de VS Code. Une fois un fournisseur activé, ses identifiants peuvent figurer dans les paramètres d’environnement de Claude Code. N’associez que des projets de confiance et relisez les journaux avant de les partager. [Confidentialité](https://www.zhineng.dev/fr/privacy.html)

Les serveurs MCP SSH, MySQL, SQL Server, Redis et API Debug sont facultatifs : ils ne sont ni installés automatiquement ni nécessaires à l’accès distant. [Configuration MCP](https://www.zhineng.dev/fr/guide.html#mcp-config) · [FAQ](https://www.zhineng.dev/fr/faq.html) · [Notes de version](./CHANGELOG.md) · [Licence MIT](./LICENSE)

Projet indépendant de **liliangshan**, sans affiliation officielle avec Anthropic ou Microsoft.

[Retour aux langues](#claude-code-config-helper)

---

## Deutsch

### Installieren und die erste Nachricht senden

[Bebilderte Anleitung: von der Installation bis zur ersten Nachricht](https://www.zhineng.dev/de/guide.html#extension)

![Fünf Schritte von der Installation der VS-Code-Erweiterung bis zur ersten Nachricht](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/install-flow-de.jpg)

1. **Installation:** Suchen Sie in der Erweiterungsansicht der VS-Code-Desktop-App nach `liliangshan.claude-code-config-helper`. Prüfen Sie den Herausgeber **liliangshan** und klicken Sie auf **Installieren**. Haben Sie bereits eine `.vsix`-Datei heruntergeladen? Drücken Sie `F1`, suchen Sie nach `VSIX` und wählen Sie die Datei über **Extensions: Install from VSIX…** aus. Erscheint **Deinstallieren**, ist die Erweiterung installiert.
2. **Projektordner öffnen:** Ist die Erweiterung wegen eines nicht vertrauenswürdigen Arbeitsbereichs deaktiviert, öffnen Sie mit `F1` **Workspaces: Manage Workspace Trust**. Vertrauen Sie nur Ordnern, deren Inhalt Sie kennen. Eine Neuinstallation ist nicht nötig.
3. **Lokalen Chat testen:** Öffnen Sie **LLS CCAI** in der Aktivitätsleiste. Wählen Sie im Assistenten die vorhandene Claude CLI aus oder laden Sie sie herunter. Richten Sie Ihren Modellanbieter ein und wählen Sie ein Modell. Senden Sie „Liste die Dateien im Projektstamm auf, ohne etwas zu ändern.“ Für den lokalen Chat ist kein LLS-Workspace-Konto erforderlich.

### Tests am Schreibtisch starten. Vom Sofa aus nachhaken.

> **In VS Code:** „Führe die Tests aus. Ändere noch keine Dateien.“
>
> **Auf dem Smartphone:** „Zeig mir beim ersten fehlgeschlagenen Test den erwarteten und den tatsächlichen Wert.“

Die Rückfrage landet in **dem Claude-Code-Chat, der die Tests ausgeführt hat**. Sie müssen also nicht erst erklären, um welchen Testlauf es geht. Lesen Sie die Antwort im mobilen Browser, geben Sie den nächsten Schritt vor oder stoppen Sie die Aufgabe. Dafür brauchen Sie weder einen Remote-Desktop noch ein neues Chatfenster mit kopierten Protokollen.

Die Aufgabe läuft weiterhin auf Ihrem Rechner. Lassen Sie ihn wach und online, während VS Code und die Erweiterung laufen.

[7-Sekunden-Vorschau ansehen](#watch-the-7-second-preview) · [Smartphone und VS Code im direkten Vergleich (30 Sekunden, Englisch)](https://www.zhineng.dev/en/demo.html) · [Erweiterung installieren](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [Anleitung zur Verbindung](https://www.zhineng.dev/de/remote.html#tutorial)

![Sprachbefehle unterwegs: antippen, diktieren, den Text prüfen oder ändern und dann senden](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/extension-install-flow/voice-command-de.jpg)

### Das erste Projekt verbinden

1. Installieren Sie in VS Code **Claude Code Config Helper** vom Herausgeber **liliangshan**. Öffnen Sie **LLS CCAI** in der Aktivitätsleiste. Der Assistent übernimmt ein vorhandenes Claude CLI oder lädt es herunter. Richten Sie dann Ihren Modellanbieter ein und wählen Sie das Modell für den Arbeitsbereich.
2. Öffnen Sie den Projektordner und wählen Sie unter dem Chat-Eingabefeld die Funktion für den Remote-Arbeitsbereich. Melden Sie sich bei LLS Workspace an und verknüpfen Sie den geöffneten Ordner.
3. Öffnen Sie auf dem Smartphone den [Web-Arbeitsbereich](https://www.zhineng.dev/workspace/login) und melden Sie sich mit demselben Konto an. Wählen Sie Rechner, Projekt und Hauptarbeitsbereich aus. Versuchen Sie es mit: „Welche Datei sollte ich zuerst lesen, um dieses Projekt zu verstehen? Bitte noch nichts ändern.“

Die [Android-App](https://www.zhineng.dev/de/remote.html#android) ist optional. Das Konto für die Geräteverbindung ist unabhängig vom Konto bei Ihrem Modellanbieter.

### Zurück am Schreibtisch: ein Chat zum Entwickeln, einer zum Prüfen

Setzen Sie eine Funktion im Hauptchat um und fragen Sie im parallelen Chat: „Welchen Grenzfall haben wir bei dieser Änderung nicht getestet?“ Jeder Chat hat seinen eigenen Verlauf und seine eigenen Modelleinstellungen. Beide arbeiten jedoch mit denselben Dateien. Prüfen Sie die Änderungen vor dem Commit. Wenn der Anbieter entsprechende Daten liefert, sehen Sie auch den Tokenverbrauch und die Cache-Statistik.

### Ausführung, Kosten und Datenschutz

Die Claude CLI führt Aufgaben auf dem verbundenen Rechner mit den Berechtigungen des Arbeitsbereichs aus. Sie werden nicht in die Cloud verlagert; ein schlafender Rechner wird nicht aufgeweckt. Modellanfragen gehen an den von Ihnen konfigurierten Anbieter. **Modellguthaben ist im Tarif für den Arbeitsbereich nicht enthalten.** [Tarife](https://www.zhineng.dev/de/pricing.html)

Zugangsdaten inaktiver Anbieter liegen im SecretStorage von VS Code. Nach der Aktivierung können sie in den Umgebungseinstellungen von Claude Code stehen. Verbinden Sie nur vertrauenswürdige Projekte und prüfen Sie Protokolle, bevor Sie sie weitergeben. [Datenschutz](https://www.zhineng.dev/de/privacy.html)

Die MCP-Server für SSH, MySQL, SQL Server, Redis und API Debug sind optional. Sie werden nicht automatisch installiert und sind für den Fernzugriff nicht nötig. [MCP einrichten](https://www.zhineng.dev/de/guide.html#mcp-config) · [Häufige Fragen](https://www.zhineng.dev/de/faq.html) · [Versionshinweise](./CHANGELOG.md) · [MIT-Lizenz](./LICENSE)

Ein unabhängiges Projekt von **liliangshan**, kein offizielles Produkt von Anthropic oder Microsoft.

[Zur Sprachauswahl](#claude-code-config-helper)
