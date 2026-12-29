import base64
import hashlib
import io
import json
import tarfile
import unittest
from unittest.mock import call, patch

import package_sizes as sizes


class Sizes(unittest.TestCase):
    @patch('package_sizes.Path.write_text')
    @patch('package_sizes.measure')
    @patch('package_sizes.fetch')
    def test_public_releases_ignore_private_checkout_and_unpublished_engines(self, fetch, measure, save):
        name = '@owner/regpick-linux-x64-gnu'
        legacy = {'dist': {'integrity': 'legacy'}}
        native = {'dist': {'integrity': 'root'}, 'regpickNative': 1,
                  'optionalDependencies': {name: '0.100.0'}}
        engines = {'0.100.0': {'dist': {'integrity': 'engine'}}, '0.101.0': {}}
        fetch.side_effect = [
            json.dumps({'versions': {'0.100.0': native, '0.99.1': legacy}}),
            b'new', b'old',
            json.dumps({'versions': engines}), b'engine',
        ]
        measure.return_value = dict.fromkeys(sizes.FIELDS, 1)
        with patch('sys.stdout', io.StringIO()):
            self.assertEqual(sizes.main('stable'), 0)
        self.assertEqual(fetch.call_args_list, [
            call('regpick'), call('regpick/-/regpick-0.100.0.tgz'), call('regpick/-/regpick-0.99.1.tgz'),
            call('@owner%2fregpick-linux-x64-gnu'), call(name + '/-/regpick-linux-x64-gnu-0.100.0.tgz'),
        ])
        rows = json.loads(save.call_args.args[0])['records']
        self.assertEqual([r['package'] for r in rows], ['regpick', 'regpick', name])
        self.assertNotIn('previous', rows[-1])

    def test_channels(self):
        meta = {'versions': ['1.0.2', '1.0.10', '1.0.1', '0.1.0', '2.0.0-rc.2', '2.0.0-rc.10']}
        self.assertEqual(sizes.history(meta, 'stable'), ['1.0.10', '1.0.2', '1.0.1'])
        self.assertEqual(sizes.history(meta, 'rc'), ['2.0.0-rc.10', '2.0.0-rc.2'])

    def test_sizes_and_integrity(self):
        buffer = io.BytesIO()
        manifest = b'{"name":"regpick","version":"1.0.0"}'
        with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
            for path, data in [('package.json', manifest), ('a.cjs', b'12'), ('a.d.mts', b'123'),
                               ('README.md', b'1'), ('a.js.map', b'12')]:
                info = tarfile.TarInfo('package/' + path)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        data = buffer.getvalue()
        digest = 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode()
        row = sizes.measure(data, 'regpick', '1.0.0', digest)
        self.assertEqual(list(row.values()), [len(data), len(manifest)+8, 2, 3, 1, len(manifest)+2])
        with self.assertRaises(ValueError):
            sizes.measure(data, 'regpick', '1.0.1', digest)
        with self.assertRaises(ValueError):
            sizes.measure(data + b'!', 'regpick', '1.0.0', digest)

    @patch('subprocess.check_output', return_value=b'404')
    def test_missing_metadata_vs_missing_archive(self, _):
        self.assertEqual(sizes.packages(json.loads(sizes.fetch('regpick')), 'stable'), {'regpick': []})
        with self.assertRaises(ValueError):
            sizes.fetch('regpick/-/regpick-1.0.0.tgz')

    def test_unsafe_or_mismatched_platform_coordinates(self):
        for dependencies in [{}, {'../other': '1.0.0'}, {'@owner/regpick-x64': '^1.0.0'}]:
            with self.subTest(dependencies=dependencies), self.assertRaises(ValueError):
                manifest = {'regpickNative': 1, 'optionalDependencies': dependencies}
                sizes.packages({'versions': {'1.0.0': manifest}}, 'stable')

    @patch('package_sizes.measure')
    @patch('package_sizes.fetch')
    def test_change_and_baseline(self, fetch, measure):
        fetch.side_effect = [
            b'{"versions":{"1.0.0":{"dist":{"integrity":"a"}},"1.0.1":{"dist":{"integrity":"b"}}}}',
            b'new', b'old',
        ]
        measure.side_effect = [dict.fromkeys(sizes.FIELDS, n) for n in (10, 12)]
        metadata = json.loads(fetch('regpick'))
        current, previous = sizes.collect('regpick', 'stable', metadata, sizes.history(metadata, 'stable'))
        self.assertEqual(current['previous'], '1.0.0')
        self.assertEqual(current['delta']['tgz'], -2)
        self.assertNotIn('delta', previous)
        self.assertIn('10 (-2)', sizes.render([current, previous]))


if __name__ == '__main__':
    unittest.main()
