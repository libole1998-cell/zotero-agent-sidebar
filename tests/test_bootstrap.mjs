import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Load the plugin's script declarations without calling Zotero's startup hook.
const source = readFileSync(new URL("../plugin/bootstrap.js", import.meta.url), "utf8");
const context = {};
runInNewContext(source, context, { filename: "plugin/bootstrap.js" });
const {
  escapeHtml,
  inlineMarkdownToHtml,
  markdownToRichNoteHtml,
  splitTableRow,
  isTableSeparator,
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
