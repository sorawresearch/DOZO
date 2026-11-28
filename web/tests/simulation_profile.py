"""Load a disposable operator-selected model profile for HTTP and browser fixtures."""

from contextlib import contextmanager
import json
from pathlib import Path
import tempfile
from unittest.mock import patch

import simulation_catalog as catalog

DEFAULT_MODEL = "fixture-default-vision"
ALTERNATE_MODEL = "fixture-alternate-vision"


@contextmanager
def configured_catalog(default=DEFAULT_MODEL, models=(ALTERNATE_MODEL,)):
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder)
        for name in ("simulation/grasp.json", "simulation/workbench.json", "robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json"):
            target = source / name
            target.parent.mkdir(exist_ok=True, parents=True)
            data = json.loads((catalog.SOURCE / name).read_bytes())
            if name.endswith("policy.json"):
                data["model"] = default
            if name.endswith("workbench.json"):
                data["model_sets"]["configured"] = list(models)
            target.write_text(json.dumps(data))
        menu, presets, policy, execution, grasp = catalog.load_catalog(source)
        with patch.multiple(catalog, CATALOG=menu, PRESETS=presets, POLICY=policy, EXECUTION=execution, GRASP=grasp):
            yield source
