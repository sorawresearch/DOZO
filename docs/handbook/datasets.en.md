# Datasets, annotation and augmentation

## Establish a dataset version

A numerical job requires a saved version. If there are no eligible runs, open Simulation and record a supported run. Scene editor demonstrations go directly to the scene recipe in Training. For a compatible external dataset, use **Import from Hugging Face** with the exact repository ID from its Hugging Face page, then register the completed import for a model and stage under **Foundation models**.

In [Datasets](/workbench/#data) choose **Create dataset**. The form has its own address, so Back returns to Datasets. When no completed run has usable trajectories, it says so before you fill anything in. Select eligible recordings, choose a split and create a version. Open its sample preview. Check observation and action dimensions against the policy, confirm camera availability and keep episodes from a single trial in one split. Save the exact version in the training configuration. [Dataset versions and sampling](../data-training.en.md) explains numerical and image-based inputs.

The dataset list reads version summaries. Opening a version shows indexed episode facts. For older versions, selecting an episode loads its recorded timing and instruction. Pair, signal and annotation previews request the transition page at the playhead. Its first read verifies and indexes the selected recording. Later seeks read the required verified blocks. Training and export still verify the full pinned inputs.

## Annotate an episode

Annotation and Augmentation are tabs of a dataset version, next to Episodes and Pairs. They keep the version you opened when another version arrives. The URL identifies that version and tab, and switching versions keeps the tab. Leaving the tab, the version or the page with unsaved labels asks first; decline to return to your draft. Older links to the Annotation and Augmentation pages open the same tab.

Open a version in [Datasets](/workbench/#data), choose the **Annotation** tab and select an episode in the queue. Inspect the frame at the playhead, apply the label schema, adjust segments or boxes and use **Save and next**. If a gripper disappears behind the object and the outcome is uncertain, flag the episode for review. Reopen the episode to check its saved status.

For a video episode, the page shows the available poster first. Choose **Load recorded frame**, press **Play**, or move the playhead to open the recording. In the episode grid, move the pointer over a thumbnail to scrub its preview.

## Preview a reproducible recipe

Open a version in [Datasets](/workbench/#data) and choose the **Augmentation** tab. Set the transformations and seed, then compare the training-split preview with the recorded frame. For example, inspect whether a color change would make a target defined by color ambiguous. Save the recipe after review. A preview illustrates the transform. Check the selected trainer's supported inputs before attributing an experiment to that recipe.
