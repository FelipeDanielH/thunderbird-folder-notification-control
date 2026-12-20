#!/usr/bin/env python3
"""Build the installable MailExtension from its source and configuration."""
import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
MANIFEST = ROOT / "extension" / "manifest.json"
FILES = (
    "manifest.json",
    "schema.json",
    "options.html",
    "options.js",
    "options.css",
)
ALLOWED_RULE_KEYS = {"folderURI", "serverType", "hostname", "path", "name"}


def load_config(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(config, dict):
        raise SystemExit("Configuration must be a JSON object")
    rules = config.get("defaultSelectedFolders", [])
    if not isinstance(rules, list):
        raise SystemExit("defaultSelectedFolders must be an array")
    for index, rule in enumerate(rules):
        if not isinstance(rule, dict) or not rule:
            raise SystemExit(f"defaultSelectedFolders[{index}] must be a non-empty object")
        unknown = set(rule) - ALLOWED_RULE_KEYS
        if unknown:
            raise SystemExit(
                f"defaultSelectedFolders[{index}] has unknown keys: {sorted(unknown)}"
            )
        for key, value in rule.items():
            if not isinstance(value, str) or not value:
                raise SystemExit(
                    f"defaultSelectedFolders[{index}].{key} must be a non-empty string"
                )
    return {"defaultSelectedFolders": rules}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--config",
        type=Path,
        default=ROOT / "config" / "default.json",
        help="Installation preset JSON (default: config/default.json, no selected folders)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Output XPI path (default: dist/folder-notification-control-<version>.xpi)",
    )
    args = parser.parse_args()
    config_path = args.config
    if not config_path.is_absolute():
        candidate = (Path.cwd() / config_path)
        config_path = candidate if candidate.exists() else (ROOT / config_path)
    config = load_config(config_path)

    version = json.loads(MANIFEST.read_text(encoding="utf-8"))["version"]
    output = (
        args.output
        if args.output
        else ROOT / "dist" / f"folder-notification-control-{version}.xpi"
    )

    # The installation defaults are compiled with the generic Experiment code
    # so the startup observer is registered synchronously without loading a
    # second file. No installation-specific text enters extension/api.js.
    defaults = (
        "const installationDefaults = "
        + json.dumps(config, ensure_ascii=False, separators=(",", ":"))
        + ";\n"
    )
    api = (
        "(function () {\n"
        + defaults
        + (ROOT / "extension" / "api.js").read_text(encoding="utf-8")
        + "}).call(this);\n"
    )

    files = {
        name: (ROOT / "extension" / name).read_bytes()
        for name in FILES
    }
    files["api.js"] = api.encode("utf-8")

    output.parent.mkdir(exist_ok=True)
    with ZipFile(output, "w") as archive:
        for name, data in files.items():
            info = ZipInfo(name, (2026, 12, 19, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            archive.writestr(info, data)
    print(output)


if __name__ == "__main__":
    main()
