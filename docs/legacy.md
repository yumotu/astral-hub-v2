# 旧版审计和迁移边界

2026-12-14 本地只读取证。基线取公开仓 0.12.2，提交 `137bc1518ee1c31eac9c0e545805c0cd251909fa`，与本机缓存的 origin/main 相同。未查询线上、拉取远端或访问用户数据库。原 Leader 为 0.11.1 的旧工作树。PA 恢复分支以 `48a98e5e3af892214e0501cfeccfb72ab60b20f9` 为基线，13 个跟踪文件变更及未跟踪的 `web/src/pa/display.ts` 未纳入发布基线。后续评估 PA 恢复时单独检查，禁止清理或覆盖。

## 沿实际调用路径作出的判断

| 范围 | 旧仓相对路径与证据 | 2.0 的处理建议 |
|---|---|---|
| PA | web/src/pa/submissions.ts 分流规划、会话和委派。server/pa-chat.mjs 以当前会话组装上下文，server/pa-chat-context.mjs 取最近 6 轮及最多 2 轮旧记录 | 继承回执、发件箱、草稿恢复的测试场景。重做统一任务关联与记忆调用，防止回复串到别的任务 |
| 记忆 | server/memories.mjs 的 recall 在账号与执行项目域内做词项排序，server/app-feature-tools.mjs 提供独立读写工具 | 保留来源、范围、版本校验，补充分层读写与撤销后的缓存失效，核实普通 PA 路径确实使用 |
| 实例与应用 | server/index.mjs 直接初始化应用。server/community/create.mjs 同时构造账号、文件、会话、子任务调度 | 先提取最小契约，不能直接删除社区目录。用禁用邮件、探索等模块时启动和资源数据验证独立性 |
| 外部 Agent | shared/agent-runtime.mjs 绑定 pi/dsh，server/unified-adapters.mjs 限制普通工作目标。server/dsh-conversations.mjs 有原生 session 绑定及重连机制 | 保留 session 绑定、能力声明和未知结果处理的行为，先核实 DSH 与 Codex 的能力差异，不复制旧执行器枚举 |
| 设备 | desktop/local-computer.cjs 配对并启动 agent/relay-agent.mjs。server/work-computer-continuations.mjs 校验原授权和续接链。Android MainActivity 注册的是特定原生插件 | 保留原授权复查与中断恢复契约。Android 先做控制端。通用 GUI 操作尚未验证 |
| 后台任务 | server/subagent-dispatcher.mjs、server/personal-schedules.mjs 及 tests/superagent-computer.test.mjs 包含持久化、撤销、未知结果处理 | 移植行为用例，再判断复用实现的成本。未知回执不得自动重放 |
| 资源 | server/usage.mjs 使用价格版本和用量缺失状态，PA 的 server/index.mjs 走服务端 completion | 统一资源记录，保留未知与零的区别。不要把授权订阅默认当成可转发 API |
| 客户端 | web/src/shell/navigation.ts 将日程待办称为工作台，项目执行另有入口 | 按用户任务重新命名。按照工作台常驻、助手按需展开验收 |

静态清点排除 vendor 目录，按 Git 跟踪的 JS、TS、TSX、CSS 等文本行计算。web/src 有 349 个文件、103130 行，其中 CSS 32985 行。server 有 120 个文件、32578 行。tests 和 scripts/verification 合计 97469 行。agent/assets 与 deploy/pi 有 24 份同名同内容的顶层文件，scripts/package-agent.mjs 有打包复制逻辑，不按 24 个独立实现重复估算。以上数字不能推断 CPU、内存占用或可删除比例。

## 离线可行性核验

- 使用旧仓 `tests/fixtures/sqlite-v0.12.1.sqlite.gz` 合成快照的临时只读副本，核实 123 张应用表，另有 sqlite_sequence 和 182 个索引，完整性通过，外键检查零行。server/migrations/README.md 说明编号 001 仅覆盖其中 28 张核心表，其他模块还有自建表。不能仅迁移编号表，也不能把旧快照数字当作当前生产库规模。
- 本机 codex-cli 0.172.0 离线生成 app-server 的 JSON Schema，ClientRequest 含 thread/list、thread/read、thread/resume、turn/start、turn/steer、turn/interrupt。ServerRequest 含命令与文件变更审批。只证明本机 CLI 的协议定义存在。未启动服务，未访问真实线程，未证明桌面双向同步、订阅授权或并发写入。
- 在本机旧仓可用时，从新仓根目录运行以下命令复查。只读取指定提交的合成样本，CLI 仅导出协议，临时目录自动回收。

```sh
python3 tools/probe_inputs.py --legacy "$HOME/.codex/worktrees/xingyu-release-0122/astral-hub-public"
```

## 迁移与减负的准入条件

1. 新库独立命名空间和数据目录。先用合成数据做可重跑导入，按账号建立旧 ID 到新 ID 的映射。顺序为账号归属、项目和会话、消息与附件、授权范围内的记忆、历史任务只读快照。对无主或冲突记录生成待处理清单。
2. 分账号核对主键、数量、引用、附件摘要、删除标记和撤销状态。反复导入不重复，已删除数据不复活，历史计划不触发，旧授权和凭据不自动生效。模拟中断后只回退新库。真实迁移另行授权，先验证一致性备份可恢复。
3. 复制旧代码前核对来源提交、许可、依赖、数据边界及对应测试。优先提取小模块，通过契约测试后再引入。关闭不相关应用时核心必须能独立运行。
4. 未测量的事项包括真实账号、生产部署、硬件适配、常驻资源和端到端可靠性。在同配置隔离环境中测旧版和新候选，记录设备、构建方式、冷启动到可输入、空闲与单任务 RSS/CPU、安装体积及后台请求。各状态至少重复三次，报告原始数值与中位数后再商定目标。禁止以代码行数替代实测。
