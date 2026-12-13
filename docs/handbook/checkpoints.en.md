# Checkpoints and comparisons

## Identify a checkpoint

Open [Checkpoints](/workbench/#checkpoints), filter by scope and select a checkpoint's name to open its page. The page address, such as `/workbench/?checkpoint=<id>#checkpoints`, can be shared with workspace members. Check its latest evaluation, the weights it started from, its training data and run, training metrics, files and size. **Performance** in the list shows the same latest evaluation. A tag helps find a candidate later. Retain the run ID and artifact identity when reporting results.

The gateway keeps a durable registry of run summaries and verified checkpoint metadata. It prepares lightweight run receipts at startup. Opening the checkpoint registry or a report loads its saved evidence. Compare and Benchmarks can list experiments while the GPU is busy or offline. Opening or reusing checkpoint weights still checks the original artifact.

## Compare compatible experiments

For a Dynamics checkpoint, open **View in Training** to inspect its curve. Compare curves from the same recipe and dataset version. **Compare checkpoints** holds up to three policy checkpoints: OpenVLA adapters and foundation checkpoints that have a benchmark suite. Select them in the list and choose **Compare N selected**, or select **Compare** on a checkpoint's page. A checkbox that cannot be selected is dimmed and its row says why.

In [Compare checkpoints](/workbench/#compare), select compatible candidates. For example, compare two adapters trained on the same dataset version under the same held-out evaluation. Look for differences in training steps, seeds, conditions and the number of completed trials. A training loss and a task success rate answer different questions. Missing measurements are unknown.

Each benchmark score links to its run. Compare, Training and the checkpoint's page show the newest attempt for each checkpoint and suite. Between attempts created at the same time, the one that records the exact weights it scored comes first. Model arena groups verified results by protocol, so an older ranked measurement can differ from the newest raw score. Follow the run links to check both records before reporting a difference. On phones the checkpoint suffix appears above each score.

In **Model arena → Lab**, **Suite for new runs** describes the current setup. Archived scores keep their own protocol and recorded sample count. Select runs in one protocol group to compare them on this page. For translation RMSE in controller units, a lower value indicates a smaller error.

## Follow a result or remove weights

Use the training run link on the checkpoint's page to inspect its origin. **Run benchmark** on that page opens the evaluation dialog for these weights. Before permanent deletion, check that the selected weights are the intended version and that no planned evaluation needs them. The deletion history lets reviewers see what happened. For evaluation, use the compatible model route in [Evaluate a checkpoint](../robot-benchmarks.en.md).
