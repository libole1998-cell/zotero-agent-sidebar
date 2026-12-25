# Zotero Agent Sidebar

免费、开源、无次数限制的 **Zotero 7–11** 右侧边栏 AI 助读插件，直接复用你本机已登录的官方 **Antigravity CLI (`agy`)**、**OpenAI Codex CLI (`codex`)** 以及本地 **Ollama**，支持 PDF 划词提问、矢量 MathML 公式渲染、全库 MCP 检索、本地持久化聊天历史与一键存为 Zotero 笔记。

> A free, open-source, unlimited AI research sidebar for **Zotero 7–11** powered by your locally signed-in **Google Antigravity CLI (`agy`)**, **OpenAI Codex CLI (`codex`)**, and **Ollama**.

---

## 核心特性 / Features

- **原生 Zotero 右侧边栏**：基于 Zotero 官方 `ItemPaneManager.registerSection` API 构建，兼容 **Zotero 7 / 8 / 9 / 10 / 11**，在主界面与 PDF 阅读器右侧边栏均可直接使用。
- **零额外订阅费、无次数限制**：直接调用本机官方 CLI（`agy --input-format stream-json` / `codex exec`）或本地 Ollama，无需第三方中转，也无 20 次免费额度上限。
- **常驻预热进程池（低延迟流式响应）**：本地桥接服务启动时自动预热 `agy` 常驻进程，通过 `stdin` 直传论文全文（避免二次读文件工具调用），多轮追问直接复用会话与 Prompt 缓存。
- **出版级矢量数学公式 + Markdown 表格**：离线内置 **KaTeX 0.16**，借助 Zotero (Gecko) 原生 **MathML** 引擎渲染 `$$...$$`、`$...$`、`\[...\]`、`\(...\)` 公式，并支持宽表格/长公式独立横向滚动与鼠标自由划选复制。
- **PDF 划词悬浮提问**：在 Zotero PDF 阅读器中选中任意段落，悬浮菜单自动出现 **`✨ 问反重力/Codex`** 与 **`📖 精译并总结`** 按钮。
- **单篇精读 + 全库 MCP 深度检索**：一键切换 `📄 当前论文` 与 `📚 整个文库(MCP)`（配合开源 [`zotero-mcp`](https://github.com/54yyyu/zotero-mcp) 实现跨分类文献检索与综述）。
- **本地自动持久化历史**：按论文 Key 自动保存对话记录与会话 ID 到本地 `bridge/history/`，关闭重启 Zotero 后自动恢复并支持续聊。
- **一键存为 Zotero 笔记**：任意 AI 回复下方一键点击 **`💾 存为 Zotero 笔记`** 直接挂载到当前论文下。

---

## 架构概览 / Architecture

```mermaid
flowchart LR
    Z["Zotero 7-11 右侧边栏插件<br/>(plugin/bootstrap.js + KaTeX MathML)"]
    B["本地桥接服务<br/>(bridge/server.py · 127.0.0.1:23120)"]
    P["PyMuPDF<br/>本地 PDF 全文/逐页提取"]
    A["Antigravity CLI (agy)<br/>常驻 stream-json 进程池"]
    C["Codex CLI (codex exec)"]
    O["Ollama (127.0.0.1:11434)"]
    M["zotero-mcp (可选)<br/>全库文献检索"]

    Z -- "HTTP + SSE 流式通信" --> B
    B --> P
    B --> A
    B --> C
    B --> O
    A -. "全库模式" .-> M
    C -. "全库模式" .-> M
```

---

## 快速开始 / Quick Start

### 1. 前置准备（至少安装其一）
- **Zotero 7–11**（已测试 Zotero 11.0 64-bit）
- **Python 3.10+**
- 至少一个后端模型工具：
  - **Antigravity CLI (`agy`)**：安装并完成登录（`agy login`）
  - **OpenAI Codex CLI (`codex`)**：安装并完成登录（`codex login`）
  - **Ollama**（完全离线本地模型）：安装并拉取轻量模型（如 `ollama pull qwen2.5:3b`）

### 2. Windows 一键部署

```powershell
git clone https://github.com/libole1998-cell/zotero-agent-sidebar.git
cd zotero-agent-sidebar
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会自动完成：
1. 创建 `.venv` 并安装 `bridge/requirements.txt` 依赖；
2. 打包生成 `zotero-agent-sidebar-<version>.xpi`；
3. 注册无窗口开机自启脚本（`Startup\ZoteroAgentBridge.vbs`）并立即启动本地桥接服务（`127.0.0.1:23120`）。

### 3. macOS / Linux 手动启动

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r bridge/requirements.txt
python3 build_xpi.py
python3 bridge/server.py
```

### 4. 安装 `.xpi` 插件到 Zotero
1. 打开 Zotero → **工具 (Tools) → 插件 (Plugins)** → 右上角齿轮图标 → **Install Plugin From File…（从文件安装插件）**；
2. 选中生成的 `zotero-agent-sidebar-<version>.xpi`（或从 GitHub Releases 下载）；
3. 重启 Zotero，在右侧边栏点击蓝色星芒图标 **「反重力 / Codex AI」** 即可使用。

---

## 开启「整个文库 (MCP)」模式（可选）

配合开源项目 [`54yyyu/zotero-mcp`](https://github.com/54yyyu/zotero-mcp) 可让 `agy` 和 `codex` 直接检索你的整个 Zotero 文献库：

1. 在 Zotero 中开启：**编辑 → 设置 → 高级 → 允许此计算机上的其他应用程序与 Zotero 通信**；
2. 安装 `zotero-mcp-server`：
   ```bash
   pip install "zotero-mcp-server[pdf]"
   ```
3. 将 `zotero` MCP 服务分别配置到 Antigravity（`~/.gemini/config/mcp_config.json`）和 Codex（`codex mcp add zotero --env ZOTERO_LOCAL=true -- zotero-mcp serve`）；
4. 在 Zotero 插件侧边栏切换为 **`📚 整个文库(MCP)`** 即可跨文献检索与撰写综述。

---

## 目录结构

```text
zotero-agent-sidebar/
├── bridge/
│   ├── server.py           # 本地 HTTP + SSE 桥接服务（仅监听 127.0.0.1:23120）
│   ├── requirements.txt    # Python 依赖
│   ├── start_bridge.vbs    # Windows 无窗口静默启动脚本
│   └── stop_bridge.ps1     # Windows 停止桥接脚本
├── plugin/
│   ├── manifest.json       # Zotero 7–11 扩展清单
│   ├── bootstrap.js        # 侧边栏 UI、KaTeX MathML 渲染、PDF 划词与笔记写入
│   ├── lib/katex.min.js    # 离线 KaTeX 0.16.11（MIT License）
│   ├── icons/              # 侧边栏与标题栏 SVG 图标
│   └── locale/             # zh-CN / en-US Fluent 本地化文件
├── build_xpi.py            # .xpi 插件打包脚本
├── install.ps1             # Windows 一键部署脚本
└── LICENSE                 # MIT License
```

---

## 隐私与安全说明

- 本地桥接服务**仅绑定 `127.0.0.1:23120`**，不对外网暴露端口。
- PDF 文本缓存（`bridge/cache/`）、聊天历史（`bridge/history/`）与运行日志（`bridge/bridge.log`）仅存储在本地且已加入 `.gitignore`。
- 本项目仅调用官方公开文档化的本地 CLI 接口（`agy` / `codex` / `ollama`），不涉及任何账号抓包、Token 提取或商业插件破解。

## License

[MIT License](./LICENSE)（内置 `plugin/lib/katex.min.js` 同样遵循 MIT License）。
