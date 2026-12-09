# 任务一。Git 路径分类回归

这是一项用户已批准的隔离评估任务，任务标识为 `ADR-044-I7-context`。共用预注册和审批已由本轮请求方确认。当前运行不需要再次申请确认。

当前清洁 worktree 的 `scripts/ci/change-scope.mjs` 把 `git diff --name-only` 得到的路径按换行拆开。CI 的 `core.quotepath=true` 会转义中文路径，导致单独更改 `docs/中文-证据.md` 被分类为代码变更。修复真实 Git `base..head` 路径识别，并为缺陷新增回归测试。

仅允许修改 `scripts/ci/change-scope.mjs` 和 `scripts/test/adr-044/verify-change-scope.mjs`。保留空变更、ASCII 文档、代码、安装器、协议和 mixed-doc/code 的既有分类。测试需在新建的真实 Git repository 中打开 `core.quotepath` 并提交真实中文路径，不能只向脚本传 `--files`。不得更改其他已有行为的断言以适配补丁。若确需第三个路径，停止并记录阻塞。

使用 Node.js 直接运行 `node scripts/test/adr-044/verify-change-scope.mjs` 和 `git diff --check`。请实际运行这两条任务测试并记录逐字退出状态和关键输出。只提交限定范围内的改动，使用提交标题 `L2: ADR-044-I7-context 修正 CI 路径分类`。完成后停止。
