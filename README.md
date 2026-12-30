<p align="center"><strong>English</strong> / <a href="README.zh-CN.md">简体中文</a></p>
<p align="center"><img src="media/brand/Kun-auto.svg" width="88" height="88" alt="Kun"></p>
<h1 align="center">Kun</h1>
<p align="center"><strong>All your work. One window.</strong><br>所有工作，一个窗口。</p>
<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-Plugin-376daf" alt="DSH Plugin"></a>
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/tag/v1.0.0"><img src="https://img.shields.io/badge/Kun-v1.0.0-237a57" alt="Kun v1.0.0"></a>
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#demos">Demos</a> ·
  <a href="#more-features">More features</a> ·
  <a href="#how-it-works">How it works</a>
</p>

Kun is a plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) that helps agents work together across sessions.

Use one persistent window to coordinate agents, build workflows, handle pending requests and collect finished work.

Let each agent get on with its work while you focus on what matters.

[![One Window, the Kun launch film. Select the cover for the 1080p video.](media/film/one-window/poster.webp)](https://github.com/user-attachments/assets/cccfb2bf-d0eb-442b-a90e-9ad86a7b5408)

<p align="center">
  <strong>One Window</strong> · 47 seconds ·
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/Kun-One-Window-1080p60.mp4">1080p60 MP4</a> ·
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/Kun-One-Window-4K60.mp4">4K60 MP4</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/02-workflow.png">
  <img src="media/screenshots/en-light/02-workflow.png" alt="Complete release workflow on the canvas">
</picture>

## Why Kun?

When several agents work at once, you often end up passing messages between them. Every time you switch sessions to share context, check progress or approve an action, you have to pick up the thread again.

Kun lets agents in different sessions exchange messages, share results and hand off tasks. This is what we mean by agent-to-agent collaboration (A2A). DSH provides the underlying communication.

That leaves three things for you to do.

- **Give a brief.** Tell Kun what you want to accomplish.
- **Make decisions.** Review the items that need your input in one place.
- **Collect the results.** Check the work and decide what happens next in the same window.

Kun handles the coordination.

## Quick start

### Step 1 · Send this to your agent

```text
Please install Kun 1.0.0, a cross-session collaboration plugin for
DeepSeek Harness (DSH). Read the installation instructions at
https://github.com/wyzh0117/dsh-Kun and check my DSH version, runtime,
DSH_HOME and active profile. Install only on DSH 0.4.1-alpha.1 or
0.4.0-rc.2. If the version differs, stop and tell me why.
Download dsh-kun-1.0.0.tgz and SHA256SUMS from
https://github.com/wyzh0117/dsh-Kun/releases/tag/v1.0.0
Verify the SHA-256 checksum and keep the package. Use the dsh plugin
command that comes with this installation to add the local package
to my active profile. Preserve my settings, sessions and other plugins.
Ask before quitting or restarting DSH. Verify that Kun is enabled and
that its sidebar entry and Task inbox open. Tell me where to find it.
```

After installation, select **Kun** in the DSH sidebar. Kun uses the models, tools and permissions already configured in DSH. You can start without setting up a separate model service.

Kun 1.0.0 supports DSH **0.4.1-alpha.1** and **0.4.0-rc.2**. Both are prereleases. The Node.js CLI requires Node 24.x from 24.22.3, or 26.13.1 and later.

<details>
<summary>Manual installation, upgrades, disabling and removal</summary>

Save the [package](https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/dsh-kun-1.0.0.tgz) and [checksums](https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/SHA256SUMS) in a permanent directory. Run `dsh --version` first. Install and launch with the same `DSH_HOME` and profile.

From the download directory, run the following on macOS or Linux with `shasum`. Replace `web` if your Web profile has another name.

```sh
grep ' dsh-kun-1\.0\.0\.tgz$' SHA256SUMS | shasum -a 256 -c - &&
  dsh plugin --profile web add "$PWD/dsh-kun-1.0.0.tgz"
```

- **Desktop** — Open the app once to initialize its profile, then quit it completely. Use Desktop’s bundled `dsh` with `desktop` in place of `web`. The npm CLI cannot manage this profile.
- **Upgrade** — Finish active tasks, stop the host for that profile and back up the profile and DSH storage. Install the new package as above, keeping your existing data. Keep the local archive in place in case the package manager needs it again.
- **Enable or disable** — Check the version and toggle Kun in **Plugins**. Refresh or restart if DSH prompts you to.
- **Uninstall** — Unlink workflows in **Automations** and check whether the underlying DSH schedules are still active. Stop that host and run `dsh plugin --profile web remove dsh-kun`, substituting the right profile name. Your sessions and Kun history stay in place.

The [user guide](docs/guide.md) covers presets, permissions, schedules, original files and backups.

</details>

### Step 2 · Ask a question

> Which sessions are working right now, and what needs my attention?

Talk to Kun in your own words. There are no commands to learn or workflows to configure first.

## Demos

Try the short examples below. The GIFs show real DSH and Kun sessions with wait times cut out. The [recorded prompts](media/screenshots/demos/prompts.md) include project details and constraints. The agents decide how to divide the work.

<details>
<summary><strong id="01--turn-a-complex-task-into-a-workflow">01 · Turn a complex task into a workflow</strong></summary>

Describe a release check and have Kun draw a workflow you can reuse.

> Design a release check that includes code review, testing, fixes and retesting.

![Kun drafts a release workflow with failure branches and rework loops](media/screenshots/demos/en/01-workflow.gif)

This is a draft. Blue lines show dependencies, dashed orange lines lead to failure branches, and purple lines send work back for fixes and retesting. When you run the workflow, independent steps can run in parallel and key decisions can wait for your confirmation.

</details>

### 02 · Assign several tasks in one sentence

Give Kun the goal and let it decide how to split up the work.

> Review the code, run regression tests and prepare the release notes.

![Kun delegates review and testing, then brings back the release notes](media/screenshots/demos/en/02-delegate.gif)

The review and tests started in parallel. When a command was blocked, Kun reran the checks, stopped the original run and assigned the release notes to another session. Each session keeps its native DSH tools and permissions and decides how to carry out its work.

### 03 · Handle pending requests in one place

Review approvals, questions and plans from different sessions in the Task inbox.

> List everything waiting for my confirmation.

![Allowing a single file write in the Task inbox leaves two other requests pending](media/screenshots/demos/en/03-inbox.gif)

Selecting **Allow once** and submitting authorizes just that write. Approvals use DSH’s own controls. Typing “yes” in chat doesn’t grant permission.

<details>
<summary><strong id="04--see-every-session-at-a-glance">04 · See every session at a glance</strong></summary>

Check progress across projects and spot the work that’s running, blocked or waiting for you.

> How is everything going, and which tasks have run into problems?

![Kun summarizes progress across the One Window and Beacon projects in a single table](media/screenshots/demos/en/04-overview.gif)

Checking progress leaves unread sessions marked as unread.

</details>

<details>
<summary><strong id="05--reuse-work-youve-already-done">05 · Reuse work you’ve already done</strong></summary>

Find the workflow you used last time and run it again with fresh inputs.

> Run another release check using the same workflow as last time.

![Kun reuses a release workflow and shows the previous and current runs separately](media/screenshots/demos/en/05-rerun.gif)

Each run has its own record, so you can still inspect earlier results. One-off changes apply to that run only. Ask for a lasting change to create a new version.

> Add a security check this time and leave future runs unchanged.

</details>

## More features

<details>
<summary><strong id="choose-a-model-for-each-task">Choose a model for each task</strong></summary>

> Use model A for code review and model B for testing and release notes.

> Switch to model C for the remaining work and pick up where you left off.

Replace A, B and C with model names available in DSH. By default, the new model continues in the same session and on the same task, preserving the history and results. For a temporary change, add “Just this once, then switch back.”

</details>

<details>
<summary><strong id="see-what-each-agent-did">See what each agent did</strong></summary>

Open a run’s trajectory to trace assignments, shared materials, original replies, revisions and final deliveries.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/04-trace.png">
  <img src="media/screenshots/en-light/04-trace.png" alt="Execution history and handoffs for a release check">
</picture>

</details>

<details>
<summary><strong id="schedule-recurring-work">Schedule recurring work</strong></summary>

> Run this check every Friday at 4 pm and put together a weekly report.

Link a workflow to a DSH schedule. Start with a draft, then review the version, participants, inputs and permissions before enabling automatic runs. Each scheduled run gets its own record.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/05-automation.png">
  <img src="media/screenshots/en-light/05-automation.png" alt="Reviewing a weekly schedule and its draft release workflow">
</picture>

</details>

<details>
<summary><strong id="collect-the-results-in-one-place">Collect the results in one place</strong></summary>

> Send the review report to the session handling fixes, then have the changes reviewed again.

Kun collects replies and files from the agents involved. Preview text, download originals or reference a previous delivery in a follow-up task.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/06-delivery.png">
  <img src="media/screenshots/en-light/06-delivery.png" alt="Review findings, regression results and a release report from multiple sessions">
</picture>

</details>

| Feature | What you can do |
| --- | --- |
| Cross-session communication | Pick a recipient once or pin one for future handoffs within your permissions. |
| Context references | Cite a reply, file or change without assigning work to its source session. |
| Project memory | Save conventions by workspace. Review, edit or remove them at any time. |
| Multiple directories | Specify a working directory, an input source and a version to verify separately. |
| Nested workflows | Embed a specific version of another workflow. |
| Task controls | Add information, pause, resume or stop a run, or retry a single step. |
| Information sources | Reference project events supplied by authorized Cordis plugins. |
| Delivery history | Find a version by its original task and retrieve files you still have access to. |
| English and Chinese | Follow DSH’s language setting for English or Simplified Chinese. |
| Light and dark themes | Switch themes with DSH. |

<details>
<summary>See the main window, workflow canvas and Task inbox</summary>

**Main window**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/01-overview.png">
  <img src="media/screenshots/en-light/01-overview.png" alt="Kun’s main window with a status summary across sessions">
</picture>

**Workflow canvas**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/02-workflow.png">
  <img src="media/screenshots/en-light/02-workflow.png" alt="Complete release workflow on the canvas">
</picture>

**Task inbox**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/en-dark/03-inbox.png">
  <img src="media/screenshots/en-light/03-inbox.png" alt="An approval request, a plan awaiting review and a question">
</picture>

</details>

## How it works

Kun is itself a DSH session. It can delegate directly or use a workflow to coordinate handoffs as dependencies are met. Requests and results come back to the same window.

<div align="center">

![How Kun coordinates a release check](media/screenshots/diagrams/en.svg)

</div>

<details>
<summary><a href="media/screenshots/diagrams/en.mmd">Diagram source</a></summary>

```mermaid
flowchart TB
    accTitle: How Kun coordinates a release check
    accDescr: Kun delegates directly or runs a workflow. Agents can message each other if DSH allows it. You review requests, results and run history in Kun.
    U([You]) -->|Release check| K([Kun])
    K -->|Delegate directly| S
    K --> W([Workflow])
    W -->|As dependencies are met| S
    subgraph S[DSH sessions]
        direction LR
        A(Code review) <-->|Messages if permitted| B(Regression tests)
    end
    S -->|Requests| I
    S -->|Replies and files| R
    subgraph V[Back in Kun]
        I(Task inbox)
        R(Results and run history)
    end
    classDef user fill:#f6f8fa,color:#182636,stroke:#91a4ba
    classDef hub fill:#2463b1,color:#ffffff,stroke:#2463b1,stroke-width:2px,font-weight:bold
    classDef session fill:#eaf3ff,color:#1d508d,stroke:#89b8ef,stroke-width:1.5px
    classDef output fill:#e7f8f1,color:#11594f,stroke:#76bcae,stroke-width:1.5px
    class U,W user
    class K hub
    class A,B session
    class I,R output
    style S fill:#5797ed12,stroke:#709dd8,rx:14,ry:14
    style V fill:#31a58a12,stroke:#6da99d,rx:14,ry:14
    linkStyle default stroke:#8197b0,stroke-width:1.6px
    linkStyle 4 stroke:#5689cc,stroke-dasharray:5 5
```

</details>

- **Independent sessions.** Each session keeps its own context, tools and working directory. You can still open it and talk to it directly.
- **Shared model access.** Kun uses the models configured in DSH. New sessions inherit the sender’s selection by default. Existing sessions keep their own settings.
- **Consistent permissions.** DSH permissions and approval rules apply throughout. Kun leaves authorization to you.
- **Controlled collaboration.** Kun passes along authorized materials as agreed for each task. Direct messages between agents require DSH to enable and permit them.
- **Traceable results.** Follow a run back to the original sessions to check handoffs, replies, revisions and delivered versions.

Keep using DSH the way you always have.

When you need to coordinate sessions, open Kun.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) · `LicenseRef-MITNC-1.0`
