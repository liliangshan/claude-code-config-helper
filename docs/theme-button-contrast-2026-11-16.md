# 浅色主题按钮可读性修复（2026-11-16）

## 修复范围

- 仅调整扩展Webview按钮配色，不改事件绑定、权限、任务执行、网络连接或安装状态。
- 主聊天、独立聊天共用同一份样式；配置页的次要按钮同步修正。

## 已确认问题

1. 远程办公弹窗及配置页的次要按钮使用secondaryBackground，却继承编辑器前景色。主题若在浅色画布上使用深色次要按钮，则出现深色文字配深底；复现配色下对比度约1.49:1。
2. 复制菜单hover/focus只换selectionBackground，不换selectionForeground，导致深色文字落到蓝底上。
3. “免去浏览器确认”用警告图标颜色当作小字颜色，浅色主题样本对比度约2.77:1；任务流引导徽标为白字加透明浅蓝底，约1.65:1。

## 实施

- 次要按钮前景/背景分别使用VS Code配套secondaryForeground/secondaryBackground，hover使用secondaryHoverBackground。
- 主要按钮与已选线路按钮保持buttonForeground/buttonBackground配对，hover采用buttonHoverBackground；关闭按钮独立使用画布文字色及toolbar悬停底色，避免继承次要按钮白字。
- 复制菜单hover和键盘focus同时使用menu.selectionForeground及menu.selectionBackground。
- 警告快捷按钮正文改为正常主题文字色，保留警告边框及图标；hover使用主题hover底色。引导徽标改为不透明的主要按钮配色。
- 不修改故意隐藏的控件、disabled属性或按钮交互，不用强制白字/黑字覆盖全部主题。

## 验证

- VS Code无诊断，TypeScript编译通过；3项针对配色回归通过；扩展全量963项通过、22项跳过、0失败。
- 使用真实样式在浏览器分别注入浅色、自定义浅色、深色、高对比度浅色的VS Code色板，验证普通/选中/悬停及透明关闭按钮。测试控件文字对比度最低分别为5.39、5.39、4.53、8.98；只代表本次测试色板，不承诺任意用户自定义颜色都有该对比度。
- 浏览器还验证真实远程办公弹窗在390px窄屏无横向溢出、各按钮可读；配置页自定义深底次要按钮正确使用白字，disabled行为保留。
- 本轮尚未安装。此前WS诊断、远程前端默认隐藏工具结果、365天新登录会话的安装部署仍暂停，未因本次样式修复自动上线。

## 第二轮：首次引导、并行会话和其他按钮

- 按用户追加要求，检查实际 `configView.css → setup.css` 加载顺序，而非只检查独立CSS。引导第2步复用供应商编辑界面，设置页与引导应一起修正。
- 设置页“切到并行会话”及提示词入口不再把focusBorder/buttonBackground当文字颜色，改为textLink.foreground。新建供应商从focusBorder底色改为button.background配button.foreground，hover使用button.hoverBackground，不再人为增亮。
- 并行会话列表卡片明确使用editorWidget.background与foreground；hover使用list.hoverBackground，不再继承深色次要按钮的白字。刷新/设置与新建按钮继续使用各自配套主题颜色。
- 修正供应商和模型行的secondary hover优先级，避免普通状态是透明画布配深字，hover却被全局secondaryHoverBackground覆盖成深底。删除按钮使用与正文混合后的错误文字色、清楚的红边和不透明hover画布，避免叠加两层浅红/蓝背景后降低对比度；开关选中轨道采用不透明button.background。
- 引导“待验证”徽标使用badge.foreground配badge.background；长按钮文字允许换行。设置/引导供应商操作不再在窄窗中省略关键动作文字。
- 测试页用真实setup.js、configView.js和实际样式渲染，只捕获模拟postMessage，不连接VS Code、不下载安装CLI、不改真实供应商配置。七语言×三步共21个引导场景及七语言设置页在320px按钮无横向溢出；32组设置/引导的新增与编辑供应商/模型弹窗配色验证通过；全局/工作区提示词页按钮配色检查通过，无须改动。
- 模拟点击“切到并行会话”仍只产生 `openEditorSession`；忙碌引导的禁用按钮不发消息，“取消下载”仍可用。
- 浅色、自定义浅色、深色、高对比度浅色的测试色板中，覆盖按钮文字对比度最低4.53:1；不保证任意用户自定义配色。VS Code无诊断，JS语法与编译通过；配色回归6项通过，全量966项通过、22项跳过、0失败。
