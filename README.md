# Zotero Agent Sidebar

免费、开源、无次数限制的 **Zotero 7–11** 右侧边栏 AI 助读插件，直接复用你本机已登录的官方 **Antigravity CLI (`agy`)**、**OpenAI Codex CLI (`codex`)** 以及本地 **Ollama**，支持 PDF 划词提问、矢量 MathML 公式渲染、全库 MCP 检索、本地持久化聊天历史与一键存为 Zotero 笔记。

> A free, open-source, unlimited AI research sidebar for **Zotero 7–11** powered by your locally signed-in **Google Antigravity CLI (`agy`)**, **OpenAI Codex CLI (`codex`)**, and **Ollama**.

---

## 核心特性 / Features

- **原生 Zotero 右侧边栏 & 自动更新**：基于 Zotero 官方 `ItemPaneManager.registerSection` API 构建，兼容 **Zotero 7 / 8 / 9 / 10 / 11**，接入 GitHub `updates.json` 自动检测新版本并一键更新。
- **零额外订阅费、无次数限制**：直接调用本机官方 CLI（`agy --input-format stream-json` / `codex exec`）或本地 Ollama，无需第三方中转，也无 20 次免费额度上限。
- **偏好记忆 + 动态常驻预热进程池**：自动记住你上次选用的后端、模型与范围（`Zotero.Prefs` + `bridge/state.json`），桥接服务启动或切换 `agy` 模型时自动预热对应常驻进程，多轮追问复用会话与 Prompt 缓存。
- **PDF 当前页高清截图多模态读图 (`🖼️`)**：实时读取 Zotero 阅读器当前页码，点击 **`🖼️ 解析本页图表`** 或勾选 **`🖼️ 附当前页图`** 自动通过 PyMuPDF 渲染当前页 150-DPI 高清图，支持反重力（`agy`）、Codex（`-i`）与多模态 Ollama 直接看图分析曲线、云图、力学模型与扫描公式。
- **出版级矢量数学公式 + Markdown 表格**：离线内置 **KaTeX 0.16**，借助 Zotero (Gecko) 原生 **MathML** 引擎渲染 `$$...$$`、`$...$`、`\[...\]`、`\(...\)` 公式，并支持宽表格/长公式独立横向滚动与鼠标自由划选复制。
- **PDF 划词悬浮提问**：在 Zotero PDF 阅读器中选中任意段落，悬浮菜单自动出现 **`✨ 问反重力/Codex`** 与 **`📖 精译并总结`** 按钮。
- **单篇精读 + 多篇横向对比 + 全库 MCP 检索**：一键切换 **`📄 单篇`**、**`⚖️ 对比`**（支持多选 2～6 篇文库条目或同时打开的多篇 PDF 标签页自动生成对比矩阵）与 **`📚 全库`**（配合开源 [`zotero-mcp`](https://github.com/54yyyu/zotero-mcp) 实现跨分类文献检索与综述）。
- **侧边栏内置设置抽屉 (`⚙️`)**：可自定义本地桥接地址、自定义系统提示词（Custom System Prompt）、自由增删快捷提问词模板，并可实时查看与一键清理本地 PDF/截图缓存（不删除聊天历史）。
- **本地自动持久化历史 + 导出/汇总笔记**：按论文/对比组合自动保存对话记录与会话 ID 到本地 `bridge/history/`，支持 **`📥 导出 MD`** 保存完整 Markdown 对话文件，以及 **`🗒️ 汇总存笔记`** 将整场多轮问答汇总保存为一条富文本 Zotero 笔记。
- **富文本一键存为 Zotero 笔记**：任意 AI 回复下方一键点击 **`💾 存为 Zotero 笔记`**，自动将标题、加粗/斜体、列表、引用块、代码块、边框表格与 LaTeX 公式转换为结构化富文本笔记并挂载到当前论文下。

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
├── .github/workflows/
│   ├── ci.yml              # Push/PR 自动语法、清单校验与 .xpi 构建验证
│   └── release.yml         # 打 v* Tag 自动打包并发布 GitHub Release
├── bridge/
│   ├── server.py           # 本地 HTTP + SSE 桥接服务（127.0.0.1:23120 + Host/Origin 安全校验）
│   ├── requirements.txt    # Python 依赖
│   ├── start_bridge.vbs    # Windows 无窗口静默启动脚本
│   └── stop_bridge.ps1     # Windows 停止桥接脚本
├── plugin/
│   ├── manifest.json       # Zotero 7–11 扩展清单（含 updates.json 自动更新地址）
│   ├── bootstrap.js        # 侧边栏 UI、偏好记忆、当前页看图、KaTeX MathML 与富文本笔记
│   ├── lib/katex.min.js    # 离线 KaTeX 0.16.11（MIT License）
│   ├── icons/              # 侧边栏与标题栏 SVG 图标
│   └── locale/             # zh-CN / en-US Fluent 本地化文件
├── updates.json            # Zotero 插件自动更新清单
├── build_xpi.py            # .xpi 插件打包脚本
├── install.ps1             # Windows 一键部署脚本
└── LICENSE                 # MIT License
```

---

## 隐私与安全说明

- 本地桥接服务**仅绑定 `127.0.0.1:23120`**，并启用了 `Host` / `Origin` 白名单中间件：拒绝普通网页（`http://` / `https://` Origin）的跨站请求（返回 `403`）以及 DNS Rebinding 攻击，同时严格校验仅读取合法 `.pdf` 文件。
- PDF 文本与当前页截图缓存（`bridge/cache/`，自动清理上限 40 张）、聊天历史（`bridge/history/`）、模型偏好（`bridge/state.json`）与运行日志（`bridge/bridge.log`）仅存储在本地且已全部加入 `.gitignore`。
- 本项目仅调用官方公开文档化的本地 CLI 接口（`agy` / `codex` / `ollama`），不涉及任何账号抓包、Token 提取或商业插件破解。

## License

[MIT License](./LICENSE)（内置 `plugin/lib/katex.min.js` 同样遵循 MIT License）。
