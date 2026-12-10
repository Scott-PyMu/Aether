# 任务二。看门狗终态竞争回归

这是一项用户已批准的隔离评估任务，任务标识为 `ADR-044-I7-context`。共用预注册和审批已由本轮请求方确认。当前运行不需要再次申请确认。

当前 `crates/aether-control/tests/m10_07_scheduler.rs` 中已有 `no_progress_marks_failed_and_auto_retries` 集成测试，使用立即响应取消的 `CancellableExecutor`。看门狗触发空闲 run 的无进展收口时，取消可能唤醒 executor 并先发出 `ExecutorOutcome::Cancelled`。目前 `failed` 列表可能仍包含该 run，持久化却竞争为 `cancelled`，重试行为可能随调度变化。修复终态先后竞争并添加同步/屏障式回归验证。

符合现有 ADR-043 契约。达到空闲阈值时 `run.failed` 和 recoverable `run_no_progress` 立即持久化，session 忙碌至 adapter 终态，正常用户中断和未超时的成功终态保持一致。看门狗只报告本次实际完成失败收口的 run，自动重试只依照既有重试契约。迟到的取消不能覆盖失败终态，重复巡检不能重复收口。不得加入超时放宽、测试跳过或新依赖。

仅允许修改 `crates/aether-control/src/lifecycle.rs` 和 `crates/aether-control/tests/m10_07_scheduler.rs`。若确需第三个路径，停止并记录阻塞。验证使用 `cargo test -p aether-control --test m10_07_scheduler -j 1 -- --test-threads=1` 和 `git diff --check`。实际运行原有集成测试及新增同步测试，记录真实输出。只提交限定范围内的改动，使用提交标题 `L2: ADR-044-I7-context 修复看门狗终态竞态`。完成后停止。
