"""Exercise setup in a disposable home with no live services or network calls."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import manage
import model_catalog


class InstallTests(unittest.TestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, 'home', return_value=home))
        state = home / '.config/bedrock-codex-adapter'
        config = home / '.codex/config.toml'
        catalog = state / 'models.json'
        self.enterContext(patch.multiple(manage, STATE=state, CONFIG=config, CATALOG=catalog,
            PLIST=home / 'LaunchAgents/adapter.plist', COMBINED_PLIST=home / 'LaunchAgents/gateway.plist',
            COMBINED_CATALOG=state / 'combined-models.json'))
        self.enterContext(patch.object(model_catalog, 'CATALOG', catalog))
        self.enterContext(patch.object(manage, 'install_catalog',
            side_effect=lambda **kw: model_catalog.install_catalog(output=catalog, **kw)))
        self.launch = self.enterContext(patch.object(manage, 'run', return_value=subprocess.CompletedProcess([], 0)))
        self.enterContext(patch.object(manage, 'health', return_value={'ok': True}))
        self.enterContext(patch.object(manage.urllib.request, 'urlopen',
            side_effect=lambda *a, **kw: io.BytesIO(manage.COMBINED_CATALOG.read_bytes())))
        self.enterContext(patch.object(sys, 'stdout', io.StringIO()))

        def discovery(command, **kw):
            self.assertIn('--config', command)
            self.assertEqual(json.loads(Path(command[-1]).read_text()), {'profile': 'team', 'region': 'us-west-2'})
            return subprocess.CompletedProcess(command, 0, '[{"model":"us.openai.gpt-test"}]')
        self.discovery = self.enterContext(patch.object(subprocess, 'run', side_effect=discovery))

        def list_models(provider, path, env):
            isolated = Path(env['CODEX_HOME']) / 'config.toml'
            self.assertIn('bedrock-ws', tomllib.loads(isolated.read_text())['model_providers'])
            return [{'model': m['slug'], 'displayName': m['display_name']} for m in json.loads(path.read_text())['models']]
        self.enterContext(patch.object(model_catalog, 'list_models', side_effect=list_models))

    def install(self, activate=True):
        templates = [{'slug': 'gpt-test', 'display_name': 'GPT Test', 'visibility': 'list'}]
        config = manage.aws_config('team', 'us-west-2') if activate else manage.aws_config()
        manage.install(False, config, templates)
        manage.install_combined(activate, templates)
        return tomllib.loads(manage.read_config())

    def test_clean_home_install_update_and_uninstall(self):
        cfg = self.install()
        self.assertEqual(cfg['model_provider'], 'chatgpt-bedrock')
        self.assertEqual(cfg['service_tier'], 'default')
        self.assertEqual(cfg['profiles']['bedrock-ws']['model'], 'us.openai.gpt-test')
        token = manage.STATE / 'token'
        self.assertEqual(token.stat().st_mode & 0o777, 0o600)
        value = token.read_text()
        with patch.dict(os.environ, AWS_PROFILE='different', AWS_REGION='eu-west-1'):
            self.assertEqual(cfg, self.install(activate=False))
        self.assertEqual(token.read_text(), value)
        manage.uninstall()
        self.assertEqual(tomllib.loads(manage.read_config()), {})
        self.assertFalse(manage.PLIST.exists() or manage.COMBINED_PLIST.exists())

    def test_restore_custom_catalog_and_preserve_later_edits(self):
        original = 'model = "other"\nmodel_catalog_json = "/custom"\nservice_tier = "priority"'
        manage.private_write(manage.CONFIG, original)
        self.install()
        manage.private_write(manage.CONFIG, manage.read_config() + '\n[example]\nenabled = true\n')
        manage.uninstall()
        self.assertEqual(tomllib.loads(manage.read_config()),
                         {**tomllib.loads(original), 'example': {'enabled': True}})

    def test_failed_discovery_leaves_working_settings_in_place(self):
        self.install()
        before = [p.read_bytes() for p in (manage.CONFIG, manage.CATALOG, manage.STATE / 'config.json')]
        self.discovery.side_effect = RuntimeError('expired')
        self.launch.reset_mock()
        with self.assertRaisesRegex(RuntimeError, 'expired'):
            self.install()
        self.launch.assert_not_called()
        self.assertEqual(before, [p.read_bytes() for p in (manage.CONFIG, manage.CATALOG, manage.STATE / 'config.json')])

    def test_protect_existing_profile(self):
        manage.private_write(manage.CONFIG, '[profiles.bedrock-ws]\nmodel = "custom"\n')
        with self.assertRaisesRegex(SystemExit, 'unmanaged'):
            self.install()
        self.launch.assert_not_called()
