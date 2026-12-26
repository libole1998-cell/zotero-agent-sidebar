"""
Local Agent Bridge for Zotero Agent Sidebar (v1.1.0).
Listens strictly on 127.0.0.1:23120 with Host/Origin CSRF & DNS-rebinding guards,
connecting Zotero 7-11's right-sidebar plugin to officially installed local CLIs:
  - Google Antigravity CLI (`agy`) via pre-warmed persistent `--input-format stream-json` workers
  - OpenAI Codex CLI (`codex`) with native `-i` image support
  - Local Ollama (`http://127.0.0.1:11434`) with optional multimodal image support
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from collections import OrderedDict, deque
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
import pymupdf as fitz
import uvicorn
from starlette.applications import Starlette
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

HOST = "127.0.0.1"
PORT = 23120
VERSION = "1.2.0"

BASE_DIR = Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "cache"
PAGE_IMG_DIR = CACHE_DIR / "pages"
HISTORY_DIR = BASE_DIR / "history"
STATE_FILE = BASE_DIR / "state.json"

for _d in (CACHE_DIR, PAGE_IMG_DIR, HISTORY_DIR):
    _d.mkdir(parents=True, exist_ok=True)

OLLAMA_BASE = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
if not OLLAMA_BASE.startswith("http"):
    OLLAMA_BASE = f"http://{OLLAMA_BASE}"

DEFAULT_AGY_MODEL = "gemini-4-neon-low"

AGY_MODELS = [
    {"id": "gemini-4-neon-low", "label": "Gemini 4 Neon (极速 · 推荐)"},
    {"id": "gemini-4-hydrogen-medium", "label": "Gemini 4 Hydrogen (超快日常)"},
    {"id": "gemini-4-neon-medium", "label": "Gemini 4 Neon (均衡)"},
    {"id": "gemini-4-neon-high", "label": "Gemini 4 Neon (深度)"},
    {"id": "gemini-4-neon-xhigh", "label": "Gemini 4 Neon (极限思考)"},
    {"id": "claude-sonnet-5-5-medium", "label": "Claude Sonnet 5.5 (均衡)"},
    {"id": "claude-opus-5-5-high", "label": "Claude Opus 5.5 (旗舰)"},
]

CODEX_MODELS = [
    {"id": "default", "label": "Codex 默认模型 (当前登录配置)"},
]

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MAX_LIVE_AGY_WORKERS = 3
MAX_CACHED_PAGE_IMAGES = 40

ALLOWED_HOSTS = {
    f"127.0.0.1:{PORT}",
    f"localhost:{PORT}",
    f"[::1]:{PORT}",
    "127.0.0.1",
    "localhost",
}

ALLOWED_ORIGIN_PREFIXES = (
    "chrome://",
    "resource://",
    "moz-extension://",
    "file://",
)


def is_origin_allowed(origin: str | None) -> bool:
    """
    Allow only Zotero chrome/resource/extension origins or missing Origin
    (native desktop & CLI clients). Reject http(s):// browser webpage origins
    and literal "null" origins (sandboxed iframes) to prevent cross-site CSRF.
    """
    if not origin:
        return True
    if origin == "null":
        return False
    lower = origin.lower()
    return lower.startswith(ALLOWED_ORIGIN_PREFIXES)


class LocalSecurityMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        host = (request.headers.get("host") or "").lower().strip()
        if host and host not in ALLOWED_HOSTS:
            return JSONResponse({"error": "Forbidden host"}, status_code=403)

        origin = request.headers.get("origin")
        if not is_origin_allowed(origin):
            return JSONResponse(
                {"error": "Forbidden cross-site origin (only Zotero local origins allowed)"},
                status_code=403,
            )

        if request.method == "OPTIONS":
            resp = Response(status_code=204)
        else:
            resp = await call_next(request)

        if origin and is_origin_allowed(origin):
            resp.headers["Access-Control-Allow-Origin"] = origin
            resp.headers["Vary"] = "Origin"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
        return resp


async def parse_json_object(request: Request) -> tuple[dict[str, Any] | None, JSONResponse | None]:
    try:
        data = await request.json()
    except Exception:
        return None, JSONResponse({"error": "Invalid JSON body"}, status_code=400)
    if not isinstance(data, dict):
        return None, JSONResponse({"error": "JSON body must be an object"}, status_code=400)
    return data, None


async def _drain_stream_lines(
    stream: asyncio.StreamReader | None,
    buf: deque[str],
) -> None:
    if stream is None:
        return
    try:
        while True:
            raw = await stream.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if line:
                buf.append(line)
    except asyncio.CancelledError:
        pass
    except Exception:
        pass


def load_preferred_agy_model() -> str:
    if STATE_FILE.is_file():
        try:
            data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            model = data.get("preferred_agy_model")
            if isinstance(model, str) and model.strip():
                return model.strip()
        except Exception:
            pass
    return DEFAULT_AGY_MODEL


def save_preferred_agy_model(model: str) -> None:
    if not model:
        return
    try:
        data: dict[str, Any] = {}
        if STATE_FILE.is_file():
            try:
                data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            except Exception:
                data = {}
        if data.get("preferred_agy_model") == model:
            return
        data["preferred_agy_model"] = model
        tmp = STATE_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(STATE_FILE)
    except Exception:
        pass


def find_agy_binary() -> str | None:
    candidates = [
        Path.home() / "AppData" / "Local" / "agy" / "bin" / "agy.exe",
    ]
    for path in candidates:
        if path.is_file():
            return str(path)
    return shutil.which("agy")


def find_codex_binary() -> str | None:
    for name in ("codex.cmd", "codex.exe", "codex"):
        found = shutil.which(name)
        if found:
            return found
    npm_cmd = Path.home() / "AppData" / "Roaming" / "npm" / "codex.cmd"
    if npm_cmd.is_file():
        return str(npm_cmd)
    return None


class PersistentAgyWorker:
    """
    Holds a warm `agy --input-format stream-json --output-format stream-json`
    subprocess so turn 1 skips cold boot (when pre-warmed) and follow-up turns
    reuse the live conversation + prompt cache.
    """

    def __init__(self, model: str, resume_conversation_id: str | None = None) -> None:
        self.model = model
        self.resume_conversation_id = resume_conversation_id
        self.proc: asyncio.subprocess.Process | None = None
        self.stderr_lines: deque[str] = deque(maxlen=200)
        self._stderr_task: asyncio.Task[None] | None = None
        self.conversation_id: str | None = resume_conversation_id
        self.lock = asyncio.Lock()
        self.created_at = time.monotonic()
        self.last_used = self.created_at
        self.ready = False

    def is_alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def start(self) -> None:
        if self.is_alive():
            return
        agy_bin = find_agy_binary()
        if not agy_bin:
            raise RuntimeError("未找到本机 agy 可执行文件，请确认已安装 Antigravity CLI。")

        cmd = [
            agy_bin,
            "--model",
            self.model,
            "--mode",
            "auto",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--disable-slash-commands",
            "--add-dir",
            str(CACHE_DIR),
        ]
        if self.resume_conversation_id:
            cmd.extend(["--conversation", self.resume_conversation_id])

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"

        self.proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(CACHE_DIR),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW,
        )
        self.stderr_lines.clear()
        self._stderr_task = asyncio.create_task(_drain_stream_lines(self.proc.stderr, self.stderr_lines))
        assert self.proc.stdout is not None
        while True:
            raw_line = await asyncio.wait_for(self.proc.stdout.readline(), timeout=30.0)
            if not raw_line:
                if self._stderr_task:
                    await asyncio.gather(self._stderr_task, return_exceptions=True)
                err_txt = "\n".join(self.stderr_lines).strip()
                raise RuntimeError(err_txt or "agy 常驻进程启动失败。")
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line.startswith("{"):
                continue
            try:
                evt = json.loads(line)
            except json.JSONDecodeError:
                continue
            if evt.get("event") == "init":
                self.conversation_id = evt.get("conversation_id")
                self.ready = True
                break

    async def terminate(self) -> None:
        proc = self.proc
        stderr_task = self._stderr_task
        self.proc = None
        self._stderr_task = None
        self.ready = False
        if proc and proc.returncode is None:
            try:
                if proc.stdin and not proc.stdin.is_closing():
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if stderr_task and not stderr_task.done():
            stderr_task.cancel()
            await asyncio.gather(stderr_task, return_exceptions=True)

    async def run_turn(self, prompt: str) -> AsyncIterator[dict[str, Any]]:
        self.last_used = time.monotonic()
        if not self.is_alive():
            await self.start()

        assert self.proc is not None
        assert self.proc.stdin is not None
        assert self.proc.stdout is not None

        msg = {"event": "user", "message": {"content": prompt}}
        self.proc.stdin.write((json.dumps(msg, ensure_ascii=False) + "\n").encode("utf-8"))
        await self.proc.stdin.drain()

        if self.conversation_id:
            yield {"type": "init", "conversation_id": self.conversation_id}

        emitted_chunks: list[str] = []
        final_response = ""
        had_error = False

        while True:
            raw_line = await self.proc.stdout.readline()
            if not raw_line:
                if not emitted_chunks and not had_error:
                    if self._stderr_task:
                        await asyncio.gather(self._stderr_task, return_exceptions=True)
                    err_txt = "\n".join(self.stderr_lines).strip()
                    yield {
                        "type": "error",
                        "message": err_txt or "反重力进程意外断开，请重试。",
                    }
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line.startswith("{"):
                continue
            try:
                evt = json.loads(line)
            except json.JSONDecodeError:
                continue

            event_name = evt.get("event")
            if event_name == "init":
                self.conversation_id = evt.get("conversation_id") or self.conversation_id
                yield {"type": "init", "conversation_id": self.conversation_id}
            elif event_name == "step_update":
                su = evt.get("step_update") or {}
                self.conversation_id = su.get("conversation_id") or self.conversation_id
                step_type = su.get("step_type") or ""
                if step_type == "agent_response":
                    delta = su.get("text_delta") or ""
                    if delta:
                        emitted_chunks.append(delta)
                        yield {"type": "delta", "text": delta}
                elif step_type == "tool":
                    tname = su.get("tool_name") or "工具"
                    if tname in ("read_file", "view_file"):
                        yield {"type": "status", "text": "反重力正在看图分析当前页..."}
                    else:
                        yield {"type": "status", "text": f"正在调用 {tname}..."}
                elif step_type == "thinking":
                    yield {"type": "status", "text": "反重力正在思考..."}
            elif event_name == "result":
                res = evt.get("result") or {}
                self.conversation_id = res.get("conversation_id") or self.conversation_id
                status = res.get("status")
                final_response = res.get("response") or ""
                if status and status != "SUCCESS":
                    had_error = True
                    err_msg = res.get("error") or res.get("message") or f"反重力返回状态：{status}"
                    yield {"type": "error", "message": str(err_msg)}
                else:
                    if not emitted_chunks and final_response:
                        emitted_chunks.append(final_response)
                        yield {"type": "delta", "text": final_response}
                    yield {
                        "type": "done",
                        "conversation_id": self.conversation_id,
                        "full_text": "".join(emitted_chunks) or final_response,
                    }
                break


AGY_WORKERS: OrderedDict[str, PersistentAgyWorker] = OrderedDict()
STANDBY_WORKER: PersistentAgyWorker | None = None
STANDBY_LOCK = asyncio.Lock()

ACTIVE_ABORTS: dict[str, Any] = {}
OLLAMA_SESSIONS: dict[str, list[dict[str, Any]]] = {}


async def prewarm_standby(model: str | None = None) -> None:
    global STANDBY_WORKER
    async with STANDBY_LOCK:
        target_model = load_preferred_agy_model() if model is None else model
        latest = load_preferred_agy_model()
        if latest and latest != target_model:
            target_model = latest
        if STANDBY_WORKER and STANDBY_WORKER.is_alive() and STANDBY_WORKER.model == target_model:
            return
        if STANDBY_WORKER:
            await STANDBY_WORKER.terminate()
            STANDBY_WORKER = None
        if not find_agy_binary():
            return
        w = PersistentAgyWorker(target_model)
        try:
            await w.start()
            STANDBY_WORKER = w
        except Exception:
            await w.terminate()


async def acquire_agy_worker(model: str, conversation_id: str | None) -> tuple[PersistentAgyWorker, bool]:
    global STANDBY_WORKER
    save_preferred_agy_model(model)

    if conversation_id and conversation_id in AGY_WORKERS:
        worker = AGY_WORKERS[conversation_id]
        if worker.is_alive() and worker.model == model:
            AGY_WORKERS.move_to_end(conversation_id)
            return worker, False
        await worker.terminate()
        AGY_WORKERS.pop(conversation_id, None)

    if conversation_id:
        resumed = PersistentAgyWorker(model, resume_conversation_id=conversation_id)
        try:
            await resumed.start()
            return resumed, False
        except Exception:
            await resumed.terminate()

    async with STANDBY_LOCK:
        if STANDBY_WORKER and STANDBY_WORKER.is_alive() and STANDBY_WORKER.model == model:
            worker = STANDBY_WORKER
            STANDBY_WORKER = None
            asyncio.create_task(prewarm_standby(model))
            return worker, True

    worker = PersistentAgyWorker(model)
    await worker.start()
    asyncio.create_task(prewarm_standby(model))
    return worker, True


async def register_agy_worker(worker: PersistentAgyWorker) -> None:
    if not worker.conversation_id or not worker.is_alive():
        return
    AGY_WORKERS[worker.conversation_id] = worker
    AGY_WORKERS.move_to_end(worker.conversation_id)
    while len(AGY_WORKERS) > MAX_LIVE_AGY_WORKERS:
        _, oldest = AGY_WORKERS.popitem(last=False)
        if not oldest.lock.locked():
            await oldest.terminate()


async def fetch_ollama_models() -> list[dict[str, str]]:
    try:
        async with httpx.AsyncClient(timeout=1.5) as client:
            resp = await client.get(f"{OLLAMA_BASE}/api/tags")
            if resp.status_code == 200:
                models = resp.json().get("models", [])
                return [
                    {"id": m["name"], "label": f"Ollama · {m['name']}"}
                    for m in models
                    if m.get("name")
                ]
    except Exception:
        pass
    return []


def validate_pdf_path(pdf_path: str) -> Path | None:
    if not pdf_path:
        return None
    try:
        path = Path(pdf_path)
        if path.is_file() and path.suffix.lower() == ".pdf":
            return path
    except Exception:
        pass
    return None


def prune_page_image_cache() -> None:
    try:
        pngs = sorted(PAGE_IMG_DIR.glob("*.png"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in pngs[MAX_CACHED_PAGE_IMAGES:]:
            old.unlink(missing_ok=True)
    except Exception:
        pass


def render_pdf_page_png(
    pdf_path: str,
    page_index: int | None,
    item_meta: dict[str, Any],
) -> tuple[Path | None, int | None]:
    """
    Render the active PDF page to a crisp 150-DPI PNG inside CACHE_DIR/pages/.
    Returns (png_path, 1-based page_number).
    """
    path = validate_pdf_path(pdf_path)
    if not path:
        return None, None

    idx = page_index if isinstance(page_index, int) and page_index >= 0 else 0
    stat = path.stat()
    key_raw = f"{path.resolve()}|{stat.st_mtime_ns}|{stat.st_size}|{idx}"
    digest = hashlib.sha1(key_raw.encode("utf-8")).hexdigest()[:12]
    safe_item_key = "".join(
        ch for ch in str(item_meta.get("key") or "paper") if ch.isalnum() or ch in ("-", "_")
    )[:20] or "paper"

    doc = fitz.open(str(path))
    try:
        if len(doc) == 0:
            return None, None
        clamped = max(0, min(idx, len(doc) - 1))
        out_png = PAGE_IMG_DIR / f"{safe_item_key}_p{clamped + 1}_{digest}.png"
        if not out_png.is_file():
            pix = doc[clamped].get_pixmap(dpi=150)
            pix.save(str(out_png))
            prune_page_image_cache()
        return out_png, clamped + 1
    finally:
        doc.close()


def extract_pdf_to_cache(
    pdf_path: str,
    item_meta: dict[str, Any],
) -> tuple[Path | None, str, str]:
    path = validate_pdf_path(pdf_path)
    if not path:
        return None, "", ""

    stat = path.stat()
    key_raw = f"{path.resolve()}|{stat.st_mtime_ns}|{stat.st_size}"
    digest = hashlib.sha1(key_raw.encode("utf-8")).hexdigest()[:12]
    safe_item_key = "".join(
        ch for ch in str(item_meta.get("key") or "paper") if ch.isalnum() or ch in ("-", "_")
    )[:20] or "paper"
    cache_file = CACHE_DIR / f"{safe_item_key}_{digest}.md"

    page_index = item_meta.get("page_index")
    current_page_text = ""

    if cache_file.is_file():
        full_text = cache_file.read_text(encoding="utf-8", errors="replace")
        if isinstance(page_index, int) and page_index >= 0:
            marker = f"\n## Page {page_index + 1}\n"
            idx = full_text.find(marker)
            if idx != -1:
                next_idx = full_text.find("\n## Page ", idx + len(marker))
                current_page_text = (
                    full_text[idx:next_idx] if next_idx != -1 else full_text[idx:]
                ).strip()
        return cache_file, full_text, current_page_text

    doc = fitz.open(str(path))
    try:
        lines = [
            f"# {item_meta.get('title') or path.stem}",
            f"- Authors: {item_meta.get('authors') or 'Unknown'}",
            f"- Year: {item_meta.get('year') or 'Unknown'}",
            f"- Zotero Item Key: {item_meta.get('key') or 'Unknown'}",
            f"- Total Pages: {len(doc)}",
            "",
        ]
        for i, page in enumerate(doc):
            text = (page.get_text("text") or "").strip()
            block = f"## Page {i + 1}\n{text}\n"
            lines.append(block)
            if isinstance(page_index, int) and i == page_index:
                current_page_text = block.strip()
        full_text = "\n".join(lines)
        cache_file.write_text(full_text, encoding="utf-8")
        return cache_file, full_text, current_page_text
    finally:
        doc.close()


def build_prompt(
    *,
    backend: str,
    user_prompt: str,
    scope: str,
    is_new_conversation: bool,
    item_meta: dict[str, Any],
    full_text: str,
    current_page_text: str,
    page_png: Path | None = None,
    page_num: int | None = None,
    custom_system_prompt: str = "",
    compare_docs: list[dict[str, Any]] | None = None,
) -> str:
    title = item_meta.get("title") or ""
    authors = item_meta.get("authors") or ""
    year = item_meta.get("year") or ""
    item_key = item_meta.get("key") or ""
    selected_text = (item_meta.get("selected_text") or "").strip()
    page_index = item_meta.get("page_index")
    custom_sys = (custom_system_prompt or "").strip()[:2000]

    parts: list[str] = []

    if scope == "library":
        if is_new_conversation:
            parts.append(
                "你现在作为 Zotero 学术科研助手运行在用户的 Zotero 侧边栏中。请默认使用简体中文回答，公式使用标准 LaTeX（行内 `$...$`，独立公式 `$$...$$`），准确引用文献标题和作者年份。\n"
                "用户选择了【检索整个 Zotero 文库】模式：请优先调用已连接的 zotero MCP 工具查询用户真实文献库后再作答，不要编造文献。"
            )
            if custom_sys:
                parts.append(f"【用户自定义指令】\n{custom_sys}")
            if title:
                parts.append(f"当前用户正在浏览的文献参考：{title}（{authors}, {year}, Key: {item_key}）。")
        if selected_text:
            parts.append(f"用户当前划选的原文片段：\n> {selected_text}")
        parts.append(f"用户问题：\n{user_prompt}")
        return "\n\n".join(parts)

    if scope == "compare":
        docs = compare_docs or []
        if is_new_conversation:
            parts.append(
                "你是 Zotero 多篇学术文献横向对比与综述专家。请默认使用简体中文回答，优先以结构化 Markdown 对比表格结合要点综述呈现各篇论文在研究对象、核心方法/模型、关键参数、实验或数值结论、创新点与局限性上的异同；公式严格使用标准 LaTeX（行内 `$...$`，独立块级 `$$...$$`），明确标注 `[论文 1]`、`[论文 2]` 等来源，严禁编造原文未出现的数据。"
            )
            if custom_sys:
                parts.append(f"【用户自定义指令】\n{custom_sys}")
            if docs:
                total_budget = 60000 if backend in ("agy", "codex") else 12000
                per_paper = max(2000, total_budget // len(docs))
                paper_blocks: list[str] = []
                for idx, d in enumerate(docs, start=1):
                    d_title = d.get("title") or f"论文 {idx}"
                    d_authors = d.get("authors") or "未知"
                    d_year = d.get("year") or "未知"
                    d_text = (d.get("text") or "").strip()
                    if d_text:
                        body_snippet = d_text[:per_paper]
                    else:
                        body_snippet = "（该条目无本地 PDF 全文，仅提供上述题录元数据）"
                    paper_blocks.append(
                        f'<paper index="{idx}" title="{d_title}" authors="{d_authors}" year="{d_year}">\n'
                        f"{body_snippet}\n"
                        f"</paper>"
                    )
                parts.append(f"本次参与横向对比的 {len(docs)} 篇论文如下：\n\n" + "\n\n".join(paper_blocks))
        if selected_text:
            parts.append(f"用户附带引用的原文片段：\n> {selected_text}")
        parts.append(f"用户问题：\n{user_prompt}")
        return "\n\n".join(parts)

    if is_new_conversation:
        if page_png:
            parts.append(
                "你是 Zotero 学术论文多模态助读专家。请默认使用简体中文回答，数学公式严格使用标准 LaTeX（行内 `$...$`，独立块级 `$$...$$`），不要编造原文未出现的数据。"
            )
        else:
            parts.append(
                "你是 Zotero 论文助读专家，请直接基于下面提供的论文原文用简体中文作答，不需要调用外部文件工具。数学公式请使用标准 LaTeX（行内 `$...$`，独立块级 `$$...$$`），不要编造原文未出现的数据。"
            )
        if custom_sys:
            parts.append(f"【用户自定义指令】\n{custom_sys}")
        if title:
            parts.append(
                f"论文信息：{title}（作者：{authors or '未知'}；年份：{year or '未知'}）"
            )
        if isinstance(page_index, int) and page_index >= 0:
            parts.append(f"用户当前页：第 {page_index + 1} 页")

        if page_png and current_page_text:
            intro_snippet = full_text[:2500] if full_text else ""
            if intro_snippet:
                parts.append(f"论文摘要/开头节选：\n<paper_head>\n{intro_snippet}\n</paper_head>")
            parts.append(f"当前页提取文本参考：\n<current_page>\n{current_page_text[:5000]}\n</current_page>")
        elif selected_text and current_page_text:
            intro_snippet = full_text[:3000] if full_text else ""
            parts.append(f"论文开头/摘要节选：\n<paper_head>\n{intro_snippet}\n</paper_head>")
            parts.append(f"当前所在页面原文：\n<current_page>\n{current_page_text[:6000]}\n</current_page>")
        elif full_text:
            max_chars = 65000 if backend in ("agy", "codex") else 10000
            parts.append(f"论文全文如下：\n<paper_text>\n{full_text[:max_chars]}\n</paper_text>")
    else:
        if isinstance(page_index, int) and page_index >= 0 and current_page_text and (selected_text or page_png):
            parts.append(f"（当前页：第 {page_index + 1} 页）\n{current_page_text[:3000]}")

    if page_png:
        if backend == "agy":
            parts.append(
                f"【当前页高清截图（第 {page_num} 页）】已渲染至本地文件：`{page_png}`。\n"
                f"请先使用 `read_file` / `view_file` 查看该图片中的插图、力学结构示意图、曲线云图、扫描公式与表格细节，再结合论文上下文准确解答用户问题。"
            )
        else:
            parts.append(
                f"【已附带当前页高清截图（第 {page_num} 页）】请仔细观察图片中的插图、力学模型、曲线云图与公式，结合上下文准确回答。"
            )

    if selected_text:
        parts.append(f"用户在 PDF 中选中的段落：\n> {selected_text}")

    parts.append(f"用户问题：\n{user_prompt}")
    return "\n\n".join(parts)


def sse_pack(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


async def stream_agy(
    *,
    request_id: str,
    model: str,
    user_prompt: str,
    scope: str,
    conversation_id: str | None,
    item_meta: dict[str, Any],
    full_text: str,
    current_page_text: str,
    page_png: Path | None,
    page_num: int | None,
    custom_system_prompt: str = "",
    compare_docs: list[dict[str, Any]] | None = None,
) -> AsyncIterator[bytes]:
    target_model = model or load_preferred_agy_model()
    if page_png:
        yield sse_pack({"type": "status", "text": f"已截取第 {page_num} 页高清图，正在连接反重力 ({target_model})..."})
    elif scope == "compare" and compare_docs:
        yield sse_pack({"type": "status", "text": f"已载入 {len(compare_docs)} 篇论文，正在连接反重力 ({target_model})..."})
    else:
        yield sse_pack({"type": "status", "text": f"正在连接反重力 ({target_model})..."})

    try:
        worker, is_new = await acquire_agy_worker(target_model, conversation_id)
    except Exception as exc:
        yield sse_pack({"type": "error", "message": f"启动反重力失败：{exc}"})
        return

    final_prompt = build_prompt(
        backend="agy",
        user_prompt=user_prompt,
        scope=scope,
        is_new_conversation=is_new,
        item_meta=item_meta,
        full_text=full_text,
        current_page_text=current_page_text,
        page_png=page_png,
        page_num=page_num,
        custom_system_prompt=custom_system_prompt,
        compare_docs=compare_docs,
    )

    ACTIVE_ABORTS[request_id] = worker.terminate
    try:
        async with worker.lock:
            async for evt in worker.run_turn(final_prompt):
                if evt.get("type") == "init":
                    evt["request_id"] = request_id
                yield sse_pack(evt)
        await register_agy_worker(worker)
    except Exception as exc:
        await worker.terminate()
        yield sse_pack({"type": "error", "message": f"反重力请求异常：{exc}"})
    finally:
        ACTIVE_ABORTS.pop(request_id, None)


async def stream_codex(
    *,
    request_id: str,
    model: str,
    prompt: str,
    conversation_id: str | None,
    page_png: Path | None,
    page_num: int | None,
) -> AsyncIterator[bytes]:
    codex_bin = find_codex_binary()
    if not codex_bin:
        yield sse_pack({"type": "error", "message": "未找到本机 codex 命令，请确认已安装 Codex CLI。"})
        return

    if conversation_id:
        cmd = [
            codex_bin,
            "exec",
            "resume",
            conversation_id,
            "--skip-git-repo-check",
            "--json",
            "-c",
            'approval_policy="never"',
        ]
    else:
        cmd = [
            codex_bin,
            "exec",
            "--skip-git-repo-check",
            "--json",
            "-s",
            "read-only",
            "-c",
            'approval_policy="never"',
        ]
    if page_png and page_png.is_file():
        cmd.extend(["-i", str(page_png)])
    if model and model != "default":
        cmd.extend(["-m", model])
    cmd.append("-")

    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"

    if page_png:
        yield sse_pack({"type": "status", "text": f"已附带第 {page_num} 页截图，正在连接本机 Codex..."})
    else:
        yield sse_pack({"type": "status", "text": "正在连接本机 Codex..."})

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(CACHE_DIR),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW,
        )
    except Exception as exc:
        yield sse_pack({"type": "error", "message": f"启动 Codex 失败：{exc}"})
        return

    async def abort_proc() -> None:
        if proc.returncode is None:
            proc.terminate()

    ACTIVE_ABORTS[request_id] = abort_proc
    conv_id = conversation_id
    emitted_chunks: list[str] = []
    last_error: str | None = None
    stderr_lines: deque[str] = deque(maxlen=200)
    stderr_task = asyncio.create_task(_drain_stream_lines(proc.stderr, stderr_lines))

    try:
        assert proc.stdin is not None
        proc.stdin.write(prompt.encode("utf-8"))
        await proc.stdin.drain()
        proc.stdin.close()

        assert proc.stdout is not None
        while True:
            raw_line = await proc.stdout.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or not line.startswith("{"):
                continue
            try:
                evt = json.loads(line)
            except json.JSONDecodeError:
                continue

            etype = evt.get("type")
            if etype == "thread.started":
                conv_id = evt.get("thread_id") or conv_id
                yield sse_pack({"type": "init", "conversation_id": conv_id, "request_id": request_id})
            elif etype == "turn.started":
                yield sse_pack({"type": "status", "text": "Codex 正在分析..."})
            elif etype in ("item.delta", "response.output_text.delta"):
                delta = evt.get("delta") or ""
                if isinstance(delta, dict):
                    delta = delta.get("text") or ""
                if delta:
                    emitted_chunks.append(delta)
                    yield sse_pack({"type": "delta", "text": delta})
            elif etype == "item.completed":
                item = evt.get("item") or {}
                itype = item.get("type")
                if itype in ("agent_message", "message"):
                    text = item.get("text") or ""
                    if not text and isinstance(item.get("content"), list):
                        text = "".join(
                            c.get("text", "") for c in item["content"] if isinstance(c, dict)
                        )
                    if text and not emitted_chunks:
                        emitted_chunks.append(text)
                        yield sse_pack({"type": "delta", "text": text})
                elif itype in ("mcp_tool_call", "command_execution"):
                    yield sse_pack({"type": "status", "text": "Codex 正在检索 Zotero 文库..."})
            elif etype == "error":
                msg = evt.get("message") or ""
                if msg:
                    last_error = msg
            elif etype == "turn.failed":
                err = evt.get("error") or {}
                last_error = err.get("message") or last_error or "Codex 执行失败"

        await proc.wait()
        await asyncio.gather(stderr_task, return_exceptions=True)
        if last_error and not emitted_chunks:
            yield sse_pack({"type": "error", "message": last_error})
        elif proc.returncode != 0 and not emitted_chunks:
            stderr_text = "\n".join(stderr_lines).strip()
            yield sse_pack({
                "type": "error",
                "message": stderr_text or f"Codex 退出异常（代码 {proc.returncode}）。",
            })
        else:
            yield sse_pack({
                "type": "done",
                "conversation_id": conv_id,
                "full_text": "".join(emitted_chunks),
            })
    finally:
        ACTIVE_ABORTS.pop(request_id, None)
        if proc.returncode is None:
            try:
                proc.terminate()
            except Exception:
                pass
        if not stderr_task.done():
            stderr_task.cancel()
            await asyncio.gather(stderr_task, return_exceptions=True)


async def stream_ollama(
    *,
    request_id: str,
    model: str,
    prompt: str,
    conversation_id: str | None,
    page_png: Path | None,
) -> AsyncIterator[bytes]:
    conv_id = conversation_id or f"ollama-{uuid.uuid4().hex[:10]}"
    history = OLLAMA_SESSIONS.setdefault(conv_id, [])
    msg_obj: dict[str, Any] = {"role": "user", "content": prompt}
    if page_png and page_png.is_file():
        msg_obj["images"] = [base64.b64encode(page_png.read_bytes()).decode("ascii")]
    history.append(msg_obj)

    yield sse_pack({"type": "init", "conversation_id": conv_id, "request_id": request_id})
    yield sse_pack({"type": "status", "text": f"正在调用本地 Ollama ({model or 'qwen2.5:3b'})..."})

    emitted_chunks: list[str] = []
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=5.0)) as client:
            async with client.stream(
                "POST",
                f"{OLLAMA_BASE}/api/chat",
                json={
                    "model": model or "qwen2.5:3b",
                    "messages": history,
                    "stream": True,
                    "options": {"num_ctx": 12288},
                },
            ) as resp:
                if resp.status_code != 200:
                    body = (await resp.aread()).decode("utf-8", errors="replace")
                    yield sse_pack({"type": "error", "message": f"Ollama 返回错误 ({resp.status_code})：{body}"})
                    history.pop()
                    return
                async for line in resp.aiter_lines():
                    if not line:
                        continue
                    try:
                        data = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    delta = (data.get("message") or {}).get("content") or ""
                    if delta:
                        emitted_chunks.append(delta)
                        yield sse_pack({"type": "delta", "text": delta})
        full_text = "".join(emitted_chunks)
        history.append({"role": "assistant", "content": full_text})
        yield sse_pack({"type": "done", "conversation_id": conv_id, "full_text": full_text})
    except httpx.ConnectError:
        history.pop()
        yield sse_pack({
            "type": "error",
            "message": "无法连接本地 Ollama（127.0.0.1:11434）。请先启动 Ollama，或顶部切换到「反重力 (agy)」/「Codex」。",
        })
    except Exception as exc:
        history.pop()
        yield sse_pack({"type": "error", "message": f"Ollama 请求失败：{exc}"})


async def health(request: Request) -> JSONResponse:
    ollama_models = await fetch_ollama_models()
    return JSONResponse(
        {
            "status": "ok",
            "version": VERSION,
            "warm_agy": STANDBY_WORKER is not None and STANDBY_WORKER.is_alive(),
            "warm_agy_model": STANDBY_WORKER.model if (STANDBY_WORKER and STANDBY_WORKER.is_alive()) else None,
            "live_agy_sessions": len(AGY_WORKERS),
            "backends": {
                "agy": find_agy_binary() is not None,
                "codex": find_codex_binary() is not None,
                "ollama": len(ollama_models) > 0,
            },
        }
    )


async def models(request: Request) -> JSONResponse:
    ollama_models = await fetch_ollama_models()
    if not ollama_models:
        ollama_models = [{"id": "qwen2.5:3b", "label": "Ollama · qwen2.5:3b (需先启动 Ollama)"}]
    return JSONResponse(
        {
            "agy": AGY_MODELS,
            "codex": CODEX_MODELS,
            "ollama": ollama_models,
            "preferred_agy_model": load_preferred_agy_model(),
        }
    )


async def prewarm(request: Request) -> JSONResponse:
    body, err = await parse_json_object(request)
    if err:
        return err
    raw_model = body.get("model")
    if raw_model is not None and not isinstance(raw_model, str):
        return JSONResponse({"error": "model must be a string"}, status_code=400)
    model = (raw_model or "").strip()
    if model and len(model) <= 80 and all(ch.isalnum() or ch in ("-", "_", ".", ":") for ch in model):
        save_preferred_agy_model(model)
        asyncio.create_task(prewarm_standby(model))
        return JSONResponse({"prewarming": model})
    return JSONResponse({"prewarming": load_preferred_agy_model()})


async def chat(request: Request) -> Response:
    body, err = await parse_json_object(request)
    if err:
        return err

    raw_prompt = body.get("prompt")
    if raw_prompt is not None and not isinstance(raw_prompt, str):
        return JSONResponse({"error": "prompt must be a string"}, status_code=400)
    user_prompt = (raw_prompt or "").strip()
    if not user_prompt:
        return JSONResponse({"error": "prompt is required"}, status_code=400)

    backend = body.get("backend") if body.get("backend") is not None else "agy"
    model = body.get("model") if body.get("model") is not None else ""
    scope = body.get("scope") if body.get("scope") is not None else "paper"
    conversation_id = body.get("conversation_id")
    item_meta = body.get("item") if body.get("item") is not None else {}
    raw_items = body.get("items") if body.get("items") is not None else []
    raw_sys = body.get("custom_system_prompt") if body.get("custom_system_prompt") is not None else ""
    raw_req_id = body.get("request_id")

    if not isinstance(backend, str) or not isinstance(model, str) or not isinstance(scope, str):
        return JSONResponse({"error": "backend, model, and scope must be strings"}, status_code=400)
    if conversation_id is not None and not isinstance(conversation_id, str):
        return JSONResponse({"error": "conversation_id must be a string or null"}, status_code=400)
    if not isinstance(item_meta, dict):
        return JSONResponse({"error": "item must be an object"}, status_code=400)
    if not isinstance(raw_items, list):
        return JSONResponse({"error": "items must be a list"}, status_code=400)
    if not isinstance(raw_sys, str):
        return JSONResponse({"error": "custom_system_prompt must be a string"}, status_code=400)
    if raw_req_id is not None and not isinstance(raw_req_id, str):
        return JSONResponse({"error": "request_id must be a string"}, status_code=400)

    backend = backend or "agy"
    scope = scope or "paper"
    conversation_id = conversation_id or None
    custom_system_prompt = raw_sys.strip()
    include_page_image = bool(body.get("include_page_image"))
    request_id = raw_req_id or uuid.uuid4().hex[:12]

    full_text = ""
    current_page_text = ""
    page_png: Path | None = None
    page_num: int | None = None
    compare_docs: list[dict[str, Any]] = []

    if scope == "compare" and isinstance(raw_items, list):
        for entry in raw_items[:6]:
            if not isinstance(entry, dict):
                continue
            pdf_path = entry.get("pdf_path") or ""
            extracted = ""
            if pdf_path:
                try:
                    _, extracted, _ = await asyncio.to_thread(
                        extract_pdf_to_cache,
                        pdf_path,
                        entry,
                    )
                except Exception:
                    extracted = ""
            compare_docs.append(
                {
                    "key": entry.get("key") or "",
                    "title": entry.get("title") or "",
                    "authors": entry.get("authors") or "",
                    "year": entry.get("year") or "",
                    "text": extracted,
                }
            )
    elif scope == "paper":
        pdf_path = item_meta.get("pdf_path") or ""
        try:
            _, full_text, current_page_text = await asyncio.to_thread(
                extract_pdf_to_cache,
                pdf_path,
                item_meta,
            )
        except Exception:
            full_text, current_page_text = "", ""

        if include_page_image and pdf_path:
            try:
                page_png, page_num = await asyncio.to_thread(
                    render_pdf_page_png,
                    pdf_path,
                    item_meta.get("page_index"),
                    item_meta,
                )
            except Exception:
                page_png, page_num = None, None

    if backend == "agy":
        gen = stream_agy(
            request_id=request_id,
            model=model,
            user_prompt=user_prompt,
            scope=scope,
            conversation_id=conversation_id,
            item_meta=item_meta,
            full_text=full_text,
            current_page_text=current_page_text,
            page_png=page_png,
            page_num=page_num,
            custom_system_prompt=custom_system_prompt,
            compare_docs=compare_docs,
        )
    elif backend == "codex":
        final_prompt = build_prompt(
            backend="codex",
            user_prompt=user_prompt,
            scope=scope,
            is_new_conversation=(conversation_id is None),
            item_meta=item_meta,
            full_text=full_text,
            current_page_text=current_page_text,
            page_png=page_png,
            page_num=page_num,
            custom_system_prompt=custom_system_prompt,
            compare_docs=compare_docs,
        )
        gen = stream_codex(
            request_id=request_id,
            model=model,
            prompt=final_prompt,
            conversation_id=conversation_id,
            page_png=page_png,
            page_num=page_num,
        )
    elif backend == "ollama":
        # In-memory OLLAMA_SESSIONS resets on bridge restart; treat missing session
        # as a fresh conversation so PDF / compare context is re-injected cleanly.
        is_new_ollama = (not conversation_id) or (conversation_id not in OLLAMA_SESSIONS)
        final_prompt = build_prompt(
            backend="ollama",
            user_prompt=user_prompt,
            scope=scope,
            is_new_conversation=is_new_ollama,
            item_meta=item_meta,
            full_text=full_text,
            current_page_text=current_page_text,
            page_png=page_png,
            page_num=page_num,
            custom_system_prompt=custom_system_prompt,
            compare_docs=compare_docs,
        )
        gen = stream_ollama(
            request_id=request_id,
            model=model,
            prompt=final_prompt,
            conversation_id=conversation_id,
            page_png=page_png,
        )
    else:
        async def bad_backend() -> AsyncIterator[bytes]:
            yield sse_pack({"type": "error", "message": f"未知后端：{backend}"})

        gen = bad_backend()

    return StreamingResponse(
        gen,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


async def abort_request(request: Request) -> JSONResponse:
    body, err = await parse_json_object(request)
    if err:
        return err
    request_id = body.get("request_id") or ""
    if not isinstance(request_id, str):
        return JSONResponse({"error": "request_id must be a string"}, status_code=400)
    fn = ACTIVE_ABORTS.get(request_id)
    if fn:
        try:
            await fn()
            return JSONResponse({"aborted": True})
        except Exception as exc:
            return JSONResponse({"aborted": False, "error": str(exc)})
    return JSONResponse({"aborted": False})


def history_file_path(session_key: str) -> Path:
    raw = (session_key or "__default__").strip()
    safe = "".join(ch for ch in raw if ch.isalnum() or ch in ("-", "_"))[:48]
    if not safe:
        safe = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]
    return HISTORY_DIR / f"{safe}.json"


async def get_history(request: Request) -> JSONResponse:
    key = request.query_params.get("key") or "__default__"
    path = history_file_path(key)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return JSONResponse(
                    {
                        "key": key,
                        "conversationIds": data.get("conversationIds")
                        or {"agy": None, "codex": None, "ollama": None},
                        "messages": data.get("messages") or [],
                    }
                )
        except Exception:
            pass
    return JSONResponse(
        {
            "key": key,
            "conversationIds": {"agy": None, "codex": None, "ollama": None},
            "messages": [],
        }
    )


async def save_history(request: Request) -> JSONResponse:
    body, err = await parse_json_object(request)
    if err:
        return err
    key = body.get("key") if body.get("key") is not None else "__default__"
    if not isinstance(key, str):
        return JSONResponse({"error": "key must be a string"}, status_code=400)
    key = key or "__default__"
    raw_cids = body.get("conversationIds")
    if raw_cids is not None and not isinstance(raw_cids, dict):
        return JSONResponse({"error": "conversationIds must be an object"}, status_code=400)
    raw_msgs = body.get("messages")
    if raw_msgs is not None and not isinstance(raw_msgs, list):
        return JSONResponse({"error": "messages must be a list"}, status_code=400)

    path = history_file_path(key)
    payload = {
        "key": key,
        "updatedAt": int(time.time()),
        "conversationIds": raw_cids or {"agy": None, "codex": None, "ollama": None},
        "messages": (raw_msgs or [])[-120:],
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    return JSONResponse({"saved": True, "key": key, "count": len(payload["messages"])})


async def delete_history(request: Request) -> JSONResponse:
    key = request.query_params.get("key") or ""
    if not key:
        try:
            body = await request.json()
            key = body.get("key") or ""
        except Exception:
            key = ""
    if key:
        path = history_file_path(key)
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                cids = (data.get("conversationIds") or {}).values()
                for cid in cids:
                    if cid and cid in AGY_WORKERS:
                        w = AGY_WORKERS.pop(cid)
                        await w.terminate()
                    if cid and cid in OLLAMA_SESSIONS:
                        OLLAMA_SESSIONS.pop(cid, None)
            except Exception:
                pass
            try:
                path.unlink()
            except Exception:
                pass
    return JSONResponse({"deleted": True, "key": key})


async def reset_session(request: Request) -> JSONResponse:
    body, err = await parse_json_object(request)
    if err:
        return err
    conv_id = body.get("conversation_id") or ""
    if not isinstance(conv_id, str):
        return JSONResponse({"error": "conversation_id must be a string"}, status_code=400)
    if conv_id and conv_id in AGY_WORKERS:
        worker = AGY_WORKERS.pop(conv_id)
        await worker.terminate()
    if conv_id and conv_id in OLLAMA_SESSIONS:
        OLLAMA_SESSIONS.pop(conv_id, None)
    return JSONResponse({"reset": True})


async def get_storage(request: Request) -> JSONResponse:
    pdf_files = list(CACHE_DIR.glob("*.md")) if CACHE_DIR.is_dir() else []
    img_files = list(PAGE_IMG_DIR.glob("*.png")) if PAGE_IMG_DIR.is_dir() else []
    hist_files = list(HISTORY_DIR.glob("*.json")) if HISTORY_DIR.is_dir() else []

    pdf_bytes = sum(p.stat().st_size for p in pdf_files if p.is_file())
    img_bytes = sum(p.stat().st_size for p in img_files if p.is_file())
    hist_bytes = sum(p.stat().st_size for p in hist_files if p.is_file())

    return JSONResponse(
        {
            "pdf_cache_count": len(pdf_files),
            "pdf_cache_bytes": pdf_bytes,
            "page_image_count": len(img_files),
            "page_image_bytes": img_bytes,
            "history_count": len(hist_files),
            "history_bytes": hist_bytes,
            "total_bytes": pdf_bytes + img_bytes + hist_bytes,
        }
    )


async def clear_cache(request: Request) -> JSONResponse:
    cleared_pdfs = 0
    cleared_imgs = 0
    freed_bytes = 0

    if CACHE_DIR.is_dir():
        for p in CACHE_DIR.glob("*.md"):
            if p.is_file():
                try:
                    freed_bytes += p.stat().st_size
                    p.unlink()
                    cleared_pdfs += 1
                except Exception:
                    pass

    if PAGE_IMG_DIR.is_dir():
        for p in PAGE_IMG_DIR.glob("*.png"):
            if p.is_file():
                try:
                    freed_bytes += p.stat().st_size
                    p.unlink()
                    cleared_imgs += 1
                except Exception:
                    pass

    return JSONResponse(
        {
            "cleared_pdf_caches": cleared_pdfs,
            "cleared_page_images": cleared_imgs,
            "freed_bytes": freed_bytes,
        }
    )


@contextlib.asynccontextmanager
async def lifespan(_app: Starlette):
    asyncio.create_task(prewarm_standby(load_preferred_agy_model()))
    try:
        yield
    finally:
        global STANDBY_WORKER
        if STANDBY_WORKER:
            await STANDBY_WORKER.terminate()
            STANDBY_WORKER = None
        for worker in list(AGY_WORKERS.values()):
            await worker.terminate()
        AGY_WORKERS.clear()


app = Starlette(
    routes=[
        Route("/api/health", health, methods=["GET"]),
        Route("/api/models", models, methods=["GET"]),
        Route("/api/prewarm", prewarm, methods=["POST"]),
        Route("/api/chat", chat, methods=["POST"]),
        Route("/api/abort", abort_request, methods=["POST"]),
        Route("/api/reset", reset_session, methods=["POST"]),
        Route("/api/history", get_history, methods=["GET"]),
        Route("/api/history", save_history, methods=["POST"]),
        Route("/api/history", delete_history, methods=["DELETE"]),
        Route("/api/storage", get_storage, methods=["GET"]),
        Route("/api/cache/clear", clear_cache, methods=["POST"]),
    ],
    lifespan=lifespan,
)

app.add_middleware(LocalSecurityMiddleware)


if __name__ == "__main__":
    log_path = BASE_DIR / "bridge.log"
    if sys.stdout is None:
        sys.stdout = open(log_path, "a", encoding="utf-8", buffering=1)
    if sys.stderr is None:
        sys.stderr = open(log_path, "a", encoding="utf-8", buffering=1)
    uvicorn.run(app, host=HOST, port=PORT, log_config=None, access_log=False)
