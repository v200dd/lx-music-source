"""统一聚合构建器的离线回归测试。"""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import BuildAggregate as builder
from CreateLatest import VERSIONS


class AggregateBuildTests(unittest.TestCase):
    def test_committed_outputs_match_all_upstream_versions(self):
        outputs, manifest = builder.render()
        self.assertEqual({entry['id'] for entry in manifest}, set(VERSIONS))
        self.assertEqual(len(manifest), len(VERSIONS))
        for path, text in outputs.items():
            self.assertEqual(path.read_bytes(), text.encode('utf-8'), str(path))

    def test_metadata_keeps_original_author(self):
        info = builder.script_info(
            '/**\n * @name 原始源\n * @version v2\n * @author 原作者\n */\n',
            'example', '1',
        )
        self.assertEqual(info['name'], '原始源')
        self.assertEqual(info['version'], 'v2')
        self.assertEqual(info['author'], '原作者')

    def fixture(self, root: Path, order=None):
        (root / 'allinone').mkdir()
        (root / 'alpha').mkdir()
        config = {'version': '1.0.0', 'repository': 'https://example.invalid/repo',
                  'source_order': ['alpha'] if order is None else order, 'defaults': {}}
        (root / 'allinone/config.json').write_text(json.dumps(config), encoding='utf-8')
        (root / 'allinone/runtime.js').write_text(
            '__VERSION__ __REPOSITORY__\n' + builder.DEFAULTS_MARKER
            + '\n[' + builder.PROVIDER_MARKER + ']\n', encoding='utf-8')
        (root / 'alpha/1.js').write_text(
            '/*!\n * @name Alpha\n * @author Original\n */\n'
            'const literal = "__VERSION__";\n', encoding='utf-8')

    def test_check_detects_stale_without_modifying_it(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(builder, 'VERSIONS', {'alpha': '1'}):
            root = Path(temp)
            self.fixture(root)
            self.assertFalse(builder.build(check=True, root=root))
            self.assertFalse((root / 'allinone/latest.js').exists())
            self.assertTrue(builder.build(root=root))
            self.assertTrue(builder.build(check=True, root=root))
            (root / 'alpha/1.js').write_text('changed', encoding='utf-8')
            old = (root / 'allinone/latest.js').read_bytes()
            self.assertFalse(builder.build(check=True, root=root))
            self.assertEqual((root / 'allinone/latest.js').read_bytes(), old)

    def test_does_not_replace_placeholders_in_upstream_code(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(builder, 'VERSIONS', {'alpha': '1'}):
            root = Path(temp)
            self.fixture(root)
            outputs, _ = builder.render(root)
            self.assertIn('const literal = "__VERSION__";', outputs[root / 'allinone/latest.js'])

    def test_rejects_missing_duplicate_or_extra_providers(self):
        for order in ([], ['alpha', 'alpha'], ['alpha', 'unknown']):
            with self.subTest(order=order), tempfile.TemporaryDirectory() as temp, patch.object(builder, 'VERSIONS', {'alpha': '1'}):
                root = Path(temp)
                self.fixture(root, order)
                with self.assertRaises(ValueError):
                    builder.render(root)


if __name__ == '__main__':
    unittest.main()
