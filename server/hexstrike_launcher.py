#!/usr/bin/env python3
"""Fast launcher for HexStrike AI MCP server (hexstrike_server.py).

Fixes startup timeouts on restricted/free-tier containers (e.g. Render) by:
1. Pre-indexing PATH once in memory (~1ms) so 150+ `which <tool>` probes during
   warmup return instantly without spawning slow subprocesses or retrying.
2. Logging each missing optional CLI binary (like `jwt-analyzer`) cleanly once.
3. Enforcing a short timeout on remaining tool-detection subprocess probes.
4. Forcing early bind to HEXSTRIKE_HOST:HEXSTRIKE_PORT (default 127.0.0.1:8888)
   with threaded=True and use_reloader=False, and ensuring /health and /ready
   return HTTP 200 JSON with capability metadata.
"""
import argparse
import json
import os
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import time
import traceback

STARTED_AT = time.time()
PROBE_TIMEOUT_SEC = max(0.5, float(os.environ.get("HEXSTRIKE_PROBE_TIMEOUT_SEC", "2.0")))
DEFAULT_HOST = os.environ.get("HEXSTRIKE_HOST", os.environ.get("HOST", "127.0.0.1"))
DEFAULT_PORT = int(os.environ.get("HEXSTRIKE_PORT", "8888"))

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_WHICH_RE = re.compile(r"^\s*(?:which|command\s+-v)\s+([A-Za-z0-9._+-]+)\s*$")
_PROBE_FLAG_RE = re.compile(r"(?:^|\s)(--version|-V|--help|-h)(?:\s|$)")

# Pre-index PATH once in memory so 150+ tool lookups finish in ~1ms total.
_PATH_INDEX = {}
_MISSING_LOGGED = set()


def _build_path_index():
    index = {}
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory or not os.path.isdir(directory):
            continue
        try:
            for entry in os.listdir(directory):
                if entry in index:
                    continue
                full = os.path.join(directory, entry)
                if os.path.isfile(full) and os.access(full, os.X_OK):
                    index[entry] = full
        except OSError:
            continue
    return index


def _detect_capabilities():
    euid = os.geteuid() if hasattr(os, "geteuid") else -1
    containerized = (
        os.path.exists("/.dockerenv")
        or os.path.exists("/run/.containerenv")
        or bool(os.environ.get("RENDER") or os.environ.get("KUBERNETES_SERVICE_HOST"))
    )
    if not containerized:
        try:
            with open("/proc/1/cgroup", "r", encoding="utf-8", errors="ignore") as fh:
                cg = fh.read()
                if any(tok in cg for tok in ("docker", "containerd", "kubepods", "lxc", "podman")):
                    containerized = True
        except OSError:
            pass

    can_raw_socket = None
    try:
        with open("/proc/self/status", "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if line.startswith("CapEff:"):
                    cap_eff = int(line.split(":", 1)[1].strip(), 16)
                    can_raw_socket = bool(cap_eff & (1 << 13))
                    break
    except (OSError, ValueError):
        pass

    if can_raw_socket is None:
        can_raw_socket = (euid == 0) and (not containerized)

    return {
        "effective_uid": euid,
        "is_root": euid == 0,
        "containerized": containerized,
        "can_raw_socket": can_raw_socket,
    }


def _extract_which_target(cmd):
    if isinstance(cmd, (list, tuple)):
        if len(cmd) == 2 and os.path.basename(str(cmd[0])) == "which":
            return str(cmd[1]).strip()
        if len(cmd) >= 3 and os.path.basename(str(cmd[0])) in ("sh", "bash") and cmd[1] in ("-c", "-lc"):
            match = _WHICH_RE.match(str(cmd[2]))
            return match.group(1) if match else None
        if len(cmd) == 3 and str(cmd[0]) == "command" and str(cmd[1]) == "-v":
            return str(cmd[2]).strip()
        return None
    if isinstance(cmd, str):
        match = _WHICH_RE.match(cmd)
        if match:
            return match.group(1)
        try:
            parts = shlex.split(cmd)
        except ValueError:
            return None
        if len(parts) == 2 and os.path.basename(parts[0]) == "which":
            return parts[1].strip()
    return None


def _is_probe_command(cmd):
    text = " ".join(str(x) for x in cmd) if isinstance(cmd, (list, tuple)) else str(cmd)
    return bool(_PROBE_FLAG_RE.search(text))


def _log_missing_once(tool_name):
    if tool_name not in _MISSING_LOGGED:
        _MISSING_LOGGED.add(tool_name)
        print(f"[hexstrike-launcher] optional CLI missing (skipped): {tool_name}", file=sys.stderr, flush=True)


def _fast_which(tool_name):
    if not tool_name or "/" in tool_name:
        return _orig_shutil_which(tool_name)
    found = _PATH_INDEX.get(tool_name)
    if found:
        return found
    _log_missing_once(tool_name)
    return None


_orig_subprocess_run = subprocess.run
_orig_subprocess_popen = subprocess.Popen
_orig_subprocess_check_output = subprocess.check_output
_orig_subprocess_call = subprocess.call
_orig_shutil_which = shutil.which


class _FastStream:
    def __init__(self, data):
        self._data = data

    def read(self, *args):
        out = self._data
        self._data = "" if isinstance(out, str) else b""
        return out

    def readline(self, *args):
        return self.read()

    def readlines(self, *args):
        val = self.read()
        return val.splitlines(True) if val else []

    def __iter__(self):
        return iter(self.readlines())

    def close(self):
        pass


class _FastWhichPopen:
    def __init__(self, cmd, found, text_mode=False):
        self.args = cmd
        self.returncode = 0 if found else 1
        self.pid = os.getpid()
        payload = f"{found}\n" if found else ""
        self._out = payload if text_mode else payload.encode("utf-8")
        self._err = "" if text_mode else b""
        self.stdout = _FastStream(self._out)
        self.stderr = _FastStream(self._err)
        self.stdin = None

    def communicate(self, input=None, timeout=None):
        return self._out, self._err

    def wait(self, timeout=None):
        return self.returncode

    def poll(self):
        return self.returncode

    def terminate(self):
        pass

    def kill(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _patched_shutil_which(cmd, mode=os.F_OK | os.X_OK, path=None):
    if path is None and mode == (os.F_OK | os.X_OK):
        return _fast_which(str(cmd))
    return _orig_shutil_which(cmd, mode=mode, path=path)


def _patched_popen(*args, **kwargs):
    cmd = args[0] if args else kwargs.get("args")
    target = _extract_which_target(cmd)
    if target:
        found = _fast_which(target)
        text_mode = bool(kwargs.get("text") or kwargs.get("universal_newlines") or kwargs.get("encoding"))
        return _FastWhichPopen(cmd, found, text_mode=text_mode)
    return _orig_subprocess_popen(*args, **kwargs)


def _patched_subprocess_run(*args, **kwargs):
    cmd = args[0] if args else kwargs.get("args")
    target = _extract_which_target(cmd)
    if target:
        found = _fast_which(target)
        text_mode = bool(kwargs.get("text") or kwargs.get("universal_newlines") or kwargs.get("encoding"))
        if found:
            out = f"{found}\n" if text_mode else f"{found}\n".encode("utf-8")
            err = "" if text_mode else b""
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr=err)
        out = "" if text_mode else b""
        err = "" if text_mode else b""
        return subprocess.CompletedProcess(cmd, 1, stdout=out, stderr=err)

    if "timeout" not in kwargs or kwargs["timeout"] is None:
        if cmd and _is_probe_command(cmd):
            kwargs["timeout"] = PROBE_TIMEOUT_SEC
    try:
        return _orig_subprocess_run(*args, **kwargs)
    except subprocess.TimeoutExpired:
        text_mode = bool(kwargs.get("text") or kwargs.get("universal_newlines") or kwargs.get("encoding"))
        print(f"[hexstrike-launcher] probe timed out ({PROBE_TIMEOUT_SEC}s): {cmd}", file=sys.stderr, flush=True)
        return subprocess.CompletedProcess(
            cmd,
            124,
            stdout="" if text_mode else b"",
            stderr="probe timeout" if text_mode else b"probe timeout",
        )


def _patched_check_output(*args, **kwargs):
    cmd = args[0] if args else kwargs.get("args")
    target = _extract_which_target(cmd)
    if target:
        found = _fast_which(target)
        text_mode = bool(kwargs.get("text") or kwargs.get("universal_newlines") or kwargs.get("encoding"))
        if found:
            return f"{found}\n" if text_mode else f"{found}\n".encode("utf-8")
        raise subprocess.CalledProcessError(1, cmd, output="" if text_mode else b"")
    if "timeout" not in kwargs or kwargs["timeout"] is None:
        if cmd and _is_probe_command(cmd):
            kwargs["timeout"] = PROBE_TIMEOUT_SEC
    return _orig_subprocess_check_output(*args, **kwargs)


def _patched_call(*args, **kwargs):
    cmd = args[0] if args else kwargs.get("args")
    target = _extract_which_target(cmd)
    if target:
        return 0 if _fast_which(target) else 1
    if "timeout" not in kwargs or kwargs["timeout"] is None:
        if cmd and _is_probe_command(cmd):
            kwargs["timeout"] = PROBE_TIMEOUT_SEC
    try:
        return _orig_subprocess_call(*args, **kwargs)
    except subprocess.TimeoutExpired:
        return 124


def _patch_flask(host, port):
    try:
        import flask
    except ImportError:
        return

    orig_run = flask.Flask.run

    def _patched_flask_run(self, host_arg=None, port_arg=None, debug=None, load_dotenv=True, **options):
        existing_rules = {rule.rule for rule in self.url_map.iter_rules()}
        caps = _detect_capabilities()

        def _ready_payload():
            return flask.jsonify({
                "status": "ok",
                "ready": True,
                "host": host,
                "port": port,
                "uptime_sec": round(time.time() - STARTED_AT, 2),
                "installed_tools_count": len(_PATH_INDEX),
                "missing_optional_count": len(_MISSING_LOGGED),
                "capabilities": caps,
            }), 200

        if "/ready" not in existing_rules:
            self.add_url_rule("/ready", "hexstrike_launcher_ready", _ready_payload, methods=["GET"])
        if "/health" not in existing_rules:
            self.add_url_rule("/health", "hexstrike_launcher_health", _ready_payload, methods=["GET"])

        options["use_reloader"] = False
        options.setdefault("threaded", True)
        print(
            f"[hexstrike-launcher] binding Flask on http://{host}:{port} "
            f"(elapsed={time.time() - STARTED_AT:.2f}s, skipped_optional={len(_MISSING_LOGGED)}, "
            f"can_raw_socket={caps['can_raw_socket']}, containerized={caps['containerized']})",
            file=sys.stderr,
            flush=True,
        )
        return orig_run(self, host=host, port=port, debug=False, load_dotenv=False, **options)

    flask.Flask.run = _patched_flask_run


def main():
    global _PATH_INDEX
    parser = argparse.ArgumentParser(description="Fast non-blocking launcher for HexStrike AI")
    parser.add_argument("--server-script", required=True, help="Path to hexstrike_server.py")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()

    os.environ["NO_COLOR"] = "1"
    os.environ["PYTHONUNBUFFERED"] = "1"
    os.environ["HOST"] = args.host
    os.environ["FLASK_RUN_HOST"] = args.host
    os.environ["HEXSTRIKE_HOST"] = args.host
    os.environ["HEXSTRIKE_PORT"] = str(args.port)

    _PATH_INDEX = _build_path_index()
    caps = _detect_capabilities()
    print(
        f"[hexstrike-launcher] indexed {len(_PATH_INDEX)} binaries in {time.time() - STARTED_AT:.3f}s "
        f"(uid={caps['effective_uid']}, containerized={caps['containerized']}, can_raw_socket={caps['can_raw_socket']})",
        file=sys.stderr,
        flush=True,
    )

    shutil.which = _patched_shutil_which
    subprocess.Popen = _patched_popen
    subprocess.run = _patched_subprocess_run
    subprocess.check_output = _patched_check_output
    subprocess.call = _patched_call
    _patch_flask(args.host, args.port)

    script_path = os.path.abspath(args.server_script)
    script_dir = os.path.dirname(script_path)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    os.chdir(script_dir)

    sys.argv = [script_path, "--port", str(args.port)]
    try:
        runpy.run_path(script_path, run_name="__main__")
    except SystemExit as exc:
        if exc.code not in (None, 0):
            print(f"[hexstrike-launcher] hexstrike_server.py exited with code {exc.code}", file=sys.stderr, flush=True)
        raise
    except Exception:
        tb = _ANSI_RE.sub("", traceback.format_exc())
        print(f"[hexstrike-launcher] FATAL startup traceback:\n{tb}", file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
