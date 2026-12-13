import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import model_catalog as catalog


class CatalogTests(unittest.TestCase):
    def test_failed_bedrock_speeds_are_removed_from_both_picker_fields(self):
        def model(slug):
            return {'slug': slug, 'service_tiers': [{'id': 'priority'}, {'id': 'ultrafast'}],
                    'additional_speed_tiers': ['fast', 'ultrafast']}
        models = [model(slug) for slug in ('global.openai.gpt-6.2-sol', 'global.openai.gpt-6.2-astra', 'gpt-6.2-sol')]
        native = copy.deepcopy(models[2])
        catalog.apply_bedrock_capability_results(models, {'unavailable': {
            models[0]['slug']: ['priority', 'ultrafast'], models[1]['slug']: ['priority'],
        }})
        self.assertEqual(models[0]['service_tiers'], [])
        self.assertEqual(models[0]['additional_speed_tiers'], [])
        self.assertEqual(models[1]['service_tiers'], [{'id': 'ultrafast'}])
        self.assertEqual(models[1]['additional_speed_tiers'], ['ultrafast'])
        self.assertEqual(models[2], native)

    def test_persistent_is_removed_only_from_reported_bedrock_models(self):
        models = [{'slug': slug, 'supported_reasoning_levels': [{'effort': 'ultra'}, {'effort': 'persistent'}]}
                  for slug in ('gpt-6.3-astra', 'global.openai.gpt-6.3-astra')]
        catalog.apply_bedrock_capability_results(models, {
            'unavailable': {}, 'unavailable_reasoning': {models[1]['slug']: ['persistent']},
        })
        self.assertEqual(models[1]['supported_reasoning_levels'], [{'effort': 'ultra'}])
        self.assertEqual(models[0]['supported_reasoning_levels'][-1], {'effort': 'persistent'})

    def test_active_ids_keep_exact_fresh_capabilities_and_namespace(self):
        templates = [
            {'slug': 'gpt-6.2-sol', 'display_name': 'GPT-6.2-Sol', 'priority': 1,
             'tool_mode': 'code_mode_only', 'context_window': 500000,
             'service_tiers': [{'id': 'ultrafast'}], 'visibility': 'list'},
            {'slug': 'gpt-6.1-sol', 'display_name': 'GPT-6.1 Sol', 'priority': 8,
             'upgrade': {'model': 'gpt-6.2-sol'}},
        ]
        unchanged = copy.deepcopy(templates)
        result = catalog.build_catalog([
            {'model': 'us.openai.gpt-6.2-sol'},
            {'model': 'global.openai.gpt-6.1-sol'},
            {'model': 'global.openai.gpt-6.2-sol'},
            {'model': 'global.openai.unknown'},
        ], templates)['models']
        self.assertEqual([m['slug'] for m in result], [
            'global.openai.gpt-6.2-sol', 'global.openai.gpt-6.1-sol', 'us.openai.gpt-6.2-sol'])
        self.assertEqual(result[0]['tool_mode'], 'code_mode_only')
        self.assertEqual(result[0]['context_window'], 500000)
        self.assertEqual(result[0]['service_tiers'], [{'id': 'ultrafast'}])
        self.assertEqual(result[2]['display_name'], 'GPT-6.2 Sol (US cross-region)')
        self.assertEqual(result[1]['upgrade']['model'], 'global.openai.gpt-6.2-sol')
        self.assertEqual(templates, unchanged)

    def test_refresh_does_not_inherit_live_catalog_or_modify_auth_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            live = home / '.codex'
            live.mkdir()
            original = {'fetched_at': '2020-01-01T00:00:00Z', 'models': []}
            (live / 'models_cache.json').write_text(json.dumps(original))
            (live / 'auth.json').write_text('{"test_fixture":true}')
            (live / 'config.toml').write_text('model_catalog_json = "/stale/catalog.json"')
            fresh = {'slug': 'gpt-6.2-astra', 'display_name': 'GPT-6.2-Astra'}
            def fake_list(provider, env, executable):
                isolated = Path(env['CODEX_HOME'])
                self.assertNotEqual(isolated, live)
                self.assertEqual(provider, 'openai')
                self.assertEqual(executable, catalog.CODEX)
                self.assertNotIn('model_catalog_json', (isolated / 'config.toml').read_text())
                self.assertEqual(json.loads((isolated / 'models_cache.json').read_text())['fetched_at'], '2000-01-01T00:00:00Z')
                (isolated / 'models_cache.json').write_text(json.dumps({'models': [fresh]}))
                return [{'model': 'gpt-6.2-astra'}]
            with patch.object(Path, 'home', return_value=home), patch.object(catalog, 'list_models', side_effect=fake_list):
                self.assertEqual(catalog.fresh_templates(), [fresh])
            self.assertEqual(json.loads((live / 'models_cache.json').read_text()), original)
            self.assertEqual((live / 'auth.json').read_text(), '{"test_fixture":true}')


if __name__ == '__main__':
    unittest.main()
