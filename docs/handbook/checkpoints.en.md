# Checkpoints and comparisons

## Identify a checkpoint

Open [Checkpoints](/workbench/#checkpoints), filter by scope and inspect the selected entry. Check its model family, originating run, dataset version, training metrics, files and recorded size where available. A tag helps find a candidate later. Retain the run ID and artifact identity when reporting results.

The gateway keeps a durable registry of run summaries and verified checkpoint metadata. It prepares lightweight run receipts at startup. Opening the checkpoint registry or a report loads its saved evidence. Compare and Benchmarks can list experiments while the GPU is busy or offline. Opening or reusing checkpoint weights still checks the original artifact.

## Compare compatible experiments

In [Compare](/workbench/#compare), select compatible candidates. For example, compare two adapters trained on the same dataset version under the same held-out evaluation. Look for differences in training steps, seeds, conditions and the number of completed trials. A training loss and a task success rate answer different questions. Missing measurements are unknown.

## Follow a result or remove weights

Use **Open training run** to inspect the checkpoint's origin. Before permanent deletion, check that the selected weights are the intended version and that no planned evaluation needs them. The deletion history lets reviewers see what happened. For evaluation, use the compatible model route in [Evaluate a checkpoint](../robot-benchmarks.en.md).
