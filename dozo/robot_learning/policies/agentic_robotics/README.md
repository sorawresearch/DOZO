# Agentic robotics

[Chinese guide](README.zh-CN.md)

[Agentic Policy Base](agentic_policy_base/agentic_policy_loop.py) receives a public observation, asks the selected model for a single named tool and checks the observation ID and argument schema before the environment can act. A tool receipt becomes input to the next decision. The environment owns the final task measurement.

Run the [two-turn grounding example](agentic_policy_base/agentic_policy_example.py) from the checkout on a CPU:

```sh
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

It generates one image, deliberately misses the target, then uses the feedback to identify a yellow block. Its output measures two policy decisions on synthetic input. It needs Pillow and jsonschema.

## Connect a model

Create an untracked `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json` beside the [distributed profile](../../../../configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json). Set only the fields this installation overrides. Restart the research service to publish the updated menu. Each submitted run pins its effective settings. Keep credentials in the worker environment.

| Field | Meaning |
| --- | --- |
| provider | Use `codex` for a signed-in CLI, `openai` for the Responses API, or `anthropic` for the Messages API. |
| model | An exact vision-capable model ID accessible to this operator. The distributed profile leaves it unset. |
| models | Additional vision model IDs from the same provider that operators can select in the simulation menu. The default model is included automatically. |
| codex_bin | Codex executable path or name on PATH, used by the CLI provider. |
| effort | CLI model reasoning effort, for example `medium`. API providers use their own defaults. |
| episode_wall_time_s | Maximum episode duration in seconds, also the upper bound for a model request. For example, `180` gives a three-minute budget. |
| max_decisions | Maximum accepted or rejected proposals before the decision loop stops. For example, `6` allows three simulated skills and up to three corrections. Set null to use only the environment's deadline. |

For example, set `{"provider":"anthropic","model":"YOUR_MODEL_ID","models":["ANOTHER_MODEL_ID"]}` with IDs returned by your provider. Provision `ANTHROPIC_API_KEY` in the worker's private environment. For the OpenAI API use `OPENAI_API_KEY`. The CLI provider uses the worker's device login and a recent CLI supporting ephemeral requests, image attachments, a read-only sandbox, disabled tools and a JSON output schema.

[Isaac grasp](isaac_grasp.py) binds one example task to simulator skills. [Image target selection](grasp_target.py) accepts a camera name, PNG or JPEG and a target description. [Workcell observations](workcell_observation.py) illustrates a read-only adapter for a specific camera and six-joint arm. [Archive replay](episode.py) can recheck an imported dual-arm RoboDojo recording without launching a simulator. To add a task, bind its own observation names, coordinate frames, tool schemas, receipts and success measurement to the same policy loop.
