import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

// Load the plugin's script declarations without calling Zotero's startup hook.
const source = readFileSync(new URL("../plugin/bootstrap.js", import.meta.url), "utf8");
const context = createContext({});
runInContext(source, context, { filename: "plugin/bootstrap.js" });
const mountedPanels = runInContext("mountedPanels", context);
const {
  escapeHtml,
  inlineMarkdownToHtml,
  markdownToRichNoteHtml,
  splitTableRow,
  isTableSeparator,
  formatBytes,
  parseCustomQuickPrompts,
  formatConversationMarkdown,
  buildSessionSummaryNoteHtml,
  handleTextSelectionPopup,
} = context;

test("escapeHtml escapes special characters and treats existing entities as text", () => {
  assert.equal(escapeHtml('α & <b title="A&B">'), "α &amp; &lt;b title=&quot;A&amp;B&quot;&gt;");
  assert.equal(escapeHtml("&lt;"), "&amp;lt;");
  assert.equal(escapeHtml(null), "");
});

test("inlineMarkdownToHtml formats emphasis but preserves literal inline code", () => {
  assert.equal(
    inlineMarkdownToHtml("**Result** and *note* with `a < b && **c**`"),
    "<strong>Result</strong> and <em>note</em> with <code>a &lt; b &amp;&amp; **c**</code>",
  );
});

test("inlineMarkdownToHtml protects all four LaTeX delimiters from emphasis", () => {
  const math = String.raw`$a*b*c$ $$x**y**z$$ \(u*v*w\) \[p**q**r\]`;
  assert.equal(inlineMarkdownToHtml(math + " *outside*"), math + " <em>outside</em>");
  assert.equal(inlineMarkdownToHtml("$a<b & c>d$"), "$a&lt;b &amp; c&gt;d$");
});

test("inlineMarkdownToHtml escapes markup in text, link labels and quoted URLs", () => {
  assert.equal(
    inlineMarkdownToHtml('**<script>bad()</script>** [<img>](https://example.org/?q="x"&n=1)'),
    '<strong>&lt;script&gt;bad()&lt;/script&gt;</strong> ' +
      '<a href="https://example.org/?q=&quot;x&quot;&amp;n=1">&lt;img&gt;</a>',
  );
  assert.equal(
    inlineMarkdownToHtml("[ref](http://example.org)"),
    '<a href="http://example.org">ref</a>',
  );
});

test("inlineMarkdownToHtml never turns unsafe link schemes into anchors", () => {
  const urls = ["javascript:alert(1)", "data:text/html,<svg>", "file:///test", "//example.org"];
  for (const url of urls) {
    const html = inlineMarkdownToHtml("[source](" + url + ")");
    assert.doesNotMatch(html, /<a\b|<svg\b/i);
    assert.match(html, /\[source\]/);
  }
});

test("splitTableRow trims optional borders and preserves empty cells", () => {
  // Copy the VM's arrays into this realm for strict prototype comparisons.
  assert.deepEqual([...splitTableRow("  | A |  | B |  ")], ["A", "", "B"]);
  assert.deepEqual([...splitTableRow(" A | $x*y*z$ ")], ["A", "$x*y*z$"]);
  assert.deepEqual([...splitTableRow("||中||")], ["", "中", ""]);
});

test("isTableSeparator recognizes column alignment and rejects ordinary rows", () => {
  for (const row of ["---|---", "| :--- | :----: | ---: |", "  ---: | :---  "]) {
    assert.equal(isTableSeparator(row), true, row);
  }
  for (const row of ["", "---", "a | b", "| -- | --- |", "---||---", "---|--- text"]) {
    assert.equal(isTableSeparator(row), false, row);
  }
});

test("markdownToRichNoteHtml groups CRLF paragraphs, quotes and adjacent lists", () => {
  const md = [
    "# Overview", "first", "second", "", "### Details",
    "> **one**", "> two", "- alpha", "* beta", "1. gamma", "2. delta", "---", "End",
  ].join("\r\n");
  const html = markdownToRichNoteHtml("Notes", md);
  assert.match(html, /^<h2>Notes<\/h2>\n<p><em>保存时间：\d{4}-\d\d-\d\d \d\d:\d\d<\/em><\/p>/);
  assert.deepEqual(html.split("\n").slice(2), [
    "<h3>Overview</h3>",
    "<p>first<br/>second</p>",
    "<h4>Details</h4>",
    "<blockquote><p><strong>one</strong><br/>two</p></blockquote>",
    "<ul><li>alpha</li><li>beta</li></ul>",
    "<ol><li>gamma</li><li>delta</li></ol>",
    "<hr/>",
    "<p>End</p>",
  ]);
});

test("markdownToRichNoteHtml keeps display math literal and escapes its contents", () => {
  const md = String.raw`\[x**y**z\]
$$
a*b*c < d
\alpha & \beta
$$
**After**`;
  const html = markdownToRichNoteHtml("Math", md);
  assert.ok(html.includes("<p>$$x**y**z$$</p>"));
  assert.ok(html.includes("<p>$$a*b*c &lt; d\n\\alpha &amp; \\beta$$</p>"));
  assert.ok(html.endsWith("<p><strong>After</strong></p>"));
});

test("markdownToRichNoteHtml escapes note titles, body HTML and fenced code", () => {
  const md = [
    '<img src=x onerror="bad()">',
    "```html", "<script>bad()</script>", "**literal**", "```",
    "```", "<svg>",
  ].join("\n");
  const html = markdownToRichNoteHtml("<b>A & B</b>", md);
  assert.ok(html.startsWith("<h2>&lt;b&gt;A &amp; B&lt;/b&gt;</h2>"));
  assert.ok(html.includes("<p>&lt;img src=x onerror=&quot;bad()&quot;&gt;</p>"));
  assert.ok(html.includes("<pre><code>&lt;script&gt;bad()&lt;/script&gt;\n**literal**</code></pre>"));
  assert.ok(html.endsWith("<pre><code>&lt;svg&gt;</code></pre>"));
  assert.doesNotMatch(html, /<(?:script|img|svg)\b/i);
});

test("markdownToRichNoteHtml formats table cells safely and keeps the following paragraph", () => {
  const md = [
    "| **Name** | Value |",
    "| :--- | ---: |",
    "| <img> | $a*b*c$ |",
    "| β | `<data>` |",
    "After table",
  ].join("\n");
  const html = markdownToRichNoteHtml("Table", md);
  assert.match(html, /<thead><tr><th\b[^>]*><strong>Name<\/strong><\/th><th\b[^>]*>Value<\/th>/);
  assert.match(html, /<tbody><tr><td\b[^>]*>&lt;img&gt;<\/td><td\b[^>]*>\$a\*b\*c\$<\/td>/);
  assert.match(html, /<td\b[^>]*>β<\/td><td\b[^>]*><code>&lt;data&gt;<\/code><\/td>/);
  assert.ok(html.endsWith("</tbody></table>\n<p>After table</p>"));
});

test("inlineMarkdownToHtml handles LaTeX inside inline code and link labels without placeholders", () => {
  const codeWithMath = inlineMarkdownToHtml("Use `$a*b$` and `$$x^2$$` literally");
  assert.equal(codeWithMath, "Use <code>$a*b$</code> and <code>$$x^2$$</code> literally");
  assert.ok(!codeWithMath.includes("\u0000"));

  const linkWithMath = inlineMarkdownToHtml("[Equation $x*y$ & **note**](https://example.org/?a=1&b=2)");
  assert.equal(
    linkWithMath,
    '<a href="https://example.org/?a=1&amp;b=2">Equation $x*y$ &amp; <strong>note</strong></a>',
  );
  assert.ok(!linkWithMath.includes("\u0000"));
});

test("v1.2.0 helpers format bytes, parse custom prompts, export Markdown, and build summary notes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.00 MB");

  const parsed = parseCustomQuickPrompts(
    JSON.stringify([{ label: " 🔍 找局限 ", prompt: " 列出局限 ", useVision: 1 }, { label: "", prompt: "skip" }]),
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].label, "🔍 找局限");
  assert.equal(parsed[0].prompt, "列出局限");
  assert.equal(parsed[0].useVision, true);
  assert.ok(parseCustomQuickPrompts("invalid-json").length >= 4);

  const msgs = [
    { role: "user", text: "解释方程" },
    { role: "assistant", metaLabel: "反重力 · gemini-4-neon-low", text: "**结论**：$a*b=c$" },
  ];
  const md = formatConversationMarkdown("论文 A", msgs);
  assert.ok(md.startsWith("# 论文 A\n"));
  assert.ok(md.includes("## 第 1 轮提问"));
  assert.ok(md.includes("### 反重力 · gemini-4-neon-low"));
  assert.ok(md.includes("**结论**：$a*b=c$"));

  const summaryHtml = buildSessionSummaryNoteHtml("汇总测试", msgs);
  assert.ok(summaryHtml.includes("<h2>汇总测试</h2>"));
  assert.ok(summaryHtml.includes("<blockquote><p>解释方程</p></blockquote>"));
  assert.ok(summaryHtml.includes("<strong>结论</strong>：$a*b=c$"));
});

test("handleTextSelectionPopup routes selection to only the matching panel", () => {
  const calls = [];
  const win1 = {};
  const win2 = {};
  context.Zotero = { getMainWindow: () => win1, debug: () => {} };
  mountedPanels.clear();
  mountedPanels.add({
    body: { isConnected: true, offsetParent: {} },
    win: win1,
    matchesReader: (r) => r && r.itemID === 101,
    applySelection: (t, p) => calls.push(["panel1", t, p]),
  });
  mountedPanels.add({
    body: { isConnected: true, offsetParent: {} },
    win: win2,
    matchesReader: (r) => r && r.itemID === 202,
    applySelection: (t, p) => calls.push(["panel2", t, p]),
  });

  const buttons = [];
  const makeNode = (tag) => {
    const node = {
      tag,
      style: {},
      children: [],
      listeners: {},
      appendChild(c) {
        this.children.push(c);
        if (c.tag === "button") buttons.push(c);
      },
      addEventListener(evt, fn) {
        this.listeners[evt] = fn;
      },
    };
    return node;
  };
  handleTextSelectionPopup({
    reader: { itemID: 202, _window: win2 },
    doc: { createElement: makeNode },
    params: { annotation: { text: "Selected text", position: { pageIndex: 3 } } },
    append: () => {},
  });
  assert.equal(buttons.length, 2);
  buttons[0].listeners.click();
  assert.deepEqual(calls, [["panel2", "Selected text", 3]]);
  mountedPanels.clear();
});
