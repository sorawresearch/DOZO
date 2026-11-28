# Run a first-party policy

The baseline receives an observation with named RGB frames, state and task text. The provider proposes one named tool call. The environment validates the arguments, applies any eligible action, then returns feedback under a new observation ID. The evaluator records the terminal condition. [Policy loop](../dozo/robot_learning/policies/agentic_robotics/agentic_policy_base/agentic_policy_loop.py)

## Run on a CPU

```bash
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

The generated image has shape `uint8[48,64,3]`. The point tool receives a pixel in column, row order. After one miss the script locates the target. To run the same interface with a model, configure its provider's environment credential locally and pass a model available to your account.

```bash
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider openai --model "$OPENAI_MODEL"
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider anthropic --model "$CLAUDE_MODEL"
```

## From a decision to a measured run

In **Simulation**, select the Isaac tabletop grasp task and **Agentic Policy Base** for the feedback loop. A model-selected target followed by a fixed controller is a different experimental method. Compare the model decisions with native contacts, lift and hold duration. Store model ID, task and scene revision with each result. Administrative addresses, provider credentials and raw images belong to the installation.

The three research tracks share simulator, data and experiment infrastructure. The [VLA guide](foundation-training.en.md) covers checkpoint selection and fine-tuning. The [world action model](../dozo/robot_learning/world_models/README.md) reads consecutive frames and applied controls. [Configuration](configuration.en.md) · [Scene Studio](scene-studio.en.md)
