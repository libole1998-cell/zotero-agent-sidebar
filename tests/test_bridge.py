"""Exercise the bridge in process, without a Zotero profile or model services."""

import importlib.util
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pymupdf
import pytest
from starlette.testclient import TestClient


@pytest.fixture
def server(tmp_path, monkeypatch):
    # server.py creates directories at import time. Redirect __file__ before
    # execution so even those mkdir calls, and all derived paths, use tmp_path.
    source = Path(__file__).resolve().parents[1] / "bridge" / "server.py"
    spec = importlib.util.spec_from_file_location("bridge_server", source)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setattr(module, "__file__", str(tmp_path / "server.py"))
    spec.loader.exec_module(module)
    assert module.BASE_DIR == tmp_path.resolve()

    monkeypatch.setattr(module, "prewarm_standby", AsyncMock(return_value=None))
    monkeypatch.setattr(module, "find_agy_binary", Mock(return_value=None))
    monkeypatch.setattr(module, "find_codex_binary", Mock(return_value=None))
    monkeypatch.setattr(module, "fetch_ollama_models", AsyncMock(return_value=[]))
    for backend in ("agy", "codex", "ollama"):
        unexpected = AssertionError(f"Unexpected call to {backend}")
        monkeypatch.setattr(module, f"stream_{backend}", Mock(side_effect=unexpected))
    return module


@pytest.fixture
def client(server):
    # Enter the lifespan only after replacing startup prewarming.
    with TestClient(server.app, base_url=f"http://{server.HOST}:{server.PORT}") as client:
        yield client


@pytest.mark.parametrize(
    ("headers", "reason"),
    [
        ({"Host": "localhost.example.org:23120"}, "Forbidden host"),
        ({"Host": "127.0.0.1:9999"}, "Forbidden host"),
        ({"Origin": "http://localhost:23120"}, "Forbidden cross-site origin"),
        ({"Origin": "https://example.org"}, "Forbidden cross-site origin"),
        ({"Origin": "null"}, "Forbidden cross-site origin"),
    ],
    ids=["untrusted-host", "wrong-port", "http-origin", "https-origin", "null-origin"],
)
@pytest.mark.parametrize("method", ["GET", "OPTIONS"])
def test_security_rejects_untrusted_requests(client, server, method, headers, reason):
    response = client.request(method, "/api/health", headers=headers)
    assert response.status_code == 403
    assert response.json()["error"].startswith(reason)
    assert "access-control-allow-origin" not in response.headers
    server.fetch_ollama_models.assert_not_called()


@pytest.mark.parametrize(
    ("host", "origin"),
    [
        ("127.0.0.1:23120", None),
        ("LOCALHOST:23120", "chrome://zotero"),
        ("[::1]:23120", "resource://zotero"),
        ("localhost", "moz-extension://test-addon"),
        ("127.0.0.1", "file://"),
    ],
)
def test_security_allows_configured_hosts_and_origins(client, host, origin):
    headers = {"Host": host}
    if origin:
        headers["Origin"] = origin
    response = client.get("/api/health", headers=headers)
    assert response.status_code == 200
    if origin:
        assert response.headers["access-control-allow-origin"] == origin
        assert "Origin" in response.headers["vary"]
    else:
        assert "access-control-allow-origin" not in response.headers


def test_security_preflight(client):
    response = client.options(
        "/api/chat",
        headers={
            "Origin": "chrome://zotero",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Content-Type",
        },
    )
    assert response.status_code == 204
    assert response.content == b""
    assert response.headers["access-control-allow-origin"] == "chrome://zotero"
    methods = response.headers["access-control-allow-methods"].split(",")
    assert {m.strip() for m in methods} == {"GET", "POST", "DELETE", "OPTIONS"}
    assert response.headers["access-control-allow-headers"].lower() == "content-type"


def test_health_reports_backend_availability_and_warm_model(client, server):
    server.find_agy_binary.return_value = "mock-agy"
    server.fetch_ollama_models.return_value = [{"id": "local"}]
    worker = Mock(model="warm-model", terminate=AsyncMock())
    worker.is_alive.return_value = True
    server.STANDBY_WORKER = worker

    response = client.get("/api/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert data["version"] == server.VERSION
    assert data["backends"] == {"agy": True, "codex": False, "ollama": True}
    assert data["warm_agy"] is True
    assert data["warm_agy_model"] == worker.model
    assert data["live_agy_sessions"] == 0


def test_models_uses_fallback_only_when_ollama_is_unavailable(client, server):
    response = client.get("/api/models")
    assert response.status_code == 200
    data = response.json()
    assert data["preferred_agy_model"] == server.DEFAULT_AGY_MODEL
    assert server.DEFAULT_AGY_MODEL in {model["id"] for model in data["agy"]}
    assert "default" in {model["id"] for model in data["codex"]}
    assert [model["id"] for model in data["ollama"]] == ["qwen2.5:3b"]

    models = [{"id": "test:1", "label": "Ollama · test:1"}]
    server.fetch_ollama_models.return_value = models
    assert client.get("/api/models").json()["ollama"] == models


def test_prewarm_persists_trimmed_model_and_schedules_worker(client, server):
    server.prewarm_standby.assert_called_once_with(server.DEFAULT_AGY_MODEL)
    server.prewarm_standby.reset_mock()
    model = "test-model_2.0:local"
    response = client.post("/api/prewarm", json={"model": f"  {model}  "})
    assert response.status_code == 200
    assert response.json() == {"prewarming": model}
    assert client.get("/api/models").json()["preferred_agy_model"] == model
    server.prewarm_standby.assert_awaited_once_with(model)


@pytest.mark.parametrize(
    "model", ["  ", "bad model", "../model", "x" * 81],
    ids=["blank", "space", "slash", "too-long"],
)
def test_invalid_prewarm_keeps_existing_preference(client, server, model):
    server.save_preferred_agy_model("previous")
    server.prewarm_standby.reset_mock()
    response = client.post("/api/prewarm", json={"model": model})
    assert response.status_code == 200
    assert response.json() == {"prewarming": "previous"}
    assert server.load_preferred_agy_model() == "previous"
    server.prewarm_standby.assert_not_called()


def test_history_create_read_update_and_delete(client, server):
    url = "/api/history"
    key = "PAPER_1"
    params = {"key": key}
    empty = {
        "key": key,
        "messages": [],
        "conversationIds": {"agy": None, "codex": None, "ollama": None},
    }
    assert client.get(url, params=params).json() == empty

    payload = {
        "key": key,
        "messages": [{"role": "user", "text": "解释公式 α"}],
        "conversationIds": {"agy": "a1", "codex": "c1", "ollama": "o1"},
    }
    saved = client.post(url, json=payload)
    assert saved.status_code == 200
    assert saved.json() == {"saved": True, "key": key, "count": 1}
    assert client.get(url, params=params).json() == payload
    assert client.get(url, params={"key": "PAPER_2"}).json()["messages"] == []

    payload["messages"].append({"role": "assistant", "text": "Answer"})
    assert client.post(url, json=payload).json()["count"] == 2
    assert client.get(url, params=params).json() == payload

    worker = Mock(terminate=AsyncMock())
    server.AGY_WORKERS["a1"] = worker
    server.OLLAMA_SESSIONS["o1"] = []
    deleted = client.delete(url, params=params)
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "key": key}
    assert client.get(url, params=params).json() == empty
    assert not server.history_file_path(key).exists()
    worker.terminate.assert_awaited_once_with()
    assert "a1" not in server.AGY_WORKERS
    assert "o1" not in server.OLLAMA_SESSIONS


def test_history_limits_messages_and_keeps_files_inside_history_dir(client, server):
    key = "../test/paper-1"
    messages = [{"role": "user", "text": str(i)} for i in range(123)]
    result = client.post("/api/history", json={"key": key, "messages": messages})
    assert result.json()["count"] == 120
    path = server.history_file_path(key)
    assert path.parent == server.HISTORY_DIR
    assert path.is_file()
    data = client.get("/api/history", params={"key": key}).json()
    assert data["messages"] == messages[-120:]
    assert client.request("DELETE", "/api/history", json={"key": key}).json()["deleted"]
    assert not path.exists()


@pytest.fixture
def pdf(tmp_path):
    path = tmp_path / "Example.PDF"
    with pymupdf.open() as doc:
        # At 150 dpi these pages are 300 and 450 pixels wide.
        for width, text in [(144, "First page"), (216, "Second page")]:
            page = doc.new_page(width=width, height=72)
            page.insert_text((12, 30), text)
        doc.save(str(path))
    return str(path)


def test_validate_pdf_path_requires_existing_pdf_file(server, tmp_path, pdf):
    assert server.validate_pdf_path(pdf) == Path(pdf)
    other = tmp_path / "other.txt"
    other.write_text("Not a PDF", encoding="utf-8")
    directory = tmp_path / "folder.pdf"
    directory.mkdir()
    for path in ["", tmp_path / "missing.pdf", other, directory]:
        assert server.validate_pdf_path(str(path)) is None
    assert server.extract_pdf_to_cache(str(other), {}) == (None, "", "")
    assert server.render_pdf_page_png(str(other), 0, {}) == (None, None)


def test_extract_pdf_caches_full_text_and_reselects_page(server, pdf, monkeypatch):
    item = {"key": "../ABC_1", "title": "Example study", "page_index": 0}
    path, full, current = server.extract_pdf_to_cache(pdf, item)
    assert path.parent == server.CACHE_DIR
    assert path.name.startswith("ABC_1_") and path.suffix == ".md"
    assert path.read_text(encoding="utf-8") == full
    assert full.startswith("# Example study\n")
    assert "Total Pages: 2" in full
    assert "## Page 1\nFirst page" in full
    assert "## Page 2\nSecond page" in full
    assert current == "## Page 1\nFirst page"

    # Cache hits must work without reopening the PDF.
    monkeypatch.setattr(pymupdf, "open", Mock(side_effect=AssertionError("cache miss")))
    for index, expected in [(0, current), (1, "## Page 2\nSecond page"), (2, "")]:
        item["page_index"] = index
        assert server.extract_pdf_to_cache(pdf, item) == (path, full, expected)


@pytest.mark.parametrize(
    ("index", "number", "width"),
    [(None, 1, 300), (-1, 1, 300), (0, 1, 300), (1, 2, 450), (20, 2, 450)],
)
def test_render_pdf_page_png_clamps_index_and_uses_150_dpi(
    server, pdf, index, number, width
):
    path, page_number = server.render_pdf_page_png(pdf, index, {"key": "../A-1"})
    assert page_number == number
    assert path.parent == server.PAGE_IMG_DIR
    assert path.name.startswith(f"A-1_p{number}_")
    assert path.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
    image = pymupdf.Pixmap(str(path))
    assert (image.width, image.height) == (width, 150)


def test_render_pdf_page_png_reuses_cache_and_prunes_old_images(server, pdf, monkeypatch):
    monkeypatch.setattr(server, "MAX_CACHED_PAGE_IMAGES", 1)
    first, _ = server.render_pdf_page_png(pdf, 0, {})
    # Set a clearly older timestamp to avoid sleeps or filesystem clock races.
    os.utime(first, (1_000_000_000, 1_000_000_000))
    modified = first.stat().st_mtime_ns
    assert server.render_pdf_page_png(pdf, 0, {}) == (first, 1)
    assert first.stat().st_mtime_ns == modified

    second, _ = server.render_pdf_page_png(pdf, 1, {})
    assert second.is_file()
    assert not first.exists()


@pytest.fixture
def prompt_args():
    return {
        "backend": "agy",
        "scope": "paper",
        "is_new_conversation": True,
        "user_prompt": "What changed?",
        "item_meta": {"key": "ABC1", "title": "Study", "page_index": 1},
        "full_text": "Paper introduction",
        "current_page_text": "Page details",
    }


@pytest.mark.parametrize(
    ("backend", "limit"), [("agy", 65_000), ("codex", 65_000), ("ollama", 10_000)]
)
def test_build_prompt_limits_full_paper_by_backend(server, prompt_args, backend, limit):
    prompt_args.update(backend=backend, full_text="x" * limit + "OVERFLOW")
    prompt = server.build_prompt(**prompt_args)
    assert "Study" in prompt
    assert "第 2 页" in prompt
    assert "<paper_text>\n" + "x" * limit + "\n</paper_text>" in prompt
    assert "OVERFLOW" not in prompt
    assert prompt.endswith("What changed?")


def test_build_prompt_selection_and_follow_up(server, prompt_args):
    prompt_args["item_meta"]["selected_text"] = "  Selected result  "
    prompt = server.build_prompt(**prompt_args)
    assert "<paper_head>\nPaper introduction\n</paper_head>" in prompt
    assert "<current_page>\nPage details\n</current_page>" in prompt
    assert "> Selected result\n" in prompt
    assert "<paper_text>" not in prompt

    prompt_args["is_new_conversation"] = False
    follow_up = server.build_prompt(**prompt_args)
    assert "Paper introduction" not in follow_up
    assert "Page details" in follow_up
    assert "> Selected result" in follow_up
    assert follow_up.endswith("What changed?")


@pytest.mark.parametrize("backend", ["agy", "codex", "ollama"])
def test_build_prompt_page_image_instructions(server, prompt_args, backend, tmp_path):
    image = tmp_path / "page.png"
    prompt_args.update(backend=backend, page_png=image, page_num=2)
    prompt = server.build_prompt(**prompt_args)
    assert "截图（第 2 页）" in prompt
    assert "<current_page>\nPage details\n</current_page>" in prompt
    if backend == "agy":
        assert str(image) in prompt
        assert "read_file" in prompt
    else:
        assert str(image) not in prompt
        assert "read_file" not in prompt


@pytest.mark.parametrize("new", [True, False])
def test_build_prompt_library_omits_pdf_text(server, prompt_args, new):
    prompt_args.update(scope="library", is_new_conversation=new)
    prompt_args["item_meta"]["selected_text"] = "Highlighted phrase"
    prompt = server.build_prompt(**prompt_args)
    assert ("MCP" in prompt) == new
    assert ("ABC1" in prompt) == new
    assert "> Highlighted phrase" in prompt
    assert "Paper introduction" not in prompt
    assert "Page details" not in prompt
    assert prompt.endswith("What changed?")


@pytest.mark.parametrize(
    "body",
    [{}, {"prompt": None}, {"prompt": ""}, {"prompt": " \t\n"}],
    ids=["missing", "null", "empty", "whitespace"],
)
def test_chat_requires_nonblank_prompt(client, body):
    response = client.post("/api/chat", json=body)
    assert response.status_code == 400
    assert response.json() == {"error": "prompt is required"}


def test_chat_unknown_backend_returns_sse_error(client):
    response = client.post("/api/chat", json={"prompt": "Hello", "backend": "unknown"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.text.startswith("data: ") and response.text.endswith("\n\n")
    event = json.loads(response.text.removeprefix("data: "))
    assert event["type"] == "error"
    assert "unknown" in event["message"]


def test_chat_passes_paper_and_image_to_backend(client, server, pdf, monkeypatch):
    async def fake_codex(**kwargs):
        assert kwargs["prompt"].endswith("What changed?")
        assert "<current_page>\n## Page 2\nSecond page\n</current_page>" in kwargs["prompt"]
        assert kwargs["page_num"] == 2
        assert kwargs["page_png"].is_file()
        yield server.sse_pack({"type": "done", "full_text": "Test answer"})

    monkeypatch.setattr(server, "stream_codex", fake_codex)
    payload = {
        "backend": "codex",
        "prompt": " What changed? ",
        "include_page_image": True,
        "item": {"pdf_path": pdf, "page_index": 1},
    }
    response = client.post("/api/chat", json=payload)
    assert response.status_code == 200
    assert json.loads(response.text.removeprefix("data: ")) == {
        "type": "done",
        "full_text": "Test answer",
    }


@pytest.mark.parametrize(
    ("endpoint", "raw_body"),
    [
        ("/api/chat", b"not-json"),
        ("/api/chat", b"[]"),
        ("/api/chat", b'{"prompt": 123}'),
        ("/api/chat", b'{"prompt": "hi", "item": "bad"}'),
        ("/api/chat", b'{"prompt": "hi", "items": "bad"}'),
        ("/api/prewarm", b'{"model": 123}'),
        ("/api/history", b'{"key": "K1", "messages": "bad"}'),
        ("/api/abort", b'{"request_id": 99}'),
        ("/api/reset", b'{"conversation_id": 99}'),
    ],
)
def test_endpoints_return_400_on_malformed_json_or_types(client, endpoint, raw_body):
    response = client.post(
        endpoint, content=raw_body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 400
    assert "error" in response.json()


def test_ollama_reinjects_pdf_context_when_session_missing_after_restart(
    client, server, pdf, monkeypatch
):
    captured = {}

    async def fake_ollama(**kwargs):
        captured.update(kwargs)
        yield server.sse_pack({"type": "done", "full_text": "Recovered"})

    monkeypatch.setattr(server, "stream_ollama", fake_ollama)
    response = client.post(
        "/api/chat",
        json={
            "backend": "ollama",
            "prompt": "Summarize",
            "conversation_id": "ollama-stale-from-before-restart",
            "item": {"title": "Study", "pdf_path": pdf},
        },
    )
    assert response.status_code == 200
    assert "<paper_text>" in captured["prompt"]
    assert "First page" in captured["prompt"]


def test_compare_scope_and_custom_system_prompt(client, server, pdf, tmp_path, monkeypatch):
    pdf2 = tmp_path / "Second.pdf"
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((12, 30), "Second paper core equation")
        doc.save(str(pdf2))

    captured = {}

    async def fake_codex(**kwargs):
        captured.update(kwargs)
        yield server.sse_pack({"type": "done", "full_text": "Compared"})

    monkeypatch.setattr(server, "stream_codex", fake_codex)
    response = client.post(
        "/api/chat",
        json={
            "backend": "codex",
            "scope": "compare",
            "prompt": "Compare both",
            "custom_system_prompt": "Focus on boundary conditions",
            "items": [
                {"key": "P1", "title": "Paper One", "authors": "Alice", "year": "2024", "pdf_path": pdf},
                {"key": "P2", "title": "Paper Two", "authors": "Bob", "year": "2025", "pdf_path": str(pdf2)},
                {"key": "P3", "title": "Metadata Only", "authors": "Carol", "year": "2023", "pdf_path": ""},
            ],
        },
    )
    assert response.status_code == 200
    prompt = captured["prompt"]
    assert "Focus on boundary conditions" in prompt
    assert 'index="1" title="Paper One"' in prompt
    assert "First page" in prompt
    assert 'index="2" title="Paper Two"' in prompt
    assert "Second paper core equation" in prompt
    assert 'index="3" title="Metadata Only"' in prompt
    assert "无本地 PDF 全文" in prompt


def test_storage_and_clear_cache_preserves_history(client, server, pdf):
    server.extract_pdf_to_cache(pdf, {"key": "K1", "title": "T1"})
    server.render_pdf_page_png(pdf, 0, {"key": "K1"})
    client.post("/api/history", json={"key": "K1", "messages": [{"role": "user", "text": "hi"}]})

    before = client.get("/api/storage").json()
    assert before["pdf_cache_count"] == 1
    assert before["page_image_count"] == 1
    assert before["history_count"] == 1
    assert before["total_bytes"] > 0

    cleared = client.post("/api/cache/clear").json()
    assert cleared["cleared_pdf_caches"] == 1
    assert cleared["cleared_page_images"] == 1
    assert cleared["freed_bytes"] > 0

    after = client.get("/api/storage").json()
    assert after["pdf_cache_count"] == 0
    assert after["page_image_count"] == 0
    assert after["history_count"] == 1
    assert client.get("/api/history", params={"key": "K1"}).json()["messages"] == [
        {"role": "user", "text": "hi"}
    ]
