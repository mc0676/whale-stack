#!/usr/bin/env python3
"""Rapid idempotent deployer from whale-stack source into any dsh-to-qq environment (WSL or local Linux)."""
import argparse
import base64
import hashlib
import json
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
PATCH_REL = pathlib.Path("packaging/patches/dsh-onebot-qq@0.11.3.patch")

REMOTE_DEPLOY_CODE = r"""
import base64, hashlib, json, os, pathlib, shutil, subprocess, sys

cfg = d["opts"]
gw_dir = pathlib.Path(cfg["gateway_dir"])
dsh_home = pathlib.Path(cfg["dsh_home"])
files = d["files"]
patch_bytes = base64.b64decode(d["patch_b64"])

lock_path = gw_dir / "package-lock.json"
old_lock = hashlib.sha256(lock_path.read_bytes()).hexdigest() if lock_path.is_file() else ""

written = 0
for rel, b64 in files.items():
    if rel.startswith("gw/"):
        dest = gw_dir / rel[3:]
    elif rel.startswith("dsh/"):
        dest = dsh_home / rel[4:]
    else:
        raise ValueError(f"unexpected target key: {rel}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    raw = base64.b64decode(b64)
    if dest.is_file() and dest.read_bytes() == raw:
        continue
    dest.write_bytes(raw)
    dest.chmod(0o755 if dest.suffix in (".py", ".mjs", ".sh") else 0o644)
    written += 1

mem_pkg = dsh_home / "plugins" / "dsh-whale-memory" / "package.json"
mem_pkg.parent.mkdir(parents=True, exist_ok=True)
mem_pkg_body = json.dumps({
    "name": "dsh-whale-memory",
    "version": "0.1.0",
    "private": True,
    "type": "module",
    "main": "lib/index.js",
}, indent=2) + "\n"
if not mem_pkg.is_file() or mem_pkg.read_text("utf8", errors="replace") != mem_pkg_body:
    mem_pkg.write_text(mem_pkg_body, encoding="utf8")

new_lock = hashlib.sha256(lock_path.read_bytes()).hexdigest() if lock_path.is_file() else ""
npm_status = "skipped"
if not cfg["skip_npm"] and (old_lock != new_lock or not (gw_dir / "node_modules").is_dir()):
    cmd = ["npm", "ci", "--omit=dev", "--no-audit", "--no-fund"]
    if cfg["offline"]:
        cmd.append("--offline")
    subprocess.run(cmd, cwd=str(gw_dir), check=True)
    npm_status = "installed"

ob_dir = dsh_home / "profiles" / "web" / "node_modules" / "dsh-onebot-qq"
patch_status = "skipped_missing"
if ob_dir.is_dir():
    pkg_file = ob_dir / "package.json"
    ver = ""
    if pkg_file.is_file():
        try:
            ver = json.loads(pkg_file.read_text("utf8")).get("version", "")
        except Exception:
            ver = ""
    if ver != "0.11.3":
        patch_status = f"skipped_version_{ver or 'unknown'}"
    else:
        patch_bin = shutil.which("patch")
        if not patch_bin:
            raise RuntimeError("patch command not found in PATH")
        rev = subprocess.run(
            [patch_bin, "-p1", "-R", "--dry-run", "--batch", "-f"],
            cwd=str(ob_dir), input=patch_bytes, capture_output=True
        )
        if rev.returncode == 0:
            patch_status = "already_applied"
        else:
            dry = subprocess.run(
                [patch_bin, "-p1", "--dry-run", "--batch", "-f"],
                cwd=str(ob_dir), input=patch_bytes, capture_output=True
            )
            if dry.returncode != 0:
                print(dry.stdout.decode("utf8", errors="replace"))
                print(dry.stderr.decode("utf8", errors="replace"), file=sys.stderr)
                raise RuntimeError(f"dsh-onebot-qq@0.11.3 patch dry-run failed ({dry.returncode})")
            app = subprocess.run(
                [patch_bin, "-p1", "--batch", "-f"],
                cwd=str(ob_dir), input=patch_bytes, capture_output=True
            )
            if app.returncode != 0:
                print(app.stdout.decode("utf8", errors="replace"))
                print(app.stderr.decode("utf8", errors="replace"), file=sys.stderr)
                raise RuntimeError(f"dsh-onebot-qq@0.11.3 patch apply failed ({app.returncode})")
            patch_status = "applied"
        patches_dir = dsh_home / "profiles" / "web" / "patches"
        patches_dir.mkdir(parents=True, exist_ok=True)
        persisted = patches_dir / "dsh-onebot-qq@0.11.3.patch"
        persisted.write_bytes(patch_bytes)
        persisted.chmod(0o600)

init_results = {}
if cfg["init_config"]:
    tpl = d["templates"]
    def ensure_text(dest: pathlib.Path, content: str, mode: int = 0o644):
        if dest.is_file():
            return "kept"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf8")
        dest.chmod(mode)
        return "created"

    init_results["config.json"] = ensure_text(gw_dir / "config.json", tpl["gateway.example.json"], 0o600)
    dsh_env_text = (
        tpl["dsh.env.example"]
        .replace("/root/.dsh", str(dsh_home))
        .replace("/root/whale-gateway", str(gw_dir))
    )
    init_results["dsh.env"] = ensure_text(dsh_home / "dsh.env", dsh_env_text, 0o600)
    cordis_text = (
        tpl["cordis.example.yml"]
        .replace("<DSH_HOME>", str(dsh_home))
        .replace("<WHALE_GATEWAY_DIR>", str(gw_dir))
    )
    init_results["cordis.patch.yml"] = ensure_text(dsh_home / "profiles" / "web" / "cordis.patch.yml", cordis_text, 0o600)
    init_results["budget.json"] = ensure_text(dsh_home / "memory" / "budget.json", tpl["budget.example.json"], 0o644)
    init_results["vision-models.json"] = ensure_text(dsh_home / "vision-models.json", tpl["vision-models.example.json"], 0o644)
    init_results["persona-card.md"] = ensure_text(
        dsh_home / "persona-card.md",
        "# Starter Persona\n\n你是一个正在本地调试的聊天助手，说话简洁自然。\n",
        0o600,
    )
    init_results["whale-groups.md"] = ensure_text(
        dsh_home / "whale-groups.md",
        "# 群成员\n\n<!-- 启动后可由 whale-groups 或运维脚本自动填充 -->\n",
        0o644,
    )
    mem_db = dsh_home / "memory" / "memory.db"
    if mem_db.is_file():
        init_results["memory.db"] = "kept"
    else:
        mg_py = dsh_home / "memory" / "memory_graph.py"
        if mg_py.is_file():
            env = dict(os.environ, DSH_HOME=str(dsh_home), WHALE_MEMORY_DB=str(mem_db))
            subprocess.run([sys.executable, str(mg_py), "init"], env=env, check=True)
            init_results["memory.db"] = "initialized"
        else:
            init_results["memory.db"] = "skipped_missing_script"

verify_summary = {}
if cfg["verify"]:
    tests = sorted(str(p) for p in (gw_dir / "test").glob("*.test.mjs"))
    if not tests:
        raise RuntimeError(f"no tests found in {gw_dir / 'test'}")
    t_res = subprocess.run(["node", "--test", *tests], cwd=str(gw_dir), capture_output=True, text=True)
    print(t_res.stdout)
    if t_res.stderr:
        print(t_res.stderr, file=sys.stderr)
    if t_res.returncode != 0:
        raise RuntimeError(f"node --test failed ({t_res.returncode})")
    verify_summary["bridge_tests"] = f"PASS ({len(tests)} files)"

    t2i_entry = ob_dir / "lib" / "t2i" / "index.js"
    wqy_font = pathlib.Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc")
    if t2i_entry.is_file() and wqy_font.is_file():
        t2i_js = f'''
import {{ renderTextImage }} from {json.dumps(t2i_entry.as_uri())};
const buf = renderTextImage('测试中文卡片 **粗体** `code`\\n第二行', {{
  title: 'T2I Smoke',
  footerBrand: 'sandbox',
  fontFiles: [{json.dumps(str(wqy_font))}],
  fontFamilies: ['WenQuanYi Zen Hei'],
}});
if (!Buffer.isBuffer(buf) || buf.length < 5000 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {{
  throw new Error('invalid PNG output: ' + (buf?.length ?? 0));
}}
console.log('t2i PNG ok bytes=' + buf.length);
'''
        t2i_res = subprocess.run(
            ["node", "--input-type=module", "-e", t2i_js],
            cwd=str(ob_dir), capture_output=True, text=True
        )
        print(t2i_res.stdout.strip())
        if t2i_res.stderr:
            print(t2i_res.stderr, file=sys.stderr)
        if t2i_res.returncode != 0:
            raise RuntimeError(f"t2i smoke test failed ({t2i_res.returncode})")
        verify_summary["t2i_cjk"] = t2i_res.stdout.strip()
    else:
        verify_summary["t2i_cjk"] = "skipped (t2i or wqy-zenhei missing)"

print(json.dumps({
    "ok": True,
    "total_files": len(files),
    "written": written,
    "npm": npm_status,
    "patch": patch_status,
    "init_config": init_results,
    "verify": verify_summary,
}, ensure_ascii=False))
"""


def collect_payload():
    files = {}

    def add_file(src: pathlib.Path, key: str):
        if src.is_file():
            files[key] = base64.b64encode(src.read_bytes().replace(b"\r\n", b"\n")).decode("ascii")

    def add_glob(src_dir: pathlib.Path, pattern: str, key_prefix: str):
        for p in sorted(src_dir.glob(pattern)):
            if p.is_file():
                add_file(p, f"{key_prefix}/{p.name}")

    add_glob(ROOT / "bridge/src", "*", "gw/src")
    add_glob(ROOT / "bridge/adapters/dsh-bridge-context", "*", "gw/adapters/dsh-bridge-context")
    add_glob(ROOT / "bridge/test", "*.mjs", "gw/test")
    add_file(ROOT / "bridge/package.json", "gw/package.json")
    add_file(ROOT / "bridge/package-lock.json", "gw/package-lock.json")

    add_file(ROOT / "memory/plugin/index.js", "dsh/plugins/dsh-whale-memory/lib/index.js")
    add_file(ROOT / "memory/plugin/memory-tool.mjs", "dsh/plugins/dsh-whale-memory/lib/memory-tool.mjs")
    add_file(ROOT / "memory/memory_graph.py", "dsh/memory/memory_graph.py")
    add_file(ROOT / "memory/privacy_guard.py", "dsh/memory/privacy_guard.py")
    add_file(ROOT / "memory/scan.py", "dsh/memory/scan.py")
    add_file(ROOT / "memory/llm.mjs", "dsh/llm.mjs")
    add_glob(ROOT / "memory/tools", "*.py", "dsh/memory/tools")
    add_glob(ROOT / "memory/tools", "*.mjs", "dsh/memory/tools")

    add_file(ROOT / "tools/vision/see.mjs", "dsh/see.mjs")
    add_file(ROOT / "tools/vision/vision-router.mjs", "dsh/vision-router.mjs")
    add_file(ROOT / "tools/bili/bili-card.mjs", "dsh/scripts/bili-card.mjs")
    add_file(ROOT / "tools/groups/whale-groups/plugin/index.js", "dsh/plugins/dsh-whale-groups/lib/index.js")
    add_file(ROOT / "tools/groups/whale-groups/plugin/package.json", "dsh/plugins/dsh-whale-groups/package.json")
    add_file(ROOT / "tools/groups/whale-qzone/plugin/index.js", "dsh/plugins/dsh-whale-qzone/lib/index.js")
    add_file(ROOT / "tools/groups/whale-qzone/plugin/package.json", "dsh/plugins/dsh-whale-qzone/package.json")

    templates = {}
    for name in (
        "gateway.example.json",
        "cordis.example.yml",
        "dsh.env.example",
        "budget.example.json",
        "vision-models.example.json",
    ):
        tp = ROOT / "contracts" / name
        if tp.is_file():
            templates[name] = tp.read_bytes().replace(b"\r\n", b"\n").decode("utf8")

    patch_path = ROOT / PATCH_REL
    if not patch_path.is_file():
        raise FileNotFoundError(f"missing patch file: {patch_path}")
    patch_b64 = base64.b64encode(patch_path.read_bytes().replace(b"\r\n", b"\n")).decode("ascii")
    return files, templates, patch_b64


def main():
    default_target = "wsl" if os.name == "nt" else "local"
    parser = argparse.ArgumentParser(description="Fast idempotent whale-stack deployer for dsh-to-qq environments.")
    parser.add_argument("--target", choices=("wsl", "local"), default=default_target)
    parser.add_argument("--distro", default="Debian", help="WSL distro name (when --target wsl)")
    parser.add_argument("--gateway-dir", default="/root/whale-gateway")
    parser.add_argument("--dsh-home", default="/root/.dsh")
    parser.add_argument("--verify", action="store_true", help="Run bridge tests and offline t2i CJK check")
    parser.add_argument("--init-config", action="store_true", help="Create missing starter configs and memory.db without overwriting existing ones")
    parser.add_argument("--offline", action="store_true", help="Pass --offline to npm ci")
    parser.add_argument("--skip-npm", action="store_true", help="Skip npm ci")
    args = parser.parse_args()

    files, templates, patch_b64 = collect_payload()
    envelope = {
        "code": REMOTE_DEPLOY_CODE,
        "files": files,
        "templates": templates,
        "patch_b64": patch_b64,
        "opts": {
            "gateway_dir": args.gateway_dir,
            "dsh_home": args.dsh_home,
            "init_config": args.init_config,
            "verify": args.verify,
            "offline": args.offline,
            "skip_npm": args.skip_npm,
        },
    }

    if args.target == "local":
        d = envelope
        exec(compile(REMOTE_DEPLOY_CODE, "<deploy-dshtoqq>", "exec"), {"d": d})
        return 0

    raw = json.dumps(envelope).encode("utf8")
    proc = subprocess.run(
        ["wsl.exe", "-d", args.distro, "-u", "root", "--", "python3", "-c",
         "import json,sys; d=json.loads(sys.stdin.read()); exec(d['code'])"],
        input=raw,
        capture_output=True,
        timeout=120,
    )
    sys.stdout.write(proc.stdout.decode("utf8", errors="replace"))
    if proc.stderr:
        sys.stderr.write(proc.stderr.decode("utf8", errors="replace"))
    return proc.returncode


if __name__ == "__main__":
    sys.exit(main())
