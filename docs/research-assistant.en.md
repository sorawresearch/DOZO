# Research assistant

Select **Experiments → Research assistant** in the sidebar (or the phone menu) for the full conversation workspace. The launcher is hidden on the assistant page. Other pages read only personal launcher preferences until you open a conversation. Conversation lists use saved summaries.

Open the floating assistant with the launcher at the lower right, **⌘J** on macOS or **Ctrl+J** on Windows and Linux. **Minimize** returns to the page and keeps your draft. **Maximize** expands the same conversation, and **Restore window** returns it to its floating size. Select **Open full chat** in the window for conversation history and assistant **Settings**. Under **Launcher**, **Floating window position** controls where the open window sits on desktop, and **Assistant figure** chooses the robot shown on the launcher, the window and replies: **Arm bot** (the default) or **Antenna bot**. Its eyes and iris cube show what RA is doing: they look up and the cube turns while it works, and the cube turns amber when an action waits for your approval.

[View the robot figures, states and sizes](../design/prototype/RAIcon.dc.html).

## Start a conversation

1. Select your workspace. Under **Settings → Providers**, an editor enables a hosted provider and clicks **Save key**. The gateway uses that credential to fetch the provider’s model list. Check the models workspace members can use.
2. Under **Models**, select a provider and an enabled model separately for the full page and the floating window, then click **Save**. For **Local**, an editor selects an approved server URL. Enter the exact model ID served by that endpoint. Use the pencil to edit a saved ID.
3. Open the Model arena and ask “Compare the published LIBERO results for the two selected models. Include protocol, episodes and source.” Open the page context preview in the window to inspect which visible headings, table cells and selection will accompany the message. You can disable page reading for that turn.
4. Follow the transcript as each tool is requested or completed. Expand a tool to inspect its arguments. A comparison can appear as a sortable table with CSV export, chart, metrics, plan, code, diff, resource link or JSON. A structured format without a dedicated view can be downloaded as JSON.
5. Reopen the conversation in the same account and workspace to see its results and approval history. Pin to keep it across retention cleanups, branch at a user turn to explore another prompt, or stop the running turn.

Press **Enter** to send or **Shift+Enter** for a new line. In the window, **What is sent** previews the selected context, including up to three visible tables. Select a cell or text and choose **Ask RA about this** to send a question about the selection. A running task continues when the window closes. Personal retention can be 30 days, 180 days or unlimited.

### Connect FLock

FLock is enabled by default under **Settings → Providers**. A workspace editor can enable it again if needed. Enter the workspace's FLock API key in the FLock card and click **Save key**. The card shows a masked key hint. The gateway sends FLock requests to the fixed endpoint `https://api.flock.io/v1`.

Check the FLock model IDs your workspace needs. Select **FLock** under **Full-page conversations**, **The window on a page**, or both. Choose each surface’s model and click **Save**.

The provider card shows the last successful update. At startup the Simulation Computer imports missing directories for enabled hosted providers with saved workspace keys. A single background worker checks every minute and refreshes lists after 24 hours, even with all browsers closed. A failed request retries after five minutes, then doubles its delay up to 24 hours. **Refresh models** checks immediately. Opening settings reads the saved directory. A failed refresh keeps the last successful list for the same key. Replacing or removing a key clears that credential’s directory. An empty list or a disabled model prevents new turns using that model. The first catalog preselects the profile’s chat and window models when available. An editor’s explicit selection takes precedence.

Tools follow their workspace permission. By default, reading a workspace file or fetching a web page asks for approval. Arena comparisons use the same workspace-filtered snapshot as the arena page when available.

## Save and revise a research script

Ask “Create a Python script named summarize.py that calculates mean success by task from this workspace CSV. Show me the proposed content.” RA can find active workspace datasets and files, request a text file by ID, and propose saving a text artifact. Open the tool arguments, read the file name and exact content, then choose **Approve** or **Deny**. The transcript includes a download link and a receipt with file ID, size and SHA-256. The script is also available through **Account & access → Resources**.

To revise the script, ask RA to read its file ID and save a revision. It must name the original ID and its SHA-256. The new file has its own ID. The receipt links the versions and both stay available. Editors can also ask RA to rename, archive or restore a file. File changes always require review. Viewers can inspect permitted data. Roles, current workspace, tool permissions and the login session are checked again before approved actions run.

Artifacts are stored as downloads. RA has no host shell or physical robot control. Execute experiments through the platform's existing simulation, training or hardware workflows. Workspace text tools accept UTF-8 files up to 24,576 bytes by default.

## Settings, cost and recovery

| Scope | Controls |
| --- | --- |
| Workspace editor | Enabled providers and models, provider keys, local endpoint, tool permissions, instructions, concurrent tasks, reported spend and steps per task |
| Personal in this workspace | Models for each surface, thinking preference, output token limit, context, launcher and retention |
| Deployment operator | Approved local endpoints, worker installation, turn deadline, file and approval limits in the assistant deployment profile |

Use **Save** to apply personal and workspace settings together. If another window saved first, reload and reapply the intended changes. Saving a provider key uses its own button. The server returns the final four characters as a hint for keys longer than eight characters. A configured provider can receive the prompt, selected context and tool results. Keep private material out of shared prompts. Page capture excludes forms and the access and settings pages.

Input-token totals include uncached input, cache reads and cache writes. Spend is an estimate from reported usage and known model prices, shown per member, workspace and UTC day. Unlisted models and local endpoints have no verified price. Concurrent or already issued provider requests may complete after the threshold. Configure a billing cap with the provider for a contractual limit.

An expired approval is denied. A gateway restart interrupts an active turn and preserves previously recorded events. Confirm the receipt or visible file before retrying an interrupted change. Conversations and settings are kept on the Simulation Computer. RA's server directory is `var/dozo/ra` under the configured data root. Workspace files use the standard resource catalog and its audit trail. Back up both along with the rest of the platform's persisted state.

## Runtime maintenance

RA requires Node.js 22.19.0 or newer on the Simulation Computer with the current pinned release. The assistant's readiness indicator checks the installed executable. If the system interpreter is older, install a compatible Node distribution under the laboratory software root, set the gateway service's `DOZO_RA_NODE` to its absolute `bin/node` path and restart the gateway. The authenticated assistant settings response includes `agent.ready`, `agent.node_version` and the runtime floor in `agent.minimum_node_version`.

The project checks for upstream runtime updates weekly and groups the two runtime packages in one review. CI verifies their package checksums, common source revision and runtime requirement before testing chat and tool execution. For a local source inspection, run `python3 dozo/assistant/runtime/upstream.py --checkout /tmp/dozo-ra-source` from the repository, using a new directory. Publishing an accepted update uses the normal platform release procedure.

## Learn from a failed simulation

In a workspace containing a Real-to-World family, ask RA to “show the failed development rollouts in this family.” The **Inspect world development evidence** tool returns accessible development receipts and their native metrics. Prospective evaluation outcomes, physical trials and raw camera images stay outside this tool.

To test a specific hypothesis, ask RA to create a candidate family from a named failed development run. For example, request four layouts with a 0.015 m XY variation and seed 42, and explain which kind of failed approach this variation should address. **Create a candidate world revision** uses the workspace editor's permissions and defaults to **Ask**. DOZO rechecks the native result, retains the exact capture and reference scene, and stores a new immutable family. The candidate records the parent, task, checkpoint and native report digest together with the proposed change and its applicability. Identical retries reopen the same candidate. Review and test it in Scene Studio against independent layouts. A candidate's saved status records a hypothesis; its measured effectiveness belongs to a separate evaluation.

Use **Recall a validated manipulation procedure** to search verified development skill cards visible to your workspace. Include scene and robot tags when known, and narrow the search by manipulation phases or objects.
