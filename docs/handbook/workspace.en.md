# Accounts and settings

## Select a workspace

Sign in with your operator account. Use the workspace picker in the top bar or the phone menu before searching for datasets or starting a job. Two teams can use the same experiment name. The workspace and the run ID identify the experiment. A missing workspace or a disabled action is a reason to check membership under **Account & access**.

After sign-in, switching pages shows the layout while individual panels fetch their records. You can start filtering the model arena or training metrics during the first read. Actions that need a saved value stay disabled until it arrives. A dash while loading means the value is unknown.

## Manage accounts and access

Platform administrators create accounts and manage workspaces and memberships in [Account & access](/workbench/#access). Grant the role required for the person's work. For example, someone reviewing replays can use read access. Someone submitting jobs needs the appropriate write permission in the experiment's workspace. Verify the intended workspace after changing membership.

If another tab changes the account you have open in **Manage**, the updated status or administrator checkbox appears with a warning. Review it before saving. The other fields keep your edits.

Each tab of **Account & access** has its own address, for example `?tab=audit#access`, so a link or a reload opens the same tab. The **Accounts** table shows each account's last sign-in, or **Never**. Clear **Account active** in **Manage** to deactivate an account: it can no longer sign in and leaves the list. Tick **Show deactivated** to find it again and choose **Reactivate**. **Retire account** is permanent and frees nothing: the ID cannot be reactivated or reused. On a workspace card, each account or team has its role, which opens the role editor, and **Revoke**, which asks before removing that grant. A notice after each change says what changed, for example "Granted editor on Trial lab to researchers (team)". A form that cannot be saved shows the reason beside the field, such as an account ID that is already used.

**Audit log** lists sign-ins, account, team and workspace changes and resource actions, newest first, with readable action names and targets. Filter it by action, account, workspace and date range; the dates are whole days in the **Time zone** chosen in Settings. **Load older events** adds the next page. **Export CSV** downloads every event that matches the filters, with times in UTC.

## Change a setting

Open **Settings** in the sidebar. The workbench uses one dark palette and compact tables. The section list groups settings by who they belong to. **Personal** holds **Time zone** for this browser and links to your notification preferences and to **Account & access**, where you change your password and authenticator. **Time zone** applies to every time in the workbench. **UTC**, the default, writes a time as `2026-12-13 10:24 UTC`. **Local** writes the same moment in this computer's time zone without the suffix, as `2026-12-13 10:24`. Recent events read like `8 min ago`. Point at one to see its full time. **Lab** holds the workspace research defaults, devices and installed components. **Site administration** appears only to platform administrators: shared site defaults, the gateway listener and node idle policy, and the sign-in policy. Every section keeps the same window height. Edit the value, then use its save action. If closing prompts about unsaved edits, return to review the draft or explicitly discard it. Reopen the same section to check the saved value. Provider credentials for the assistant have their own settings under [Research Assistant](../research-assistant.en.md).

## Navigate and resize windows

Select a sidebar heading to fold or expand its section. The browser remembers your choices. Following a link to a hidden page expands its section. On a desktop, drag the marked corner of a window to resize it. Short confirmations and side drawers have a horizontal handle. You can also focus the handle and use the arrow keys. Double-click the handle or press Enter to reset the size. Small screens and touch-only devices fit the window automatically.

If you leave an editor with unsaved changes, choose **Keep editing** to stay or **Discard changes** to leave. Closing or reloading the browser tab may show the browser's own warning.

## Follow notifications

Action errors stack at the top right, including over open dialogs. Repeated identical errors renew a single notice. Hover over a notice or focus a control in it to pause its timer. Select **Dismiss** to close it. Field validation and panels that need a retry stay next to the affected content.

The bell shows the number of unread notifications. Find it in the top toolbar on desktop and mobile. Open it to see what changed in every workspace you can read: a study run that completed, failed or was cancelled, a sweep that finished or stopped, a training or benchmark run that ended, and a submission that waits for review. Platform administrators also see registered machines that stopped answering or came back. Notifications are grouped by day; filter them by **Runs**, **Compute** or **Reviews**, open the run, machine or review from each one, and use **Mark all read** when you have caught up. Opening the page reads nothing; opening a notification marks it read. A notification from another workspace names that workspace. Opening it switches to that workspace, with the same unsaved-changes check as the workspace menu, and a notice says so. When the run, machine or review no longer exists, the notification reads **Deleted** instead of offering a link. **Home → Activity** shows the same items the same way.

Use **Older** and **Newer** to browse the retained history. A filter applies to all pages. **Mark all read** covers the entire selected filter. Each notification has its own **Mark read** or **Mark unread** and **Dismiss** buttons. Dismissed notifications leave the list and the unread count; tick **Show dismissed** to find them and choose **Restore**. Read and dismissed states belong to your account. If a job fails again after a retry, the later attempt can generate another notification.

**Preferences** beside the list belong to your account. **In app** shows a notice while the workbench is open; **Browser** shows a system notification while its tab is in the background, after the browser allows it. **Quiet hours** (UTC) hold everything except failures and silent machines in the list. Choose **Save preferences**; if another window saved first, choose **Use saved preferences** and edit again. **This browser**, below them, holds the notices that belong to this browser: saved checkpoints, scored benchmark tasks and devices that lose signal. Each switch applies at once. [Notification settings](../configuration.en.md#notification-settings)

On desktop, the compact sidebar shows **User guide**, **Account & access**, **Sign out** and **Settings** as icons beside the hardware status. Hover an icon to see its name. On a phone, open **Menu** and scroll to the labeled actions at the bottom.

## Sign-in troubleshooting

On an authenticator prompt, use the account's configured authenticator or recovery method. A default-account device message refers to the configured operator-device policy. A platform administrator can inspect that policy under **Settings → Sign-in policy**. Changing a listener or address affects how other devices reach the Simulation Computer. Verify access from a second browser before ending the current session.

If the browser shows a certificate warning before sign-in, verify the gateway address and certificate fingerprint with your lab administrator. The [HTTPS connection guide](../gateway-https.en.md) explains how to trust the verified public certificate on this computer.

## Read a page while it refreshes

During a background refresh you can continue reading the last successful result for the selected workspace and record. A successful empty result clears its rows. If a refresh fails, the last reading stays visible while the page retries or offers **Retry**. Time-sensitive controls require confirmed availability. Switching workspace or losing access clears the previous workspace's information.

If part of a page fails to load after an update, use **Reload workbench** to request the current files. Check the saved run or revision before submitting a change again.
