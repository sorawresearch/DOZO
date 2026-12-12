"""RoboDojo's published simulation and physical main leaderboards, including all ranks."""
import hashlib
from html.parser import HTMLParser
import json
import math
import re

from dozo.core.paths import CONFIG_DIR


ORIGIN = 'https://robodojo-benchmark.com'
ASSET_PATH = r'/assets/index-[A-Za-z0-9_-]+\.js'
KEY = r'(?:"[^"\\]+"|[A-Za-z_$][\w$]*)'
NUMBER = r'(?:\d+(?:\.\d+)?|\.\d+)(?:/(?:\d+(?:\.\d+)?|\.\d+))?'
STRING = r'"(?:[^"\\]|\\.)*"'
TRACK_URL = {'sim': '?bench=sim', 'real': '?bench=real', 'agent': '?bench=sim#agent'}


class _Modules(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script' and attrs.get('type') == 'module' and re.fullmatch(ASSET_PATH, attrs.get('src', '')):
            self.paths.append(attrs['src'])


def _only(items, label):
    if len(items) != 1:
        raise ValueError(f'Official RoboDojo {label} is missing or ambiguous')
    return items[0]


def _score(literal):
    numerator, _, divisor = literal.partition('/')
    denominator = float(divisor or '1')
    if not denominator or not 0 <= (value := float(numerator) / denominator) <= 100:
        raise ValueError('Invalid official RoboDojo score')
    return value


def _agent_rules(text):
    """The publisher's eligibility set uses keys of its documented adjudications."""
    rules, labels = _only(re.findall(r'new Set\(Object\.keys\(([\w$]+)\)\);function [\w$]+\([\w$]+\)\{return ([\w$]+)\[[\w$]+\]\?\?[\w$]+\}', text), 'agent eligibility rules')
    start = _only(list(re.finditer(r'\b' + re.escape(rules) + r'=\{', text)), 'agent decisions').end()
    # A decision may also carry the publisher's remediation notice.
    note = r'\{title:' + STRING + ',description:' + STRING + '(?:,remediation:' + STRING + ')?,evidence:' + STRING + r'\}'
    rule = re.compile('(' + KEY + r'):\[' + note + '(?:,' + note + r')*\]')
    excluded = set()
    while text[start:start+1] != '}':
        entry = rule.match(text, start)
        if not entry:
            raise ValueError('Official RoboDojo agent adjudication format changed')
        excluded.add(entry[1].strip('"'))
        start = entry.end()
        if text[start:start+1] == ',':
            start += 1
    alias_data = _only(re.findall(r'\b' + re.escape(labels) + r'=\{([^{}]*)\}', text), 'agent display names')
    pairs = re.findall('(' + KEY + '):(' + STRING + ')', alias_data)
    if ','.join(k + ':' + v for k, v in pairs) != alias_data:
        raise ValueError('Official RoboDojo display-name mapping changed')
    return excluded, {k.strip('"'): json.loads(v) for k, v in pairs}


def _agent_average(record):
    dims = []
    for field in ('generalizationStd', 'generalizationRand', 'precision', 'longHorizon', 'memory'):
        pair = _only(re.findall(rf',{field}:[\w$]+\(({NUMBER}),({NUMBER})\)', record), 'agent ' + field)
        dims.append(tuple(map(_score, pair)))
    # Exactly the site's Average (w/o Open): the two generalization splits share
    # one dimension. The remaining three dimensions each receive one full weight.
    return [((std + rand) / 2 + precision + horizon + memory) / 4
            for std, rand, precision, horizon, memory in zip(*dims)]


DIMENSIONS = {
    'generalizationStd': 'Generalization (standard)', 'generalizationRand': 'Generalization (random)',
    'precision': 'Precision', 'longHorizon': 'Long horizon', 'memory': 'Memory', 'open': 'Open',
    'arxX5': 'ARX X5', 'piper': 'Piper', 'piperX': 'Piper X',
}


def _task_tables(text):
    """Read the rollout page's two literal score maps and exact model-to-slug map."""
    sim = re.findall(r"JSON\.parse\('([^']+)'\)", text)
    if not sim and 'taskScores' not in text:  # Earlier editions can publish dimensions alone.
        return {}, {}, {}
    sim = _only([json.loads(value) for value in sim if '"successRate"' in value and '"score"' in value], 'simulation tasks')
    # The publisher constructs its reverse display-name map by iterating these exact slug pairs.
    slug_map = _only([value for _, value in re.findall(
        r'\b([\w$]+)=\{([^{}]+)\},[\w$]+=\(\(\)=>\{const [\w$]+=\{\};for\(const\[[\w$]+,[\w$]+\]of Object\.entries\(\1\)',
        text)], 'rollout identifiers')
    slugs = json.loads('{' + re.sub(r'(?:^|(?<=,))([A-Za-z_$][\w$]*):', r'"\1":', slug_map) + '}')
    pair = r'\{score:' + NUMBER + r',successRate:' + NUMBER + r'\}'
    task = KEY + ':' + pair
    model = KEY + r':\{' + task + '(?:,' + task + r')*\}'
    raw = _only(re.findall(r'=\{(' + model + '(?:,' + model + r')*)\};', text), 'real-world tasks')
    real = {}
    for slug, scores in re.findall('(' + KEY + r'):\{(' + task + '(?:,' + task + r')*)\}', raw):
        real[slug.strip('"')] = {k.strip('"'): [_score(a), _score(b)] for k, a, b in
            re.findall('(' + KEY + r'):\{score:(' + NUMBER + '),successRate:(' + NUMBER + r')\}', scores)}
    if not isinstance(sim, dict) or not all(isinstance(tasks, dict) for tasks in sim.values()):
        raise ValueError('Invalid official simulation task table')
    simulation = {}
    for slug, tasks in sim.items():
        simulation[slug] = {}
        for key, values in tasks.items():
            nums = [values['score'], values['successRate']]
            if any(type(v) not in (float, int) or not 0 <= v <= 100 for v in nums):
                raise ValueError('Invalid official task score')
            simulation[slug][key] = nums
    return slugs, simulation, real


def _ranked_rows(payload, types, track, breakdowns, slugs, tasks, excluded=(), labels=None):
    records = re.findall(r'\{[^{}]+\}', payload)
    if not records or ','.join(records) != payload:
        raise ValueError('Official RoboDojo table structure changed')
    ranked, seen = [], set()
    for record in records:
        name = _only(re.findall(r'\{model:"([^"\\]+)"', record), 'model name')
        if name in seen or name not in types:
            raise ValueError('Duplicate or unclassified official RoboDojo model')
        seen.add(name)
        # The publisher displays agent entries on a separate track. Some reference rows
        # also appear on the main page with a dash in the rank column.
        agent = 'agent' in types[name]
        if (track == 'sim' and agent) or (track == 'agent' and (not agent or name in excluded)):
            continue
        if track == 'agent':
            score, success = _agent_average(record)
        else:
            expression = (rf',average:[\w$]+\(({NUMBER}),({NUMBER})\)\}}' if track == 'sim'
                          else rf',score:({NUMBER}),successRate:({NUMBER}),')
            pair = _only(re.findall(expression, record), 'average score and success rate')
            score, success = map(_score, pair)
        team = re.search(r',team:"([^"\\]+)"', record)
        display = (labels or {}).get(name, name)
        dims = {}
        for field, title in DIMENSIONS.items():
            if ',' + field + ':' not in record:
                continue
            pair = re.findall(rf',{field}:[\w$]+\(({NUMBER}),({NUMBER})\)', record)
            if not pair and re.search(rf',{field}:null(?:,|\}})', record):
                continue
            dims[title] = list(map(_score, _only(pair, title)))
        breakdowns[display] = {'dimensions': dims, 'tasks': tasks.get(slugs.get(name), {})}
        ranked.append([display, team[1] if team else 'RoboDojo Team', types[name], score, success])
    if not ranked:
        raise ValueError('Official RoboDojo board has no ranked models')
    # Mirrors the default Average / Score sort. Double ties need the site's locale collation.
    if len({(r[3], r[4]) for r in ranked}) != len(ranked):
        raise ValueError('Official RoboDojo score tie requires an updated ranking check')
    ranked.sort(key=lambda r: (-r[3], -r[4]))
    # The table rounds halves upward with a small epsilon before formatting to two decimals.
    return [[*r[:3], *(math.floor((value + 1e-10) * 100 + 0.5) / 100 for value in r[3:])] for r in ranked]


def read_board(source, fetch, archive=None):
    """Read only literal data from the site's first-party bundle. Never execute publisher code."""
    page = _Modules()
    page.feed(fetch(source['url']).decode())
    artifact = ORIGIN + _only(page.paths, 'data module')
    body = fetch(artifact)
    text = body.decode()
    # Minified identifiers may contain "$", as in $o="RoboDojo Team".
    dates = re.findall(r'"(\d{4}-\d{2}-\d{2}T00:00:00\.000Z)",[\w$]+="\d{4}\.\d{2}\.\d{2}",[\w$]+="RoboDojo Team"', text)
    edition = _only(dates, 'edition')
    if '{dimension:"average",metric:"score"}' not in text or not re.search(r'displayRank:[\w$]+\+1', text):
        raise ValueError('Official RoboDojo ranking specification changed')
    # Constrain the lookup to a single flat mapping of model names to method types.
    mappings = re.findall(r'\{((?:' + KEY + r':"[a-z-]+",)*' + KEY + r':"[a-z-]+")\}', text)
    mapping = _only([m for m in mappings if ':"agent"' in m and ':"vla"' in m and ':"wam"' in m], 'method types')
    pairs = re.findall('(' + KEY + r'):"([a-z-]+)"', mapping)
    types = {name.strip('"'): kind for name, kind in pairs}
    known_types = {'vla', 'wam', 'il', 'vlm-wam', 'vla-wam', 'vla-vlm', 'agent', 'agent-wam', 'agent-vla'}
    if len(types) != len(pairs) or set(types.values()) - known_types:
        raise ValueError('Duplicate or unknown official RoboDojo model classification')
    arrays = re.findall(r'\[(\{model:[^\[\]]+?)\]', text)
    slugs, sim_tasks, real_tasks = _task_tables(text)
    tracks, details = {}, {k: {} for k in TRACK_URL}
    for track, field in [('sim', 'generalizationStd:'), ('real', 'arxX5:')]:
        payload = _only([p for p in arrays if field in p], track + ' board')
        tracks[track] = _ranked_rows(payload, types, track, details[track], slugs, real_tasks if track == 'real' else sim_tasks)
        if track == 'sim':
            excluded, labels = _agent_rules(text)
            tracks['agent'] = _ranked_rows(payload, types, 'agent', details['agent'], slugs, sim_tasks, excluded, labels)
    digest = hashlib.sha256(body).hexdigest()
    if archive is not None:
        archive(digest, body)
    return {'edition': edition, 'artifact_url': artifact, 'source_sha256': digest, 'tracks': tracks, 'breakdowns': details}


def evidence_valid(evidence):
    return (evidence.get('source_revision') == 'sha256 ' + evidence['source_sha256']
            and bool(re.fullmatch(re.escape(ORIGIN) + ASSET_PATH, evidence.get('artifact_url', '')))
            and evidence.get('evidence_url') in {ORIGIN + '/leaderboard' + query for query in TRACK_URL.values()}
            and bool(evidence.get('locator')))


def catalog(reg, state):
    source = next((s for s in reg['sources'] if s['kind'] == 'robodojo'), None)
    if not source:
        return reg
    config = json.loads((CONFIG_DIR / 'model_arena/robodojo.json').read_bytes())
    board = state.get('official_boards', {}).get(source['id'], config['snapshot'])
    # Older caches of the identical publisher module contain just the two main tables.
    if board['source_sha256'] == config['snapshot']['source_sha256']:
        if 'breakdowns' not in board:
            seed = json.loads((CONFIG_DIR / 'model_arena/robodojo-breakdowns.json').read_bytes())
            if seed['source_sha256'] == board['source_sha256']:
                board = {**board, 'breakdowns': seed['tracks']}
        board = {**config['snapshot'], **board, 'tracks': {**config['snapshot']['tracks'], **board['tracks']}}
    models = {m['id']: m for m in reg['models']}
    families = list(reg['families'])
    families.append({'id': 'robodojo-entries', 'name': 'RoboDojo entrants', 'monogram': 'RD', 'color': '#72ACC4', 'hf_org': None})
    results = list(reg['results'])
    snapshot_at = board.get('checked_at') or config['snapshot_at']
    for track, ranked in board['tracks'].items():
        bench = 'robodojo-' + track
        for rank, (name, contributor, kind, points, success) in enumerate(ranked, 1):
            alias = config['models'].get(name, {})
            model_id = alias.get('id') or ('robodojo-' + re.sub('[^a-z0-9]+', '-', name.lower()).strip('-') + '-' + hashlib.sha256(name.encode()).hexdigest()[:6])
            if model_id not in models:
                parent = models.get(alias.get('parent_model'), {})
                models[model_id] = {'id': model_id, 'name': alias.get('name', name), 'family': parent.get('family', 'robodojo-entries'),
                                    'series': parent.get('series', name), 'summary': f'{kind.upper()} entry on the official RoboDojo leaderboard.',
                                    'parent_model': parent.get('id'), 'released': None, 'license': None, 'open_weights': None,
                                    'params': {'value': None, 'source': None, 'kind': 'stated'}, 'inputs': [], 'arms': None}
            results.append({'model': model_id, 'source': source['id'], 'benchmark': bench, 'protocol': 'reference',
                            'breakdown': board.get('breakdowns', {}).get(track, {}).get(name),
                            'values': {'average': points, 'success_rate': success}, 'snapshot_at': snapshot_at,
                            'third_party': contributor == 'RoboDojo Team',
                            'protocol_note': f"{contributor} · official {board['edition'][:10]} edition.",
                            'evidence': {'reported_model': name, 'contributor': contributor, 'method_type': kind, 'edition': board['edition'],
                                         'source_revision': 'sha256 ' + board['source_sha256'], 'source_sha256': board['source_sha256'],
                                         'evidence_url': ORIGIN + '/leaderboard' + TRACK_URL[track], 'artifact_url': board['artifact_url'],
                                         'locator': f'Official {track} leaderboard · {name} · Average (Score / SR)'},
                            'counts': {'average': {'official_rank': rank, 'ranked_entries': len(ranked), 'metric_unit': 'points'},
                                       'success_rate': {'metric_unit': '%'}}})
    return {**reg, 'models': list(models.values()), 'families': families, 'results': results,
            'revision': hashlib.sha256((reg['revision'] + board['source_sha256']).encode()).hexdigest()[:12]}
