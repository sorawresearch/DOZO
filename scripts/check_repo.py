"""Offline checks for authored code, pinned upstreams and runtime overlay copies."""
import ast
import gzip
from html import unescape
import os
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unicodedata

ROOT=Path(__file__).resolve().parents[1]
# Recognize escaped text in Python, JavaScript, JSON and HTML source, including
# supplementary characters represented by a JSON UTF-16 surrogate pair.
ESCAPE = r"\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|u\{[0-9A-Fa-f]{1,6}\})"
ESCAPED_RANGE = re.compile(r"\[\^?(?:" + ESCAPE + "-" + ESCAPE + r")+\]")
SURROGATE_PAIR = re.compile(r"[\ud800-\udbff][\udc00-\udfff]")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
CODE_SPAN = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)")


def git(*args,cwd=ROOT):
    return subprocess.check_output(['git',*args],cwd=cwd,text=True).strip()


def contains_han(line):
    if r"\u" in line or r"\U" in line:
        # A character range in a regular expression describes accepted input.
        line = ESCAPED_RANGE.sub("", line)
        def decode(match):
            value = int(match[0][2:].strip("{}"), 16)
            return chr(value) if value <= 0x10ffff else match[0]
        line = re.sub(ESCAPE, decode, line)
        line = SURROGATE_PAIR.sub(lambda m: chr(0x10000 + ((ord(m[0][0]) - 0xd800) << 10)
                                                + ord(m[0][1]) - 0xdc00), line)
    if "&#" in line:
        line = unescape(line)
    return not line.isascii() and any(
        unicodedata.name(c, "").startswith(("CJK UNIFIED IDEOGRAPH-", "CJK COMPATIBILITY IDEOGRAPH-"))
        for c in line if not c.isascii()
    )


def check_language(path, text):
    """Chinese prose is allowed in localized manuals. Their code examples remain English."""
    if path.is_relative_to(ROOT / "verification") and path.suffix in {".json", ".txt", ".log", ".tsv"}:
        return  # Preserve measurements, environments and other archived source data.
    if path == ROOT / "docs/handbook/labels.zh-CN.json":
        return  # The handbook translation catalog is text data, like the localized manuals.
    localized = path.name.endswith(".zh-CN.md")
    fence = ""
    for number, line in enumerate(text.splitlines(), 1):
        if localized:
            boundary = FENCE.match(line)
            if boundary and not fence:
                fence = boundary[1]
            elif boundary and boundary[1].startswith(fence) and not boundary[2].strip():
                fence = ""
                continue
            elif not fence:
                line = " ".join(m[2] for m in CODE_SPAN.finditer(line))
        if contains_han(line):
            raise ValueError(f"{path.relative_to(ROOT)}:{number}: write project code and examples in English.")


def check_research_notices(target):
    """Verify the notices accompanying the actual mesh, JS workers and browser fonts."""
    description = Path('third_party/roarm_ws/src/roarm_main/roarm_description/package.xml')
    assert (target / 'mujoco/description/package.xml').read_bytes() == (ROOT / description).read_bytes()
    assets = target / 'workbench/assets'
    assert (target / 'deploy/plugins/radial-step/LICENSE').read_bytes() == (ROOT / 'LICENSE').read_bytes()
    assert 'react -' in (assets / 'third-party-licenses.md').read_text()
    runtime = ROOT / "dozo/assistant/runtime"
    notices = (target / "runtime/dozo/assistant/runtime/dist/ra-worker-licenses.md").read_text()
    manifest = json.loads((runtime / "package.json").read_bytes())
    for package in ("@earendil-works/pi-agent-core", "@earendil-works/pi-ai"):
        assert f"{package} - {manifest['devDependencies'][package]} " in notices, package
    assert (runtime / "pi-LICENSE").read_text() in notices
    assert "Pi agent and provider SDKs" in (target / "THIRD_PARTY.md").read_text()
    font_styles = [path for path in assets.glob('*.css') if b'@font-face' in path.read_bytes()]
    assert font_styles
    for font in ('figtree', 'jetbrains-mono'):
        license_text = (ROOT / 'workbench/node_modules/@fontsource-variable' / font / 'LICENSE').read_bytes()
        assert any(license_text in path.read_bytes()
                   and license_text in gzip.decompress(path.with_suffix('.css.gz').read_bytes())
                   for path in font_styles), font


def main():
    # Include new first-party files, such as design prototypes and root build
    # scripts. Gitlinks keep separately maintained upstream code out of scope.
    names = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':(exclude)third_party')
    entries = [ROOT / name for name in names.split('\0') if name]
    for path in entries:
        relative = path.relative_to(ROOT)
        if (relative.is_relative_to("configs") and ".local." in path.name
                or relative.is_relative_to("configs/robot_learning/extensions")
                or relative.is_relative_to("var/dozo")
                or relative.as_posix() == "configs/research/workbench.overrides.json"):
            raise ValueError(f"Site settings and workspace records must remain local: {relative}")
    files = []
    for path in entries:
        if path.is_symlink():
            # Resolve shared configuration and example links first. Markdown links and imports belong to the canonical file.
            if path.readlink().is_absolute() or not path.resolve(strict=True).is_relative_to(ROOT):
                raise ValueError(f"Authored symlink must stay within the repository: {path}")
        elif path.is_file():
            files.append(path)
    frontend = ROOT / 'workbench'
    published_examples = set()
    python_count=shell_count=json_count=0
    for path in files:
        if path.suffix == '.webp' and (path.is_relative_to(ROOT / 'verification') or
                                       path.is_relative_to(ROOT / 'docs/images') or
                                       path.is_relative_to(ROOT / 'design/prototype') or
                                       path.is_relative_to(frontend / 'public/errors') or
                                       path.is_relative_to(frontend / 'public/assets/publishers')):
            data = path.read_bytes()
            assert data.startswith(b'RIFF') and data[8:12] == b'WEBP', path
            assert int.from_bytes(data[4:8], 'little') + 8 == len(data), path
            continue
        if path == ROOT / 'docs/images/hero.jpg':
            # The README hero, also used as the social preview card.
            data = path.read_bytes()
            assert data.startswith(b'\xff\xd8\xff') and data.endswith(b'\xff\xd9'), path
            continue
        if path == frontend / 'handbook/examples/world-transfer/charuco-demo.avi':
            header = path.read_bytes()[:12]
            assert header[:4] == b'RIFF' and header[8:] == b'AVI ', path
            continue
        if path.suffix == '.png' and path.is_relative_to(frontend / 'handbook/examples'):
            from PIL import Image
            with Image.open(path) as image:
                assert image.format == 'PNG', path
                image.verify()
            continue
        if path.suffix == '.glb' and path.is_relative_to(frontend / 'src/login'):
            # Sign-in scene models: binary glTF 2.0 whose header length matches the file.
            data = path.read_bytes()
            assert data[:4] == b'glTF' and int.from_bytes(data[4:8], 'little') == 2, path
            assert int.from_bytes(data[8:12], 'little') == len(data), path
            continue
        if path.is_relative_to(frontend / 'tests/fixtures') and path.suffix == '.mp4':
            # The browser regression decodes the clip. Check its ISO media header here.
            with path.open('rb') as stream:
                header = stream.read(12)
            assert len(header) == 12 and header[4:8] == b'ftyp', path
            assert 12 <= int.from_bytes(header[:4], 'big') <= path.stat().st_size, path
            continue
        text=path.read_text()
        check_language(path, text)
        assert path.name not in {'auth.json','.env','id_rsa','id_ed25519'},path
        assert not re.search(r'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',text),path
        assert not re.search(r'\b(?:gh[pousr]_[A-Za-z0-9_]{25,}|sk-proj-[A-Za-z0-9_-]{25,})\b',text),path
        if path.suffix=='.py':
            ast.parse(text,filename=str(path));python_count+=1
        if text.startswith('#!/usr/bin/env bash'):
            subprocess.run(['bash','-n',str(path)],check=True);shell_count+=1
        if path.suffix=='.json':
            json.loads(text);json_count+=1
        if path.suffix=='.md':
            for block in re.findall(r'```(?:bash|sh)\n([\s\S]*?)```',text):
                subprocess.run(['bash','-n'],input=block,text=True,check=True)
                for line in block.splitlines():
                    if line.startswith('nvidia-smi ') and '--query-' in line:
                        assert not re.search(r'--query-[^=]+=\S*,\s',line),(path,line)
                    if line.startswith(('mkdir ','chmod ')):
                        assert not re.search(r'\{[^}]*,\s',line),(path,line)
            for target in re.findall(r'\]\(([^)]+)\)',text):
                if target.startswith('/workbench/'):
                    fragment = target.partition('#')[2]
                    assert fragment and f'hash: "{fragment}"' in (frontend / 'src/routes.ts').read_text(), (path, target)
                elif target.startswith('/docs/examples/'):
                    published_examples.add(target.split('#')[0].lstrip('/'))
    # The link checker understands optional Git submodules and fenced examples.
    subprocess.run([sys.executable, ROOT / "scripts/check_documentation.py"], check=True)
    for page in ('preview.html', 'mujoco.html'):
        html = (ROOT/'web'/page).read_text()
        assert '<html lang="en">' in html, page
        javascript=re.findall(r'<script>([\s\S]*?)</script>',html)
        assert len(javascript)==1
        subprocess.run(['node','--check'],input=javascript[0],text=True,check=True)
    versions=json.loads((ROOT/'versions.json').read_text())
    recipe = (ROOT / "simulation/deploy/Dockerfile.reuse-isaac").read_text().splitlines()
    image = versions["isaac_image"]
    assert "FROM " + image["base"] in recipe and "@sha256:" in image["base"]
    assert "FROM " + image["model_client_builder"] + " AS model-client" in recipe
    assert "RUN npm install --global " + image["model_client"] in recipe
    assert re.fullmatch(r"[a-f0-9]{40}", versions["isaac_lab"]["commit"])
    for path,record in versions['sources'].items():
        if (ROOT / path / ".git").exists():
            actual = git("rev-parse", "HEAD", cwd=ROOT/path)
            assert actual == record["commit"], (path, actual, record["commit"])
        staged=git('ls-files','--stage','--',path).split()[1]
        assert staged==record['commit'],(path,'gitlink/index mismatch',staged)
    # Exercise the copy paths without modifying a deployed machine.
    with tempfile.TemporaryDirectory(prefix='dozo-overlay-') as temporary:
        for role in ['simulation','jetson']:
            target=Path(temporary)/role
            target.mkdir()
            sentinel=target/'operator-notes.txt'
            if role == 'jetson':
                sentinel.write_text('preserve operator files\n')
            # The research builder accepts an empty physical staging directory through an alias.
            alias=Path(temporary)/(role+'-mount')/'dozo'
            alias.parent.mkdir()
            alias.symlink_to(target, target_is_directory=True)
            subprocess.run(['bash',str(ROOT/'scripts/install_overlay.sh'),role,str(alias)],check=True,
                           stdout=subprocess.DEVNULL,
                           env={**os.environ, "DOZO_INSTALL_ROOT": "/srv/robotics/site-a", "DOZO_SERVICE_USER": "labrunner"})
            for name in ('LICENSE', 'THIRD_PARTY.md'):
                assert (target / name).read_bytes() == (ROOT / name).read_bytes()
            for lang in ('en', 'zh-CN'):
                manual = (target / 'docs' / f'DOZO-Deployment-Guide.{lang}.md').read_text()
                assert manual.count('<a id="chapter-research-assistant"></a>') == 1
                for anchor in re.findall(r'\]\(#(chapter-[\w-]+)\)', manual):
                    assert f'<a id="{anchor}"></a>' in manual, (lang, anchor)
                assert '](#chapter-research-assistant)' in manual
            for guide in ('project-operations', 'configuration', 'architecture', 'scene-studio', 'world-transfer', 'photo-reconstruction', 'world-learning', 'physical-station'):
                for lang in ('en', 'zh-CN'):
                    name = f"{guide}.{lang}.md"
                    assert (target/'docs'/name).read_bytes() == (ROOT/'docs'/name).read_bytes()
            guides = target / "docs"
            for guide in guides.rglob("*.md"):
                for link in re.findall(r"\]\(([^ :()#]+\.md)(?:#[^)]*)?\)", guide.read_text()):
                    chapter = (guide.parent / link).resolve()
                    if chapter.is_relative_to(guides.resolve()):
                        assert chapter.is_file(), (role, guide, link)
            if role == 'simulation':
                check_research_notices(target)
                for example in published_examples:
                    assert (target / 'workbench' / example).is_file(), example
                entry=(target/'workbench/index.html').read_text()
                for asset in re.findall(r'"(/workbench/assets/[^"]+)"',entry):
                    assert (target/asset.lstrip('/')).is_file(),asset
                assert (target/'workbench/model/roarm.urdf').is_file()
                arena_registry = json.loads((target / 'configs/model_arena/registry.json').read_bytes())
                arena_dir = target / 'configs/model_arena'
                defaults = json.loads((arena_dir / 'matrix.json').read_bytes())['default_benchmarks']
                assert defaults and len(defaults) == len(set(defaults)) and set(defaults) <= set(arena_registry['protocols'])
                assert (arena_dir / 'imports.json').is_file()
                breakdown = json.loads((arena_dir / 'robodojo-breakdowns.json').read_bytes())
                assert breakdown['source_sha256'] == json.loads((arena_dir / 'robodojo.json').read_bytes())['snapshot']['source_sha256']
                assert (target / 'deploy/arena_api.py').is_file()
                for item in arena_registry['families'] + arena_registry['models']:
                    if item.get('logo_url'):
                        assert (target / item['logo_url'].lstrip('/')).is_file(), item['id']
            else:
                assert (target/'workcell-policy/dozo/hardware/deployment/physical_trial.py').is_file()
                for research_module in ('robot_learning/policies', 'training', 'assistant', 'model_arena', 'hardware/deployment/transfer_model.py',
                                        'scenes/store.py', 'data/store.py'):
                    assert not (target / 'workcell-policy/dozo' / research_module).exists(), research_module
                assert (target/'configs/project/physical-station.example.json').is_file()
                assert not (target/'workbench').exists()
                assert not (target/'captures/live/index.html').exists()
            for shared in ("workbench_http.py", "telemetry_archive.py", "host_io.py"):
                assert (target/('src' if role=='jetson' else 'deploy')/shared).read_bytes()==(ROOT/'web'/shared).read_bytes()
            assert not (target/'configs/project/site.local.json').exists()
            assert (target/'configs/project/site.json').read_bytes() == (ROOT/'configs/project/site.json').read_bytes()
            if role == 'jetson':
                assert sentinel.read_text()=='preserve operator files\n'
            for unit in (ROOT/role/'systemd').glob('*.service'):
                expected = unit.read_text().replace('/opt/dozo/current', '/srv/robotics/site-a').replace('User=dozo', 'User=labrunner')
                assert (target/'environment'/unit.name).read_text() == expected
                unit_text=unit.read_text()
                assert unit.name.startswith('dozo-') and 'Description=DOZO by CyPhAI Labs ' in unit_text
            for source in (ROOT/role/'bin').iterdir():
                if source.is_file():
                    assert (target/'bin'/source.name).read_bytes()==source.read_bytes()
            source=ROOT/('simulation/deploy/web_run.py' if role=='simulation' else 'jetson/src/workbench_monitor.py')
            deployed=target/('deploy/web_run.py' if role=='simulation' else 'src/workbench_monitor.py')
            assert deployed.read_bytes()==source.read_bytes()
            if role=='simulation':
                for source, deployed in [('configs/simulation/workbench.json','configs/simulation/workbench.json'),
                                         ('web/simulation_catalog.py','deploy/simulation_catalog.py'),
                                         ('web/workbench_native.py','deploy/workbench_native.py'),
                                         ('web/research_api.py','deploy/research_api.py'),
                                         ('web/workbench_project.py','deploy/workbench_project.py'),
                                         ('web/simulation_telemetry.py','deploy/simulation_telemetry.py'),
                                         ('web/workbench_insights.py','deploy/workbench_insights.py')]:
                    assert (target/deployed).read_bytes()==(ROOT/source).read_bytes()
                for source in (ROOT / 'dozo/robot_learning/training/publisher/setup').iterdir():
                    if source.suffix in {'.sh', '.txt'}:
                        assert (target/'runtime'/source.relative_to(ROOT)).read_bytes() == source.read_bytes()
                for source in (ROOT / 'configs/research/foundation').glob('*.json'):
                    assert (target/source.relative_to(ROOT)).read_bytes() == source.read_bytes()
                for filename in git('ls-files', 'dozo/**/*.py', 'dozo/*.py', ':(exclude)dozo/assistant/runtime/**').splitlines():
                    source = ROOT / filename
                    dest = target / 'runtime' / filename
                    assert dest.read_bytes() == source.read_bytes(), dest
                policy = Path("configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json")
                assert (target / policy).read_bytes() == (ROOT / policy).read_bytes()
                assert not (target / "configs/project/site.local.json").exists()
                for helper in ('collect_tcp.py', 'collect_tcp.html', 'snapshot.py'):
                    assert (target / 'deploy' / helper).read_bytes() == (ROOT / 'scripts/roarm_observation' / helper).read_bytes()
                for helper in ('render_workcell.py','observe.py','verify_pair.py'):
                    assert (target/'deploy/workcell'/helper).read_bytes()==(ROOT/'scripts/roarm_observation'/helper).read_bytes()
                assert (target/'deploy/workcell/scene_geometry.py').read_bytes()==(ROOT/'jetson/src/scene_geometry.py').read_bytes()
            else:
                assert (target/'src/snapshot.py').read_bytes()==(ROOT/'scripts/roarm_observation/snapshot.py').read_bytes()
            if role == 'simulation':
                front=target/'var/visualization/live/index.html'
                assert front.read_bytes()==(ROOT/'web/preview.html').read_bytes()
    print(json.dumps(dict(passed=True,python_files=python_count,bash_files=shell_count,
                          json_files=json_count,frontend_javascript='passed',upstream_pins=len(versions['sources']),
                          overlay_copy_roles=2),indent=2))


if __name__=='__main__':main()
