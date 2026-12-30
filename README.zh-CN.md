<p align="center"><a href="README.md">English</a> / <strong>简体中文</strong></p>
<p align="center"><img src="media/brand/Kun-auto.svg" width="88" height="88" alt="Kun"></p>
<h1 align="center">Kun</h1>
<p align="center"><strong>All your work. One window.</strong><br>所有工作，一个窗口。</p>
<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-Plugin-376daf" alt="DSH Plugin"></a>
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/tag/v1.0.0"><img src="https://img.shields.io/badge/Kun-v1.0.0-237a57" alt="Kun v1.0.0"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#功能演示">功能演示</a> ·
  <a href="#更多功能">更多功能</a> ·
  <a href="#运行机制">运行机制</a>
</p>

Kun 是一个为 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness)设计的多会话协作插件。

通过一个常驻窗口，协调多个 Agent 的工作，组织复杂的工作流，集中处理待办事项，接收最终成果。

让 Agent 各自工作，让你的注意力留在真正重要的事情上。

[![Kun 宣传片《One Window》封面，点击获取 1080p 视频](media/film/one-window/poster.webp)](https://github.com/user-attachments/assets/cccfb2bf-d0eb-442b-a90e-9ad86a7b5408)

<p align="center">
  <strong>One Window</strong> · 47 秒 ·
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/Kun-One-Window-1080p60.mp4">1080p60 MP4</a> ·
  <a href="https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/Kun-One-Window-4K60.mp4">4K60 MP4</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/02-workflow.png">
  <img src="media/screenshots/zh-light/02-workflow.png" alt="发布检查的完整工作流画布">
</picture>

## 为什么选择 Kun？

当多个 Agent 同时工作时，你往往成了它们之间的传话人。切换会话、传递上下文、检查进度、处理审批，每一次切换都在消耗你的注意力。

Kun 通过 Agent 之间的协作（Agent-to-Agent，A2A），让不同 Session 中的 Agent 能够跨会话交流、共享成果、交接任务。你可以在一个窗口中掌握全局，保持专注。这里的 A2A 描述协作方式，具体通信由 DSH 提供。

Kun 希望你只需要关注三件事。

- **交代工作。** 告诉 Kun 你想完成什么。
- **做出决定。** 集中处理需要你参与的事项。
- **接收成果。** 在同一个窗口查看结果，继续安排下一步工作。

其余的协调工作，交给 Kun。

## 快速开始

### 第一步　将以下内容发给你的 Agent

```text
请帮我安装 Kun 1.0.0，这是一个 DeepSeek Harness（DSH）的多会话协作插件。
项目地址 https://github.com/wyzh0117/dsh-Kun
请阅读项目安装说明，检查当前 DSH、运行环境、DSH_HOME 和正在使用的 Profile。
仅在 DSH 0.4.1-alpha.1 或 0.4.0-rc.2 上安装，版本不符请停下并说明原因。
从 https://github.com/wyzh0117/dsh-Kun/releases/tag/v1.0.0
下载 dsh-kun-1.0.0.tgz 和 SHA256SUMS，核验 SHA-256 后保留安装包。
使用该安装配套的 dsh plugin 命令将本地包安装到当前 Profile。
保留现有配置、会话和其他插件。如需退出或重启，请先征得我的同意。
验证 Kun 已启用、左侧栏入口和任务收件箱能正常打开，并告诉我如何进入。
```

安装完成后，点击 DSH 左侧栏的 **Kun**，即可开始使用。Kun 直接使用 DSH 已配置的模型、工具和权限，无需单独配置模型服务。

Kun 1.0.0 适配 DSH **0.4.1-alpha.1** 和 **0.4.0-rc.2**，两者均为预发布版。使用 Node.js CLI 时需要 24.22.3 及以上的 24.x，或 26.13.1 及以上。

<details>
<summary>手动安装、升级、停用与卸载</summary>

下载[安装包](https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/dsh-kun-1.0.0.tgz)和[校验清单](https://github.com/wyzh0117/dsh-Kun/releases/download/v1.0.0/SHA256SUMS)，放到固定目录。先运行 `dsh --version` 核对版本。安装和启动须使用相同的 `DSH_HOME` 和 Profile。

在下载目录执行以下命令。示例使用带 `shasum` 的 macOS 或 Linux 终端，适用于 `web` Profile。使用其他 Web Profile 时请替换名称。

```sh
grep ' dsh-kun-1\.0\.0\.tgz$' SHA256SUMS | shasum -a 256 -c - &&
  dsh plugin --profile web add "$PWD/dsh-kun-1.0.0.tgz"
```

- **Desktop** 请先打开应用完成初始化，再完全退出。使用 Desktop 随附的 `dsh`，将命令中的 `web` 换为 `desktop`。npm 安装的 CLI 无法管理该 Profile。
- **升级** 先结束在途工作，关闭对应宿主并备份 Profile 和原生存储，再按上面的步骤安装新包，保留旧数据。请保留本地安装包，包管理器以后可能再次读取它。
- **启用与停用** 在 DSH 的插件页核对 Kun 版本和启用状态。按宿主提示刷新或重启。可以在同一处停用、重新启用。
- **卸载** 先在「自动化任务」中解绑工作流，再核对 DSH 原生计划是否仍会触发。关闭对应宿主后执行 `dsh plugin --profile web remove dsh-kun`，按需替换 Profile 名称。移除插件会保留会话和 Kun 历史。

[使用指南](docs/guide.zh-CN.md)介绍了预设选择、权限、定时任务、历史原件和备份。

</details>

### 第二步　试着问一句

> 看看现在有哪些会话正在工作，哪些事情需要我处理？

无需学习新的指令，也无需提前配置工作流。直接使用自然语言和 Kun 交流。

## 功能演示

以下是可以直接试用的简短例句。动图来自真实的 DSH 和 Kun 会话，省略了等待时间。[实拍指令](media/screenshots/demos/prompts.md)包含具体项目和要求，实际分工由 Agent 决定。

<details>
<summary><strong id="01把复杂协作变成工作流">01　把复杂协作变成工作流</strong></summary>

用一句话描述发布检查，让 Kun 画出可复用的工作流。

> 帮我设计一套包含代码审查、测试、修复和复测的发布检查流程。

![Kun 根据发布要求绘制包含失败分支与返工回路的工作流草稿](media/screenshots/demos/zh/01-workflow.gif)

图中是草稿。蓝线表示普通依赖，橙色虚线引出失败分支，紫线把问题送去修复，再交回复测。运行时，独立任务可以并行，关键步骤可设为等待人工确认。

</details>

### 02　一句话安排多项工作

把目标交给 Kun，由它根据任务需要自主组织分工。

> 帮我完成代码审查、回归测试和发布说明的准备工作。

![Kun 并行派发代码审查和回归测试，并汇总发布说明](media/screenshots/demos/zh/02-delegate.gif)

在这次演示中，审查和回归测试由不同的普通 Session 并行处理，发布说明随后交付。各会话保留 DSH 原生工具、权限和独立判断能力。

### 03　集中处理所有待办

在任务收件箱里查看不同会话发来的审批、提问和计划确认。

> 把所有等待我确认的事项列出来。

![在任务收件箱允许一次文件写入，保留另外两项待办](media/screenshots/demos/zh/03-inbox.gif)

选择「允许一次」并提交后，只有这次写入获得授权。审批通过 DSH 原生控件完成，在聊天里回复“同意”不会代替审批。

<details>
<summary><strong id="04所有会话一目了然">04　所有会话，一目了然</strong></summary>

一次查看多个项目的进度，找出正在执行、遇到阻碍或等待你回应的工作。

> 现在各项工作进展如何，哪些任务遇到了问题？

![Kun 用一张表汇总 One Window 和 Beacon 两个项目的会话进度](media/screenshots/demos/zh/04-overview.gif)

查询进度不会自动将其他会话标记为已读。

</details>

<details>
<summary><strong id="05复用已经完成的工作">05　复用已经完成的工作</strong></summary>

找到上次用过的工作流，带上新材料再运行一次。

> 按照上次的流程，再做一次发布检查。

![Kun 复用发布检查工作流，分别展示上次与本次运行记录](media/screenshots/demos/zh/05-rerun.gif)

每次运行单独记录，过去的结果仍可查看。临时调整只影响本次，明确要求长期修改时才会生成新版本。

> 这次增加一次安全检查，以后的流程保持不变。

</details>

## 更多功能

<details>
<summary><strong id="自由选择不同的模型">自由选择不同的模型</strong></summary>

> 代码审查使用模型 A，测试和发布说明使用模型 B。

> 剩下的工作换成模型 C，接着做。

将 A、B、C 换成 DSH 中可用的模型名称。换模续办默认保留原会话、原任务、历史记录和已有成果。临时调整时，可以补充“仅这次，完成后恢复”。

</details>

<details>
<summary><strong id="随时了解-agent-做了什么">随时了解 Agent 做了什么</strong></summary>

打开执行轨迹，查看任务分工、材料传递、原始回复、修改记录和最终交付。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/04-trace.png">
  <img src="media/screenshots/zh-light/04-trace.png" alt="发布检查的执行轨迹和任务交接记录">
</picture>

</details>

<details>
<summary><strong id="让重复性工作按时执行">让重复性工作按时执行</strong></summary>

> 每周五下午四点，运行这套检查流程并整理一份周报。

将工作流绑定到 DSH 原生计划。可以先生成草稿，核对版本、执行者、输入和权限后再允许自动运行。每期都有独立的执行记录。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/05-automation.png">
  <img src="media/screenshots/zh-light/05-automation.png" alt="核对每周发布检查的定时安排和工作流草稿">
</picture>

</details>

<details>
<summary><strong id="在一个地方接收成果">在一个地方接收成果</strong></summary>

> 把刚才的审查报告交给负责修复的会话，处理完后再复核一次。

不同 Agent 的回复和文件汇集到 Kun。可以预览文本、下载原件，或引用某次交付继续安排工作。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/06-delivery.png">
  <img src="media/screenshots/zh-light/06-delivery.png" alt="集中查看多个会话交付的审查结果、回归结果和发布报告">
</picture>

</details>

| 功能 | 用法 |
| --- | --- |
| 跨会话通信 | 选择单次或持续通信目标，按授权交接任务。 |
| 上下文引用 | 引用原始回复、文件或变更。引用资料不会给来源会话派活。 |
| 项目记忆 | 按工作区保存长期约定，随时查看、修改或撤回。 |
| 多目录协作 | 分别指定工作目录、材料来源和验收版本。 |
| 工作流嵌套 | 将指定版本的子流程嵌入另一个流程。 |
| 任务干预 | 补充信息，暂停、继续或停止运行，单独重试节点。 |
| 信息源接入 | 由获准的 Cordis 插件提供项目事件，按需引用。 |
| 历史成果管理 | 按原任务查找交付版本，取回仍有权访问的原件。 |
| 中英文支持 | 跟随 DSH 语言设置，提供简体中文和英文界面。 |
| 明暗主题 | 随 DSH 切换浅色与深色外观。 |

<details>
<summary>查看 Kun 主界面、可视化工作流与任务收件箱</summary>

**Kun 主界面**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/01-overview.png">
  <img src="media/screenshots/zh-light/01-overview.png" alt="Kun 主界面与多个会话的状态汇总">
</picture>

**可视化工作流**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/02-workflow.png">
  <img src="media/screenshots/zh-light/02-workflow.png" alt="发布检查的完整工作流画布">
</picture>

**任务收件箱**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/screenshots/zh-dark/03-inbox.png">
  <img src="media/screenshots/zh-light/03-inbox.png" alt="等待审批的操作、计划和待回答的问题">
</picture>

</details>

## 运行机制

Kun 本身也是一个 DSH Session。它可以直接委派工作，也可以按工作流的依赖安排交接，再把待办和成果带回同一个窗口。

<div align="center">

![Kun 如何协调发布检查](media/screenshots/diagrams/zh.svg)

</div>

<details>
<summary><a href="media/screenshots/diagrams/zh.mmd">查看图示源文件</a></summary>

```mermaid
flowchart TB
    accTitle: Kun 如何协调发布检查
    accDescr: Kun 直接委派任务，或运行工作流。不同会话的 Agent 可在 DSH 授权范围内互通。你在 Kun 处理待办，查看成果与执行记录。
    U([你]) -->|发布检查| K([Kun])
    K -->|直接委派| S
    K --> W([工作流])
    W -->|满足依赖后派发| S
    subgraph S[DSH 普通会话]
        direction LR
        A(代码审查) <-->|获准后互通消息| B(回归测试)
    end
    S -->|审批与提问| I
    S -->|回复与文件| R
    subgraph V[回到 Kun]
        I(任务收件箱)
        R(成果与执行记录)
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

- **会话独立**　普通会话保留各自的上下文、工具和工作目录，仍可随时打开并直接交流。
- **模型共享**　Kun 使用 DSH 已配置的模型。未指定时，新执行会话继承发起者的选择，已有会话沿用自身设置。
- **权限一致**　操作遵循 DSH 的权限与审批规则，Kun 不会代替用户授权。
- **协作可控**　Kun 只按任务约定交接获准的资料。Agent 之间直接通信需要 DSH 开启并允许互通。
- **记录可查**　可从运行记录回到原会话，核对交接、回复、修订和交付版本。

安装 Kun 后，你仍然可以按照原来的习惯使用 DSH。

需要协调多个会话时，打开 Kun 就好。

## License

[MIT + NO CLAUDE License（MITNC-1.0）](LICENSE) · `LicenseRef-MITNC-1.0`
