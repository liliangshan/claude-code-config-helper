# Claude Code Config Helper

**Send from your phone. Run in VS Code.**

Step away from your desk without losing your place in Claude Code. Open the same workspace conversation on your phone to read a reply, send a follow-up, or stop a running task. Your computer runs the task; your phone only needs a browser.

### See it in 7 seconds

<video controls muted playsinline preload="none" aria-label="7-second remote workspace preview" src="https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/seedance-cgt-20261123044335-00bsz.mp4"></video>

[Open the 7-second preview](https://zhinengdev.oss-ap-northeast-1.aliyuncs.com/seedance-cgt-20261123044335-00bsz.mp4) · [Click to watch the full 30-second split-screen demo](https://www.zhineng.dev/en/demo.html)

[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=liliangshan.claude-code-config-helper) · [Remote setup guide](https://www.zhineng.dev/en/remote.html#tutorial)

## Try it with your first workspace

1. **Set up VS Code.** Install **Claude Code Config Helper** by **liliangshan**. Open **LLS CCAI** in the Activity Bar. The setup wizard lets you reuse an existing Claude CLI or download it, connect your model provider, and choose a model for the workspace.
2. **Connect one project.** Open the project folder in VS Code, choose **Remote office** below the chat input, sign in to LLS Workspace, and link that folder. Leave the computer and VS Code running and online.
3. **Continue on your phone.** Open the [web workspace](https://www.zhineng.dev/workspace/login) and sign in with the same workspace account. Select your computer, project, and **Main workspace**. Try sending *“Which file should I read first to understand this project?”* and watch the question appear in VS Code and the reply come back to your phone.

The workspace account connects your devices. It is separate from your model provider account. An [Android app](https://www.zhineng.dev/en/remote.html#android) is also available; it is not required to use the web workspace.

## Back at your desk

- **Keep two conversations separate.** Use the main chat to implement a change and a parallel chat to review it. Each has its own conversation history and model settings. Both work on the same files, so review edits before committing.
- **Choose the model for the job.** Configure your own provider and switch models inside VS Code. Use a different model for a parallel task without changing the one in your main conversation.
- **See what a request used.** Inspect token usage and cache statistics when your provider reports them. The interface supports seven languages.

## Where tasks run and what you pay for

Tasks run through the Claude CLI on your connected computer, with its workspace permissions. Remote access does not wake a sleeping computer or move execution to a cloud runner. Model requests go to the provider you configure; **model credits are not included**. [Workspace plans](https://www.zhineng.dev/en/pricing.html) cover the hosted remote workspace service, not model usage.

Provider secrets are stored in VS Code SecretStorage when inactive. Activating a provider can make its credentials available in the Claude Code environment settings. Only connect workspaces you trust, and review logs before sharing them. See the [privacy policy](https://www.zhineng.dev/en/privacy.html) for how the hosted service handles data.

## Recommended MCP Tools

If a task needs an external tool, these optional MCP servers work with the extension: [SSH](https://www.npmjs.com/package/@liangshanli/mcp-server-ssh), [MySQL](https://www.npmjs.com/package/@liangshanli/mcp-server-mysql), [SQL Server](https://www.npmjs.com/package/@liangshanli/mcp-server-mssqlserver), [Redis](https://www.npmjs.com/package/@liangshanli/mcp-server-redis), and [API Debug](https://www.npmjs.com/package/@liangshanli/mcp-server-apidebug). None is required for remote access or installed automatically. Start with read-only access where possible. [MCP setup guide](https://www.zhineng.dev/en/guide.html#mcp-config)

**Website: [www.zhineng.dev](https://www.zhineng.dev/)** · [FAQ](https://www.zhineng.dev/en/faq.html) · [Release notes](./CHANGELOG.md) · [MIT license](./LICENSE)

An independent project by **liliangshan**, not an official Anthropic or Microsoft product.
