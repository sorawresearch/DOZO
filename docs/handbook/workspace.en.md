# Accounts and settings

## Select a workspace

Sign in with your operator account. Use the workspace picker in the sidebar before searching for datasets or starting a job. Two teams can use the same experiment name. The workspace and the run ID identify the experiment. A missing workspace or a disabled action is a reason to check membership under **Account & access**.

## Manage accounts and access

Platform administrators create accounts and manage workspaces and memberships in [Account & access](/workbench/#access). Grant the role required for the person's work. For example, someone reviewing replays can use read access. Someone submitting jobs needs the appropriate write permission in the experiment's workspace. Verify the intended workspace after changing membership.

If another tab changes the account you have open in **Manage**, the updated status or administrator checkbox appears with a warning. Review it before saving. The other fields keep your edits.

## Change a setting

Open **Settings** in the sidebar. The workbench uses one dark palette and compact tables. Browser clock and notification preferences, shared defaults and administrative security settings have different scopes. Read the section label, edit the value, then use its save action. If closing prompts about unsaved edits, return to review the draft or explicitly discard it. Reopen the same section to check the saved value. Provider credentials for the assistant have their own settings under [Research Assistant](../research-assistant.en.md).

## Follow notifications

The bell shows the number of unread notifications. Find it at the bottom of the sidebar on desktop or in the top toolbar on a phone. Open it to see what changed in every workspace you can read: a study run that completed, failed or was cancelled, a sweep that finished or stopped, a training or benchmark run that ended, and a submission that waits for review. Platform administrators also see registered machines that stopped answering or came back. Notifications are grouped by day; filter them by **Runs**, **Compute** or **Reviews**, open the run, machine or review from each one, and use **Mark all read** when you have caught up. Opening a notification marks it read.

Use **Older** and **Newer** to browse the retained history. A filter applies to all pages. **Mark all read** covers the entire selected filter. If a job fails again after a retry, the later attempt can generate another notification.

**Preferences** beside the list belong to your account. **In app** shows a notice while the workbench is open; **Browser** shows a system notification while its tab is in the background, after the browser allows it. **Quiet hours** (UTC) hold everything except failures and silent machines in the list. Choose **Save preferences**; if another window saved first, choose **Use saved preferences** and edit again. **Settings → Preferences** keeps the notices that belong to this browser: saved checkpoints, scored benchmark tasks and devices that lose signal. [Notification settings](../configuration.en.md#notification-settings)

On desktop, the compact sidebar shows **User guide**, **Account & access**, **Sign out** and **Settings** as icons beside device status. Hover an icon to see its name. On a phone, open **Menu** and scroll to the labeled actions at the bottom.

## Sign-in troubleshooting

On an authenticator prompt, use the account's configured authenticator or recovery method. A default-account device message refers to the configured operator-device policy. A platform administrator can inspect that policy under Security. Changing a listener or address affects how other devices reach the research host. Verify access from a second browser before ending the current session.

If the browser shows a certificate warning before sign-in, verify the gateway address and certificate fingerprint with your lab administrator. The [HTTPS connection guide](../gateway-https.en.md) explains how to trust the verified public certificate on this computer.

## Read a page while it refreshes

During a background refresh you can continue reading the last successful result for the selected workspace and record. A successful empty result clears its rows. If a refresh fails, the last reading stays visible while the page retries or offers **Retry**. Time-sensitive controls require confirmed availability. Switching workspace or losing access clears the previous workspace's information.

If part of a page fails to load after an update, use **Reload workbench** to request the current files. Check the saved run or revision before submitting a change again.
