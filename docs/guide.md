# Using Kun

[English](guide.md) / [简体中文](guide.zh-CN.md) · [Install, upgrade or uninstall Kun](../README.md#quick-start)

## Before your first task

Use the same DSH installation, `DSH_HOME` and profile for plugin management and for the app. Changes to a different profile won’t appear in your window. In **Plugins**, check that **Kun** is enabled. If you use Desktop, manage its initialized `desktop` profile with the bundled command. See the [DSH CLI guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/apps/cli/README.md).

Open **Kun** from the left sidebar. At first launch, you can choose whether to index visible sessions by project, title, time and status. This lightweight index leaves out message bodies.

A new Kun chat uses the preset you select or the active DSH default. Existing chats keep their own settings. If a tool is missing, check the preset in **New chat**. Chat can filter tools, and Minimal can omit coordination instructions. Model requests use your DSH account and may incur charges.

## Give an agent a task or pass it some context

- **Pick a recipient.** Use the link icon beside a session or choose a recipient in the composer. **Use once** clears after confirmed delivery. **Pin recipient** lasts until you remove it or start a new chat. A recipient is a default. Your instructions can specify another division of work.
- **Cite a source.** Use the book icon to select a reply or a file. Selecting a source alone never assigns it work. Check the project, title and time if two sessions share a name.
- **Continue a task.** Mention the original result or select **Continue original task** in the run record. Follow-ups, revisions and repeat checks stay with the original assignment. New work normally starts in a new session unless you choose a recipient or authorize a set of candidates.
- **Talk directly.** Open a regular session to supply new information. A correction can change what later steps should use. For work already delivered, check the effect and decide whether to redo it. A receipt confirms delivery. Check the revised result to see whether the agent used the change.

DSH controls direct communication between agents. Kun keeps that setting intact. With direct messages disabled, Kun can still carry out agreed assignments and handoffs. Each recipient decides how to work, including whether to use DSH subagents.

## Choose models and reasoning effort

| Request | Effect |
| --- | --- |
| Assign work without naming a model | A new session inherits the sending Kun chat’s provider, model and effort. A named existing session keeps its selection. |
| Specify a model | Use the model’s default effort unless you specify a level. Name the provider if several routes share a model name. Changing only the effort preserves the model. |
| Use a different model in an existing session | If the initial assignment conflicts with that session’s selection, make your permission to switch explicit. |
| Switch models partway through | Continue unfinished work on the same ticket in the same session once it is safe to switch. The choice applies to subsequent requests there. Global defaults and unrelated sessions stay unchanged. |
| Use a model just this once | Ask to restore the previous setting afterward. A later manual selection takes precedence. |
| A model is missing or unavailable | The affected tasks and steps that require their results wait. Independent work can continue. Retry after recovery or name an available replacement. |

A workflow resolves unspecified model choices on the first actual run of its version. Those choices survive later layout and wording edits. A one-off override stays with that run. Asking for a lasting change creates a version. Changes to pending steps do not automatically rerun work already assigned. In the run record, compare **Baseline model**, **This run** and **Actual request**.

## Build a workflow

Describe the workflow in chat, or open **Workflows** and create a blank canvas. Drag a session onto the canvas to add a task. Drag empty space to pan. Hold Shift and drag to select multiple nodes.

1. **Choose who does each task.** Start a session, select an existing one, let Kun choose or embed a subworkflow. Mark the outputs you want to receive. Order steps that write to the same file or assign the final write to one participant.
2. **Connect the tasks.** The start condition can require successful checks, finished work, one successful predecessor or your confirmation. Other required conditions still apply. A failed check can lead to a failure branch. An unavailable model or missing evidence can block a step without proving that a check failed.
3. **Choose what to transfer.** A dependency can set the order alone. Pass along specific original replies, delivered files, native changes or references as needed. For a test step, specify the command, directory and target version so the recipient can verify the exit status against the correct files.
4. **Set up rework.** Choose a repair step, the materials it receives and what goes back for retesting. The default automatic limit is three rounds. You can change it. Manual retries and ordinary questions are separate.
5. **Review and run.** Check inputs and permissions before starting. Approve real DSH requests using their controls. A workflow confirmation concerns the step or handoff. An approval for a tool applies to the displayed operation.

| Next action | What is preserved |
| --- | --- |
| Retry a step | Another attempt in the same run, including the earlier outcome. |
| Continue the assignment | The same ticket, prior replies and handoffs. |
| Run again | A separate record using the current workflow by default. |
| Duplicate the workflow | Structure, authorized default materials and saved model choices. The copy omits run history, one-off changes, original sessions, approvals and schedules. |
| Update a subworkflow | Its parent keeps the embedded version until you upgrade it there. |

Pause to hold further work while allowing in-flight results to arrive. Stop a step or the entire run to prevent further dispatch. Kun can withdraw a queued item or request interruption of a dedicated turn. A shared turn can continue. Late results are archived.

## Check requests, replies and files

Use **Task inbox** to review approvals, questions and plans. Check the session and operation before submitting. Kun rechecks each request, including in a batch. Expired, withdrawn or unauthorized items cannot be granted. **Allow once** only covers the operation shown.

Open **View trajectory** to inspect who received a task, what they returned and how it was checked. If delivery is uncertain, inspect the receipt and original session before retrying. On restart, Kun uses native request identifiers and receipts to reconcile pending work. DSH manages model retries and recovery. An unresolved receipt can still need your attention.

Use DSH’s own controls to add or reorder project directories. Specify the execution directory, input location and version to check separately. Multiple directories in one workspace share project memory. Removing or reordering directories leaves previously fixed sources in place. Restore access or explicitly choose a different authorized source for a blocked task.

| Input | Version used |
| --- | --- |
| Upload | Bytes DSH saved when you uploaded it. |
| File path | The version read on first use. Other participants in that run can share it. |
| Historical delivery | The saved original for that assignment and delivery event. |
| Latest at execution | The version read from the agreed source when the designated step starts. Ask explicitly to follow the current primary directory. |

Ask agents to deliver files explicitly. A path mentioned in a reply may have no saved original. Open a delivery from chat, the inbox or run history. The text preview covers the first 128 KiB. Download the original for large or binary files. An unavailable or damaged original cannot be replaced by another file of the same name.

## Schedule repeat runs

Open **Schedule run** in the workflow menu or use **Automations** to link a DSH schedule. A draft-only link prepares a draft for review. To run automatically, authorize the version, participants, models, inputs and access scope. If a reminder supplies input, dependent steps wait for its reply. DSH reminders can invoke a model even when they only serve as triggers.

- Each occurrence gets its own record. A manual run does not move the next scheduled time. Review the binding again to move a schedule to a newer workflow version.
- By default, Kun skips an occurrence if the previous run is still active, paused, under repair or awaiting approval. Overlap requires authorization. After downtime, Kun follows the catch-up event DSH actually sends.
- A period can end with blocked tasks if everything else has finished and only model access or its dependencies remain unresolved. Later periods are independent. Ask for the affected period explicitly to finish it after access returns.
- Pausing a single run leaves the schedule in place. To prevent future triggers, disable the underlying DSH schedule or unlink it and verify its status.

## Memory and information sources

Global memory holds personal preferences. Project memory holds workspace conventions. Review, edit or remove them at any time. Related Git worktrees that Kun can verify and access may share long-term conventions. Their files, folders and active work remain separate. Neither memories nor source events grant permission.

To connect a trusted Cordis plugin, a profile administrator can add the following source grant to the existing Kun patch while preserving other settings.

```yaml
- id: kun
  config:
    sources:
      - id: build-feed
```

The source plugin declares `kunSources` as an injected service, registers on startup and releases its registration on disposal. Supply stable event IDs, versions and the real workspace ID for project events.

```js
const feed = ctx.kunSources.register({ id: 'build-feed', title: 'Builds', health: 'Connected' })
ctx.effect(() => () => feed.dispose())
feed.publish({ id, version, workspaceId, kind: 'notice', title, body })
```

An authorized mirror can declare `sharedOrigins: [build-feed]` in its own grant and publish the same version with `origin: 'build-feed:<event ID>'`. A notice is informational. Cite it and state what to do. To process the same event again, specify what has changed.

## Back up and remove Kun

A new chat keeps running tasks, pending requests and memory. Clearing the panel removes completed items from view and leaves history, files and workflows in storage.

1. Before removal, unlink each workflow in **Automations** and verify its DSH schedule. Kun tries to pause unchanged reminders it created. Existing or modified reminders may keep running.
2. Finish active work and stop the host using this profile. Back up the entire profile, including `kun/kun.sqlite`, `kun/memory/memory.sqlite` and `kun/workspace`, along with DSH’s session and attachment storage. Preserve original project files separately.
3. To remove the package, follow the [profile-specific instructions](../README.md#quick-start). Uninstalling leaves user data in place. After an upgrade, reopen the profile and check that previous chats, workflows and deliveries are available.

## Build from source

Use a supported Node.js version and npm. Both the tests and the Web suite need Playwright Chromium. Run these commands from the repository root.

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run build
npm run pack:local
node scripts/verify-brand.mjs
```

The archive is written to `artifacts/dsh-kun-1.0.0.tgz`. For the controlled Web suite, prepare a compatible DSH CLI. Set `KUN_DSH_CLI` to the absolute path to that CLI. Use a fresh output directory for every run.

```sh
npm run validate:web -- "$PWD/artifacts/dsh-kun-1.0.0.tgz" "$PWD/artifacts/web-check"
```

The Web tests use isolated profiles and controlled responses. The standalone canvas test uses a simulated editor environment. Neither establishes how a live model would choose to divide the work.
