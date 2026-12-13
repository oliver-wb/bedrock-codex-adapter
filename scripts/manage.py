#!/usr/bin/env python3
"""Install, inspect or remove the per-user adapter integration on macOS."""
import argparse
import datetime
import json
import os
from pathlib import Path
import plistlib
import re
import secrets
import shutil
import subprocess
import time
import sys
import tomllib
import urllib.error
import urllib.request
from model_catalog import CODEX, CATALOG, install_catalog, fresh_templates, apply_bedrock_capability_results

ROOT = Path(__file__).resolve().parent.parent
STATE = Path.home() / ".config/bedrock-codex-adapter"
CONFIG = Path.home() / ".codex/config.toml"
LABEL = "local.bedrock-codex-adapter"
PLIST = Path.home() / "Library/LaunchAgents" / f"{LABEL}.plist"
BEGIN = "# BEGIN bedrock-codex-adapter (managed by scripts/manage.py)"
END = "# END bedrock-codex-adapter"
TARGET = f"gui/{os.getuid()}"
COMBINED_LABEL = "local.chatgpt-bedrock-gateway"
COMBINED_PLIST = PLIST.with_name(f"{COMBINED_LABEL}.plist")
COMBINED_CATALOG = STATE / "combined-models.json"
COMBINED_BEGIN = "# BEGIN ChatGPT + Bedrock gateway"
COMBINED_END = "# END ChatGPT + Bedrock gateway"



def run(*args, check=True):
    return subprocess.run(args, capture_output=True, text=True, check=check)


def private_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(text)
    temporary.chmod(0o600)
    temporary.replace(path)


def set_defaults(text, values):
    match = re.search(r"(?m)^\s*\[", text)
    index = match.start() if match else len(text)
    top, rest = text[:index], text[index:]
    for key, value in values.items():
        pattern = rf"(?m)^{re.escape(key)}\s*=.*$"
        if value is None:
            top = re.sub(pattern + r"\n?", "", top, count=1)
            continue
        replacement = f"{key} = {json.dumps(value)}"
        if re.search(pattern, top):
            top = re.sub(pattern, lambda _: replacement, top, count=1)
        else:
            # Keep new keys above any managed block's opening comment.
            top = replacement + "\n" + top
    return top + rest


def remove_managed(text):
    return re.sub(rf"\n?{re.escape(BEGIN)}.*?{re.escape(END)}\n?", "\n", text, flags=re.S)


def read_config():
    return CONFIG.read_text() if CONFIG.exists() else ""


def aws_config(profile=None, region=None, prompt=False):
    path = STATE / "config.json"
    config = json.loads(path.read_text()) if path.exists() else {}
    for key, choice, fallback in (
        ("profile", profile, os.getenv("AWS_PROFILE") or "default"),
        ("region", region, os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "us-east-1"),
    ):
        default = config.get(key, fallback)
        if choice is None and prompt:
            choice = input(f"AWS {key} [{default}]: ").strip()
        config[key] = choice or default
    if not re.fullmatch(r"[a-z]{2}(?:-[a-z]+)+-\d+", config["region"]):
        raise SystemExit("Use an AWS region such as us-east-1.")
    return config


def install(activate, config=None, templates=None):
    if config is None:
        config = aws_config()
    node = shutil.which("node")
    if not node or not (ROOT / "node_modules/ws").exists():
        raise SystemExit("Node and dependencies are required. Run npm ci first.")
    STATE.mkdir(parents=True, exist_ok=True)
    STATE.chmod(0o700)
    token_file = STATE / "token"
    original = text = read_config()
    parsed = tomllib.loads(text)
    unmanaged = tomllib.loads(remove_managed(text))
    for provider in ("bedrock-ws", "bedrock-ws-chatgpt"):
        if provider in unmanaged.get("model_providers", {}):
            raise SystemExit(f"Existing {provider} provider is not managed by this installer.")
    profile_path = CONFIG.with_name("bedrock-ws.config.toml")
    if "bedrock-ws" in unmanaged.get("profiles", {}) or (
            profile_path.exists() and not profile_path.read_text().startswith("# Managed by bedrock-codex-adapter\n")):
        raise SystemExit("An unmanaged bedrock-ws profile already exists.")
    install_catalog(config=config, templates=templates)
    models = json.loads(CATALOG.read_text())["models"]
    model = models[0]["slug"]
    if not token_file.exists():
        private_write(token_file, secrets.token_urlsafe(48) + "\n")
    state_file = STATE / "installation.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    if "previous_defaults" not in state:
        state["previous_defaults"] = {
            key: parsed.get(key) for key in ("model", "model_provider", "service_tier", "model_catalog_json")
        }
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup = STATE / f"codex-config.{stamp}.toml.bak"
    private_write(backup, text)
    state.update(source=str(ROOT), config_backup=str(backup))
    private_write(state_file, json.dumps(state, indent=2) + "\n")
    private_write(STATE / "config.json", json.dumps({
        **config, "port": 8788,
        "token_file": str(token_file), "default_service_tier": config.get("default_service_tier", "default"),
        "model_aliases": {model["slug"].removeprefix("global.openai."): model["slug"]
                          for model in models
                          if model["slug"].startswith("global.openai.")},
    }, indent=2) + "\n")
    managed = f"""
{BEGIN}
[model_providers.bedrock-ws]
name = "Bedrock WebSocket Adapter"
base_url = "http://127.0.0.1:8788/v1"
wire_api = "responses"
supports_websockets = true

[model_providers.bedrock-ws.auth]
command = "/bin/cat"
args = [{json.dumps(str(token_file))}]
refresh_interval_ms = 0

[profiles.bedrock-ws]
model = {json.dumps(model)}
model_provider = "bedrock-ws"
service_tier = "default"
model_catalog_json = {json.dumps(str(CATALOG))}

[model_providers.bedrock-ws-chatgpt]
name = "Bedrock WebSocket (ChatGPT sign-in)"
base_url = "http://127.0.0.1:8788/v1"
model_catalog_url = "http://127.0.0.1:8788/v1/models"
wire_api = "responses"
supports_websockets = true
requires_openai_auth = true

[model_providers.bedrock-ws-chatgpt.gateway_oauth]
delivery = {{ kind = "header", name = "X-Gateway-Key" }}

[model_providers.bedrock-ws-chatgpt.gateway_oauth.credential_export]
command = "/bin/cat"
args = [{json.dumps(str(token_file))}]
{END}
"""
    text = remove_managed(text).rstrip() + "\n" + managed
    profile_text = (
        '# Managed by bedrock-codex-adapter\n'
        f'model = {json.dumps(model)}\n'
        'model_provider = "bedrock-ws"\n'
        'service_tier = "default"\n'
        f'model_catalog_json = {json.dumps(str(CATALOG))}\n'
    )
    if activate:
        text = set_defaults(text, {
            "model": model, "model_provider": "bedrock-ws", "service_tier": "default"
        })
    if activate or parsed.get('model_provider') == 'bedrock-ws':
        text = set_defaults(text, {'model_catalog_json': str(CATALOG)})
    tomllib.loads(text)  # Validate before writing.
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    log = STATE / "service.log"
    if log.exists() and log.stat().st_size > 8 * 1024 * 1024:
        log.replace(STATE / "service.previous.log")
    plist = {
        "Label": LABEL,
        "ProgramArguments": [node, str(ROOT / "src/cli.mjs"), "--config", str(STATE / "config.json")],
        "WorkingDirectory": str(ROOT),
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 5,
        "EnvironmentVariables": {
            "HOME": str(Path.home()),
            "PATH": f"{Path(node).parent}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        },
        "StandardOutPath": str(log),
        "StandardErrorPath": str(log),
    }
    start_service(LABEL, PLIST, plist)
    for attempt in range(30):
        try:
            health()
            break
        except (OSError, urllib.error.URLError):
            if attempt == 29:
                raise SystemExit(f"Service failed to become healthy. Codex settings were not changed. Check {log}")
            time.sleep(0.2)
    if read_config() != original:
        raise SystemExit("Codex settings changed during setup. Rerun the installer.")
    private_write(profile_path, profile_text)
    private_write(CONFIG, text)
    print(f"Installed login service {LABEL}; Codex profile: bedrock-ws.")
    print(f"Default provider {'activated' if activate else 'unchanged'}. Backup: {backup}")


def start_service(label, path, service):
    if path.exists():
        run("launchctl", "bootout", f"{TARGET}/{label}", check=False)
    private_write(path, plistlib.dumps(service).decode())
    # bootout can return while launchd is still removing the previous job.
    for attempt in range(10):
        started = run("launchctl", "bootstrap", TARGET, str(path), check=False)
        if started.returncode == 0:
            break
        if attempt == 9:
            raise SystemExit(f"Could not start {label}: {started.stderr.strip()}")
        time.sleep(.25)


def remove_combined(text):
    return re.sub(rf"\n?{re.escape(COMBINED_BEGIN)}.*?{re.escape(COMBINED_END)}\n?", "\n", text, flags=re.S)


def install_combined(activate=False, templates=None):
    # The existing Bedrock listener may have open chats. This service is independent.
    health()
    config = json.loads((STATE / "config.json").read_text())
    token_file = Path(config["token_file"])
    original = CONFIG.read_text()
    unmanaged = remove_combined(original)
    if "chatgpt-bedrock" in tomllib.loads(unmanaged).get("model_providers", {}):
        raise SystemExit("An unmanaged chatgpt-bedrock provider already exists.")
    provider = f"""
{COMBINED_BEGIN}
[model_providers.chatgpt-bedrock]
name = "ChatGPT + Bedrock"
base_url = "http://127.0.0.1:8789/v1"
model_catalog_url = "http://127.0.0.1:8789/v1/models"
wire_api = "responses"
supports_websockets = true
requires_openai_auth = true

[model_providers.chatgpt-bedrock.gateway_oauth]
delivery = {{ kind = "header", name = "X-Gateway-Key" }}

[model_providers.chatgpt-bedrock.gateway_oauth.credential_export]
command = "/bin/cat"
args = [{json.dumps(str(token_file))}]
{COMBINED_END}
"""
    native = fresh_templates() if templates is None else templates
    bedrock = json.loads(CATALOG.read_text())["models"]
    tier_results = STATE / "combined-tier-results.json"
    if tier_results.exists():
        report = json.loads(tier_results.read_text())
        if report["region"] == config.get("region", "us-east-1") and report["profile"] == config.get("profile", "default"):
            apply_bedrock_capability_results(bedrock, report)
    for model in native:
        if re.match(r"^(global|us)\.openai\.", model["slug"]):
            raise RuntimeError("Unexpected Bedrock identifier in the ChatGPT catalog")
        model["display_name"] = re.sub(r"^(GPT-[\d.]+)-", r"\1 ", model["display_name"]) + " · ChatGPT"
    for model in bedrock:
        if not re.match(r"^(global|us)\.openai\.", model["slug"]):
            raise RuntimeError("Unexpected model identifier in the Bedrock catalog")
        model["display_name"] = model["display_name"].removesuffix(" (Global)") + " · Bedrock"
    # Group native and AWS variants for each model family in the picker.
    order = {m["slug"]: i for i, m in enumerate(sorted(native, key=lambda m: m.get("priority", 9999)))}
    models = sorted(native + bedrock, key=lambda m: (
        order.get(m["slug"].split(".openai.")[-1], len(order)),
        2 if m["slug"].startswith("us.openai.") else int(m["slug"].startswith("global.openai.")),
    ))
    for i, model in enumerate(models):
        model["priority"] = i
    node = shutil.which("node")
    if not node or not (ROOT / "node_modules/ws").exists():
        raise SystemExit("Install Node and the adapter dependencies first.")
    log = str(STATE / "combined-service.log")
    service = {
        "Label": COMBINED_LABEL,
        "ProgramArguments": [node, str(ROOT / "src/combined-cli.mjs")],
        "WorkingDirectory": str(ROOT), "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "StandardOutPath": log, "StandardErrorPath": log,
    }
    updated = unmanaged.rstrip() + "\n" + provider
    if activate:
        current = tomllib.loads(original)
        slugs = {m["slug"] for m in models}
        chosen = current.get("model")
        if chosen not in slugs:
            chosen = next((m["slug"] for m in native if m.get("visibility") == "list"), bedrock[0]["slug"])
        updated = set_defaults(updated, {"model_provider": "chatgpt-bedrock",
                                         "model_catalog_json": str(COMBINED_CATALOG),
                                         "model": chosen, "service_tier": "default"})
    tomllib.loads(updated)
    catalog = json.dumps({"models": models}) + "\n"
    private_write(COMBINED_CATALOG, catalog)
    start_service(COMBINED_LABEL, COMBINED_PLIST, service)
    request = urllib.request.Request("http://127.0.0.1:8789/v1/models",
        headers={"X-Gateway-Key": token_file.read_text().strip()})
    for attempt in range(30):
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                served = json.load(response)
            if served["models"] != models:
                raise RuntimeError("The running gateway returned a different catalog")
            break
        except (OSError, urllib.error.URLError):
            if attempt == 29:
                raise SystemExit(f"Gateway did not start. See {log}.")
            time.sleep(.2)
    if CONFIG.read_text() != original:
        raise SystemExit("Codex settings changed during setup. Run install-combined again.")
    if original != updated:
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        private_write(STATE / f"before-combined-{stamp}.toml.bak", original)
        private_write(CONFIG, updated)
    print(f"Registered ChatGPT + Bedrock with {len(native)} ChatGPT and {len(bedrock)} Bedrock model entries.")


def health():
    config = json.loads((STATE / "config.json").read_text())
    token = Path(config["token_file"]).read_text().strip()
    request = urllib.request.Request(
        f"http://127.0.0.1:{config['port']}/health",
        headers={"Authorization": f"Bearer {token}"},
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


def status():
    try:
        print(json.dumps(health(), indent=2))
    except (OSError, urllib.error.URLError):
        raise SystemExit("Adapter is not reachable. Check launchctl and the service log.")


def uninstall():
    if COMBINED_PLIST.exists():
        run("launchctl", "bootout", f"{TARGET}/{COMBINED_LABEL}", check=False)
        COMBINED_PLIST.unlink()
    run("launchctl", "bootout", f"{TARGET}/{LABEL}", check=False)
    if PLIST.exists():
        PLIST.unlink()
    text = CONFIG.read_text()
    parsed = tomllib.loads(text)
    state = json.loads((STATE / "installation.json").read_text())
    if parsed.get("model_provider") in ("bedrock-ws", "bedrock-ws-chatgpt", "chatgpt-bedrock"):
        text = set_defaults(text, state["previous_defaults"])
    if tomllib.loads(text).get("model_catalog_json") in (str(CATALOG), str(COMBINED_CATALOG)):
        text = set_defaults(text, {"model_catalog_json": state["previous_defaults"].get("model_catalog_json")})
    profile = CONFIG.with_name('bedrock-ws.config.toml')
    if profile.exists() and profile.read_text().startswith('# Managed by bedrock-codex-adapter\n'):
        profile.unlink()
    text = remove_combined(remove_managed(text))
    tomllib.loads(text)
    private_write(CONFIG, text)
    (STATE / "installation.json").unlink()
    print("Stopped adapter and removed managed Codex settings. Source, tokens and backups retained.")


def setup(args):
    if sys.platform != "darwin" or not os.access(CODEX, os.X_OK):
        raise SystemExit("Install ChatGPT in /Applications on macOS and sign in to Codex first.")
    prompt = sys.stdin.isatty() and not args.keep_defaults
    config = aws_config(args.profile, args.region, prompt)
    if "chatgpt-bedrock" in tomllib.loads(remove_combined(read_config())).get("model_providers", {}):
        raise SystemExit("An unmanaged chatgpt-bedrock provider already exists.")
    activate = args.activate
    if prompt and not activate:
        activate = input("Use ChatGPT + Bedrock with Standard speed for new chats? [Y/n] ").strip().lower() in ("", "y", "yes")
    if shutil.which("aws"):
        profile = config["profile"]
        check = run("aws", "sts", "get-caller-identity", "--profile", profile, "--region", config["region"], check=False)
        if check.returncode and prompt:
            if input("AWS sign-in failed. Try AWS SSO login for this profile? [y/N] ").strip().lower() in ("y", "yes"):
                subprocess.run(["aws", "sso", "login", "--profile", profile], check=True)
    print(f"Checking the Codex catalog and Bedrock access in {config['region']}…")
    templates = fresh_templates()
    install(False, config, templates)
    install_combined(activate, templates)
    print("Restart ChatGPT and open a new chat." if activate else "Kept your current provider and speed. Restart ChatGPT to reload the catalog.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["setup", "install", "install-combined", "status", "uninstall"])
    parser.add_argument("--profile", help="AWS profile name")
    parser.add_argument("--region", help="AWS region")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--activate", action="store_true", help="Use the new provider at Standard speed")
    mode.add_argument("--keep-defaults", action="store_true", help="Reuse saved settings without prompts")
    args = parser.parse_args()
    if args.action == "setup":
        setup(args)
    elif args.action == "install":
        install(args.activate, aws_config(args.profile, args.region))
    elif args.action == "install-combined":
        install_combined(args.activate)
    elif args.action == "status":
        status()
    else:
        if not (STATE / "installation.json").is_file():
            raise SystemExit("No managed installation found.")
        uninstall()


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Adapter setup failed: {error}") from None
