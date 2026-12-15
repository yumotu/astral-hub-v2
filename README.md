# 星屿 2.0 · Astral Hub

一个长期陪伴用户工作的个人助手，可以协调专家、计算设备和已有 Agent。首先服务个人，也支持小范围邀请和独立部署。

**P5 受控工作环境 · 本机仿真完成，待验收 · 2026-12-15。** 已按更新后的 [T01 交互流程与状态表](docs/t01.md)进入 [T02 第二版双端演示](docs/demo-v2.html)，用户已接受第二版。[T03](docs/t03.md) 通过技术复核，[T04 记忆与单专家运行](docs/t04.md)已接入本地仿真。用户已验收 P2 本地仿真。P3 已完成 [T05 原生会话探针](docs/t05.md)和 [T06 配对与双端仿真](docs/t06.md)。用户限定本机隔离仿真，真机和 Linux 中转保留待验，P4 本地仿真已通过用户验收，已授权进入 P5。独立本地仓库，主工作分支为 `codex/leader`。旧数据迁移、外部调用和发布尚未启动。旧仓保持冻结，两个项目不共享 Git 历史。

**P5 阶段验收** 在[桌面工作区](http://127.0.0.1:8779/?view=desktop&project=p2#projects)或[手机工作区](http://127.0.0.1:8779/?view=mobile&project=p2#projects)打开「进程与服务」，也可从同一工作区进入文件与 Git。「终端」使用本机回环 SSH。见 [T08 完整验收步骤](docs/t08.md#runtime)和[计划树](docs/roadmap.html#T08)。仅管理专用测试进程与内存服务。P6 未启动。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8779 --data-dir .local/p5-acceptance --ssh-demo --git-lab --runtime-lab
```

**P5 第三批 · 独立回归入口** [SSH 终端和项目内 Git](docs/t08.md#ssh-git)。在[桌面](http://127.0.0.1:8777/?view=desktop#terminal)或[手机视图](http://127.0.0.1:8777/?view=mobile#terminal)连接临时 OpenSSH 主机，输入 `cat notes.txt`。在[阅读研究](http://127.0.0.1:8777/?view=desktop&project=p2#projects)的具体工作区里，点「Git 变更」预览和审批本地提交。SSH 主机目录和合成 Git 仓库相互独立。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8777 --data-dir .local/p5-ssh-git --ssh-demo --git-lab
```

仅在普通 macOS 账户上运行临时 SSH 主机，要求系统 OpenSSH、sandbox-exec 和 Git。其他主机需[单独配置](docs/t08.md#profiles)，本轮没有连接外部主机。

**P5 第二批 · 原受控作业回归入口** 见 [T08 终端作业和 Agent 调用](docs/t08.md#terminal)。在[桌面终端](http://127.0.0.1:8776/?view=desktop#terminal)预览「检查一级标题」，用[手机终端](http://127.0.0.1:8776/?view=mobile#terminal)批准一次，再确认启动。等待超时可查原作业。只对单份合成快照运行固定命令，不接真实服务。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8776 --data-dir .local/p5-terminal --terminal-lab
```

**P5 首批 · 独立回归入口** 见 [T08 文件操作与审批](docs/t08.md)。用[桌面文件页](http://127.0.0.1:8775/?view=desktop#files)预览修改，再从[手机文件页](http://127.0.0.1:8775/?view=mobile#files)打开同一审批。批准后仍需确认执行。本机专用目录内的合成文本会真实变化，不连接外部设备或服务。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8775 --data-dir .local/p5-files --file-lab
```

**P4 第六批已验收** 打开[桌面项目协作](http://127.0.0.1:8774/?view=desktop&layout=office#projects)、[手机任务快切](http://127.0.0.1:8774/?view=mobile&layout=office#tasks)或[带应用的工作台](http://127.0.0.1:8774/?view=desktop&layout=office#work)。页面顶部「Agent」可授权当前窗口、预览操作并手动确认。参见[验收、调用示例与回退](docs/t07.md#collab)。仅本机合成身份和执行记录，无真实服务。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8774 --data-dir .local/p4-collab
```

**P4 第五批已验收** 见 [T07 邮件管理和日程管理](docs/t07.md#office)。在[桌面工作台](http://127.0.0.1:8771/?view=desktop&layout=office#work)与[手机工作台](http://127.0.0.1:8771/?view=mobile&layout=office#work)体验两个已分别侧载并授权的本机合成应用。没有邮件发送、外部同步或真实账号。已有演示库可直接复用，从空库安装或建立样例库见验收说明。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8771 --data-dir .local/p4-office
```

**P4 第四批已验收** 见 [T07 本地应用侧载与模块注册](docs/t07.md#apps)。打开[桌面工作台](http://127.0.0.1:8770/?view=desktop#work)和[手机工作台](http://127.0.0.1:8770/?view=mobile#work)，在「添加模块」里点「样例 v1」预览工作简报，也可从本地选择 [v1 应用包](fixtures/apps/brief-v1.json)。安装、授权和保存布局分别确认。仅使用本机合成数据。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8770 --data-dir .local/p4-apps
```

**P4 第三批已验收** 见 [T07 磁贴工作台与自定义布局](docs/t07.md#tiles)。打开[桌面工作台](http://127.0.0.1:8769/?view=desktop#work)和[手机工作台](http://127.0.0.1:8769/?view=mobile#work)，试用「编辑布局」和「添加模块」。两端共享合成任务，各自保存布局。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8769 --data-dir .local/p4-tiles
```

**P4 第二批已验收** 见 [T07 任务、成果与资源](docs/t07.md)。从[手机 PA](http://127.0.0.1:8768/?view=mobile)确认委派，打开[桌面工作台](http://127.0.0.1:8768/?view=desktop)核对来源、实际路径和用量。操作仅写入本机合成目录。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8768 --data-dir .local/p4-routing
```

**P4 首批验收** 见 [T07 项目与对话](docs/t07.md)。使用独立合成目录，打开[桌面端](http://127.0.0.1:8767/?view=desktop#projects)与[手机端](http://127.0.0.1:8767/?view=mobile#projects)。

```sh
npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8767 --data-dir .local/p4-review
```

**P3 双端验收** 在仓库根目录运行以下命令，使用已有前端依赖。打开[手机控制端](http://127.0.0.1:8766/?view=android)与[桌面原端](http://127.0.0.1:8766/?view=desktop)。两台电脑均为本机独立仿真进程，只使用合成内容。Ctrl+C 停止并清理临时数据。见[双端验收步骤](docs/t06.md)。

```sh
npm --prefix demo-v2 run build:devices && python3 -m astral.relay_ui --port 8766
```

**P3 原生探针** 在 macOS 仓库根目录运行以下命令，需本机 Codex CLI 0.172.0 和 `sandbox-exec`。第一条验证串行续接，第二条验证打断、命令审批、强退恢复和策略降级。第三条使用本机 ChatGPT 应用内置的另一版 CLI 验证跨版本读取，再回到主版本验证中转与原端续写。仅对临时目录中的合成文件做一次性审批，仅强退脚本启动的独立测试进程组。模型使用固定回复，桌面界面与跨设备续接未验。见 [T05 验收步骤与能力矩阵](docs/t05.md)。

```sh
python3 -m tools.probe_codex_resume
python3 -m tools.probe_codex_controls
python3 -m tools.probe_p3
```

**P2 本地联调** 在仓库根目录执行以下命令。需要 Python 3.9+、Node.js 和 npm。服务运行期间可同时打开[手机 PA](http://127.0.0.1:8765/?view=mobile)和[桌面工作台](http://127.0.0.1:8765/?view=desktop)。仅使用合成数据。按 Ctrl+C 停止，再次使用相同目录启动可恢复记录。

```sh
npm --prefix demo-v2 ci && npm --prefix demo-v2 run build:local && python3 -m astral.local_ui --port 8765 --data-dir "$PWD/.local/t04-review"
```

在「个人助手」输入 `/@e1 整理两份摘要`，或输入 `/`、`@`、`/@` 选择专家。核对项目与资料后点「确认委派」。首次委派成功后，本对话固定该专家。要换专家请新建对话。偏好与模板在「专家」管理。详见[双端验收步骤](docs/t04.md)。请用新目录，已有 v3、v4 数据库在启动时会自动升级至 v5，复用前先停服务并备份两库。

**T02 离线对照** 在仓库根目录执行 `open -a "Google Chrome" docs/demo-v2.html`。可[直达桌面对话](docs/demo-v2.html#chat)，或从「我的空间」进入个人助手、专家和工作台。选择 S01，点“确认委派”，再到工作台核对成果。切换或重置场景会重置同一浏览器中此演示的合成数据。详见[操作与验收记录](docs/acceptance.md)。

| 要做什么 | 先看哪里 |
|---|---|
| 进入新项目、了解谁负责什么 | [项目约束](AGENTS.md) · [开发协作 Skill](tools/skills/project-lead/SKILL.md) |
| 理解需求和未决事项 | [产品基线](docs/product.md) |
| 设计手机 PA、双侧抽屉与桌面工作台 | [Gemini 前端开发蓝本](docs/frontend.md) |
| 判断旧版本哪些可以复用 | [旧版审计与迁移边界](docs/legacy.md) |
| 决定接口、运行边界和选型 | [架构草案](docs/architecture.md) |
| 查看开发顺序与第一个任务 | [里程碑与开工单](docs/plan.md) |
| 阶段收尾、更新进度与推送审查 | [星屿阶段收尾 Skill](.agents/skills/gemini-node-review/SKILL.md) · [开发计划树](docs/roadmap.html) |
| 复核验收依据 | [验收与回退](docs/acceptance.md) · [合成场景](fixtures/scenarios.json) |

## 首次进入

在 Codex 本地项目 `astral-hub-v2` 打开新对话，先检查项目路径和分支。旧对话仍在原项目。建议新对话的首条指令如下。

> 使用 $project-lead，先读 AGENTS.md 与 README.md。按 docs/plan.md 核对当前阶段和第一张任务单，先报告路径、分支、完整 SHA 与可执行范围。旧版只读，未授权正式开发时只做准备和评审。

## 本地检查

需要 Git 和 Python 3.9+。从仓库根目录运行，无需安装产品依赖或配置模型。

```sh
python3 tools/check_ready.py
python3 -m unittest discover -s tests -v
```

第一条命令检查文档引用、验收场景、协作脚本和本地 Skill 副本一致性。第二条包含本地存储、运行契约和探针判定测试，不依赖已安装的 Codex CLI。原生往返须单独执行上面的 P3 命令。仓库内的 Skill 是版本源，本机安装位置为 `~/.codex/skills/project-lead`。其他机器可以直接按仓库内 SKILL.md 工作。

## 维护习惯

需求变更先标明已确认、建议或待定，再同步受影响的计划和验收。每个阶段、任务和功能子节点完成时自动调用 `$gemini-node-review`，先核验计划树与实测证据，再按授权提交、推送和复核 Gemini 审查。进入下一阶段仍需用户确认。文档里的长期目标不自动进入当前迭代。
