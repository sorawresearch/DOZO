# Datasets, annotation and augmentation

## Establish a dataset version

A numerical job requires a saved version. If there are no eligible runs, open Simulation and record a supported run. Scene Studio demonstrations go directly to the scene recipe in Training. For a compatible external dataset, use **Import from Hub**, then register the completed import for a model and stage under **Foundation models**.

In [Datasets](/workbench/#data) select eligible recordings, choose a split and create a version. Open its sample preview. Check observation and action dimensions against the policy, confirm camera availability and keep episodes from a single trial in one split. Save the exact version in the training configuration. [Dataset versions and sampling](../data-training.en.md) explains numerical and image-based inputs.

The dataset list reads version summaries. Opening a version shows indexed episode facts. For older versions, selecting an episode loads its recorded timing and instruction. Pair, signal and annotation previews request the transition page at the playhead. Its first read verifies and indexes the selected recording. Later seeks read the required verified blocks. Training and export still verify the full pinned inputs.

## Annotate an episode

Annotation and Augmentation keep the version you opened when another version arrives. The URL identifies that version. If prompted to discard unsaved labels, decline to return to your draft.

Open [Annotation](/workbench/#annotation), select the version and an episode in the queue. Inspect the frame at the playhead, apply the label schema, adjust segments or boxes and use **Save and next**. If a gripper disappears behind the object and the outcome is uncertain, flag the episode for review. Reopen the episode to check its saved status.

For a video episode, the page shows the available poster first. Choose **Load recorded frame**, press **Play**, or move the playhead to open the recording. In the episode grid, move the pointer over a thumbnail to scrub its preview.

## Preview a reproducible recipe

In [Augmentation](/workbench/#augmentation), select the dataset version, set the transformations and seed, then compare the training-split preview with the recorded frame. For example, inspect whether a color change would make a target defined by color ambiguous. Save the recipe after review. A preview illustrates the transform. Check the selected trainer's supported inputs before attributing an experiment to that recipe.
