//! 工作流全局审批中心（ADR-047 D-047-10 / §4.4 C；WBS T3-4/T4-4）。
//!
//! 职责：
//! - 维护「工作流运行 → 节点 → 子会话」审批上下文（由 `SessionAgentExecutor`
//!   在 Bot/Agent 节点执行期间登记）；
//! - 节点因 `permission.request` 进入等待时，把 `node_runs/workflow_runs` 状态切换为
//!   `paused_for_approval`（只暂停当前分支，不阻塞其它并行分支）；
//! - 3 秒窗口内的同一运行多次审批合并为一条聚合通知，避免通知风暴；
//! - 审批票据本体仍由 `PermissionService` 持有（真相源），本中心只补充工作流上下文。
//!
//! 本模块不直接执行审批；`SessionBackend` 的命令层把 `permissions_pending` 与本中心
//! 的上下文合并后返回给 UI，决议仍走既有 `permission_resolve` 语义。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use aether_control::Clock;
use aether_store::{StoreCommand, StoreError, WorkflowCommand, WriteQueue};

/// 审批通知聚合窗口（ADR-047 §4.4 C-2：3 秒）。
pub const APPROVAL_NOTIFY_WINDOW_MS: i64 = 3_000;

/// 工作流节点审批上下文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalContext {
    pub session_id: String,
    pub workflow_run_id: String,
    pub workflow_name: Option<String>,
    pub node_id: String,
    pub bot_id: Option<String>,
    pub node_run_id: Option<String>,
}

#[derive(Debug, Default, Clone)]
struct NoticeBucket {
    first_at: i64,
    count: u32,
}

/// 聚合后的通知（供系统级通知/角标消费）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalNotice {
    pub workflow_run_id: String,
    pub workflow_name: Option<String>,
    /// 当前窗口内该运行的待审批项数量。
    pub count: u32,
}

/// 全局审批中心（进程内上下文 + 3s 通知聚合）。
#[derive(Clone)]
pub struct ApprovalCenter {
    write: WriteQueue,
    clock: Arc<dyn Clock>,
    contexts: Arc<Mutex<BTreeMap<String, ApprovalContext>>>,
    paused: Arc<Mutex<BTreeSet<String>>>,
    notices: Arc<Mutex<BTreeMap<String, NoticeBucket>>>,
}

impl ApprovalCenter {
    pub fn new(write: WriteQueue, clock: Arc<dyn Clock>) -> Self {
        Self {
            write,
            clock,
            contexts: Arc::new(Mutex::new(BTreeMap::new())),
            paused: Arc::new(Mutex::new(BTreeSet::new())),
            notices: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    /// 登记节点执行上下文（子会话创建后、发送 prompt 前）。
    pub fn register(&self, context: ApprovalContext) {
        let mut contexts = lock(&self.contexts);
        contexts.insert(context.session_id.clone(), context);
    }

    /// 注销上下文（节点结束/会话结束）。
    pub fn unregister(&self, session_id: &str) {
        let mut contexts = lock(&self.contexts);
        contexts.remove(session_id);
        let mut paused = lock(&self.paused);
        paused.remove(session_id);
    }

    /// 当前全部上下文快照（session_id → context）。
    pub fn contexts(&self) -> BTreeMap<String, ApprovalContext> {
        lock(&self.contexts).clone()
    }

    /// 指定运行的暂停分支（节点 id 列表）。
    pub fn paused_nodes(&self, workflow_run_id: &str) -> Vec<String> {
        let contexts = lock(&self.contexts);
        let paused = lock(&self.paused);
        let mut nodes: Vec<String> = paused
            .iter()
            .filter_map(|session_id| contexts.get(session_id))
            .filter(|context| context.workflow_run_id == workflow_run_id)
            .map(|context| context.node_id.clone())
            .collect();
        nodes.sort();
        nodes.dedup();
        nodes
    }

    /// 当前暂停中的运行汇总（UI 角标/分组）。
    pub fn paused_runs(&self) -> Vec<(String, Option<String>, usize)> {
        let contexts = lock(&self.contexts);
        let paused = lock(&self.paused);
        let mut runs: BTreeMap<String, (Option<String>, usize)> = BTreeMap::new();
        for session_id in paused.iter() {
            let Some(context) = contexts.get(session_id) else {
                continue;
            };
            let entry = runs
                .entry(context.workflow_run_id.clone())
                .or_insert((context.workflow_name.clone(), 0));
            entry.1 += 1;
        }
        runs.into_iter()
            .map(|(run_id, (name, count))| (run_id, name, count))
            .collect()
    }

    /// 节点进入等待审批：写 `paused_for_approval` 并返回（可能的）聚合通知。
    pub async fn pause(
        &self,
        context: &ApprovalContext,
    ) -> Result<Option<ApprovalNotice>, StoreError> {
        self.register(context.clone());
        if lock(&self.paused).contains(&context.session_id) {
            return Ok(None);
        }
        let now = self.clock.now_ms();
        if let Some(node_run_id) = &context.node_run_id {
            self.write
                .execute(StoreCommand::Workflow {
                    command: WorkflowCommand::PauseNodeForApproval {
                        node_run_id: node_run_id.clone(),
                        paused_at: now,
                    },
                })
                .await?;
        }
        self.write
            .execute(StoreCommand::Workflow {
                command: WorkflowCommand::PauseRunForApproval {
                    run_id: context.workflow_run_id.clone(),
                    paused_at: now,
                },
            })
            .await?;
        // 落库成功后再登记暂停分支：写失败时不留下无法 resume 的内存标记。
        if !lock(&self.paused).insert(context.session_id.clone()) {
            return Ok(None);
        }

        // 3 秒窗口合并：同运行首批立即通知，窗口内后续请求静默合并；窗口过期后
        // 的下一条通知携带「当前仍暂停的分支数」（不是历史累计，避免旧票据已决议
        // 后仍把过期数量带给用户）。
        let should_notify = {
            let mut notices = lock(&self.notices);
            let bucket = notices
                .entry(context.workflow_run_id.clone())
                .or_insert_with(|| NoticeBucket {
                    first_at: now,
                    count: 0,
                });
            if bucket.count == 0 || now.saturating_sub(bucket.first_at) >= APPROVAL_NOTIFY_WINDOW_MS
            {
                bucket.first_at = now;
                bucket.count = 1;
                true
            } else {
                bucket.count = bucket.count.saturating_add(1);
                false
            }
        };
        let notice = if should_notify {
            let paused_count = {
                let contexts = lock(&self.contexts);
                let paused = lock(&self.paused);
                paused
                    .iter()
                    .filter(|session_id| {
                        contexts
                            .get(*session_id)
                            .is_some_and(|other| other.workflow_run_id == context.workflow_run_id)
                    })
                    .count()
            };
            Some(ApprovalNotice {
                workflow_run_id: context.workflow_run_id.clone(),
                workflow_name: context.workflow_name.clone(),
                count: u32::try_from(paused_count).unwrap_or(u32::MAX),
            })
        } else {
            None
        };
        if let Some(notice) = &notice {
            tracing::info!(
                workflow_run_id = %notice.workflow_run_id,
                workflow_name = ?notice.workflow_name,
                count = notice.count,
                "工作流审批聚合通知"
            );
        }
        Ok(notice)
    }

    /// 节点不再等待审批（恢复/失败/取消）：状态回 running（同运行仍有其它暂停
    /// 分支时运行保持 `paused_for_approval`）。
    pub async fn resume(&self, session_id: &str) -> Result<(), StoreError> {
        let context = {
            let contexts = lock(&self.contexts);
            contexts.get(session_id).cloned()
        };
        let Some(context) = context else {
            return Ok(());
        };
        if !lock(&self.paused).contains(session_id) {
            return Ok(());
        }
        let now = self.clock.now_ms();
        if let Some(node_run_id) = &context.node_run_id {
            self.write
                .execute(StoreCommand::Workflow {
                    command: WorkflowCommand::ResumeNodeFromApproval {
                        node_run_id: node_run_id.clone(),
                        resumed_at: now,
                    },
                })
                .await?;
        }
        let others_paused = {
            let contexts = lock(&self.contexts);
            let paused = lock(&self.paused);
            paused.iter().any(|candidate| {
                candidate != session_id
                    && contexts
                        .get(candidate)
                        .is_some_and(|other| other.workflow_run_id == context.workflow_run_id)
            })
        };
        if !others_paused {
            self.write
                .execute(StoreCommand::Workflow {
                    command: WorkflowCommand::ResumeRunFromApproval {
                        run_id: context.workflow_run_id.clone(),
                        resumed_at: now,
                    },
                })
                .await?;
        }
        // 落库成功后再摘除暂停标记：写失败时保留标记，后续 resume 可重试。
        lock(&self.paused).remove(session_id);
        Ok(())
    }

    /// 运行取消/终止：清除该运行全部上下文与暂停标记（审批票据由上层权限服务处置）。
    pub fn clear_run(&self, workflow_run_id: &str) {
        let mut contexts = lock(&self.contexts);
        let sessions: Vec<String> = contexts
            .values()
            .filter(|context| context.workflow_run_id == workflow_run_id)
            .map(|context| context.session_id.clone())
            .collect();
        for session_id in sessions {
            contexts.remove(&session_id);
        }
        let mut paused = lock(&self.paused);
        for session_id in paused.iter().cloned().collect::<Vec<_>>() {
            if !contexts.contains_key(&session_id) {
                paused.remove(&session_id);
            }
        }
        let mut notices = lock(&self.notices);
        notices.remove(workflow_run_id);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aether_store::WriteQueueConfig;

    async fn center() -> (
        ApprovalCenter,
        WriteQueue,
        tempfile::TempDir,
        aether_store::StoreRuntime,
    ) {
        center_with_clock(Arc::new(aether_control::SystemClock)).await
    }

    async fn center_with_clock(
        clock: Arc<dyn Clock>,
    ) -> (
        ApprovalCenter,
        WriteQueue,
        tempfile::TempDir,
        aether_store::StoreRuntime,
    ) {
        let dir = tempfile::tempdir().expect("tempdir");
        let runtime = aether_store::StoreRuntime::open(
            dir.path().join("aether.db"),
            WriteQueueConfig::default(),
            &tokio::runtime::Handle::current(),
        )
        .expect("runtime");
        let write = runtime.queue().clone();
        let center = ApprovalCenter::new(write.clone(), clock);
        (center, write, dir, runtime)
    }

    fn context(session: &str, run: &str, node: &str) -> ApprovalContext {
        ApprovalContext {
            session_id: session.to_owned(),
            workflow_run_id: run.to_owned(),
            workflow_name: Some("发布检查".to_owned()),
            node_id: node.to_owned(),
            bot_id: Some("bot-1".to_owned()),
            node_run_id: None,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pause_resume_updates_contexts_and_aggregates_notices() {
        let (center, _write, _dir, runtime) = center().await;
        center.register(context("s1", "run-1", "node-a"));
        center.register(context("s2", "run-1", "node-b"));

        let first = center
            .pause(&context("s1", "run-1", "node-a"))
            .await
            .expect("pause s1");
        assert_eq!(first.map(|notice| notice.count), Some(1));
        let second = center
            .pause(&context("s2", "run-1", "node-b"))
            .await
            .expect("pause s2");
        assert!(second.is_none(), "3s 窗口内同运行审批合并");
        assert_eq!(center.paused_nodes("run-1"), vec!["node-a", "node-b"]);
        assert_eq!(center.paused_runs()[0].2, 2);

        center.resume("s1").await.expect("resume s1");
        assert_eq!(center.paused_nodes("run-1"), vec!["node-b"]);
        center.resume("s2").await.expect("resume s2");
        assert!(center.paused_runs().is_empty());

        center.clear_run("run-1");
        assert!(center.contexts().is_empty());
        runtime.shutdown().await.expect("shutdown");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn notice_window_merges_within_three_seconds_then_aggregates() {
        let clock = Arc::new(aether_control::ManualClock::new(1_000));
        let (center, _write, _dir, runtime) = center_with_clock(clock.clone()).await;

        let first = center
            .pause(&context("s1", "run-1", "node-a"))
            .await
            .expect("pause s1");
        assert_eq!(first.map(|notice| notice.count), Some(1));

        clock.advance(1_000);
        let within = center
            .pause(&context("s2", "run-1", "node-b"))
            .await
            .expect("pause s2");
        assert!(within.is_none(), "3s 窗口内不重复通知");

        clock.advance(2_500);
        let aggregated = center
            .pause(&context("s3", "run-1", "node-c"))
            .await
            .expect("pause s3");
        assert_eq!(
            aggregated.map(|notice| notice.count),
            Some(3),
            "窗口结束后的通知携带当前仍暂停的分支数"
        );

        clock.advance(500);
        let next_window = center
            .pause(&context("s4", "run-1", "node-d"))
            .await
            .expect("pause s4");
        assert!(next_window.is_none(), "新窗口内重新合并");
        assert_eq!(center.paused_runs()[0].2, 4);
        runtime.shutdown().await.expect("shutdown");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn notice_count_reflects_current_paused_branches_after_gap() {
        let clock = Arc::new(aether_control::ManualClock::new(1_000));
        let (center, _write, _dir, runtime) = center_with_clock(clock.clone()).await;

        let first = center
            .pause(&context("s1", "run-1", "node-a"))
            .await
            .expect("pause s1");
        assert_eq!(first.map(|notice| notice.count), Some(1));
        center.resume("s1").await.expect("resume s1");

        // 旧票据已决议 + 超过通知窗口：新通知不得携带历史累计数量。
        clock.advance(10_000);
        let next = center
            .pause(&context("s2", "run-1", "node-b"))
            .await
            .expect("pause s2");
        assert_eq!(next.map(|notice| notice.count), Some(1));
        runtime.shutdown().await.expect("shutdown");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn clear_run_only_removes_target_run_contexts() {
        let (center, _write, _dir, runtime) = center().await;
        center
            .pause(&context("s1", "run-1", "node-a"))
            .await
            .expect("pause s1");
        center
            .pause(&context("s2", "run-2", "node-b"))
            .await
            .expect("pause s2");

        center.clear_run("run-1");
        assert!(!center.contexts().contains_key("s1"));
        assert!(center.contexts().contains_key("s2"));
        assert!(center.paused_nodes("run-1").is_empty());
        assert_eq!(center.paused_nodes("run-2"), vec!["node-b"]);

        runtime.shutdown().await.expect("shutdown");
    }

    #[test]
    fn notice_window_is_three_seconds() {
        assert_eq!(APPROVAL_NOTIFY_WINDOW_MS, 3_000);
    }
}
