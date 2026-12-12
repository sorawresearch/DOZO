"""Exercise complete official table replacement, ordinal provenance and failed refreshes."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from dozo.model_arena import leaderboards as arena
from dozo.model_arena.sources import read_source


class OfficialLeaderboardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        catalog = arena.registry()
        self.src = next(s for s in catalog['sources'] if s['kind'] == 'robodojo')
        self.addCleanup(patch.stopall)
        patch.object(arena, 'registry', return_value={**catalog, 'sources': [self.src], 'results': []}).start()
        self.sim = [('Pi-05', 11.44, 6.93), ('Example', 50, 45)]
        self.module = '/assets/index-abc123.js'

    def bundle(self):
        rows = ','.join(f'{{model:{json.dumps(name)},generalizationStd:o(1,1),average:o({score},{sr})}}'
                        for name, score, sr in self.sim)
        return ('const m={"Pi-05":"vla",Example:"wam",Other:"vla",Assistant:"agent",Compliant:"agent"},'
                'rules={Assistant:[{title:"Rule",description:"Example",evidence:"Reference"}]},names={Compliant:"Valid agent"},'
                'keys=new Set(Object.keys(rules));function display(e){return names[e]??e} const '
                'd="2026-11-18T00:00:00.000Z",v="2026.11.18",t="RoboDojo Team",'
                'def={dimension:"average",metric:"score"},rank={displayRank:i+1},'
                f's=[{rows},{{model:"Assistant",generalizationStd:o(1,1),average:o(100,100)}},'
                '{model:"Compliant",generalizationStd:o(35.32,32.67),generalizationRand:o(31.4,28.33),'
                'precision:o(12.65,4),longHorizon:o(21.45,8.25),memory:o(43.04,38.67),open:o(100,100),average:o(99,99)}],'
                'r=[{model:"Pi-05",score:229/10,successRate:12.8,arxX5:o(27.7,13.3)}];').encode()

    def fetch(self, url):
        if url == self.src['url']:
            return f'<script type="module" src="{self.module}"></script>'.encode()
        self.assertEqual(url, 'https://robodojo-benchmark.com' + self.module)
        return self.bundle()

    def pull(self):
        arena.start_pull(self.root, 'editor', self.fetch, background=False)
        return arena.overview(self.root)

    def test_seed_matches_displayed_edition_and_units(self):
        data = arena.overview(self.root)
        for bench, total, rank, score, success in [('robodojo-sim', 60, 28, 11.44, 6.93), ('robodojo-real', 14, 5, 22.9, 12.8)]:
            board = [row for row in data['published'] if row['benchmark'] == bench]
            self.assertEqual(sorted(r['official_rank'] for r in board if r['suite'] == 'average'), list(range(1, total + 1)))
            pi = {r['suite']: r for r in board if r['model'] == 'pi05-robodojo'}
            self.assertEqual((pi['average']['value'], pi['average']['metric_unit'], pi['average']['ranked_entries'], pi['average']['official_rank']),
                             (score, 'points', total, rank))
            self.assertEqual((pi['success_rate']['value'], pi['success_rate']['metric_unit']), (success, '%'))
            self.assertNotIn('official_rank', pi['success_rate'])
            self.assertEqual(pi['average']['verification'], 'publisher_snapshot')
            self.assertEqual(pi['average']['edition'][:10], '2026-11-18')
        pi = data['breakdowns']['robodojo-sim:pi05-robodojo']
        self.assertEqual(pi['tasks']['arrange_largest_number'], [5.13, 1.33])
        self.assertEqual(pi['tasks']['align_blocks'], [0, 0])
        self.assertEqual(data['breakdowns']['robodojo-real:pi05-robodojo']['dimensions']['ARX X5'], [27.7, 13.3])
        self.assertEqual({m['id'] for m in data['models']}, {m['id'] for m in arena.catalog_for_workspace(self.root)['models']})
        agent = sorted((r['official_rank'], r['reported_model'], r['value']) for r in data['published']
                       if r['benchmark'] == 'robodojo-agent' and r['suite'] == 'average')
        self.assertEqual(agent, [(1, 'WorldScape-R²SI', 45.93), (2, 'GPT-6 Astra', 27.63),
                                 (3, 'DeepSeek V4.1 Flash', 2.12), (4, 'GPT-5.5', 0.70)])

    def test_refresh_adds_removes_and_reranks_as_one_snapshot(self):
        def pi(data):
            return next(r for r in data['published'] if r['model'] == 'pi05-robodojo' and r['benchmark'] == 'robodojo-sim' and r['suite'] == 'average')

        first = self.pull()
        self.assertEqual((pi(first)['official_rank'], pi(first)['ranked_entries']), (2, 2))
        self.assertEqual(len(first['published']), 8)
        self.assertEqual(first['breakdowns']['robodojo-sim:pi05-robodojo'],
                         {'dimensions': {'Generalization (standard)': [1, 1]}, 'tasks': {}})
        self.assertNotIn('Assistant', [m['name'] for m in first['models']])
        agent = {r['suite']: r for r in first['published'] if r['benchmark'] == 'robodojo-agent'}
        self.assertEqual((agent['average']['official_rank'], agent['average']['ranked_entries'], agent['average']['value']), (1, 1, 27.63))
        self.assertEqual(agent['success_rate']['value'], 20.36)
        self.assertEqual(agent['average']['reported_model'], 'Valid agent')
        self.assertTrue(agent['average']['evidence_url'].endswith('#agent'))
        attested = arena.review(self.root, [{'id': 'seed:' + self.src['id'], 'accept': True}], 'reviewer')
        self.assertEqual(pi(attested)['verification'], 'operator')
        self.sim = [('Pi-05', 90, 80), ('Other', 12, 10)]
        second = self.pull()
        row = pi(second)
        self.assertEqual((row['official_rank'], row['value'], row['status'], row['verification']), (1, 90, 'unconfirmed', 'publisher_snapshot'))
        self.assertNotIn('Example', [m['name'] for m in second['models']])
        self.assertIn('Other', [m['name'] for m in second['models']])
        snapshot = self.root / 'var/dozo/arena/snapshots' / row['source_sha256']
        self.assertEqual(hashlib.sha256(snapshot.read_bytes()).hexdigest(), row['source_sha256'])
        self.assertEqual(pi(arena.overview(self.root)), row)
        self.sim.append(('Other', 5, 1))
        failed = self.pull()
        self.assertEqual(failed['sources'][0]['state'], 'unreachable')
        self.assertEqual(pi(failed), row)
        fresh = arena.review(self.root, [{'id':'seed:' + self.src['id'], 'accept':True}], 'reviewer2')
        self.assertEqual(pi(fresh)['confirmed_by'], 'reviewer2')

    def test_pull_reads_minified_identifiers_and_remediation_notices(self):
        self.module = '/assets/index-sample_1.js'
        self.bundle = lambda: (Path(__file__).parent / 'fixtures/robodojo-sample.js').read_bytes()
        data = self.pull()
        self.assertEqual(data['sources'][0]['state'], 'current')
        rows = {}
        for r in data['published']:
            self.assertEqual(r['edition'], '2026-12-10T00:00:00.000Z')
            if r['suite'] == 'average':
                rows.setdefault(r['benchmark'], []).append((r['official_rank'], r['reported_model'], r['value'], r['ranked_entries']))
        # Equal simulation scores are ordered by success rate.
        self.assertEqual(sorted(rows['robodojo-sim']), [
            (1, 'North', 48.4, 4), (2, 'South', 48.4, 4), (3, 'Pi-05', 11.44, 4), (4, 'West', 0.21, 4)])
        self.assertEqual(sorted(rows['robodojo-real']), [(1, 'North', 25, 2), (2, 'Pi-05', 22.9, 2)])
        # Trial-A is ineligible. The other agents rank by their weighted dimensions without Open.
        self.assertEqual(sorted(rows['robodojo-agent']), [(1, 'Sample A²', 9, 2), (2, 'Sample B', 7, 2)])
        success = next(r['value'] for r in data['published'] if r['model'] == 'pi05-robodojo'
                       and r['benchmark'] == 'robodojo-sim' and r['suite'] == 'success_rate')
        self.assertEqual(success, 6.93)
        details = data['breakdowns']
        self.assertEqual(details['robodojo-sim:pi05-robodojo']['tasks']['arrange_largest_number'], [5.13, 1.33])
        self.assertEqual(details['robodojo-real:pi05-robodojo'], {
            'dimensions': {'ARX X5': [27.7, 13.3]}, 'tasks': {'stack': [4.5, 0.5], 'carry': [0, 0]}})
        agent = next(r for r in data['published'] if r['reported_model'] == 'Sample A²' and r['suite'] == 'success_rate')
        self.assertEqual(agent['value'], 4)
        self.assertEqual(details['robodojo-agent:' + agent['model']]['tasks'], {'stack': [3, 2]})

    def test_does_not_follow_external_module_or_execute_expressions(self):
        self.module = 'https://other.example/assets/index-test.js'
        with self.assertRaisesRegex(ValueError, 'module'):
            read_source(self.src, self.fetch)
        self.module = '/assets/index-test.js'
        self.sim = [('Pi-05', 'call()', 1)]
        with self.assertRaisesRegex(ValueError, 'average'):
            read_source(self.src, self.fetch)
