/* global Zotero, Components, Services, ChromeUtils */

const PLUGIN_ID = "zotero-agent-sidebar@local.dev";
const PANE_ID = "zotero-agent-sidebar-section";
const DEFAULT_BRIDGE_URL = "http://127.0.0.1:23120";
const HTML_NS = "http://www.w3.org/1999/xhtml";

function getBridgeUrl() {
  try {
    const custom = Zotero.Prefs.get("extensions.zotero.AgentSidebar.bridgeUrl", true);
    if (custom && typeof custom === "string" && custom.trim()) {
      return custom.trim().replace(/\/+$/, "");
    }
  } catch (_) {}
  return DEFAULT_BRIDGE_URL;
}

function getConfiguredPaths() {
  let pythonPath = "";
  let scriptPath = "";
  try {
    pythonPath = Zotero.Prefs.get("extensions.zotero.AgentSidebar.pythonPath", true) || "";
    scriptPath = Zotero.Prefs.get("extensions.zotero.AgentSidebar.bridgeScriptPath", true) || "";
  } catch (_) {}
  return { pythonPath: String(pythonPath).trim(), scriptPath: String(scriptPath).trim() };
}

let pluginRootURI = "";
let registeredSectionID = null;
let bridgeStarting = false;
let katexLib = null;

function loadKatex(rootURI) {
  if (katexLib) return katexLib;
  try {
    const scope = {};
    scope.window = scope;
    scope.self = scope;
    scope.globalThis = scope;
    Services.scriptloader.loadSubScript(`${rootURI}lib/katex.min.js`, scope, "UTF-8");
    katexLib = scope.katex || (scope.module && scope.module.exports) || null;
    Zotero.debug(`[ZoteroAgentSidebar] KaTeX loaded: ${!!katexLib}`);
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] Failed to load KaTeX: ${e}`);
  }
  return katexLib;
}

const mountedPanels = new Set();

// Per-key chat state: { conversationIds: { agy, codex, ollama }, messages: [...] }
const sessionStore = new Map();

// Cached model catalog from bridge
let cachedModels = {
  agy: [
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (极速 · 推荐)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (超快日常)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (均衡)" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (深度)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (极限思考)" },
    { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (均衡)" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (旗舰)" },
  ],
  codex: [{ id: "default", label: "Codex 默认模型 (当前登录配置)" }],
  ollama: [{ id: "qwen2.5:3b", label: "Ollama · qwen2.5:3b" }],
};

// Shared user preference across tabs & persisted via Zotero.Prefs
const PREF_PREFIX = "extensions.zotero.AgentSidebar.";

const DEFAULT_QUICK_PROMPTS = [
  {
    label: "📝 总结全文",
    prompt: "请精炼总结这篇论文的研究背景、核心方法、关键实验/计算结论以及主要创新点。",
    useVision: false,
  },
  {
    label: "🖼️ 解析本页图表",
    prompt: "请结合当前页高清截图，详细解读本页中的插图、结构示意图、曲线/云图、公式及表格数据的物理含义与核心结论。",
    useVision: true,
  },
  {
    label: "📐 核心公式",
    prompt: "请提取并逐项解释这篇论文中的核心力学/数学模型、公式推导及各参数物理含义。",
    useVision: false,
  },
  {
    label: "🔬 研究方法",
    prompt: "请拆解这篇论文采用的研究方法、试验/数值模拟参数设置及验证逻辑。",
    useVision: false,
  },
  {
    label: "⚖️ 局限与启发",
    prompt: "请分析这篇论文的局限性、适用边界，并给出可进一步研究的方向建议。",
    useVision: false,
  },
];

const COMPARE_QUICK_PROMPTS = [
  {
    label: "📊 生成对比矩阵",
    prompt: "请对这几篇论文做全面横向对比，输出 Markdown 对比表格（研究对象、核心模型/方法、关键参数、主要结论、创新点与局限性），并在表后给出综合评述。",
    useVision: false,
  },
  {
    label: "🔬 对比方法与假设",
    prompt: "请重点对比这几篇论文在理论假设、边界条件、试验或数值模拟方法上的异同与各自适用范围。",
    useVision: false,
  },
  {
    label: "💡 研究空白与切入点",
    prompt: "结合这几篇论文的共同局限与结论分歧，提炼 3 条具有 SCI 创新潜力的后续研究切入点。",
    useVision: false,
  },
];

function parseCustomQuickPrompts(rawJson) {
  if (!rawJson || typeof rawJson !== "string") {
    return DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p }));
  }
  try {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr) || !arr.length) {
      return DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p }));
    }
    const cleaned = arr
      .filter((x) => x && typeof x.label === "string" && typeof x.prompt === "string")
      .map((x) => ({
        label: x.label.trim().slice(0, 32),
        prompt: x.prompt.trim().slice(0, 1500),
        useVision: Boolean(x.useVision),
      }))
      .filter((x) => x.label && x.prompt);
    return cleaned.length ? cleaned : DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p }));
  } catch (_) {
    return DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p }));
  }
}

const uiPrefs = {
  backend: "agy",
  modelByBackend: {
    agy: "gemini-4-neon-low",
    codex: "default",
    ollama: "qwen2.5:3b",
  },
  scope: "paper", // "paper" | "compare" | "library"
  customSystemPrompt: "",
  quickPrompts: DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p })),
};

let prefsLoaded = false;

function readStringPref(subKey) {
  try {
    const val = Zotero.Prefs.get(`${PREF_PREFIX}${subKey}`, true);
    return typeof val === "string" ? val.trim() : "";
  } catch (_) {
    return "";
  }
}

function writeStringPref(subKey, value) {
  try {
    Zotero.Prefs.set(`${PREF_PREFIX}${subKey}`, String(value || ""), true);
  } catch (_) {}
}

function loadUiPrefs() {
  if (prefsLoaded) return;
  prefsLoaded = true;
  const savedBackend = readStringPref("backend");
  if (savedBackend === "agy" || savedBackend === "codex" || savedBackend === "ollama") {
    uiPrefs.backend = savedBackend;
  }
  const savedScope = readStringPref("scope");
  if (savedScope === "paper" || savedScope === "compare" || savedScope === "library") {
    uiPrefs.scope = savedScope;
  }
  for (const b of ["agy", "codex", "ollama"]) {
    const savedModel = readStringPref(`model.${b}`);
    if (savedModel) {
      uiPrefs.modelByBackend[b] = savedModel;
    }
  }
  uiPrefs.customSystemPrompt = readStringPref("customSystemPrompt");
  uiPrefs.quickPrompts = parseCustomQuickPrompts(readStringPref("quickPromptsJson"));
}

function saveQuickPrompts(list) {
  uiPrefs.quickPrompts = list;
  writeStringPref("quickPromptsJson", JSON.stringify(list));
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerPrewarm(win, model) {
  if (!win || !model) return;
  try {
    win
      .fetch(`${getBridgeUrl()}/api/prewarm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      })
      .catch(() => {});
  } catch (_) {}
}

function getSession(sessionKey) {
  const key = sessionKey || "__library__";
  if (!sessionStore.has(key)) {
    sessionStore.set(key, {
      loaded: false,
      loading: false,
      loadPromise: null,
      conversationIds: { agy: null, codex: null, ollama: null },
      messages: [],
    });
  }
  return sessionStore.get(key);
}

function el(doc, tag, className, text) {
  const node = doc.createElementNS(HTML_NS, tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function injectStyles(doc, rootEl) {
  const host = (rootEl && rootEl.getRootNode && rootEl.getRootNode()) || doc;
  const target =
    host && host.nodeType === 11
      ? host
      : doc.head || doc.documentElement;
  if (target.querySelector && target.querySelector("#zas-styles")) return;
  const style = doc.createElementNS(HTML_NS, "style");
  style.id = "zas-styles";
  style.textContent = `
    .zas-root {
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      line-height: 1.55;
      color: var(--fill-primary, #1f2937);
      padding: 6px 4px 10px 4px;
      box-sizing: border-box;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow-x: hidden;
    }
    .zas-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
      max-width: 100%;
    }
    .zas-select {
      flex: 1 1 90px;
      min-width: 0;
      max-width: 100%;
      padding: 4px 6px;
      border-radius: 6px;
      border: 1px solid rgba(128,128,128,0.35);
      background: var(--material-background, #ffffff);
      color: inherit;
      font-size: 12px;
      box-sizing: border-box;
    }
    .zas-btn {
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid rgba(128,128,128,0.35);
      background: rgba(128,128,128,0.08);
      color: inherit;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
      user-select: none;
      -moz-user-select: none;
    }
    .zas-btn:hover {
      background: rgba(37,99,235,0.12);
      border-color: rgba(37,99,235,0.45);
    }
    .zas-btn-primary {
      background: #2563eb;
      color: #ffffff;
      border-color: #2563eb;
      font-weight: 600;
    }
    .zas-btn-primary:hover {
      background: #1d4ed8;
    }
    .zas-btn-danger {
      background: #dc2626;
      color: #ffffff;
      border-color: #dc2626;
    }
    .zas-btn-vision {
      border-color: rgba(14,165,233,0.45);
      background: rgba(14,165,233,0.08);
    }
    .zas-btn-vision.active {
      background: #0284c7;
      color: #ffffff;
      border-color: #0284c7;
      font-weight: 600;
    }
    .zas-btn-sm {
      padding: 2px 6px;
      font-size: 11px;
    }
    .zas-settings-panel {
      display: none;
      flex-direction: column;
      gap: 7px;
      padding: 8px;
      border-radius: 8px;
      border: 1px solid rgba(37,99,235,0.28);
      background: rgba(37,99,235,0.04);
      font-size: 11.5px;
    }
    .zas-settings-panel.visible {
      display: flex;
    }
    .zas-settings-label {
      font-weight: 600;
      font-size: 11px;
      opacity: 0.85;
      margin-bottom: 2px;
    }
    .zas-input {
      width: 100%;
      padding: 4px 6px;
      border-radius: 6px;
      border: 1px solid rgba(128,128,128,0.35);
      background: var(--material-background, #ffffff);
      color: inherit;
      font-size: 11.5px;
      box-sizing: border-box;
    }
    .zas-prompt-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 120px;
      overflow-y: auto;
    }
    .zas-prompt-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 3px 6px;
      border-radius: 5px;
      background: rgba(128,128,128,0.08);
    }
    .zas-prompt-item-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .zas-chat-tools {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      opacity: 0.88;
    }
    .zas-compare-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
    }
    .zas-status {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      opacity: 0.85;
    }
    .zas-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #9ca3af;
      display: inline-block;
    }
    .zas-dot.online { background: #16a34a; }
    .zas-dot.offline { background: #dc2626; }
    .zas-scope-bar {
      display: flex;
      gap: 4px;
      background: rgba(128,128,128,0.1);
      padding: 2px;
      border-radius: 7px;
    }
    .zas-scope-btn {
      flex: 1;
      border: none;
      background: transparent;
      color: inherit;
      font-size: 11.5px;
      padding: 4px 6px;
      border-radius: 5px;
      cursor: pointer;
    }
    .zas-scope-btn.active {
      background: #2563eb;
      color: #ffffff;
      font-weight: 600;
    }
    .zas-paper-meta {
      font-size: 11.5px;
      padding: 5px 8px;
      border-radius: 6px;
      background: rgba(37,99,235,0.08);
      border-left: 3px solid #2563eb;
      overflow: hidden;
      text-overflow: ellipsis;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .zas-quote-box {
      display: none;
      padding: 6px 8px;
      border-radius: 6px;
      background: rgba(245,158,11,0.12);
      border-left: 3px solid #f59e0b;
      font-size: 11.5px;
      position: relative;
    }
    .zas-quote-box.visible {
      display: block;
    }
    .zas-quote-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-weight: 600;
      margin-bottom: 3px;
    }
    .zas-quote-text {
      max-height: 68px;
      overflow-y: auto;
      white-space: pre-wrap;
      opacity: 0.9;
    }
    .zas-quick-row {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .zas-chip {
      padding: 3px 7px;
      border-radius: 999px;
      border: 1px solid rgba(37,99,235,0.3);
      background: rgba(37,99,235,0.06);
      color: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .zas-chip:hover {
      background: rgba(37,99,235,0.16);
    }
    .zas-messages {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-height: 220px;
      max-height: 52vh;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 6px;
      border-radius: 8px;
      border: 1px solid rgba(128,128,128,0.22);
      background: rgba(128,128,128,0.04);
      user-select: text !important;
      -moz-user-select: text !important;
    }
    .zas-empty {
      text-align: center;
      opacity: 0.65;
      padding: 26px 10px;
      font-size: 12px;
    }
    .zas-msg {
      padding: 8px 10px;
      border-radius: 8px;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      overflow-wrap: anywhere;
      word-break: break-word;
      user-select: text !important;
      -moz-user-select: text !important;
      cursor: text;
    }
    .zas-msg.user {
      background: rgba(37,99,235,0.12);
      border: 1px solid rgba(37,99,235,0.2);
      align-self: flex-end;
      width: auto;
      max-width: 94%;
    }
    .zas-msg.assistant {
      background: var(--material-background, #ffffff);
      border: 1px solid rgba(128,128,128,0.22);
      align-self: stretch;
    }
    .zas-msg.error {
      background: rgba(220,38,38,0.1);
      border: 1px solid rgba(220,38,38,0.35);
      color: #b91c1c;
    }
    .zas-msg-role {
      font-size: 10.5px;
      font-weight: 600;
      opacity: 0.72;
      margin-bottom: 4px;
      user-select: none;
      -moz-user-select: none;
    }
    .zas-msg-body {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      user-select: text !important;
      -moz-user-select: text !important;
    }
    .zas-msg-body *,
    .zas-quote-text,
    .zas-paper-meta {
      user-select: text !important;
      -moz-user-select: text !important;
    }
    .zas-msg-body p {
      margin: 0 0 6px 0;
      max-width: 100%;
    }
    .zas-msg-body p:last-child {
      margin-bottom: 0;
    }
    .zas-msg-body blockquote {
      margin: 6px 0;
      padding: 5px 8px;
      border-left: 3px solid #2563eb;
      background: rgba(37,99,235,0.06);
      border-radius: 0 6px 6px 0;
    }
    .zas-msg-body h3, .zas-msg-body h4 {
      margin: 6px 0 4px 0;
      font-size: 13px;
    }
    .zas-msg-body ul, .zas-msg-body ol {
      margin: 4px 0 6px 18px;
      padding: 0;
    }
    .zas-msg-body pre {
      background: rgba(128,128,128,0.12);
      padding: 6px 8px;
      border-radius: 6px;
      max-width: 100%;
      box-sizing: border-box;
      overflow-x: auto;
      scrollbar-width: thin;
      font-family: Consolas, monospace;
      font-size: 11.5px;
      margin: 4px 0;
      white-space: pre;
    }
    .zas-msg-body code {
      background: rgba(128,128,128,0.14);
      padding: 1px 4px;
      border-radius: 4px;
      font-family: Consolas, monospace;
      font-size: 11.5px;
    }
    .zas-math-block {
      display: block;
      width: 100%;
      max-width: 100%;
      box-sizing: border-box;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: thin;
      text-align: center;
      margin: 8px 0;
      padding: 8px 10px;
      border-radius: 7px;
      background: rgba(37,99,235,0.05);
      border: 1px solid rgba(37,99,235,0.16);
      font-size: 14px;
    }
    .zas-math-block math,
    .zas-math-inline math {
      font-family: "Cambria Math", "STIX Two Math", "Latin Modern Math", serif;
      font-size: 1.08em;
    }
    .zas-math-inline {
      display: inline-block;
      vertical-align: middle;
      margin: 0 1px;
      max-width: 100%;
      overflow-x: auto;
    }
    .zas-table-wrap {
      display: block;
      width: 100%;
      max-width: 100%;
      box-sizing: border-box;
      overflow-x: auto;
      overflow-y: hidden;
      scrollbar-width: thin;
      margin: 6px 0;
      border: 1px solid rgba(128,128,128,0.25);
      border-radius: 6px;
    }
    .zas-table {
      width: max-content;
      min-width: 100%;
      border-collapse: collapse;
      font-size: 11.5px;
    }
    .zas-table th, .zas-table td {
      border: 1px solid rgba(128,128,128,0.24);
      padding: 5px 8px;
      text-align: left;
      vertical-align: top;
      min-width: 72px;
      max-width: 240px;
      word-break: break-word;
    }
    .zas-table th {
      background: rgba(37,99,235,0.08);
      font-weight: 600;
      white-space: nowrap;
    }
    .zas-msg-actions {
      display: flex;
      gap: 6px;
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px dashed rgba(128,128,128,0.25);
    }
    .zas-thinking {
      font-size: 11.5px;
      opacity: 0.75;
      font-style: italic;
    }
    .zas-input-wrap {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .zas-textarea {
      width: 100%;
      min-height: 62px;
      max-height: 150px;
      resize: vertical;
      padding: 7px 8px;
      border-radius: 8px;
      border: 1px solid rgba(128,128,128,0.35);
      background: var(--material-background, #ffffff);
      color: inherit;
      font-family: inherit;
      font-size: 12.5px;
      box-sizing: border-box;
    }
    .zas-textarea:focus {
      outline: 2px solid rgba(37,99,235,0.45);
      border-color: #2563eb;
    }
    .zas-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .zas-hint {
      font-size: 10.5px;
      opacity: 0.65;
    }
  `;
  target.appendChild(style);
}

function renderMathNode(doc, tex, displayMode) {
  const wrapper = el(
    doc,
    displayMode ? "div" : "span",
    displayMode ? "zas-math-block" : "zas-math-inline"
  );
  const cleanTex = String(tex || "").trim();
  if (!cleanTex) return wrapper;
  const lib = katexLib || (pluginRootURI ? loadKatex(pluginRootURI) : null);
  if (lib && typeof lib.renderToString === "function") {
    try {
      const xml = lib.renderToString(cleanTex, {
        output: "mathml",
        displayMode: !!displayMode,
        throwOnError: false,
        strict: false,
      });
      const win = doc.defaultView;
      const ParserCtor = (win && win.DOMParser) || DOMParser;
      const parsed = new ParserCtor().parseFromString(xml, "application/xml");
      const mathEl = parsed.querySelector("math");
      if (mathEl) {
        wrapper.appendChild(doc.importNode(mathEl, true));
        return wrapper;
      }
    } catch (e) {
      Zotero.debug(`[ZoteroAgentSidebar] KaTeX MathML err: ${e}`);
    }
  }
  wrapper.textContent = cleanTex;
  return wrapper;
}

// Safe DOM Markdown + LaTeX MathML renderer (zero innerHTML usage)
function appendInlineMarkdown(doc, parent, text) {
  const tokenRegex =
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)(?:\\.|[^$\\])+(?<!\s)\$|\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith("$$") && token.endsWith("$$")) {
      parent.appendChild(renderMathNode(doc, token.slice(2, -2), true));
    } else if (token.startsWith("\\[") && token.endsWith("\\]")) {
      parent.appendChild(renderMathNode(doc, token.slice(2, -2), true));
    } else if (token.startsWith("\\(") && token.endsWith("\\)")) {
      parent.appendChild(renderMathNode(doc, token.slice(2, -2), false));
    } else if (token.startsWith("$") && token.endsWith("$")) {
      parent.appendChild(renderMathNode(doc, token.slice(1, -1), false));
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strong = el(doc, "strong");
      appendInlineMarkdown(doc, strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parent.appendChild(el(doc, "code", "", token.slice(1, -1)));
    }
    lastIndex = tokenRegex.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(line) {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

function renderMarkdown(doc, container, mdText) {
  container.textContent = "";
  const lines = String(mdText || "").replace(/\r\n/g, "\n").split("\n");
  let inCode = false;
  let codeLines = [];
  let inMath = false;
  let mathEndToken = "$$";
  let mathLines = [];
  let listEl = null;
  let listType = null;

  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
      listType = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```") && !inMath) {
      flushList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        container.appendChild(el(doc, "pre", "", codeLines.join("\n")));
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    // Multi-line display math blocks ($$ ... $$ or \[ ... \])
    if (inMath) {
      const endIdx = trimmed.indexOf(mathEndToken);
      if (endIdx !== -1) {
        const before = trimmed.slice(0, endIdx);
        if (before) mathLines.push(before);
        inMath = false;
        container.appendChild(renderMathNode(doc, mathLines.join("\n"), true));
        mathLines = [];
      } else {
        mathLines.push(line);
      }
      continue;
    }

    if (
      (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) ||
      (trimmed.startsWith("\\[") && trimmed.endsWith("\\]") && trimmed.length > 4)
    ) {
      flushList();
      container.appendChild(renderMathNode(doc, trimmed.slice(2, -2), true));
      continue;
    }

    if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      flushList();
      inMath = true;
      mathEndToken = trimmed.startsWith("$$") ? "$$" : "\\]";
      const after = trimmed.slice(2).trim();
      mathLines = after ? [after] : [];
      continue;
    }

    if (!trimmed) {
      flushList();
      continue;
    }

    // Markdown table block
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      flushList();
      const wrap = el(doc, "div", "zas-table-wrap");
      const table = el(doc, "table", "zas-table");
      const thead = el(doc, "thead");
      const hRow = el(doc, "tr");
      splitTableRow(line).forEach((cell) => {
        const th = el(doc, "th");
        appendInlineMarkdown(doc, th, cell);
        hRow.appendChild(th);
      });
      thead.appendChild(hRow);
      table.appendChild(thead);

      const tbody = el(doc, "tbody");
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        const bRow = el(doc, "tr");
        splitTableRow(lines[i]).forEach((cell) => {
          const td = el(doc, "td");
          appendInlineMarkdown(doc, td, cell);
          bRow.appendChild(td);
        });
        tbody.appendChild(bRow);
        i++;
      }
      i--; // compensate outer for-loop increment
      table.appendChild(tbody);
      wrap.appendChild(table);
      container.appendChild(wrap);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushList();
      const bq = el(doc, "blockquote");
      appendInlineMarkdown(doc, bq, quoteMatch[1]);
      container.appendChild(bq);
      continue;
    }
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      flushList();
      const tag = headingMatch[1].length <= 2 ? "h3" : "h4";
      const h = el(doc, tag);
      appendInlineMarkdown(doc, h, headingMatch[2]);
      container.appendChild(h);
      continue;
    }
    const ulMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (ulMatch) {
      if (listType !== "ul") {
        flushList();
        listEl = el(doc, "ul");
        listType = "ul";
      }
      const li = el(doc, "li");
      appendInlineMarkdown(doc, li, ulMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (listType !== "ol") {
        flushList();
        listEl = el(doc, "ol");
        listType = "ol";
      }
      const li = el(doc, "li");
      appendInlineMarkdown(doc, li, olMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    const p = el(doc, "p");
    appendInlineMarkdown(doc, p, line);
    container.appendChild(p);
  }
  if (inCode && codeLines.length) {
    container.appendChild(el(doc, "pre", "", codeLines.join("\n")));
  }
  if (inMath && mathLines.length) {
    container.appendChild(renderMathNode(doc, mathLines.join("\n"), true));
  }
  flushList();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMarkdownToHtml(text, allowLinks = true) {
  const str = String(text || "");
  const pattern = allowLinks
    ? /`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)(?:\\.|[^$\\])+(?<!\s)\$)|\*\*([^*]+)\*\*|\*([^*\n]+)\*/g
    : /`([^`]+)`|(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)(?:\\.|[^$\\])+(?<!\s)\$)|\*\*([^*]+)\*\*|\*([^*\n]+)\*/g;

  let out = "";
  let last = 0;
  let match;
  while ((match = pattern.exec(str)) !== null) {
    if (match.index > last) {
      out += escapeHtml(str.slice(last, match.index));
    }
    if (allowLinks) {
      if (match[1] !== undefined) {
        out += `<code>${escapeHtml(match[1])}</code>`;
      } else if (match[2] !== undefined && match[3] !== undefined) {
        out += `<a href="${escapeHtml(match[3])}">${inlineMarkdownToHtml(match[2], false)}</a>`;
      } else if (match[4] !== undefined) {
        out += escapeHtml(match[4]);
      } else if (match[5] !== undefined) {
        out += `<strong>${inlineMarkdownToHtml(match[5], false)}</strong>`;
      } else if (match[6] !== undefined) {
        out += `<em>${inlineMarkdownToHtml(match[6], false)}</em>`;
      }
    } else {
      if (match[1] !== undefined) {
        out += `<code>${escapeHtml(match[1])}</code>`;
      } else if (match[2] !== undefined) {
        out += escapeHtml(match[2]);
      } else if (match[3] !== undefined) {
        out += `<strong>${inlineMarkdownToHtml(match[3], false)}</strong>`;
      } else if (match[4] !== undefined) {
        out += `<em>${inlineMarkdownToHtml(match[4], false)}</em>`;
      }
    }
    last = pattern.lastIndex;
  }
  if (last < str.length) {
    out += escapeHtml(str.slice(last));
  }
  return out;
}

function markdownToRichNoteHtml(title, mdText) {
  const lines = String(mdText || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes()
  ).padStart(2, "0")}`;

  out.push(`<h2>${escapeHtml(title)}</h2>`);
  out.push(`<p><em>保存时间：${escapeHtml(stamp)}</em></p>`);

  let inCode = false;
  let codeLines = [];
  let inMath = false;
  let mathEndToken = "$$";
  let mathLines = [];
  let listType = null;
  let listItems = [];
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    out.push(`<p>${paraLines.map((l) => inlineMarkdownToHtml(l)).join("<br/>")}</p>`);
    paraLines = [];
  };
  const flushList = () => {
    if (!listType || !listItems.length) return;
    const tag = listType;
    out.push(`<${tag}>${listItems.map((it) => `<li>${inlineMarkdownToHtml(it)}</li>`).join("")}</${tag}>`);
    listType = null;
    listItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    out.push(
      `<blockquote><p>${quoteLines.map((l) => inlineMarkdownToHtml(l)).join("<br/>")}</p></blockquote>`
    );
    quoteLines = [];
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```") && !inMath) {
      flushAll();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    if (inMath) {
      const endIdx = trimmed.indexOf(mathEndToken);
      if (endIdx !== -1) {
        const before = trimmed.slice(0, endIdx);
        if (before) mathLines.push(before);
        inMath = false;
        out.push(`<p>$$${escapeHtml(mathLines.join("\n"))}$$</p>`);
        mathLines = [];
      } else {
        mathLines.push(line);
      }
      continue;
    }

    if (
      (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) ||
      (trimmed.startsWith("\\[") && trimmed.endsWith("\\]") && trimmed.length > 4)
    ) {
      flushAll();
      out.push(`<p>$$${escapeHtml(trimmed.slice(2, -2).trim())}$$</p>`);
      continue;
    }

    if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      flushAll();
      inMath = true;
      mathEndToken = trimmed.startsWith("$$") ? "$$" : "\\]";
      const after = trimmed.slice(2).trim();
      mathLines = after ? [after] : [];
      continue;
    }

    if (!trimmed) {
      flushAll();
      continue;
    }

    if (/^([-*_]){3,}$/.test(trimmed)) {
      flushAll();
      out.push("<hr/>");
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushAll();
      const thStyle =
        'style="border:1px solid #d1d5db;padding:4px 8px;background:#f3f4f6;text-align:left;"';
      const tdStyle = 'style="border:1px solid #d1d5db;padding:4px 8px;vertical-align:top;"';
      const headers = splitTableRow(line)
        .map((c) => `<th ${thStyle}>${inlineMarkdownToHtml(c)}</th>`)
        .join("");
      const bodyRows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = splitTableRow(lines[i])
          .map((c) => `<td ${tdStyle}>${inlineMarkdownToHtml(c)}</td>`)
          .join("");
        bodyRows.push(`<tr>${cells}</tr>`);
        i++;
      }
      i--;
      out.push(
        `<table style="border-collapse:collapse;width:100%;margin:6px 0;"><thead><tr>${headers}</tr></thead><tbody>${bodyRows.join("")}</tbody></table>`
      );
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      flushAll();
      const tag = headingMatch[1].length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${inlineMarkdownToHtml(headingMatch[2])}</${tag}>`);
      continue;
    }

    const ulMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (ulMatch) {
      flushPara();
      if (listType !== "ul") {
        flushList();
        listType = "ul";
      }
      listItems.push(ulMatch[1]);
      continue;
    }

    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      flushPara();
      if (listType !== "ol") {
        flushList();
        listType = "ol";
      }
      listItems.push(olMatch[1]);
      continue;
    }

    flushList();
    paraLines.push(line);
  }

  if (inCode && codeLines.length) {
    out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  if (inMath && mathLines.length) {
    out.push(`<p>$$${escapeHtml(mathLines.join("\n"))}$$</p>`);
  }
  flushAll();
  return out.join("\n");
}

function formatConversationMarkdown(title, messages) {
  const valid = (messages || []).filter((m) => m && (m.role === "user" || m.role === "assistant"));
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes()
  ).padStart(2, "0")}`;
  const lines = [
    `# ${title || "Zotero AI 助读对话记录"}`,
    "",
    `> 导出时间：${stamp} · 共 ${valid.length} 条记录`,
    "",
  ];
  let turn = 0;
  for (const m of valid) {
    if (m.role === "user") {
      turn += 1;
      lines.push(`## 第 ${turn} 轮提问`);
      lines.push("");
      lines.push(String(m.text || "").trim());
      lines.push("");
    } else if (m.role === "assistant") {
      lines.push(`### ${m.metaLabel || "AI 助手"}`);
      lines.push("");
      lines.push(String(m.text || "").trim());
      lines.push("");
      lines.push("---");
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}

function buildSessionSummaryNoteHtml(title, messages) {
  const valid = (messages || []).filter((m) => m && (m.role === "user" || m.role === "assistant"));
  const mdParts = [];
  let turn = 0;
  for (const m of valid) {
    if (m.role === "user") {
      turn += 1;
      mdParts.push(`## 第 ${turn} 轮提问\n\n> ${String(m.text || "").replace(/\n/g, "\n> ")}`);
    } else if (m.role === "assistant") {
      mdParts.push(`### ${m.metaLabel || "AI 助手"}\n\n${String(m.text || "").trim()}\n\n---`);
    }
  }
  return markdownToRichNoteHtml(title || "AI 助读对话汇总笔记", mdParts.join("\n\n"));
}

async function resolveCompareItems(win, fallbackCtx) {
  const collected = [];
  const seen = new Set();

  const addItem = async (it) => {
    if (!it || collected.length >= 6) return;
    const ctx = await resolveItemContext(it, win);
    if (!ctx || !ctx.key || seen.has(ctx.key)) return;
    seen.add(ctx.key);
    collected.push(ctx);
  };

  try {
    const selected =
      win && win.ZoteroPane && typeof win.ZoteroPane.getSelectedItems === "function"
        ? win.ZoteroPane.getSelectedItems()
        : [];
    if (Array.isArray(selected) && selected.length >= 2) {
      for (const it of selected) {
        await addItem(it);
      }
    }
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] resolveCompareItems selected err: ${e}`);
  }

  if (collected.length < 2) {
    try {
      const readers = (Zotero.Reader && Zotero.Reader._readers) || [];
      for (const r of readers) {
        if (!r || r._isTabClosed || !r.itemID) continue;
        const att = await Zotero.Items.getAsync(r.itemID);
        if (att) await addItem(att);
      }
    } catch (e) {
      Zotero.debug(`[ZoteroAgentSidebar] resolveCompareItems readers err: ${e}`);
    }
  }

  if (!collected.length && fallbackCtx && fallbackCtx.key) {
    collected.push(fallbackCtx);
  }
  return collected;
}

async function exportConversationToFile(win, baseTitle, messages) {
  const md = formatConversationMarkdown(baseTitle, messages);
  const safeName =
    String(baseTitle || "zotero-ai-chat")
      .replace(/[\\/:*?"<>|]/g, "_")
      .trim()
      .slice(0, 60) + ".md";

  try {
    const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(
      Components.interfaces.nsIFilePicker
    );
    const parentWin = win || Zotero.getMainWindow();
    fp.init(parentWin, "导出 AI 对话记录为 Markdown", Components.interfaces.nsIFilePicker.modeSave);
    fp.appendFilter("Markdown 文件 (*.md)", "*.md");
    fp.defaultExtension = "md";
    fp.defaultString = safeName;

    const rv = await new Promise((resolve) => fp.open(resolve));
    if (
      rv === Components.interfaces.nsIFilePicker.returnOK ||
      rv === Components.interfaces.nsIFilePicker.returnReplace
    ) {
      const targetPath = fp.file.path;
      if (typeof IOUtils !== "undefined" && typeof IOUtils.writeUTF8 === "function") {
        await IOUtils.writeUTF8(targetPath, md);
      } else if (Zotero.File && typeof Zotero.File.putContentsAsync === "function") {
        await Zotero.File.putContentsAsync(targetPath, md);
      } else {
        throw new Error("No file writer available");
      }
      return { status: "saved", path: targetPath };
    }
    return { status: "cancelled" };
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] exportConversationToFile fallback copy: ${e}`);
    try {
      const clipboard = Components.classes[
        "@mozilla.org/widget/clipboardhelper;1"
      ].getService(Components.interfaces.nsIClipboardHelper);
      clipboard.copyString(md);
      return { status: "copied" };
    } catch (_) {
      return { status: "error", error: String(e) };
    }
  }
}

async function resolveItemContext(item, win) {
  if (!item) {
    return {
      key: "",
      parentItemID: null,
      libraryID: Zotero.Libraries.userLibraryID,
      title: "",
      authors: "",
      year: "",
      pdfPath: "",
      pageIndex: null,
      pageLabel: "",
      pagesCount: null,
    };
  }

  let parentItem = item;
  let attachment = null;

  try {
    if (item.isAttachment()) {
      attachment = item;
      if (item.parentItemID) {
        const p = await Zotero.Items.getAsync(item.parentItemID);
        if (p) parentItem = p;
      }
    } else if (item.isRegularItem()) {
      parentItem = item;
      attachment = await item.getBestAttachment();
      if (!attachment) {
        const attIDs = item.getAttachments();
        for (const id of attIDs) {
          const att = await Zotero.Items.getAsync(id);
          if (att && att.attachmentContentType === "application/pdf") {
            attachment = att;
            break;
          }
        }
      }
    }
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] resolveItemContext attachment err: ${e}`);
  }

  let pdfPath = "";
  try {
    if (attachment && typeof attachment.getFilePathAsync === "function") {
      pdfPath = (await attachment.getFilePathAsync()) || "";
    }
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] getFilePathAsync err: ${e}`);
  }

  let authors = "";
  try {
    if (typeof parentItem.getCreators === "function") {
      authors = parentItem
        .getCreators()
        .slice(0, 6)
        .map((c) => [c.firstName, c.lastName].filter(Boolean).join(" ") || c.name || "")
        .filter(Boolean)
        .join(", ");
    }
  } catch (_) {}

  let title = "";
  let year = "";
  try {
    title = parentItem.getField("title") || parentItem.getDisplayTitle() || "";
    year = parentItem.getField("year") || parentItem.getField("date") || "";
  } catch (_) {
    try {
      title = parentItem.getDisplayTitle ? parentItem.getDisplayTitle() : "";
    } catch (_) {}
  }

  let pageIndex = null;
  let pageLabel = "";
  let pagesCount = null;
  try {
    const tabID = win?.Zotero_Tabs?.selectedID;
    const reader = tabID ? Zotero.Reader.getByTabID(tabID) : null;
    if (reader) {
      const rState = reader._internalReader && reader._internalReader._state;
      const stats = rState
        ? rState.primary
          ? rState.primaryViewStats
          : rState.secondaryViewStats || rState.primaryViewStats
        : null;
      if (stats && typeof stats.pageIndex === "number") {
        pageIndex = stats.pageIndex;
      } else if (reader.state && typeof reader.state.pageIndex === "number") {
        pageIndex = reader.state.pageIndex;
      }
      if (stats) {
        if (stats.pageLabel) pageLabel = String(stats.pageLabel);
        if (typeof stats.pagesCount === "number" && stats.pagesCount > 0) {
          pagesCount = stats.pagesCount;
        }
      }
    }
  } catch (_) {}

  return {
    key: parentItem.key || item.key || "",
    parentItemID: parentItem.isRegularItem() ? parentItem.id : null,
    libraryID: parentItem.libraryID || Zotero.Libraries.userLibraryID,
    title,
    authors,
    year,
    pdfPath,
    pageIndex,
    pageLabel,
    pagesCount,
  };
}

function launchLocalBridgeSilent() {
  if (bridgeStarting) return;
  const { pythonPath, scriptPath } = getConfiguredPaths();
  if (!pythonPath || !scriptPath) {
    return;
  }
  bridgeStarting = true;
  try {
    const exe = Components.classes["@mozilla.org/file/local;1"].createInstance(
      Components.interfaces.nsIFile
    );
    exe.initWithPath(pythonPath);
    if (!exe.exists()) {
      Zotero.debug(`[ZoteroAgentSidebar] python executable not found: ${pythonPath}`);
      bridgeStarting = false;
      return;
    }
    const proc = Components.classes["@mozilla.org/process/util;1"].createInstance(
      Components.interfaces.nsIProcess
    );
    proc.init(exe);
    proc.runwAsync([scriptPath], 1);
    Zotero.debug("[ZoteroAgentSidebar] Auto-started local bridge silently.");
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] launchLocalBridgeSilent error: ${e}`);
  } finally {
    try {
      const mw = Zotero.getMainWindow();
      if (mw && typeof mw.setTimeout === "function") {
        mw.setTimeout(() => {
          bridgeStarting = false;
        }, 5000);
      } else {
        bridgeStarting = false;
      }
    } catch (_) {
      bridgeStarting = false;
    }
  }
}

async function ensureBridgeOnline(win) {
  const baseUrl = getBridgeUrl();
  try {
    const resp = await win.fetch(`${baseUrl}/api/health`);
    if (resp.ok) {
      return await resp.json();
    }
  } catch (_) {}

  launchLocalBridgeSilent();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => win.setTimeout(r, 600));
    try {
      const resp = await win.fetch(`${baseUrl}/api/health`);
      if (resp.ok) {
        return await resp.json();
      }
    } catch (_) {}
  }
  return null;
}

function createPanelController(body) {
  loadUiPrefs();
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  injectStyles(doc, body);

  body.style.width = "100%";
  body.style.maxWidth = "100%";
  body.style.minWidth = "0";
  body.style.overflowX = "hidden";
  body.style.boxSizing = "border-box";
  try {
    const parentSec = body.closest("collapsible-section");
    if (parentSec) {
      parentSec.style.minWidth = "0";
      parentSec.style.maxWidth = "100%";
    }
    if (body.parentElement) {
      body.parentElement.style.minWidth = "0";
      body.parentElement.style.maxWidth = "100%";
    }
  } catch (_) {}
  body.textContent = "";
  const root = el(doc, "div", "zas-root");

  // Row 1: Backend & Model selectors + New Chat
  const row1 = el(doc, "div", "zas-row");
  const backendSel = el(doc, "select", "zas-select");
  [
    ["agy", "反重力 (agy)"],
    ["codex", "Codex"],
    ["ollama", "Ollama 本地"],
  ].forEach(([val, label]) => {
    const opt = el(doc, "option", "", label);
    opt.value = val;
    backendSel.appendChild(opt);
  });
  backendSel.value = uiPrefs.backend;

  const modelSel = el(doc, "select", "zas-select");
  const newChatBtn = el(doc, "button", "zas-btn", "新对话");
  newChatBtn.type = "button";
  const settingsBtn = el(doc, "button", "zas-btn", "⚙️");
  settingsBtn.type = "button";
  settingsBtn.title = "设置：桥接地址、自定义系统提示词、快捷词模板与缓存清理";

  row1.appendChild(backendSel);
  row1.appendChild(modelSel);
  row1.appendChild(newChatBtn);
  row1.appendChild(settingsBtn);
  root.appendChild(row1);

  // Collapsible Settings Drawer
  const settingsPanel = el(doc, "div", "zas-settings-panel");

  const bridgeBlock = el(doc, "div");
  bridgeBlock.appendChild(el(doc, "div", "zas-settings-label", "本地桥接地址 (Bridge URL)"));
  const bridgeRow = el(doc, "div", "zas-row");
  const bridgeUrlInput = el(doc, "input", "zas-input");
  bridgeUrlInput.type = "text";
  bridgeUrlInput.value = getBridgeUrl();
  bridgeUrlInput.style.flex = "1";
  const saveBridgeBtn = el(doc, "button", "zas-btn zas-btn-sm", "保存重连");
  saveBridgeBtn.type = "button";
  bridgeRow.appendChild(bridgeUrlInput);
  bridgeRow.appendChild(saveBridgeBtn);
  bridgeBlock.appendChild(bridgeRow);
  settingsPanel.appendChild(bridgeBlock);

  const sysBlock = el(doc, "div");
  sysBlock.appendChild(el(doc, "div", "zas-settings-label", "自定义系统提示词（每次新对话自动附加）"));
  const sysInput = el(doc, "textarea", "zas-input");
  sysInput.rows = 2;
  sysInput.placeholder = "例如：请重点分析力学边界条件与参数量纲，给出工程应用建议。";
  sysInput.value = uiPrefs.customSystemPrompt || "";
  const sysRow = el(doc, "div", "zas-row");
  sysRow.style.marginTop = "4px";
  const saveSysBtn = el(doc, "button", "zas-btn zas-btn-sm", "保存提示词");
  saveSysBtn.type = "button";
  const sysHint = el(doc, "span", "zas-hint", "");
  sysRow.appendChild(saveSysBtn);
  sysRow.appendChild(sysHint);
  sysBlock.appendChild(sysInput);
  sysBlock.appendChild(sysRow);
  settingsPanel.appendChild(sysBlock);

  const promptBlock = el(doc, "div");
  const promptHead = el(doc, "div", "zas-row");
  promptHead.style.justifyContent = "space-between";
  promptHead.appendChild(el(doc, "div", "zas-settings-label", "自定义快捷提问词"));
  const resetPromptBtn = el(doc, "button", "zas-btn zas-btn-sm", "恢复默认");
  resetPromptBtn.type = "button";
  promptHead.appendChild(resetPromptBtn);
  promptBlock.appendChild(promptHead);
  const promptListEl = el(doc, "div", "zas-prompt-list");
  promptBlock.appendChild(promptListEl);

  const addPromptRow = el(doc, "div", "zas-row");
  addPromptRow.style.marginTop = "4px";
  const newPromptLabel = el(doc, "input", "zas-input");
  newPromptLabel.placeholder = "按钮名 (如: 🔍 找创新点)";
  newPromptLabel.style.flex = "0 0 110px";
  const newPromptText = el(doc, "input", "zas-input");
  newPromptText.placeholder = "快捷提问内容...";
  newPromptText.style.flex = "1";
  const newPromptVisionWrap = el(doc, "label", "zas-hint");
  newPromptVisionWrap.style.display = "inline-flex";
  newPromptVisionWrap.style.alignItems = "center";
  newPromptVisionWrap.style.gap = "2px";
  const newPromptVision = el(doc, "input");
  newPromptVision.type = "checkbox";
  newPromptVisionWrap.appendChild(newPromptVision);
  newPromptVisionWrap.appendChild(doc.createTextNode("看图"));
  const addPromptBtn = el(doc, "button", "zas-btn zas-btn-sm zas-btn-primary", "添加");
  addPromptBtn.type = "button";
  addPromptRow.appendChild(newPromptLabel);
  addPromptRow.appendChild(newPromptText);
  addPromptRow.appendChild(newPromptVisionWrap);
  addPromptRow.appendChild(addPromptBtn);
  promptBlock.appendChild(addPromptRow);
  settingsPanel.appendChild(promptBlock);

  const cacheBlock = el(doc, "div");
  cacheBlock.appendChild(el(doc, "div", "zas-settings-label", "本地缓存管理（不删除聊天历史）"));
  const cacheRow = el(doc, "div", "zas-row");
  cacheRow.style.justifyContent = "space-between";
  const cacheInfoEl = el(doc, "span", "zas-hint", "正在读取缓存占用...");
  const clearCacheBtn = el(doc, "button", "zas-btn zas-btn-sm", "🧹 清理 PDF 与截图缓存");
  clearCacheBtn.type = "button";
  cacheRow.appendChild(cacheInfoEl);
  cacheRow.appendChild(clearCacheBtn);
  cacheBlock.appendChild(cacheRow);
  settingsPanel.appendChild(cacheBlock);

  root.appendChild(settingsPanel);

  // Row 2: Scope switcher + Status badge
  const row2 = el(doc, "div", "zas-row");
  const scopeBar = el(doc, "div", "zas-scope-bar");
  scopeBar.style.flex = "1";
  const btnPaper = el(doc, "button", "zas-scope-btn", "📄 单篇");
  const btnCompare = el(doc, "button", "zas-scope-btn", "⚖️ 对比");
  const btnLib = el(doc, "button", "zas-scope-btn", "📚 全库");
  btnPaper.type = "button";
  btnCompare.type = "button";
  btnLib.type = "button";
  btnPaper.title = "基于当前选中论文提问";
  btnCompare.title = "横向对比多篇已选论文或已打开的 PDF 标签页（2～6 篇）";
  btnLib.title = "通过 Zotero MCP 检索整个文献库";
  scopeBar.appendChild(btnPaper);
  scopeBar.appendChild(btnCompare);
  scopeBar.appendChild(btnLib);

  const statusWrap = el(doc, "span", "zas-status");
  const statusDot = el(doc, "span", "zas-dot");
  const statusText = el(doc, "span", "", "检测中");
  statusWrap.appendChild(statusDot);
  statusWrap.appendChild(statusText);

  row2.appendChild(scopeBar);
  row2.appendChild(statusWrap);
  root.appendChild(row2);

  // Paper metadata banner
  const paperMetaEl = el(doc, "div", "zas-paper-meta", "当前未选中论文");
  root.appendChild(paperMetaEl);

  // Quoted PDF text selection box
  const quoteBox = el(doc, "div", "zas-quote-box");
  const quoteHead = el(doc, "div", "zas-quote-head");
  const quoteTitle = el(doc, "span", "", "📌 已引用 PDF 划词段落");
  const quoteClear = el(doc, "button", "zas-btn", "清除");
  quoteClear.type = "button";
  quoteHead.appendChild(quoteTitle);
  quoteHead.appendChild(quoteClear);
  const quoteTextEl = el(doc, "div", "zas-quote-text", "");
  quoteBox.appendChild(quoteHead);
  quoteBox.appendChild(quoteTextEl);
  root.appendChild(quoteBox);

  // Quick academic prompts (dynamically rendered for paper / compare modes)
  const quickRow = el(doc, "div", "zas-quick-row");
  root.appendChild(quickRow);

  // Conversation export / summary toolbar
  const chatTools = el(doc, "div", "zas-chat-tools");
  const chatToolsLabel = el(doc, "span", "", "💬 对话记录");
  const chatToolsBtns = el(doc, "div", "zas-row");
  const exportMdBtn = el(doc, "button", "zas-btn zas-btn-sm", "📥 导出 MD");
  exportMdBtn.type = "button";
  exportMdBtn.title = "将当前完整对话历史导出为 Markdown 文件";
  const summaryNoteBtn = el(doc, "button", "zas-btn zas-btn-sm", "🗒️ 汇总存笔记");
  summaryNoteBtn.type = "button";
  summaryNoteBtn.title = "将当前完整多轮对话汇总保存为一条富文本 Zotero 笔记";
  chatToolsBtns.appendChild(exportMdBtn);
  chatToolsBtns.appendChild(summaryNoteBtn);
  chatTools.appendChild(chatToolsLabel);
  chatTools.appendChild(chatToolsBtns);
  root.appendChild(chatTools);

  // Messages list
  const messagesEl = el(doc, "div", "zas-messages");
  root.appendChild(messagesEl);

  // Input box & footer
  const inputWrap = el(doc, "div", "zas-input-wrap");
  const textarea = el(doc, "textarea", "zas-textarea");
  textarea.placeholder = "向反重力 / Codex 提问（Enter 发送，Shift+Enter 换行）...";
  const footer = el(doc, "div", "zas-footer");
  const hintEl = el(doc, "span", "zas-hint", "自动保存历史 · 支持划词、看图与多篇对比");
  const actionBtns = el(doc, "div", "zas-row");
  const visionBtn = el(doc, "button", "zas-btn zas-btn-vision", "🖼️ 附当前页图");
  visionBtn.type = "button";
  visionBtn.title = "点击开启后，本次提问将自动截取当前 PDF 页面高清图发给模型（看图/公式/曲线）";
  const sendBtn = el(doc, "button", "zas-btn zas-btn-primary", "发送");
  sendBtn.type = "button";
  actionBtns.appendChild(visionBtn);
  actionBtns.appendChild(sendBtn);
  footer.appendChild(hintEl);
  footer.appendChild(actionBtns);
  inputWrap.appendChild(textarea);
  inputWrap.appendChild(footer);
  root.appendChild(inputWrap);

  body.appendChild(root);

  const state = {
    item: null,
    ctx: null,
    compareItems: [],
    selectedText: "",
    selectedPageIndex: null,
    includePageImage: false,
    streaming: false,
    activeRequestId: null,
    abortController: null,
  };

  function syncVisionBtnUI() {
    visionBtn.classList.toggle("active", !!state.includePageImage);
    visionBtn.textContent = state.includePageImage ? "🖼️ 已附本页图 ✓" : "🖼️ 附当前页图";
    visionBtn.style.display = uiPrefs.scope === "paper" ? "" : "none";
  }

  function renderQuickPrompts() {
    quickRow.textContent = "";
    const activeList =
      uiPrefs.scope === "compare" ? COMPARE_QUICK_PROMPTS : uiPrefs.quickPrompts;
    activeList.forEach((item) => {
      const chip = el(doc, "button", "zas-chip", item.label);
      chip.type = "button";
      chip.addEventListener("click", () => {
        if (state.streaming) return;
        if (item.useVision && uiPrefs.scope !== "paper") {
          uiPrefs.scope = "paper";
          writeStringPref("scope", "paper");
          syncScopeUI();
        }
        textarea.value = item.prompt;
        sendMessage({ forcePageImage: !!item.useVision });
      });
      quickRow.appendChild(chip);
    });
  }

  function renderPromptEditor() {
    promptListEl.textContent = "";
    uiPrefs.quickPrompts.forEach((item, idx) => {
      const row = el(doc, "div", "zas-prompt-item");
      const titleSpan = el(
        doc,
        "span",
        "zas-prompt-item-name",
        `${item.label}${item.useVision ? " [看图]" : ""}`
      );
      titleSpan.title = item.prompt;
      const delBtn = el(doc, "button", "zas-btn zas-btn-sm", "✕");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => {
        const next = uiPrefs.quickPrompts.filter((_, i) => i !== idx);
        saveQuickPrompts(next.length ? next : DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p })));
        renderPromptEditor();
        renderQuickPrompts();
      });
      row.appendChild(titleSpan);
      row.appendChild(delBtn);
      promptListEl.appendChild(row);
    });
  }

  async function refreshStorageInfo() {
    try {
      const resp = await win.fetch(`${getBridgeUrl()}/api/storage`);
      if (resp.ok) {
        const s = await resp.json();
        cacheInfoEl.textContent = `PDF 缓存 ${s.pdf_cache_count} 份 · 截图 ${s.page_image_count} 张 · 历史 ${s.history_count} 份（共 ${formatBytes(s.total_bytes)}）`;
        return;
      }
    } catch (_) {}
    cacheInfoEl.textContent = "桥接离线，暂无法读取缓存状态";
  }

  async function refreshCompareItems() {
    state.compareItems = await resolveCompareItems(win, state.ctx);
    updateMetaBanner();
  }

  function populateModels() {
    const b = backendSel.value;
    const list = cachedModels[b] || [];
    modelSel.textContent = "";
    list.forEach((m) => {
      const opt = el(doc, "option", "", m.label);
      opt.value = m.id;
      modelSel.appendChild(opt);
    });
    const wanted = uiPrefs.modelByBackend[b];
    if (wanted && list.some((m) => m.id === wanted)) {
      modelSel.value = wanted;
    } else if (list.length) {
      modelSel.value = list[0].id;
      uiPrefs.modelByBackend[b] = list[0].id;
    }
  }

  function syncScopeUI() {
    btnPaper.classList.toggle("active", uiPrefs.scope === "paper");
    btnCompare.classList.toggle("active", uiPrefs.scope === "compare");
    btnLib.classList.toggle("active", uiPrefs.scope === "library");
    syncVisionBtnUI();
    renderQuickPrompts();
    updateMetaBanner();
  }

  function updateMetaBanner() {
    paperMetaEl.textContent = "";
    if (uiPrefs.scope === "library") {
      paperMetaEl.textContent = "📚 全库模式：自动通过 Zotero MCP 检索你的整个文献库";
      return;
    }
    if (uiPrefs.scope === "compare") {
      const wrap = el(doc, "div", "zas-compare-banner");
      const info = el(doc, "span");
      if (state.compareItems.length >= 2) {
        const titles = state.compareItems
          .map((c, idx) => `[${idx + 1}] ${(c.title || "未命名").slice(0, 18)}`)
          .join("；");
        info.textContent = `⚖️ 已匹配 ${state.compareItems.length} 篇论文：${titles}`;
      } else {
        info.textContent =
          "⚖️ 请在文库按 Ctrl/Shift 多选 2～6 篇论文，或同时打开多篇 PDF 标签页后点击刷新";
      }
      const refreshBtn = el(doc, "button", "zas-btn zas-btn-sm", "🔄 刷新");
      refreshBtn.type = "button";
      refreshBtn.addEventListener("click", async () => {
        await refreshCompareItems();
        renderMessages();
        ensureHistoryLoaded(getActiveSessionKey());
      });
      wrap.appendChild(info);
      wrap.appendChild(refreshBtn);
      paperMetaEl.appendChild(wrap);
      return;
    }
    if (state.ctx && state.ctx.title) {
      const hasPdf = state.ctx.pdfPath ? "PDF 已就绪" : "无本地 PDF（仅元数据）";
      const pageTag =
        typeof state.ctx.pageIndex === "number"
          ? `第 ${state.ctx.pageIndex + 1}${state.ctx.pagesCount ? `/${state.ctx.pagesCount}` : ""} 页 · `
          : "";
      paperMetaEl.textContent = `📄 ${state.ctx.title}（${pageTag}${hasPdf}）`;
    } else {
      paperMetaEl.textContent = "当前未选中具体论文（可切换「对比」或「全库」模式提问）";
    }
  }

  function getActiveSessionKey() {
    if (uiPrefs.scope === "library") return "__library__";
    if (uiPrefs.scope === "compare") {
      const keys = state.compareItems
        .map((c) => c.key)
        .filter(Boolean)
        .sort();
      return keys.length >= 2 ? `__compare__${keys.join("_").slice(0, 36)}` : "__compare__";
    }
    return (state.ctx && state.ctx.key) || "__default__";
  }

  function getActiveSessionTitle() {
    if (uiPrefs.scope === "library") return "Zotero 全库检索对话";
    if (uiPrefs.scope === "compare") {
      return `多篇论文对比 (${state.compareItems.length} 篇)`;
    }
    return (state.ctx && state.ctx.title) || "Zotero 论文助读对话";
  }

  async function ensureHistoryLoaded(sessionKey) {
    const session = getSession(sessionKey);
    if (session.loaded) return;
    if (session.loadPromise) {
      await session.loadPromise;
      return;
    }
    session.loading = true;
    session.loadPromise = (async () => {
      try {
        const resp = await win.fetch(
          `${getBridgeUrl()}/api/history?key=${encodeURIComponent(sessionKey)}`
        );
        if (resp.ok) {
          const data = await resp.json();
          if (Array.isArray(data.messages) && data.messages.length) {
            if (!session.messages.length) {
              session.messages = data.messages;
            } else {
              session.messages = [...data.messages, ...session.messages];
            }
          }
          if (data.conversationIds && typeof data.conversationIds === "object") {
            for (const k of ["agy", "codex", "ollama"]) {
              if (!session.conversationIds[k] && data.conversationIds[k]) {
                session.conversationIds[k] = data.conversationIds[k];
              }
            }
          }
          session.loaded = true;
          if (getActiveSessionKey() === sessionKey && !state.streaming) {
            renderMessages();
          }
        }
      } catch (_) {
        // Bridge might still be starting up; retry on next render/refresh
      } finally {
        session.loading = false;
        session.loadPromise = null;
      }
    })();
    await session.loadPromise;
  }

  function persistSession(sessionKey) {
    const session = getSession(sessionKey);
    const cleanMessages = session.messages.filter((m) => m.role === "user" || m.role === "assistant");
    win
      .fetch(`${getBridgeUrl()}/api/history`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: sessionKey,
          conversationIds: session.conversationIds,
          messages: cleanMessages,
        }),
      })
      .catch(() => {});
  }

  function renderMessages() {
    const session = getSession(getActiveSessionKey());
    messagesEl.textContent = "";
    if (!session.messages.length) {
      messagesEl.appendChild(
        el(
          doc,
          "div",
          "zas-empty",
          "直接点击上方快捷按钮，或在下方输入问题开始对话。\n在 PDF 中划词后点击「✨ 问反重力/Codex」可直接引用段落提问。"
        )
      );
      return;
    }
    session.messages.forEach((m) => {
      const bubble = el(doc, "div", `zas-msg ${m.role}`);
      const roleLabel =
        m.role === "user"
          ? "你"
          : m.role === "error"
          ? "错误提示"
          : m.metaLabel || "AI 助手";
      bubble.appendChild(el(doc, "div", "zas-msg-role", roleLabel));
      const bodyEl = el(doc, "div", "zas-msg-body");
      if (m.role === "assistant") {
        renderMarkdown(doc, bodyEl, m.text);
      } else {
        bodyEl.textContent = m.text;
      }
      bubble.appendChild(bodyEl);

      if (m.role === "assistant" && m.text) {
        const actions = el(doc, "div", "zas-msg-actions");
        const copyBtn = el(doc, "button", "zas-btn", "📋 复制");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", () => {
          try {
            const clipboard = Components.classes[
              "@mozilla.org/widget/clipboardhelper;1"
            ].getService(Components.interfaces.nsIClipboardHelper);
            clipboard.copyString(m.text);
            copyBtn.textContent = "✅ 已复制";
            win.setTimeout(() => (copyBtn.textContent = "📋 复制"), 1500);
          } catch (_) {}
        });

        const noteBtn = el(doc, "button", "zas-btn", "💾 存为 Zotero 笔记");
        noteBtn.type = "button";
        noteBtn.addEventListener("click", async () => {
          try {
            const note = new Zotero.Item("note");
            note.libraryID = (state.ctx && state.ctx.libraryID) || Zotero.Libraries.userLibraryID;
            if (state.ctx && state.ctx.parentItemID) {
              note.parentID = state.ctx.parentItemID;
            }
            const noteTitle = `AI 助读笔记 (${m.metaLabel || "Antigravity/Codex"})`;
            note.setNote(markdownToRichNoteHtml(noteTitle, m.text));
            await note.saveTx();
            noteBtn.textContent = "✅ 已存笔记";
            win.setTimeout(() => (noteBtn.textContent = "💾 存为 Zotero 笔记"), 2000);
          } catch (e) {
            noteBtn.textContent = "保存失败";
            Zotero.debug(`[ZoteroAgentSidebar] save note error: ${e}`);
          }
        });

        actions.appendChild(copyBtn);
        actions.appendChild(noteBtn);
        bubble.appendChild(actions);
      }
      messagesEl.appendChild(bubble);
    });
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function setStreaming(flag) {
    state.streaming = flag;
    if (flag) {
      sendBtn.textContent = "停止";
      sendBtn.className = "zas-btn zas-btn-danger";
    } else {
      sendBtn.textContent = "发送";
      sendBtn.className = "zas-btn zas-btn-primary";
    }
  }

  async function refreshBridgeStatus() {
    const info = await ensureBridgeOnline(win);
    if (info && info.status === "ok") {
      statusDot.className = "zas-dot online";
      statusText.textContent = "在线";
      try {
        const mResp = await win.fetch(`${getBridgeUrl()}/api/models`);
        if (mResp.ok) {
          const data = await mResp.json();
          cachedModels = {
            agy: data.agy || cachedModels.agy,
            codex: data.codex || cachedModels.codex,
            ollama: data.ollama || cachedModels.ollama,
          };
          if (!readStringPref("model.agy") && data.preferred_agy_model) {
            uiPrefs.modelByBackend.agy = data.preferred_agy_model;
          }
          populateModels();
          // Ensure bridge prewarms the user's preferred agy model
          const prefAgy = uiPrefs.modelByBackend.agy;
          if (prefAgy && info.warm_agy_model && info.warm_agy_model !== prefAgy) {
            triggerPrewarm(win, prefAgy);
          }
        }
      } catch (_) {}
      ensureHistoryLoaded(getActiveSessionKey());
      return true;
    } else {
      statusDot.className = "zas-dot offline";
      statusText.textContent = "未启动";
      return false;
    }
  }

  async function stopGeneration() {
    if (state.abortController) {
      try {
        state.abortController.abort();
      } catch (_) {}
    }
    if (state.activeRequestId) {
      try {
        await win.fetch(`${getBridgeUrl()}/api/abort`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ request_id: state.activeRequestId }),
        });
      } catch (_) {}
    }
    state.activeRequestId = null;
    state.abortController = null;
    setStreaming(false);
  }

  async function sendMessage(options) {
    const opts = options || {};
    if (state.streaming) {
      await stopGeneration();
      return;
    }
    const promptText = textarea.value.trim();
    if (!promptText) return;

    const online = await refreshBridgeStatus();
    if (!online) {
      const session = getSession(getActiveSessionKey());
      session.messages.push({
        role: "error",
        text: "本地桥接服务 (127.0.0.1:23120) 未运行。请双击桌面或项目目录中的 start_bridge.vbs 启动后再试。",
      });
      renderMessages();
      return;
    }

    // Refresh current item context (including live PDF pageIndex or compare list)
    if (state.item) {
      state.ctx = await resolveItemContext(state.item, win);
    }
    if (uiPrefs.scope === "compare") {
      await refreshCompareItems();
    } else {
      updateMetaBanner();
    }

    const backend = backendSel.value;
    const model = modelSel.value;
    const scope = uiPrefs.scope;
    const sessionKey = getActiveSessionKey();
    const session = getSession(sessionKey);

    // Ensure saved history finishes loading before appending so we never overwrite prior chats
    await ensureHistoryLoaded(sessionKey);

    if (scope === "compare" && state.compareItems.length < 2) {
      session.messages.push({
        role: "error",
        text: "多篇对比模式至少需要 2 篇论文：请在 Zotero 文库按住 Ctrl/Shift 多选 2～6 篇文献，或同时打开多篇 PDF 标签页后重试。",
      });
      renderMessages();
      return;
    }

    const wantPageImage = Boolean(opts.forcePageImage || state.includePageImage);
    if (wantPageImage && scope === "paper" && !(state.ctx && state.ctx.pdfPath)) {
      session.messages.push({
        role: "error",
        text: "当前选中条目没有本地 PDF 文件，无法截取当前页图像。",
      });
      state.includePageImage = false;
      syncVisionBtnUI();
      renderMessages();
      return;
    }

    const effectivePageIndex =
      state.selectedPageIndex !== null
        ? state.selectedPageIndex
        : state.ctx
        ? state.ctx.pageIndex
        : null;
    const usePageImage = Boolean(wantPageImage && scope === "paper" && state.ctx && state.ctx.pdfPath);
    const pageTagText = usePageImage
      ? `[🖼️ 附第 ${typeof effectivePageIndex === "number" ? effectivePageIndex + 1 : 1} 页截图]\n`
      : "";

    const displayPrompt = state.selectedText
      ? `${pageTagText}【引用段落】${state.selectedText.slice(0, 120)}${state.selectedText.length > 120 ? "..." : ""}\n${promptText}`
      : `${pageTagText}${promptText}`;

    session.loaded = true;
    session.messages.push({ role: "user", text: displayPrompt });
    textarea.value = "";
    renderMessages();
    persistSession(sessionKey);

    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    state.activeRequestId = requestId;
    state.abortController = new win.AbortController();
    setStreaming(true);

    // Live streaming bubble
    const liveBubble = el(doc, "div", "zas-msg assistant");
    const backendTitle =
      backend === "agy"
        ? `反重力 · ${model}`
        : backend === "codex"
        ? "Codex"
        : `Ollama · ${model}`;
    liveBubble.appendChild(el(doc, "div", "zas-msg-role", backendTitle));
    const liveStatus = el(
      doc,
      "div",
      "zas-thinking",
      usePageImage ? "正在截取当前页图像并分析..." : "正在思考..."
    );
    const liveBody = el(doc, "div", "zas-msg-body");
    liveBubble.appendChild(liveStatus);
    liveBubble.appendChild(liveBody);
    messagesEl.appendChild(liveBubble);
    messagesEl.scrollTop = messagesEl.scrollHeight;

    const payload = {
      backend,
      model,
      prompt: promptText,
      scope,
      include_page_image: usePageImage,
      custom_system_prompt: uiPrefs.customSystemPrompt || "",
      conversation_id: session.conversationIds[backend] || null,
      request_id: requestId,
      item: {
        key: (state.ctx && state.ctx.key) || "",
        title: (state.ctx && state.ctx.title) || "",
        authors: (state.ctx && state.ctx.authors) || "",
        year: (state.ctx && state.ctx.year) || "",
        pdf_path: (state.ctx && state.ctx.pdfPath) || "",
        selected_text: state.selectedText || "",
        page_index: effectivePageIndex,
      },
      items:
        scope === "compare"
          ? state.compareItems.map((c) => ({
              key: c.key || "",
              title: c.title || "",
              authors: c.authors || "",
              year: c.year || "",
              pdf_path: c.pdfPath || "",
            }))
          : [],
    };

    // Clear one-shot attachments once submitted
    state.selectedText = "";
    state.selectedPageIndex = null;
    state.includePageImage = false;
    syncVisionBtnUI();
    quoteBox.classList.remove("visible");

    let accumulated = "";
    let errorMsg = "";

    try {
      const resp = await win.fetch(`${getBridgeUrl()}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: state.abortController.signal,
      });

      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new win.TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sepIndex;
        while ((sepIndex = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, sepIndex).trim();
          buffer = buffer.slice(sepIndex + 2);
          if (!rawEvent.startsWith("data:")) continue;
          const jsonStr = rawEvent.slice(5).trim();
          if (!jsonStr) continue;
          let evt;
          try {
            evt = JSON.parse(jsonStr);
          } catch (_) {
            continue;
          }

          if (evt.type === "init" && evt.conversation_id) {
            session.conversationIds[backend] = evt.conversation_id;
          } else if (evt.type === "status") {
            liveStatus.textContent = evt.text || "处理中...";
          } else if (evt.type === "delta" && evt.text) {
            liveStatus.style.display = "none";
            accumulated += evt.text;
            renderMarkdown(doc, liveBody, accumulated);
            messagesEl.scrollTop = messagesEl.scrollHeight;
          } else if (evt.type === "done") {
            if (evt.conversation_id) {
              session.conversationIds[backend] = evt.conversation_id;
            }
            if (!accumulated && evt.full_text) {
              accumulated = evt.full_text;
            }
          } else if (evt.type === "error") {
            errorMsg = evt.message || "请求失败";
          }
        }
      }
    } catch (e) {
      if (e && e.name === "AbortError") {
        if (!accumulated) errorMsg = "已停止生成。";
      } else {
        errorMsg = `连接桥接服务失败：${e}`;
      }
    } finally {
      state.activeRequestId = null;
      state.abortController = null;
      setStreaming(false);
    }

    if (errorMsg && !accumulated) {
      session.messages.push({ role: "error", text: errorMsg });
    } else if (accumulated) {
      session.messages.push({
        role: "assistant",
        text: accumulated,
        metaLabel: backendTitle,
      });
      persistSession(sessionKey);
    }
    renderMessages();
  }

  backendSel.addEventListener("change", () => {
    uiPrefs.backend = backendSel.value;
    writeStringPref("backend", uiPrefs.backend);
    populateModels();
    writeStringPref(`model.${uiPrefs.backend}`, modelSel.value);
    if (uiPrefs.backend === "agy" && modelSel.value) {
      triggerPrewarm(win, modelSel.value);
    }
  });

  modelSel.addEventListener("change", () => {
    uiPrefs.modelByBackend[backendSel.value] = modelSel.value;
    writeStringPref(`model.${backendSel.value}`, modelSel.value);
    if (backendSel.value === "agy" && modelSel.value) {
      triggerPrewarm(win, modelSel.value);
    }
  });

  btnPaper.addEventListener("click", () => {
    uiPrefs.scope = "paper";
    writeStringPref("scope", "paper");
    syncScopeUI();
    renderMessages();
    ensureHistoryLoaded(getActiveSessionKey());
  });

  btnCompare.addEventListener("click", async () => {
    uiPrefs.scope = "compare";
    writeStringPref("scope", "compare");
    await refreshCompareItems();
    syncScopeUI();
    renderMessages();
    ensureHistoryLoaded(getActiveSessionKey());
  });

  btnLib.addEventListener("click", () => {
    uiPrefs.scope = "library";
    writeStringPref("scope", "library");
    syncScopeUI();
    renderMessages();
    ensureHistoryLoaded(getActiveSessionKey());
  });

  settingsBtn.addEventListener("click", () => {
    const opening = !settingsPanel.classList.contains("visible");
    settingsPanel.classList.toggle("visible", opening);
    if (opening) {
      bridgeUrlInput.value = getBridgeUrl();
      sysInput.value = uiPrefs.customSystemPrompt || "";
      renderPromptEditor();
      refreshStorageInfo();
    }
  });

  saveBridgeBtn.addEventListener("click", async () => {
    const raw = bridgeUrlInput.value.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(raw)) {
      saveBridgeBtn.textContent = "仅限本地地址";
      win.setTimeout(() => (saveBridgeBtn.textContent = "保存重连"), 1800);
      return;
    }
    writeStringPref("bridgeUrl", raw);
    saveBridgeBtn.textContent = "重连中...";
    const ok = await refreshBridgeStatus();
    saveBridgeBtn.textContent = ok ? "✅ 已连接" : "未连上";
    refreshStorageInfo();
    win.setTimeout(() => (saveBridgeBtn.textContent = "保存重连"), 1800);
  });

  saveSysBtn.addEventListener("click", () => {
    uiPrefs.customSystemPrompt = sysInput.value.trim();
    writeStringPref("customSystemPrompt", uiPrefs.customSystemPrompt);
    sysHint.textContent = "✅ 已保存（下次新对话生效）";
    win.setTimeout(() => (sysHint.textContent = ""), 2200);
  });

  addPromptBtn.addEventListener("click", () => {
    const label = newPromptLabel.value.trim().slice(0, 32);
    const prompt = newPromptText.value.trim().slice(0, 1500);
    if (!label || !prompt) return;
    const next = [
      ...uiPrefs.quickPrompts,
      { label, prompt, useVision: !!newPromptVision.checked },
    ];
    saveQuickPrompts(next);
    newPromptLabel.value = "";
    newPromptText.value = "";
    newPromptVision.checked = false;
    renderPromptEditor();
    renderQuickPrompts();
  });

  resetPromptBtn.addEventListener("click", () => {
    saveQuickPrompts(DEFAULT_QUICK_PROMPTS.map((p) => ({ ...p })));
    renderPromptEditor();
    renderQuickPrompts();
  });

  clearCacheBtn.addEventListener("click", async () => {
    try {
      const resp = await win.fetch(`${getBridgeUrl()}/api/cache/clear`, {
        method: "POST",
      });
      if (resp.ok) {
        const res = await resp.json();
        clearCacheBtn.textContent = `✅ 已清 ${formatBytes(res.freed_bytes)}`;
        refreshStorageInfo();
        win.setTimeout(() => (clearCacheBtn.textContent = "🧹 清理 PDF 与截图缓存"), 2200);
        return;
      }
    } catch (_) {}
    clearCacheBtn.textContent = "清理失败";
    win.setTimeout(() => (clearCacheBtn.textContent = "🧹 清理 PDF 与截图缓存"), 1800);
  });

  exportMdBtn.addEventListener("click", async () => {
    const session = getSession(getActiveSessionKey());
    const valid = session.messages.filter((m) => m.role === "user" || m.role === "assistant");
    if (!valid.length) {
      exportMdBtn.textContent = "暂无记录";
      win.setTimeout(() => (exportMdBtn.textContent = "📥 导出 MD"), 1500);
      return;
    }
    const res = await exportConversationToFile(win, getActiveSessionTitle(), valid);
    if (res.status === "saved") {
      exportMdBtn.textContent = "✅ 已导出";
    } else if (res.status === "copied") {
      exportMdBtn.textContent = "✅ 已复制 MD";
    } else if (res.status === "error") {
      exportMdBtn.textContent = "导出失败";
    }
    win.setTimeout(() => (exportMdBtn.textContent = "📥 导出 MD"), 1800);
  });

  summaryNoteBtn.addEventListener("click", async () => {
    const session = getSession(getActiveSessionKey());
    const valid = session.messages.filter((m) => m.role === "user" || m.role === "assistant");
    if (!valid.length) {
      summaryNoteBtn.textContent = "暂无记录";
      win.setTimeout(() => (summaryNoteBtn.textContent = "🗒️ 汇总存笔记"), 1500);
      return;
    }
    try {
      const note = new Zotero.Item("note");
      note.libraryID = (state.ctx && state.ctx.libraryID) || Zotero.Libraries.userLibraryID;
      if (uiPrefs.scope === "paper" && state.ctx && state.ctx.parentItemID) {
        note.parentID = state.ctx.parentItemID;
      }
      const noteTitle = `AI 助读对话汇总 - ${getActiveSessionTitle()}`;
      note.setNote(buildSessionSummaryNoteHtml(noteTitle, valid));
      await note.saveTx();
      summaryNoteBtn.textContent = "✅ 已汇总存笔记";
    } catch (e) {
      summaryNoteBtn.textContent = "保存失败";
      Zotero.debug(`[ZoteroAgentSidebar] summary note error: ${e}`);
    }
    win.setTimeout(() => (summaryNoteBtn.textContent = "🗒️ 汇总存笔记"), 2000);
  });

  visionBtn.addEventListener("click", () => {
    state.includePageImage = !state.includePageImage;
    syncVisionBtnUI();
  });

  newChatBtn.addEventListener("click", () => {
    const key = getActiveSessionKey();
    const prev = sessionStore.get(key);
    if (prev && prev.conversationIds) {
      Object.values(prev.conversationIds).forEach((cid) => {
        if (!cid) return;
        win
          .fetch(`${getBridgeUrl()}/api/reset`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conversation_id: cid }),
          })
          .catch(() => {});
      });
    }
    win
      .fetch(`${getBridgeUrl()}/api/history?key=${encodeURIComponent(key)}`, {
        method: "DELETE",
      })
      .catch(() => {});
    sessionStore.delete(key);
    const fresh = getSession(key);
    fresh.loaded = true;
    renderMessages();
  });

  quoteClear.addEventListener("click", () => {
    state.selectedText = "";
    state.selectedPageIndex = null;
    quoteBox.classList.remove("visible");
  });

  sendBtn.addEventListener("click", () => {
    sendMessage();
  });

  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  populateModels();
  syncScopeUI();
  refreshBridgeStatus();

  const controller = {
    body,
    win,
    matchesReader(reader) {
      if (!reader) return false;
      const readerWin = reader._window || null;
      if (readerWin && win && readerWin !== win) return false;
      if (reader.itemID && state.item) {
        if (state.item.id === reader.itemID) return true;
        if (
          typeof state.item.getAttachments === "function" &&
          state.item.getAttachments().includes(reader.itemID)
        ) {
          return true;
        }
      }
      return false;
    },
    async bindItem(item) {
      state.item = item;
      state.ctx = await resolveItemContext(item, win);
      if (uiPrefs.scope === "compare") {
        await refreshCompareItems();
      } else {
        updateMetaBanner();
      }
      if (!state.streaming) {
        renderMessages();
        await ensureHistoryLoaded(getActiveSessionKey());
      }
    },
    applySelection(text, pageIndex, autoAsk, customPrompt) {
      try {
        const sec = body.closest("collapsible-section");
        if (sec && "open" in sec && !sec.open) {
          sec.open = true;
        }
        body.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (_) {}
      state.selectedText = text || "";
      state.selectedPageIndex = typeof pageIndex === "number" ? pageIndex : null;
      if (state.selectedText) {
        quoteTextEl.textContent = state.selectedText;
        quoteBox.classList.add("visible");
      }
      if (autoAsk && !state.streaming) {
        textarea.value =
          customPrompt ||
          "请结合这篇论文上下文，用通俗准确的中文解释我选中的这段内容（如有公式请说明含义）。";
        sendMessage();
      } else {
        textarea.focus();
      }
    },
  };

  root._zasController = controller;
  mountedPanels.add(controller);
  return controller;
}

function handleTextSelectionPopup(event) {
  try {
    const { reader, doc, params, append } = event || {};
    if (!doc || typeof append !== "function") return;
    const text =
      (params && params.annotation && params.annotation.text) ||
      (params && params.text) ||
      "";
    if (!text || !text.trim()) return;

    const wrap = doc.createElement("div");
    wrap.className = "zas-popup-bar";
    wrap.style.cssText =
      "display:flex;gap:6px;align-items:center;padding:6px 4px 2px 4px;border-top:1px solid rgba(128,128,128,0.2);margin-top:4px;";

    const dispatchAsk = (customPrompt) => {
      const pageIndex =
        params &&
        params.annotation &&
        params.annotation.position &&
        typeof params.annotation.position.pageIndex === "number"
          ? params.annotation.position.pageIndex
          : null;

      // Try to make sure our sidebar pane is active/visible in the main window
      try {
        const win = Zotero.getMainWindow();
        if (win && win.ZoteroContextPane && win.ZoteroContextPane.itemPane) {
          const pane = win.ZoteroContextPane.itemPane;
          if (registeredSectionID && typeof pane.scrollToPane === "function") {
            pane.scrollToPane(registeredSectionID, "instant");
          }
        }
      } catch (_) {}

      const connected = [];
      for (const panel of Array.from(mountedPanels)) {
        if (!panel.body || !panel.body.isConnected) {
          mountedPanels.delete(panel);
          continue;
        }
        connected.push(panel);
      }

      const readerWin = (reader && reader._window) || Zotero.getMainWindow();
      const targetPanel =
        connected.find((p) => typeof p.matchesReader === "function" && p.matchesReader(reader)) ||
        connected.find((p) => p.win === readerWin && p.body.offsetParent !== null) ||
        connected.find((p) => p.win === readerWin) ||
        connected[0] ||
        null;

      let delivered = false;
      if (targetPanel) {
        targetPanel.applySelection(text.trim(), pageIndex, true, customPrompt);
        delivered = true;
      }

      if (!delivered) {
        const win = Zotero.getMainWindow();
        if (win) {
          win.alert("请先点开最右侧栏的蓝色星芒图标「反重力 / Codex AI」，再点击划词提问。");
        }
      }
    };

    const btnExplain = doc.createElement("button");
    btnExplain.type = "button";
    btnExplain.textContent = "✨ 问反重力/Codex";
    btnExplain.style.cssText =
      "padding:3px 8px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;font-size:12px;cursor:pointer;line-height:1.4;";
    btnExplain.addEventListener("click", () => {
      dispatchAsk("请结合这篇论文上下文，用通俗准确的中文解释我选中的这段内容（如有公式或专业术语请说明含义）。");
    });

    const btnTranslate = doc.createElement("button");
    btnTranslate.type = "button";
    btnTranslate.textContent = "📖 精译并总结";
    btnTranslate.style.cssText =
      "padding:3px 8px;border-radius:6px;border:1px solid rgba(37,99,235,0.45);background:rgba(37,99,235,0.08);color:#1d4ed8;font-size:12px;cursor:pointer;line-height:1.4;";
    btnTranslate.addEventListener("click", () => {
      dispatchAsk("请将我选中的这段内容精准翻译为流畅的中文，并提炼 2-3 条核心要点。");
    });

    wrap.appendChild(btnExplain);
    wrap.appendChild(btnTranslate);
    append(wrap);
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] renderTextSelectionPopup error: ${e}`);
  }
}

function install({ id, version, resourceURI, rootURI }, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  pluginRootURI = rootURI;
  Zotero.debug(`[ZoteroAgentSidebar] startup v${version}`);
  loadUiPrefs();
  loadKatex(rootURI);

  // Inject Fluent localization into already open windows
  for (const win of Zotero.getMainWindows()) {
    try {
      win.MozXULElement.insertFTLIfNeeded("zotero-agent-sidebar.ftl");
    } catch (_) {}
  }

  // Auto-start local bridge silently if needed
  launchLocalBridgeSilent();

  registeredSectionID = Zotero.ItemPaneManager.registerSection({
    paneID: PANE_ID,
    pluginID: PLUGIN_ID,
    header: {
      l10nID: "zotero-agent-sidebar-header",
      icon: `${rootURI}icons/icon-16.svg`,
    },
    sidenav: {
      l10nID: "zotero-agent-sidebar-sidenav",
      icon: `${rootURI}icons/icon-20.svg`,
    },
    onItemChange: ({ setEnabled }) => {
      if (typeof setEnabled === "function") {
        setEnabled(true);
      }
      return true;
    },
    onRender: ({ body, item }) => {
      try {
        const existing = body.querySelector(".zas-root");
        const controller =
          existing && existing._zasController
            ? existing._zasController
            : createPanelController(body);
        controller.bindItem(item);
      } catch (err) {
        Zotero.debug(`[ZoteroAgentSidebar] onRender error: ${err}`);
        body.textContent = `Zotero Agent Sidebar 渲染错误：${err}`;
      }
    },
  });

  if (Zotero.Reader && typeof Zotero.Reader.registerEventListener === "function") {
    Zotero.Reader.registerEventListener(
      "renderTextSelectionPopup",
      handleTextSelectionPopup,
      PLUGIN_ID
    );
  }
}

function onMainWindowLoad({ window }) {
  try {
    window.MozXULElement.insertFTLIfNeeded("zotero-agent-sidebar.ftl");
  } catch (e) {
    Zotero.debug(`[ZoteroAgentSidebar] insertFTLIfNeeded error: ${e}`);
  }
}

function onMainWindowUnload({ window }) {}

function shutdown({ id, version, resourceURI, rootURI }, reason) {
  try {
    if (registeredSectionID) {
      Zotero.ItemPaneManager.unregisterSection(registeredSectionID);
      registeredSectionID = null;
    }
  } catch (_) {}
  try {
    if (Zotero.Reader && typeof Zotero.Reader.unregisterEventListener === "function") {
      Zotero.Reader.unregisterEventListener(
        "renderTextSelectionPopup",
        handleTextSelectionPopup
      );
    }
  } catch (_) {}
  mountedPanels.clear();
}

function uninstall({ id, version, resourceURI, rootURI }, reason) {}
