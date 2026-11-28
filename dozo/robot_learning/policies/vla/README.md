# Vision-language-action

The [OpenVLA inference entry](openvla/openvla_inference.py) takes one RGB image, instruction and local checkpoint. It returns token IDs and one dataset-scale action vector. The [decoder](openvla/openvla_actions.py) can run independently of the model. Compare it with the pinned [official tokenizer](../../../../third_party/openvla/prismatic/vla/action_tokenizer.py) using [the numerical test](../../../../tests/openvla_parity.py).

Read the [research guide](../../../../docs/research.en.md) or [Chinese guide](../../../../docs/research.zh-CN.md) for the input/output shapes, configuration and training code map.

Use `--observation SIM/observations/000000 --camera cam_high` to read a native archive through the shared simulator connector. The [platform guide](../../../../docs/architecture.en.md) includes an invocation and describes action units.

OpenVLA adapter training and action validation are described in the [English guide](openvla/openvla-finetune.en.md) and [Chinese guide](openvla/openvla-finetune.zh-CN.md). The same [fine-tuning profile](../../../../configs/robot_learning/policies/vla/openvla/finetune.json) supplies the web service and CLI.

The [publisher training adapters](../../training/publisher) connect pinned publisher training code to workspace datasets and compatible training stages. Run `python -m dozo.robot_learning.training.publisher list` from the checkout to see the registered models and released stages in this version. Runtime setup and dataset binding are separate from launching a job.
