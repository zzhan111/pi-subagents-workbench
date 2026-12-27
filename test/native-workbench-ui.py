import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

root = Path(__file__).resolve().parent.parent
(root / ".checkpoint").mkdir(exist_ok=True)
scratch = Path(tempfile.mkdtemp(prefix="workbench-ui-", dir=root / ".checkpoint"))
print(f"Evidence: {scratch}", flush=True)
for choice in ("Keep WORKBENCH MODE", "Disable WORKBENCH MODE", "Recovery"):
    case = scratch / choice.split()[0].lower()
    agent = case / "agent"
    agent.mkdir(parents=True)
    source = Path(os.environ.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi/agent")))
    for name in ("models.json", "models-store.json", "auth.json"):
        if (source / name).exists():
            shutil.copyfile(source / name, agent / name)
    env = {key: value for key, value in os.environ.items() if not key.startswith(("PI_SUBAGENT_", "PI_INTERCOM_"))}
    env.update(PI_CODING_AGENT_DIR=str(agent), PI_OFFLINE="1", PI_TELEMETRY="0", PI_SUBAGENT_LOCAL_BACKEND_MODULE=str(root / "native-host/backend.ts"), PI_NATIVE_WORKBENCH_DIR=str(case / "registry"), TERM="xterm-256color")
    stub = case / "herdr.mjs"
    stub.write_text("#!/usr/bin/env node\nconsole.log(JSON.stringify({result:{panes:[]}}));\n")
    stub.chmod(0o700)
    env["HERDR_BIN_PATH"] = str(stub)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    def terminal_session():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    entry = root / "index.ts"
    if choice == "Recovery":
        entry = root / "test/support/workbench-test-entry.ts"
        env["PI_WORKBENCH_FINISH_LOG"] = str(case / "finish-events.jsonl")
    process = subprocess.Popen([os.environ.get("PI_BIN", "pi"), "--model", "openai-codex/gpt-6.1-sol", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline", "--no-approve", "--extension", str(entry)], cwd=case, env=env, stdin=slave, stdout=slave, stderr=slave, preexec_fn=terminal_session)
    os.close(slave)
    output = bytearray()
    def read_until(predicate, timeout=180):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() >= deadline:
                raise AssertionError("TUI predicate timed out")
            if select.select([master], [], [], 0.1)[0]:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if not data:
                    raise AssertionError(f"TUI exited early: {process.poll()}")
                output.extend(data)
                if b"\x1b[6n" in data:
                    os.write(master, b"\x1b[1;1R")
    try:
        read_until(lambda: (case / "registry/root.json").exists())
        if choice == "Recovery":
            record = case / "registry/instances/literal-orphan.json"
            orphan = {"instanceId": "literal-orphan", "state": "ready", "identity": {"invocation": {"instanceId": "literal-orphan"}, "pid": 2147483647, "shellPid": 2147483646, "pane": {"pane_id": "absent-pane", "terminal_id": "absent-terminal", "tab_id": "tab", "workspace_id": "workspace"}}}
            record.write_text(json.dumps(orphan))
            before = record.read_bytes()
            os.write(master, b"/workbench-finish\r")
            read_until(lambda: str(record).encode() in re.sub(rb"\s+", b"", re.sub(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))", b"", output)), timeout=5)
            read_until(lambda: json.loads((case / "registry/root.json").read_text())["phase"] == "idle")
            assert b"Keep WORKBENCH MODE" not in output, "orphan opened the mode card"
            assert record.read_bytes() == before
            (case / "blocker.ansi").write_bytes(output)
            record.write_text(json.dumps({"instanceId": "literal-orphan", "state": "preparing"}))
            output.clear()
            os.write(master, b"/workbench-finish-tool-test\r")
            read_until(lambda: b"Ctrl+C to cancel" in output, timeout=5)
            os.write(master, b"\x03")
            read_until(lambda: json.loads((case / "registry/root.json").read_text())["phase"] == "idle", timeout=5)
            output.clear()
            os.write(master, b"/workbench-finish\r")
            read_until(lambda: b"Ctrl+C to cancel" in output, timeout=5)
            os.write(master, b"\x03")
            read_until(lambda: json.loads((case / "registry/root.json").read_text())["phase"] == "idle", timeout=5)
            record.write_text(json.dumps({"instanceId": "literal-orphan", "state": "closed"}))
            output.clear()
        os.write(master, b"/workbench-finish\r")
        read_until(lambda: b"Keep WORKBENCH MODE" in output and b"Disable WORKBENCH MODE" in output)
        (case / "card.ansi").write_bytes(output)
        if choice == "Recovery":
            os.write(master, b"\x1b")
            read_until(lambda: json.loads((case / "registry/root.json").read_text())["phase"] == "idle", timeout=5)
            output.clear()
            os.write(master, b"/workbench-finish\r")
            read_until(lambda: b"Keep WORKBENCH MODE" in output and b"Disable WORKBENCH MODE" in output)
        os.write(master, b"\x1b[B\r" if choice.startswith("Disable") else b"\r")
        read_until(lambda: json.loads((case / "registry/root.json").read_text())["phase"] == "finished")
        state = json.loads((case / "registry/root.json").read_text())
        assert state == {"version": 1, "sessionId": state["sessionId"], "task": 1, "mode": "disabled" if choice.startswith("Disable") else "enabled", "phase": "finished"}, state
        if choice != "Recovery":
            assert list((case / "registry/instances").glob("*.json")) == []
        if choice == "Recovery":
            def hygiene_complete():
                events = [json.loads(line) for line in (case / "finish-events.jsonl").read_text().splitlines()]
                opened = sum(event["type"] == "input-open" for event in events)
                closed = sum(event["type"] == "input-close" for event in events)
                statuses = [event["text"] for event in events if event["type"] == "status" and event["name"] == "workbench-finish"]
                return opened == closed == 5 and statuses[-1] is None and statuses.count(None) == 5
            read_until(hygiene_complete, timeout=5)
        (case / "PASS.json").write_text(json.dumps({"choice": choice, "state": state, "modelTurns": 0}, indent=2))
    finally:
        (case / "terminal.ansi").write_bytes(output)
        process.send_signal(signal.SIGTERM)
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        os.close(master)
print("PASS: actual interactive Pi renders Keep/Disable WORKBENCH MODE and applies each explicit choice without model turns.")

print("PASS: orphan diagnosis preserves its record; Ctrl+C cancels a settling finish; a subsequent finish succeeds without model turns.")
