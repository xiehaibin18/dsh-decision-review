# 测试与 CI

Bun 负责测试编排；生产插件仍由 DSH 的 Node 宿主运行。测试直接加载构建后的 `dist`，不以源码导入替代交付产物。工具链要求与安装步骤见[开发指引](development.md)。

## 按改动选择检查

日常迭代先运行覆盖修改行为的定向检查，交付代码 PR 前在最新改动上执行一次 `check`，包含类型、lint、格式、构建和测试。以下各行按影响范围叠加，纯文档或规范修改不默认执行代码门禁。没有新改动、失败或未解决问题时，不因为提交或推送重复已经通过的检查；重检查串行或低并发执行，CI 负责既有完整矩阵。

| 改动范围 | 必要证据 |
| --- | --- |
| 仅文档或规范 | 检查 diff、Markdown、命令和链接；未跟踪的新文件也要显式检查，不能只依赖 Git diff |
| 业务代码或缺陷修复 | 定向行为回归，加交付前的 `check`；缺陷用例能够区分修复前后 |
| 可见 UI、文案或交互 | 在真实共享预览中验证受影响场景，提供截图或交互记录；不因小幅调整重跑所有宿主场景 |
| 依赖、构建、包布局或加载方式 | `verify:package` 的重复构建、离线安装和 Node 探针；核验实际安装字节及支持的 Node 版本 |
| 宿主注册、权限入口、认证或共享资源 | 对应生命周期和执行路径回归，并通过 `verify:host` 验证相关隔离宿主行为；涉及真实宿主 UI 时追加浏览器检查 |
| 工具链、测试隔离或 CI 脚本 | 验证受影响的运行模式；涉及随机顺序、并行或报告时执行 `test:ci`，保留 revision、seed 和失败反例 |

常用代码检查入口如下；安装包、宿主和浏览器参数分别见后文及[宿主验证](host-verification.md)、[预览验证](preview.md#扩展与验证)。

```sh
bun run check
bun run test:ci
bun run verify:package
```

测试应经过能暴露问题的最小真实入口，例如构建产物的 `apply`、HTTP 路由或真实 React 挂载。替换外部服务、时钟等不确定输入，不替换核心插件实现后只检查调用次数、内部状态或渲染次数。可复现的行为缺陷应保留修复前失败、修复后通过的回归证据；确实无法稳定自动化时记录可重复步骤与验证缺口。纯格式、文案等低影响改动不机械补测试。测试描述目标行为，需求有意改变时同步更新过时断言并解释原因。

## 验收证据与失败处理

报告准确提交、未提交改动范围、实际运行的命令与结果；涉及宿主时注明版本，涉及安装包时注明产物身份。明确哪些证据本次执行、哪些复用，以及复用成立的依据。模拟宿主回归、安装包、临时宿主 HTTP、真实宿主浏览器和实际用户 profile 验收分别报告；前一层通过不能推导后一层已通过，也不能证明真实模型的判定准确率。

验收脚本失败时先使旧成功记录失效，再尝试诊断截图；截图、关闭或其他清理失败不能覆盖首要错误。正常与失败路径都释放自己拥有的资源；验证或清理失败时以非零状态退出。若失败记录本身无法写入，必须明确报错，旧记录不能作为本次通过依据。新增或修改验收条件时，用至少一个对应反例确认它确实能拒绝错误结果。

异步场景应观察本次操作的状态、请求和响应，而不是只等待固定时长。例如保存中继续编辑，必须证明修改发生在目标保存响应之前，并检查随后草稿保留与实际提交值；延迟到保存完成后编辑的反例不应通过。诊断与提交的证据使用合成内容，不包含真实凭据、用户 profile 内容或模型请求载荷。

## 迁移基线与覆盖映射

迁移基线是 PR #3 合并提交 `4ac7576`，本次先在 Node 24.22.2 复现了 143 项通过、无跳过的测试。原安装包验证会在已安装字节上运行其中 142 项，另 1 项真实 React/jsdom 测试需要开发依赖。迁移不保留第二套 Node 测试运行器；输入表改为 `test.each` 后，每个输入有独立的失败名称，因此数量不再与原测试一一对应。业务回归仍为 228 项：纯逻辑由 37 项展开为 85 项，服务端由 87 项展开为 121 项，客户端由 19 项增至 22 项。除拆开原有多场景断言，还补充了临界值、实际超时、取消和轮询清理检查；没有删除原有业务检查。另有 14 项 preload 防线检查，总计 242 项。

| 测试文件 | 保留的业务边界 | 迁移方式 |
| --- | --- | --- |
| `answers` | 完整答案、缺失/重复/错误类型、拒答、概率与规则编号 | 原生错误匹配与命名输入表 |
| `compose` | 硬拒绝优先级、授权阈值、规则组合、拒答、双语原因、数字字符串兼容行为 | 确定性 `expect` 断言及边界表 |
| `settings` | 超时与概率边界、规则数量/长度、无损多行规则、endpoint/model 校验 | 独立边界用例及 `test.each` |
| `stored-settings` | 无效配置暂停、显式修复、保存原子性、备份、密钥和错误不回显 | 临时 profile、fetch spy、持久化断言 |
| `review-flow` | 完整审查输入、两个拒绝路径、下游限制、硬拒绝、统计和 trail | 原生 mock/断言，假时钟验证超时与取消 |
| `session-engine` | 严格流协议、结束原因、完整上下文、撤销与后续限制、会话路由 | 异步拒绝匹配、协议表、假时钟 |
| `routes` | 受保护路由注册、配置/保存/统计/待审批/白名单/解释/烟测、密钥不回显、烟测冻结配置 | spy、临时文件、请求/响应断言 |
| `effect-runtime` | Effect 4 `ManagedRuntime` / `FiberSet` 生命周期、并发取消与资源清理 | 受控异步效果、取消信号与退出断言 |
| `explain-and-exempt` | 主会话缓存复用解释、客观提示约束、一键白名单限制、PTC 截止时间追踪与自动中止 | 模拟宿主 `llm/stream`、`tools/execute` 与超时/结算边界断言 |
| `host-integration` | profile 选择、恢复与子会话权限、Auto 注册/卸载、取消并排空评审 | 生命周期 hooks、临时目录、异步清理 |
| `client` | 模式切换、保存状态、非法配置修复、多行规则、免审工具、中英文和统计轮询 | 真实 React/jsdom、原生 mock、时间与清理控制 |
| `client-dom` | 构建的 classic ModuleLoader、4 个客户端 slot 挂载、统一审批卡片（解释/白名单/PTC 倒计时）、保存和重新加载 | jsdom + React act，完整卸载与全局恢复 |
| `preload` | 导入、初始化、测试及收尾阶段的意外 fetch 不得漏报；后续用例和文件不受污染 | 真正启动 Bun 子进程，核验退出码、诊断、正常对照及临时 profile 清理 |

所有审查输入、密钥和会话都是合成数据。Connection 的鉴权声明由模拟宿主测试检查；真正 HTTP 401 和认证 cookie 的有效性属于独立 DSH 验收，不能从模拟路由调用推断。

## 运行与复现

```sh
bun run test
bun run test --randomize --seed=12345
bun --no-env-file test --isolate test/session-engine.test.js
bun --no-env-file test --isolate -t 'timeout'
bun run test:ci
bun run verify:package
```

`test` 和 `test:ci` 会先构建；直接调用 `bun test` 前需先构建。`bunfig.toml` 的 `env = false` 禁止外层命令和子进程自动加载本地 `.env`，测试命令还显式使用 `--no-env-file`。`test/preload.js` 在测试导入前设置临时 profile 和临时 home，并默认拒绝所有 fetch；计数只在检查并报告后清零，preload 的 afterEach 和最终 afterAll 覆盖导入、beforeAll、测试正文和收尾阶段；即使业务代码捕获错误，遗漏合成替身的请求也会使进程失败。每个套件负责恢复自己的 spy、模拟时钟、DOM、环境和临时文件。

使用 `--isolate` 为每个文件建立新的全局对象和模块注册表。文件内修改 fetch、console、环境、DOM 或时间的测试保持串行；没有启用全局 `--concurrent`，也不使用 retry 掩盖污染。不要用 `mock.module` 替换真实插件或 React 模块。当前没有需要维护的大型快照，业务结果使用有判别力的字段断言。

`test:ci` 采用两个隔离 worker 并行运行文件；结果与报告经过串行对照验证。日常 `test` 默认串行隔离，便于定位；共享状态用例在文件内串行，客户端用例还显式声明 `test.serial`。该 revision 支持 `--shard` 和耗时分配，但当前套件规模较小，未增加分片作业和耗时缓存。

`test:ci` 使用随机顺序和固定 seed `963452075`。复现时保留日志里的 seed 和同一 Bun revision。时间测试用 `jest.useFakeTimers` 启用假时钟，最后用 `jest.useRealTimers` 恢复。`jest.setSystemTime` 调整系统时间，`jest.advanceTimersByTime` 同步推进假时钟并触发到期的定时回调和 `AbortSignal.timeout`。评审测试在推进后显式等待结果，客户端统计测试在 React 的 `act` 中推进时间并等待界面更新。

JUnit 位于 `artifacts/test/junit.xml`，文本覆盖率输出到日志，LCOV 位于 `coverage/lcov.info`。当前 LCOV 包含服务端 bundle、预览服务及其导入的服务端源码；classic 客户端通过 VM/jsdom 执行，不能把这份统计当作完整客户端源码覆盖率。因此暂不设置会造成错误信心的全局覆盖率门槛；客户端行为由真实挂载及交互断言保护。

## 安装产物和生产 Node

`verify:package` 冻结安装两个独立源码副本，检查类型并构建，比较 tarball SHA-256。它将 `dist/` 复制到源码树之外，在各自的空缓存中离线安装目录和 tarball，并逐字节比较安装后的文件。两种形式分别由独立 Node 子进程从包名加载，验证导出、资源及关键行为。生产消费目录没有源码和开发依赖，Node 进程使用隔离环境和无 Bun 的 PATH。Bun 通过独立测试目录在相同的安装字节上重跑完整回归，包括真实 React/jsdom。客户端探针也检查共享 React DOM 的允许清单和无全局主题或 reset 的生成 CSS；涉及弹层的变化要在缩放后的共享预览和实际宿主中验证键盘、点击位置及裁切。Node 验证入口只使用 Node 内置 API 和共用合成 fixtures，不另建长期分叉的业务套件。

构建、安装和 Node 验证证据保存在 `artifacts/verification/`。目录受 Git 忽略，CI 会上传作为限时保留的构建附件；失败日志用于定位具体阶段。真实 DSH 的加载、认证 HTTP 和资源交付仍使用现有独立入口：

```sh
bun run verify:host --dsh /usr/local/bin/dsh dist
bun run verify:host --dsh /usr/local/bin/dsh artifacts/local-decision-review-0.7.0.tgz
```

CI 不安装或启动真实 DSH，也不声称完成宿主验收。该入口的隔离及范围见[宿主验收说明](host-verification.md)。禁止用真实模型、真实用户 profile 或运行中宿主代替测试 fixtures。

## GitHub Actions

工作流响应 pull request、main push 和手动触发，权限只有 `contents: read`，不发布或部署。Ubuntu 24.04 x64 上使用固定 npm 分发 `bun@1.4.3-canary.20261021.1`，每次核对完整 revision，不使用 `latest` 或 `canary` 浮动标签。官方 npm 元数据已确认对应 Linux x64 平台包存在，远端 CI 执行负责验证其实际功能。

工程检查作业在 Node 24.22.3 上执行格式、类型、lint、构建和原生测试。安装包作业覆盖 Node 最低支持版本 24.22.3 和 26.13.1。两个版本用于检出生产运行时差异；没有扩张为多操作系统与多 Node 大矩阵。本机 macOS arm64 验证提供另一平台的开发工具证据，不等同于所有平台支持。

仅缓存 Bun 下载依赖，键包含系统、架构、revision 和锁文件 hash；缓存命中后仍执行 frozen install 与工具链检查。工具链和 `node_modules` 不从缓存恢复。Actions 固定提交 SHA，checkout 不保存推送凭据。JUnit、覆盖率和安装包证据通过 `always()` 上传，保留 14 天；失败不自动重试。

参考：[Bun 时间控制](https://bun.com/docs/test/dates-times)、[隔离和并行](https://bun.com/docs/test/parallel)、[配置与报告](https://bun.com/docs/test/configuration)。文档描述不替代锁定 revision 的实测；新增 API 时同时检查该二进制和真实 CI。

## Preview boundaries

`bun run test` and `bun run test:ci` also include `preview/service.test.ts`, `preview/verifier.test.js` and `preview/scoped-css.test.js` in the same isolated Bun invocation. The service checks exercise the real settings normalizer through synthetic HTTP requests: write-only keys, strict validation, per-session isolation, invalid-config repair, multiline round trips, fault recovery, test-list validation, cancellation and the deterministic composer. The CSS checks accept scoped selector lists and nested modifiers while rejecting rules that escape the plugin scope. The existing preload still rejects unexpected provider fetches. `bun run test:preview` runs just these source-only checks.

The installed-byte suite remains `test/` only: its production tests load the packed `dist/`, including the new shared-client lifecycle checks. Preview sources are deliberately absent from that harness and the consumer. The Node probe now also checks the injected stylesheet's registration and disposal. Build metadata rejects preview sources, bundled React/React DOM, and bundled `@deepseek-ai/dsh-client-ui-primitives` / Shiki in production client output.

Real browser checks are separate from unit tests: see [preview acceptance](preview-acceptance.md). Run `bun run verify:preview -- http://127.0.0.1:PORT --hmr` against a running preview to exercise the interface and temporarily edit/restore the shared TSX, CSS, Tailwind input, and HTML entry. It uses a fresh Bun.WebView Chrome process and writes local evidence under `artifacts/browser/`; it is optional and is not part of headless CI.

`preview/verifier.test.js` executes the HMR source-edit helper used by the real browser verifier in isolated Bun subprocesses. It checks final file bytes and nonzero exits for normal-path editor saves, validation failure with an editor save, HTML conflicts, changes before probe application and unreadable restore targets. A conflict in one file must leave its contents intact while other owned edits are restored, and diagnostics must retain both validation and restore failures. These source-only checks do not need Chrome and are excluded from the installed-byte regression harness. Real-browser conflict probes and cleanup evidence are recorded in [preview acceptance](preview-acceptance.md).
