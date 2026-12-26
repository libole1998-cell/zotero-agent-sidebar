"""Package approved plugin/ assets into a versioned Zotero .xpi archive."""

import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent
PLUGIN_DIR = ROOT / "plugin"

ALLOWED_TOP_LEVEL = {"manifest.json", "bootstrap.js", "icons", "lib", "locale"}


def build() -> Path:
    manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
    version = manifest.get("version", "1.0.0")
    out_xpi = ROOT / f"zotero-agent-sidebar-{version}.xpi"

    with zipfile.ZipFile(out_xpi, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(PLUGIN_DIR.rglob("*")):
            if file_path.is_symlink():
                raise ValueError(f"Refusing to package symlink inside plugin/: {file_path}")
            if not file_path.is_file():
                continue
            rel = file_path.relative_to(PLUGIN_DIR)
            if rel.parts[0] not in ALLOWED_TOP_LEVEL:
                continue
            if any(part.startswith(".") or part == "__pycache__" for part in rel.parts):
                continue
            zf.write(file_path, rel.as_posix())
    print(f"Built XPI: {out_xpi} ({out_xpi.stat().st_size} bytes)")
    return out_xpi


if __name__ == "__main__":
    build()
