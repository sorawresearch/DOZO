# make setup creates .venv on the Python minor version in .python-version and installs
# requirements-dev.txt into it. Python targets use that environment unless PYTHON is given.
PYTHON ?= $(if $(wildcard .venv/bin/python),.venv/bin/python,python3)
.PHONY: help setup build check lint refresh-guide test test-python test-rules test-browser rehearse-gateway python-version
help:
	@echo "make setup      Fetch the pinned mesh, create the Python 3.12 .venv and install all dependencies"
	@echo "make build      Build the assistant worker and seal the browser workbench"
	@echo "make rehearse-gateway   Start and verify a disposable local HTTPS gateway"
	@echo "bin/dozo start  Install and run DOZO on this computer (docs/local-app.en.md)"
	@echo "make lint       Check first-party Python, local documentation links and the exported guide"
	@echo "make check      Check project files, upstream pins and both role overlays"
	@echo "make test-rules Build the workbench and check its shared controls, loading and data rules"
	@echo "make test       Run the offline Python and disposable browser suites (test-python, test-browser)"
	@echo "make refresh-guide     Rebuild docs/deployment-guide.en.md from its chapters"
	@echo "Deploy          python3 scripts/deploy_project.py simulation --deploy"

setup:
	git submodule update --init -- third_party/roarm_ws
	test -x .venv/bin/python || uv venv .venv
	@$(MAKE) --no-print-directory python-version PYTHON=.venv/bin/python
	uv pip install --python .venv/bin/python -r requirements-dev.txt
	npm --prefix workbench ci
	npm --prefix dozo/assistant/runtime ci

build:
	npm --prefix dozo/assistant/runtime run build
	npm --prefix workbench run build

python-version:
	@$(PYTHON) -c 'import sys; want = open(".python-version").read().strip(); have = "%d.%d" % sys.version_info[:2]; sys.exit(None if have == want else "$(PYTHON) is Python " + have + ". DOZO tools use Python " + want + ". Move an incompatible .venv aside and run make setup or pass PYTHON=<a Python " + want + " interpreter>.")'

lint: python-version
	$(PYTHON) -m ruff check .
	$(PYTHON) scripts/check_documentation.py
	$(PYTHON) scripts/export_guides.py --check

# The English compilation is generated. The Chinese installation guide is authored separately.
refresh-guide:
	@set -e; output=$$(mktemp -d); trap 'rm -rf "$$output"' EXIT; \
	  $(PYTHON) scripts/export_guides.py "$$output" --source-base ../; \
	  cp "$$output/DOZO-Deployment-Guide.en.md" docs/deployment-guide.en.md

rehearse-gateway: python-version
	$(PYTHON) scripts/rehearse_gateway.py

check: python-version
	$(PYTHON) scripts/check_repo.py

# Workers launched by subprocess tests must be able to import the same checkout.
test-python: export PYTHONPATH := $(CURDIR)$(if $(PYTHONPATH),:$(PYTHONPATH))
test-python: python-version
	$(PYTHON) -m unittest discover -s tests
	$(PYTHON) -m unittest discover -s web/tests
	$(PYTHON) -m unittest discover -s jetson/tests

test-rules: build
	node workbench/tests/build-shape.mjs
	node workbench/tests/css-rules.mjs
	node workbench/tests/control-rules.mjs
	node workbench/tests/copy-rules.mjs
	node workbench/tests/ui-purity.mjs
	node workbench/tests/pure-functions.mjs
	node workbench/tests/write.mjs
	node workbench/tests/response-cache.mjs
	node workbench/tests/home-layout.mjs
	node workbench/tests/auth-observation-order.mjs
	node workbench/tests/run-submission.mjs
	node workbench/tests/login-reach.mjs

test-browser: python-version test-rules
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/arena_fixture.py --test
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/simulation_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/studies_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/rsi_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/settings_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/start_fixture.py

test: test-python test-browser
