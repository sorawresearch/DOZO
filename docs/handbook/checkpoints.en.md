# Checkpoints and comparisons

## Identify a checkpoint

Open [Checkpoints](/workbench/#checkpoints), filter by scope and inspect the selected entry. Check its model family, originating run, dataset version, training metrics, files and recorded size where available. A tag helps find a candidate later. Retain the run ID and artifact identity when reporting results.

The gateway keeps a durable registry of run summaries and verified checkpoint metadata. It prepares lightweight run receipts at startup. Opening the checkpoint registry or a report loads its saved evidence. Compare and Benchmarks can list experiments while the GPU is busy or offline. Opening or reusing checkpoint weights still checks the original artifact.

## Compare compatible experiments

For a Dynamics checkpoint, open **View in Metrics** to inspect its curve. Compare curves from the same recipe and dataset version. Use **Compare** for two or three OpenVLA adapters.

In [Compare](/workbench/#compare), select compatible candidates. For example, compare two adapters trained on the same dataset version under the same held-out evaluation. Look for differences in training steps, seeds, conditions and the number of completed trials. A training loss and a task success rate answer different questions. Missing measurements are unknown.

Each benchmark score links to its run. Compare shows the newest attempt for each checkpoint and suite, using registry order for ties. Model arena groups verified results by protocol, so an older ranked measurement can differ from the newest raw score. Follow the run links to check both records before reporting a difference. On phones the checkpoint suffix appears above each score.

In **Model arena → Lab**, **Suite for new runs** describes the current setup. Archived scores keep their own protocol and recorded sample count. Select runs in one protocol group to compare them on this page. For translation RMSE in controller units, a lower value indicates a smaller error.

## Follow a result or remove weights

Use **Open training run** to inspect the checkpoint's origin. Before permanent deletion, check that the selected weights are the intended version and that no planned evaluation needs them. The deletion history lets reviewers see what happened. For evaluation, use the compatible model route in [Evaluate a checkpoint](../robot-benchmarks.en.md).
