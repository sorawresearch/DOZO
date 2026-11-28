# Source map

| Area | Owner |
| --- | --- |
| Agentic decisions, VLA and world action models | [Algorithm tracks](../dozo/robot_learning) |
| Geometry, simulation, scene storage | [Core](../dozo/core), [simulation contracts](../dozo/simulation), [scenes](../dozo/scenes) |
| Data, jobs and independent evaluation | [Data](../dozo/data), [training](../dozo/training), [evaluation](../dozo/robot_learning/evaluation) |
| Research gateway and browser | [Gateway](../web), [workbench](../workbench/src) |
| Device acquisition and feedback | [Device station](../jetson) |
| Native launchers | [Simulation](../simulation) |
| Installation and configuration | [Setup](../scripts/setup_site.py), [profiles](../configs), [contributing](../CONTRIBUTING.md) |

The installation root contains `runtime/` for first-party Python and `var/runs/` for native experiment records. Private bindings, databases and recorded evidence are installation data.
