# Install the CPU development dependencies from requirements-dev.txt.
PYTHON ?= python3
.PHONY: help setup build check lint refresh-guide test test-python test-browser rehearse-gateway
help:
	@echo "make setup      Fetch the pinned mesh and install the browser and assistant dependencies"
	@echo "make build      Build the assistant worker and seal the browser workbench"
	@echo "make rehearse-gateway   Start and verify a disposable local HTTPS gateway"
	@echo "make lint       Check first-party Python and local documentation links"
	@echo "make check      Check project files, upstream pins and both role overlays"
	@echo "make test       Run the offline Python and disposable browser suites"
	@echo "Deploy          python3 scripts/deploy_project.py simulation --deploy"

setup:
	git submodule update --init -- third_party/roarm_ws
	npm --prefix workbench ci
	npm --prefix dozo/assistant/runtime ci

build:
	npm --prefix dozo/assistant/runtime run build
	npm --prefix workbench run build

lint:
	$(PYTHON) -m ruff check .
	$(PYTHON) scripts/check_documentation.py
	$(PYTHON) scripts/export_guides.py --check

# The English compilation is generated. The Chinese installation guide is authored separately.
refresh-guide:
	@set -e; output=$$(mktemp -d); trap 'rm -rf "$$output"' EXIT; \
	  $(PYTHON) scripts/export_guides.py "$$output" --source-base ../; \
	  cp "$$output/DOZO-Deployment-Guide.en.md" docs/deployment-guide.en.md

rehearse-gateway:
	$(PYTHON) scripts/rehearse_gateway.py

check:
	$(PYTHON) scripts/check_repo.py

# Workers launched by subprocess tests must be able to import the same checkout.
test-python: export PYTHONPATH := $(CURDIR)$(if $(PYTHONPATH),:$(PYTHONPATH))
test-python:
	$(PYTHON) -m unittest discover -s tests
	$(PYTHON) -m unittest discover -s web/tests
	$(PYTHON) -m unittest discover -s jetson/tests

test-browser: build
	node workbench/tests/response-cache.mjs
	node workbench/tests/auth-observation-order.mjs
	node workbench/tests/run-submission.mjs
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/arena_fixture.py --test
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/simulation_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/studies_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/rsi_fixture.py
	PYTHONPATH="$(CURDIR)" $(PYTHON) workbench/tests/settings_fixture.py

test: test-python test-browser
