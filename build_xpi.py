"""Package plugin/ directory into a versioned Zotero .xpi archive."""

import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent
PLUGIN_DIR = ROOT / "plugin"


def build() -> Path:
    manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
    version = manifest.get("version", "1.0.0")
    out_xpi = ROOT / f"zotero-agent-sidebar-{version}.xpi"

    with zipfile.ZipFile(out_xpi, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(PLUGIN_DIR.rglob("*")):
            if file_path.is_file():
                arcname = file_path.relative_to(PLUGIN_DIR).as_posix()
                zf.write(file_path, arcname)
    print(f"Built XPI: {out_xpi} ({out_xpi.stat().st_size} bytes)")
    return out_xpi


if __name__ == "__main__":
    build()
