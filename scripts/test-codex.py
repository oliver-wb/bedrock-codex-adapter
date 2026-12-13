#!/usr/bin/env python3
"""Exercise the installed, unmodified Codex binary against the adapter."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
token_file = Path.home() / ".config/bedrock-codex-adapter/token"
exe = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
selected_model = sys.argv[sys.argv.index("--model") + 1] if "--model" in sys.argv else ("global.openai.gpt-6.1-sol" if "--global-model" in sys.argv else "gpt-6.1-sol")
settings = {
    "model": selected_model,
    "model_provider": "bedrock-ws",
    "service_tier": sys.argv[sys.argv.index("--service-tier") + 1] if "--service-tier" in sys.argv else "ultrafast",
    "model_reasoning_effort": "low",
    "web_search": "disabled",
    "model_providers.bedrock-ws.name": "Bedrock WebSocket Adapter",
    "model_providers.bedrock-ws.base_url": f"http://127.0.0.1:{os.environ.get('ADAPTER_TEST_PORT', '8788')}/v1",
    "model_providers.bedrock-ws.wire_api": "responses",
    "model_providers.bedrock-ws.supports_websockets": "--http" not in sys.argv,
    "model_providers.bedrock-ws.auth.command": "/bin/cat",
    "model_providers.bedrock-ws.auth.args": [str(token_file)],
    "model_providers.bedrock-ws.auth.refresh_interval_ms": 0,
}
if "--native" in sys.argv:
    native_config = json.loads((Path.home() / ".config/bedrock-codex-adapter/config.json").read_text())
    settings["model_provider"] = "amazon-bedrock-runtime"
    settings["model_providers.amazon-bedrock-runtime.aws.profile"] = native_config.get("profile", "default")
    settings["model_providers.amazon-bedrock-runtime.aws.region"] = native_config.get("region", "us-east-1")
if "--catalog" in sys.argv:
    settings["model_catalog_json"] = str(Path(sys.argv[sys.argv.index("--catalog") + 1]).resolve())
command = [
    exe, "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
    "--skip-git-repo-check", "--color", "never", "-C", str(root),
]
for key, value in settings.items():
    command += ["-c", f"{key}={json.dumps(value)}"]
tool_test = "--tool" in sys.argv
multi_test = "--multi" in sys.argv
command += [(
    "Run exactly three separate terminal tool calls, one after the other. "
    "First run: python3 -c \"import secrets; print(secrets.token_hex(8))\". "
    "Second run: python3 -c \"print('<the actual output from the first call>'[::-1])\" "
    "substituting the first call's output. "
    "Third run: printf '%s\\n' '<the actual output from the second call>', "
    "substituting the second call's output. "
    "Do not combine these into one call, and do not use parallel execution. "
    "After the third tool result reply with exactly CODEX_ADAPTER_MULTI_TEST_PASSED. "
    "Do not modify any files."
) if multi_test else (
    "Use the terminal tool to run printf 'ADAPTER_TOOL_OK\\n', then reply with exactly "
    "CODEX_ADAPTER_TOOL_TEST_PASSED. Do not modify any files."
) if tool_test else "Reply with exactly: CODEX_ADAPTER_TEST_PASSED. Do not use any tools."]
env = os.environ.copy()
env["RUST_LOG"] = "codex_core::client=debug"
try:
    proc = subprocess.run(command, env=env, capture_output=True, text=True, timeout=75)
except subprocess.TimeoutExpired as error:
    def decoded(value):
        return value.decode(errors="replace") if isinstance(value, bytes) else (value or "")
    proc = subprocess.CompletedProcess(command, 124, decoded(error.stdout),
                                       decoded(error.stderr) + "\nTest exceeded 75 seconds.\n")
out = root / "test-results"
out.mkdir(exist_ok=True)
name = ("codex-multi-global" if "--global-model" in sys.argv else "codex-multi-short") if multi_test else ("codex-tool" if tool_test else "codex-smoke")
name = os.environ.get("ADAPTER_TEST_LABEL", name)
if "--http" in sys.argv:
    name += "-http"
(out / f"{name}.log").write_text(proc.stdout + "\n" + proc.stderr)
expected = "CODEX_ADAPTER_MULTI_TEST_PASSED" if multi_test else ("CODEX_ADAPTER_TOOL_TEST_PASSED" if tool_test else "CODEX_ADAPTER_TEST_PASSED")
checks = {
    "process_succeeded": proc.returncode == 0,
    "expected_final_text": proc.stdout.strip() == expected,
}
if tool_test:
    checks["terminal_tool_executed"] = (
        "\nexec\n" in proc.stderr and "\nADAPTER_TOOL_OK\n" in proc.stderr
    )
if multi_test:
    checks["three_separate_terminal_calls"] = proc.stderr.count("\nexec\n") == 3
    outputs = re.findall(r"succeeded in [^\n]*\n([0-9a-f]{16})\n", proc.stderr)
    checks["tool_results_used_in_following_calls"] = (
        len(outputs) == 3 and outputs[1] == outputs[0][::-1] and outputs[2] == outputs[1]
    )
result = {
    "model": selected_model,
    "service_tier": settings["service_tier"],
    "provider": settings["model_provider"],
    "passed": all(checks.values()),
    "checks": checks,
    "exit_code": proc.returncode,
    "stdout": proc.stdout[-500:],
    "diagnostics": [
        line[-1500:] for line in proc.stderr.splitlines()
        if any(term in line.lower() for term in [
            "websocket", "error", "stream disconnected", "service tier", "model:", "provider:"
        ])
    ][-12:],
}
(out / f"{name}.json").write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps(result, indent=2))
raise SystemExit(0 if result["passed"] else (proc.returncode or 1))
