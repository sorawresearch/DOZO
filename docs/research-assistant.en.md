# Research assistant

Select **Platform → Research assistant** in the sidebar (or the phone menu) for the full conversation workspace. The page opens on a new conversation with starter ideas. Your conversations are listed on the left, and **Assistant settings** is at the foot of that list. **Back to conversations** returns from settings. **Hide conversations** folds the list to a narrow strip, and **Show conversations** brings it back. The browser remembers the choice. On a phone, **Conversations** in the top bar opens the list as a drawer. The launcher is hidden on the assistant page. Other pages read only personal launcher preferences until you open a conversation. Conversation lists use saved summaries.

Open the assistant from the top bar. Select **Assistant** on desktop or the robot icon on a phone. The keyboard shortcut is **⌘J** on macOS and **Ctrl+J** on Windows and Linux. **Minimize** returns to the page and keeps your draft. **Maximize** expands the same conversation, and **Restore window** returns it to its floating size. Select **Open full chat** in the window for conversation history and **Assistant settings**. Under **Launcher**, **Floating window position** controls where the open window sits on desktop, and **Assistant figure** chooses the robot shown on the launcher, the window and replies: **Arm bot** (the default) or **Antenna bot**. Its eyes and iris cube show what the assistant is doing: they look up and the cube turns while it works, and the cube turns amber when an action waits for your approval.

[View the robot figures, states and sizes](../design/prototype/RAIcon.dc.html).

## Start a conversation

1. Select your workspace. Under **Settings → Providers**, an editor enables a provider. The assistant reaches a model in one of three ways. A hosted provider (Anthropic, OpenAI, Google Gemini, OpenRouter or FLock) needs the workspace's API key: paste it and click **Save key**. The gateway uses that credential to fetch the provider’s model list. Check the models workspace members can use. A subscription plan and a local model server need no key from the browser. See [Use a Claude or ChatGPT plan](#use-a-claude-or-chatgpt-plan) and [Use a local model](#use-a-local-model).
2. In either chat view, click the provider, model and effort beside **Send** to open a small menu anchored to the message field. The menu is one searchable list. Your most recent choices come first, then the models of each provider under its name. Click a model to use it. The choice is saved at once and a check mark identifies it. Below the list, **Effort** and **Context window** apply to the current model as soon as you select them; **Ctrl+Shift+E** or **⌘⇧E** in the message steps the effort. A change made while the assistant is working applies from your next message. Press Escape or return to the message field to close the menu. Your draft stays in place. If the only available model is already selected, the menu shows its settings directly. The page and the floating window save separate choices. The menu lists only configured providers enabled for this workspace and available to your account. **Not available** lists the others with the reason, and editors can open **Set up** or **Assistant settings** from the menu. When you return from setup and exactly one model can be used, it replaces a saved choice that no longer works. If a saved choice becomes unavailable, your draft stays in place until you choose another model. Each conversation keeps its own unsent draft in this browser tab, including through a reload, until you sign out. When **Send** cannot send, hover over it or press Enter to see why. The **Context window** selector also appears under **Settings → Models**. Enter custom local model IDs under **Settings → Models**.

   The ring and percentage to the left of the model show how much of the context window the last model call used. Click them to see input, output and remaining tokens. The ring counts the last model call, including cached input. It excludes unsent text. The transcript sums all calls, so its totals can be higher. An empty ring with **—** means usage or the limit is unknown. After a model or budget change, the next measured reply updates the ring. Select **Model and context settings** to change the budget.
3. Open the Model arena and ask “Compare the published LIBERO results for the two selected models. Include protocol, episodes and source.” Open the page context preview in the window to inspect which visible headings, table cells and selection will accompany the message. You can disable page reading for that turn.
4. Follow the transcript as the assistant works. Tool activity forms one line that names the current or last tool, the number of steps and the time taken. While the assistant works, the line is open and lists each tool and its arguments. It folds when the answer starts, unless you opened or closed it or are reading inside it. A line with a failed or denied tool stays open. Live thinking shows how many seconds it has taken. A comparison can appear as a sortable table with CSV export, chart, metrics, plan, code, diff, resource link or JSON. A long table shows ten rows until you select **Show all n rows**. **Expand** opens a table, chart, JSON, diff or code result in a side panel at a larger size, and **Esc** closes it. A structured format without a dedicated view can be downloaded as JSON. Under each finished reply, one line gives that turn's model, tokens and cost. **Details** in the top bar lists the conversation's steps and results with its total tokens and cost. Hover over a line for its coordinates or use **CSV** to save the recorded points. Horizontal bars extend left or right from zero. Hover for the full label and unit.
5. Reopen the conversation in the same account and workspace to see its results and approval history. Pin to keep it across retention cleanups, branch at a user turn to explore another prompt, or stop the running turn.

Press **Enter** to send or **Shift+Enter** for a new line. In the window, **What is sent** previews the selected context, including up to three visible tables. Row counts exclude loading, error and empty-state messages. Select a cell or text and choose **Ask the assistant about this** to send a question about the selection. A running task continues when the window closes. Personal retention can be 30 days, 180 days or unlimited.

### Connect FLock

FLock is off in a new workspace. Under **Settings → Providers**, a workspace editor enters the FLock API key and clicks **Save key**. Once the gateway verifies the key and lists the available models, turn on **Use FLock**. The gateway sends requests to the fixed endpoint `https://api.flock.io/v1`.

Check the FLock model IDs your workspace needs. Select **FLock** under **Full-page conversations**, **The window on a page**, or both. Choose each surface’s model and click **Save**.

The provider card shows the last successful update. At startup the Simulation Computer imports missing directories for enabled hosted providers with saved workspace keys. A single background worker checks every minute and refreshes lists after 24 hours, even with all browsers closed. A failed request retries after five minutes, then doubles its delay up to 24 hours. **Refresh models** checks immediately. Opening settings reads the saved directory. A failed refresh keeps the last successful list for the same key. Replacing or removing a key clears that credential’s directory. An empty list or a disabled model prevents new turns using that model. The first catalog preselects the profile’s chat and window models when available. An editor’s explicit selection takes precedence.

### Choose the effort

The effort menu lists only the levels the provider documents for the selected model. Anthropic and OpenRouter report them in their model lists. The other levels come from the deployment profile, which records the providers' published options. **Default · High**, for example, leaves the level to the provider's documented default, which the assistant names. **Provider default** means the provider documents levels but no default. For models without documented levels, the Effort column explains that the provider controls the default. The assistant sends no effort setting. A saved level that the selected model does not list falls back to the default. The composer's model button shows the chosen model, and its menu shows and sets the effort.

**Extra high** and **Max** appear only on models that list them. **Ultracode** appears only on Claude Code models that have **Extra high**, and **Ultra** only on Codex models that list it.

Settings saved by an earlier release keep their **Thinking** choice as the effort for both places. **Off** becomes **None**.

### Choose the context window

**Auto** preserves the existing model behavior. When known, the model's reported window appears beside Auto. The selector uses decimal units. **128K** means 128,000 tokens and **1M** means 1,000,000 tokens. Full chat and the floating window save their own choices. Changing models starts with Auto.

Choose a size to fit future requests to that budget. Selecting the model maximum also enables fitting. A separate input limit still applies when the model specifies one. The worker estimates the space for instructions, tools, the current turn and the reply, then includes recent complete turns that fit. Saved history stays intact. Switch back to Auto to include the full available history. If the current turn alone is too large, shorten it or increase the window.

The worker honors a smaller reported limit if the server configuration changes. When the model limit is unknown, the selector shows Auto without a size. A manual budget still applies locally. Tokenization varies by provider, so the provider may enforce a smaller limit.

### Use a Claude or ChatGPT plan

**Claude Code** and **Codex** run assistant turns through the command-line tool signed in on the Simulation Computer, under that account's plan and terms. The deployment operator and a site administrator set them up:

1. Install `claude` or `codex` on the Simulation Computer. Sign in as the gateway's service user with `claude auth login` or `codex login`.
2. A site administrator opens **Research assistant → Settings → Subscription plans**. Under **Who may use it** on the **Claude Code** or **Codex** card, tick each DOZO account that may use the plan. Each tick saves at once and needs no restart. No account can use a plan until an administrator ticks it. The grant belongs to the account, so it applies in every workspace the account works in.
3. A workspace editor turns the plan on once it is verified. A member selects **Claude Code** or **Codex** under **Models** and chooses a model and effort.

The provider card states whether the tool is installed, its version and how it is signed in. A member whose account is not ticked reads that the plan isn't open to the account and that a site administrator can open it. Only site administrators see the account list. The choice is stored on the Simulation Computer in `configs/assistant/plans.local.json`, which releases and backups keep. When another administrator changed the list after you opened the page, your change is refused; reload the settings and try again. Accounts listed in `worker.plans.claude-code.accounts` or `worker.plans.codex.accounts` of the assistant deployment profile can also use the plan. The card shows them ticked with **deployment profile**, and only the profile changes them. The model list comes from Codex itself, or from Claude Code's documented models. The assistant starts the tool for each model request with its own tools, settings files, MCP servers and session history turned off. Its tools still run with the assistant's workspace permissions. The tool runs in a private directory under `var/dozo/ra/plans`. It receives a reduced environment without API keys or DOZO settings. The assistant does not price plan usage, so it does not count toward the spend limit.

Anthropic does not allow third-party products to offer claude.ai login or Claude plan rate limits to their users without prior approval. Open Claude Code only to the person whose plan is signed in, unless your organization has that approval. Check OpenAI's terms for Codex in the same way.

### Use a local model

The deployment operator approves model servers on the Simulation Computer in `worker.local_endpoints`. The defaults are `http://127.0.0.1:8000/v1` for vLLM or SGLang, `http://127.0.0.1:11434/v1` for Ollama and `http://127.0.0.1:1234/v1` for LM Studio. The **Local** card lists each approved server, the kind of server found and how many models it serves. Click **Check again** after starting a server. An editor chooses the workspace's default server URL. A member can choose another approved server for each place. Use HTTPS for a server outside the loopback interface if it needs an API key. Plain HTTP still works for keyless discovery and for servers on localhost, 127.0.0.1 or ::1. Existing keys stay saved, but probes and model requests refuse to send them over remote HTTP.

Local and subscription checks run independently. You can use a verified Local model while a subscription check is pending or unavailable. Select **Check again** in the model menu to refresh the status.

If saving a model choice exceeds the site action timeout, the assistant checks the saved choice before you can send or branch. If that check fails, select **Retry**.

If an approved server cannot list its models, you can still send a message with the saved model. The composer shows a warning. If the gateway cannot verify the list of approved servers, sending stays disabled.

A local key is optional. It is stored for the server selected when it was saved and is sent only to that server. Ollama reports the window a model is loaded with and the thinking levels it documents. LM Studio reports the loaded or maximum context length. Other OpenAI-compatible servers report neither, so their window is unknown and they have no effort menu.

Tools follow their workspace permission. By default, reading a workspace file or fetching a web page asks for approval. Arena comparisons use the same workspace-filtered snapshot as the arena page when available.

## Save and revise a research script

Ask “Create a Python script named summarize.py that calculates mean success by task from this workspace CSV. Show me the proposed content.” The assistant can find active workspace datasets and files, request a text file by ID, and propose saving a text artifact. Open the tool arguments, read the file name and exact content, then choose **Approve** or **Deny**. For half a second after a request appears, its buttons ignore clicks and keys, so a keystroke meant for something else cannot answer it. If nothing else has focus, focus then moves to **Deny** for a change to the workspace. After you answer, focus returns to the message field. The transcript includes a download link and a receipt with file ID, size and SHA-256. The script is also available through **Account & access → Resources**.

To revise the script, ask the assistant to read its file ID and save a revision. It must name the original ID and its SHA-256. The new file has its own ID. The receipt links the versions and both stay available. Editors can also ask the assistant to rename, archive or restore a file. File changes always require review. Viewers can inspect permitted data. Roles, current workspace, tool permissions and the login session are checked again before approved actions run.

Artifacts are stored as downloads. The assistant has no host shell or physical robot control. Execute experiments through the platform's existing simulation, training or hardware workflows. Workspace text tools accept UTF-8 files up to 24,576 bytes by default.

## Settings, cost and recovery

| Scope | Controls |
| --- | --- |
| Workspace editor | Enabled providers and models, provider keys, local endpoint, tool permissions, instructions, concurrent tasks, reported spend and steps per task |
| Personal in this workspace | Model and effort for each surface, output token limit, context, launcher and retention |
| Deployment operator | Approved local endpoints, accounts that may use each plan, worker installation, turn deadline, file and approval limits in the assistant deployment profile |

Use **Save** to apply personal and workspace settings together. If another window saved first, reload and reapply the intended changes. Saving a provider key uses its own button. The server returns the final four characters as a hint for keys longer than eight characters. A key is sent only to its provider's fixed endpoint, or to the local server it was saved for. The assistant worker never receives a key. The gateway forwards each model request through a loopback relay that adds the key and ends the route when the turn ends. A configured provider can receive the prompt, selected context and tool results. Keep private material out of shared prompts. Page capture excludes forms and the access and settings pages.

Input-token totals include uncached input, cache reads and cache writes. Spend is an estimate from reported usage and known model prices, shown per member, workspace and UTC day. Unlisted models, plans and local endpoints have no verified price. Concurrent or already issued provider requests may complete after the threshold. Configure a billing cap with the provider for a contractual limit.

An expired approval is denied. A gateway restart interrupts an active turn and preserves previously recorded events. Confirm the receipt or visible file before retrying an interrupted change. Conversations and settings are kept on the Simulation Computer. The assistant's server directory is `var/dozo/ra` under the configured data root. Workspace files use the standard resource catalog and its audit trail. Back up both along with the rest of the platform's persisted state.

## Runtime maintenance

The assistant requires Node.js 22.19.0 or newer on the Simulation Computer with the current pinned release. The assistant's readiness indicator checks the installed executable. If the system interpreter is older, install a compatible Node distribution under the laboratory software root, set the gateway service's `DOZO_RA_NODE` to its absolute `bin/node` path and restart the gateway. The authenticated assistant settings response includes `agent.ready`, `agent.node_version` and the runtime floor in `agent.minimum_node_version`.

The project checks for upstream runtime updates weekly and groups the two runtime packages in one review. CI verifies their package checksums, common source revision and runtime requirement before testing chat and tool execution. For a local source inspection, run `python3 dozo/assistant/runtime/upstream.py --checkout /tmp/dozo-ra-source` from the repository, using a new directory. Publishing an accepted update uses the normal platform release procedure.

## Learn from a failed simulation

In a workspace containing a Real-to-World family, ask the assistant to “show the failed development rollouts in this family.” The **Inspect world development evidence** tool returns accessible development receipts and their native metrics. Prospective evaluation outcomes, physical trials and raw camera images stay outside this tool.

To test a specific hypothesis, ask the assistant to create a candidate family from a named failed development run. For example, request four layouts with a 0.015 m XY variation and seed 42, and explain which kind of failed approach this variation should address. **Create a candidate world revision** uses the workspace editor's permissions and defaults to **Ask**. DOZO rechecks the native result, retains the exact capture and reference scene, and stores a new immutable family. The candidate records the parent, task, checkpoint and native report digest together with the proposed change and its applicability. Identical retries reopen the same candidate. Review and test it in the Scene editor against independent layouts. A candidate's saved status records a hypothesis; its measured effectiveness belongs to a separate evaluation.

Use **Recall a validated manipulation procedure** to search verified development skill cards visible to your workspace. Include scene and robot tags when known, and narrow the search by manipulation phases or objects.
