#!/usr/bin/env python3
"""Build a Bedrock catalog from active AWS IDs and fresh client capabilities."""
import argparse
import copy
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
import queue
import subprocess
import threading
import time

CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
CATALOG = Path.home() / '.config/bedrock-codex-adapter/models.json'


def apply_bedrock_capability_results(models, report):
    """Hide only picker options that failed on this AWS account."""
    for model in models:
        failed_efforts = report.get('unavailable_reasoning', {}).get(model['slug'], ())
        if failed_efforts:
            model['supported_reasoning_levels'] = [
                level for level in model['supported_reasoning_levels'] if level['effort'] not in failed_efforts
            ]
        failed = set(report['unavailable'].get(model['slug'], ()))
        if not failed:
            continue
        model['service_tiers'] = [tier for tier in model.get('service_tiers', ())
                                  if tier['id'] not in failed]
        model['additional_speed_tiers'] = [
            speed for speed in model.get('additional_speed_tiers', ())
            if ('priority' if speed == 'fast' else speed) not in failed
        ]


def discovery_cli():
    """A newer standalone client can discover models before the desktop updates."""
    standalone = Path.home() / '.local/bin/codex'
    if not standalone.is_file():
        return CODEX

    def version(binary):
        result = subprocess.run([binary, '--version'], capture_output=True, text=True, timeout=5)
        match = re.search(r'codex-cli (\d+)\.(\d+)\.(\d+)', result.stdout)
        return tuple(map(int, match.groups())) if match else ()

    return str(standalone) if version(standalone) > version(CODEX) else CODEX


def list_models(provider, catalog=None, env=None, executable=None):
    command = [executable or CODEX, 'app-server', '--stdio', '-c', f'model_provider={json.dumps(provider)}']
    if catalog is not None:
        command += ['-c', f'model_catalog_json={json.dumps(str(catalog))}']
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, text=True, bufsize=1, env=env)
    responses = queue.Queue()

    def read():
        for line in process.stdout:
            try:
                responses.put(json.loads(line))
            except ValueError:
                pass

    threading.Thread(target=read, daemon=True).start()

    def send(message):
        process.stdin.write(json.dumps(message) + '\n')
        process.stdin.flush()

    def receive(identifier):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            response = responses.get(timeout=max(.01, deadline - time.monotonic()))
            if response.get('id') == identifier:
                if 'error' in response:
                    raise RuntimeError(str(response['error']))
                return response['result']
        raise TimeoutError('Timed out reading model catalog')

    try:
        send({'id': 1, 'method': 'initialize', 'params': {
            'clientInfo': {'name': 'bedrock-model-catalog', 'version': '1.0'},
            'capabilities': {'experimentalApi': True},
        }})
        receive(1)
        send({'method': 'initialized'})
        send({'id': 2, 'method': 'model/list', 'params': {'includeHidden': True}})
        return receive(2)['data']
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdin.close()
        process.stdout.close()


def fresh_templates():
    """Refresh OpenAI metadata without inheriting our own catalog override."""
    home = Path.home() / '.codex'
    with tempfile.TemporaryDirectory(prefix='bedrock-model-catalog-') as directory:
        isolated = Path(directory)
        # The probe owns private copies, never modifies the live login/config/cache.
        for name in ('auth.json', 'models_cache.json'):
            source = home / name
            if source.exists():
                shutil.copy2(source, isolated / name)
                (isolated / name).chmod(0o600)
        cache_path = isolated / 'models_cache.json'
        if cache_path.exists():
            cache = json.loads(cache_path.read_text())
            cache['fetched_at'] = '2000-01-01T00:00:00Z'
            cache_path.write_text(json.dumps(cache))
        (isolated / 'config.toml').write_text('model_provider = "openai"\n')
        env = dict(os.environ, CODEX_HOME=str(isolated))
        listed = list_models('openai', env=env, executable=discovery_cli())
        if not cache_path.is_file():
            raise RuntimeError("Open ChatGPT, sign in to Codex and load the model picker, then retry.")
        cache = json.loads(cache_path.read_text())
        if not {m['model'] for m in listed}.issubset({m['slug'] for m in cache['models']}):
            raise RuntimeError('Fresh client metadata and model list disagree')
        return cache['models']


def discover_bedrock_models(config):
    # Discovery runs before installation. Never replace a working config just to try a profile.
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'discovery.json'
        path.write_text(json.dumps({'profile': config['profile'], 'region': config['region']}))
        result = subprocess.run(['node', str(Path(__file__).with_name('list-bedrock-models.mjs')),
                                 '--config', str(path)], capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise RuntimeError(f"Couldn't list Bedrock profiles for {config['profile']} in {config['region']}. "
                           "Check AWS sign-in and bedrock:ListInferenceProfiles.\n" + result.stderr.strip())
    return json.loads(result.stdout)


def build_catalog(native_models, templates):
    # AWS IDs determine availability; fresh client metadata determines capabilities.
    templates = {model['slug']: model for model in templates}
    native_models = sorted(native_models, key=lambda native: (
        not native['model'].startswith('global.'),
        templates.get(native['model'].split('.openai.', 1)[-1], {}).get('priority', 9999),
        native['model'],
    ))
    models = []
    for native in native_models:
        model_id = native['model']
        if '.openai.' not in model_id:
            continue
        template = templates.get(model_id.split('.openai.', 1)[1])
        if template is None:
            continue
        model = copy.deepcopy(template)
        label = re.sub(r'^(GPT-[\d.]+)-', r'\1 ', template['display_name'])
        location = 'Global' if model_id.startswith('global.') else 'US cross-region'
        model.update(slug=model_id, display_name=f'{label} ({location})',
                     priority=len(models))
        # Upgrade suggestions must also stay in the same Bedrock namespace.
        if isinstance(model.get('upgrade'), dict):
            prefix = model_id.split('.openai.', 1)[0] + '.openai.'
            for key in ('model', 'slug'):
                if isinstance(model['upgrade'].get(key), str):
                    model['upgrade'][key] = prefix + model['upgrade'][key].split('.openai.')[-1]
        models.append(model)
    if not models:
        raise RuntimeError('No active Bedrock models match the current client metadata')
    available = {model['slug'] for model in models}
    # Do not advertise upgrades to IDs that AWS has not made available.
    for model in models:
        upgrade = model.get('upgrade')
        if isinstance(upgrade, dict) and any(
            upgrade.get(key) and upgrade[key] not in available for key in ('model', 'slug')
        ):
            model['upgrade'] = None
    return {'models': models}


def install_catalog(output=CATALOG, config=None, templates=None):
    if config is None:
        config = json.loads((CATALOG.parent / 'config.json').read_text())
    profiles = discover_bedrock_models(config)
    catalog = build_catalog(profiles, templates if templates is not None else fresh_templates())
    state = CATALOG.parent
    report_path = state / 'combined-tier-results.json'
    if report_path.is_file():
        report = json.loads(report_path.read_text())
        if (report['region'], report['profile']) == (config.get('region', 'us-east-1'), config.get('profile', 'default')):
            apply_bedrock_capability_results(catalog['models'], report)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix('.pending.json')
    try:
        temporary.write_text(json.dumps(catalog, indent=2) + '\n')
        temporary.chmod(0o600)
        expected = {model['slug']: model['display_name'] for model in catalog['models']}
        # On first install the real user's config doesn't have the provider yet.
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'config.toml').write_text(
                '[model_providers.bedrock-ws]\nname = "Bedrock WebSocket Adapter"\n'
                'base_url = "http://127.0.0.1:8788/v1"\nwire_api = "responses"\nsupports_websockets = true\n')
            for provider in ('amazon-bedrock-runtime', 'bedrock-ws'):
                listed = list_models(provider, temporary, env=dict(os.environ, CODEX_HOME=directory))
                actual = {model['model']: model['displayName'] for model in listed}
                if actual != expected:
                    raise RuntimeError(f'{provider} did not load the expected Bedrock catalog')
        os.replace(temporary, output)
        return listed
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, default=CATALOG)
    args = parser.parse_args()
    models = install_catalog(args.output)
    print(json.dumps({'catalog': str(args.output), 'models': [
        {'id': model['model'], 'label': model['displayName']} for model in models
    ]}, indent=2))
