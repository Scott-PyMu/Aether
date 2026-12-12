//! 权限服务（M2-03；设计 D9）：策略评估 → 审批（pending 持久化 / 300s 超时 deny）
//! → 审计最小写入 → `permission.requested/resolved` 事件。
//!
//! M2-05：审批等待可经取消树级联取消（[`PermissionService::request_cancellable`]）——
//! `interrupt`/`dispose`/父会话取消命中时，待审批票据按 deny 收口（审计
//! `permission.cancelled`）；D9 边界口径不变（仅约束经线协议上报的工具调用）。
//!
//! 分层：
//! - 决策（矩阵/路径/审批票据）在 `aether-security::permission`（纯模型，无 I/O）；
//! - 本模块承接持久化（`permissions` / `audit_log` 经单写队列）、超时巡检（注入时钟）、
//!   事件广播（先日志后广播）与等待者唤醒。
//!
//! 边界（D9 评审修订 #1 / AGENTS §2.7）：仅约束适配器经线协议上报的工具调用；
//! 适配器进程内行为不经此门。
//!
//! T6（100 次并发 ask）语义：服务层不限制同会话并发 pending（每请求独立等待者与行），
//! 无丢失/重复/死锁；「同一会话最多 1 个待审批」是 UI 排队展示口径（M3 工作台）。
//!
//! M3-12（ADR-011）：同会话 pending 票据计数 `0→1` / `1→0` 时经
//! [`PendingTicketObserver`] **只上报**等待态变化（组合根注入 `SessionManager`）；
//! 本模块不写会话状态、不落 `session.status_changed`（状态写入唯一入口 =
//! `SessionManager`；DoD1 静态检查口径）。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aether_core::{
    BotPermission, PermissionDecision, PermissionMode, PermissionScope, PermissionStatus,
    RuntimeId, SessionId, ENVELOPE_FIELDS, EVENT_ENVELOPE_VERSION,
};
use aether_security::{
    bot_gate, canonicalize_free_path, evaluate_rules, ApprovalQueue, ApprovalTicket, PathViolation,
    PermissionResource, PermissionRule, PolicyDecision, PolicyEngine, PolicyRequest, PolicyVerdict,
    RuleDecision, RuleOutcome, RuleTargetKind, APPROVAL_TIMEOUT_MS,
};
use aether_store::{
    AuditLogRecord, PermissionRecord, PermissionRuleRecord, ReadPool, StoreCommand, StoreError,
    StoreOutcome, WriteQueue,
};
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::cancel::RunCancelToken;
use crate::clock::SharedClock;
use crate::error::PipelineError;
use crate::pipeline::{EventPipeline, SubmitOutcome};
use crate::ulid;

/// 服务配置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionConfig {
    /// 审批超时（D9：300s；测试经时钟注入而非改此常量）。
    pub ask_timeout_ms: i64,
    /// 超时巡检周期（默认 1s）。
    pub sweep_tick: Duration,
    /// 等待者兜底超时（真实时间；`None` = 仅靠巡检/显式决议，测试用）。
    /// 默认 330s（>300s，给巡检留余量）。
    pub wait_timeout: Option<Duration>,
}

impl Default for PermissionConfig {
    fn default() -> Self {
        Self {
            ask_timeout_ms: APPROVAL_TIMEOUT_MS,
            sweep_tick: Duration::from_secs(1),
            wait_timeout: Some(Duration::from_secs(330)),
        }
    }
}

/// 权限请求（M2-10 从 `permission.request` 通知映射）。
#[derive(Debug, Clone)]
pub struct PermissionRequest {
    /// 适配器回环键（`permission.request.requestId`）。
    pub request_id: String,
    pub session_id: Option<SessionId>,
    pub runtime_id: Option<RuntimeId>,
    /// 线协议 `resource`（`fs.read` / `fs.write` / `exec` / `net`）。
    pub resource: String,
    pub action: String,
    /// 原始 target（未规范化）。
    pub target: Option<String>,
    /// 写入内容大小（记忆白名单 1MB 上限）。
    pub content_bytes: Option<u64>,
}

/// 决议结果（回传适配器；`decision` 仅 allow/deny）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionResolution {
    pub request_id: String,
    pub decision: PermissionDecision,
    pub scope: Option<PermissionScope>,
    pub reason: String,
    /// 是否由 300s 超时路径判 deny。
    pub timed_out: bool,
}

impl PermissionResolution {
    pub fn is_allowed(&self) -> bool {
        self.decision == PermissionDecision::Allow
    }
}

/// ADR-047 T2-3：Bot 会话的记忆目标边界判定。
///
/// - 工作区 `AGENTS.md` / `AETHER.md` / `CLAUDE.md`：Bot 永远禁止；
/// - `data_dir/bots/<other>/...`：跨 Bot 目录禁止；
/// - `memory_enabled=false`：任何记忆目标禁止（结构性 `MEMORY_DISABLED`）。
fn bot_memory_denial(
    request: &PermissionRequest,
    bot_id: &str,
    memory_enabled: bool,
    data_dir: &Path,
) -> Option<&'static str> {
    let target = request.target.as_deref()?;
    let path = Path::new(target);
    let normalized = target.replace('\\', "/");
    let workspace_memory = bot_gate::is_workspace_memory_path(path);
    let bots_root = data_dir.join("bots");
    let under_bots =
        path.starts_with(&bots_root) || normalized.split('/').any(|segment| segment == "bots");
    let memory_like = workspace_memory
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name == "memory.md" || name == "archive.md")
        || under_bots;
    if !memory_like {
        return None;
    }
    if workspace_memory {
        return Some("WORKSPACE_MEMORY_PROTECTED");
    }
    if let Some(rest) = path.strip_prefix(&bots_root).ok() {
        let owner = rest
            .components()
            .next()
            .and_then(|part| part.as_os_str().to_str());
        if owner.is_some_and(|owner| owner != bot_id) {
            return Some("CROSS_BOT_MEMORY_FORBIDDEN");
        }
    } else if path.starts_with("bots/") || path.starts_with("bots\\") {
        let owner = path
            .components()
            .nth(1)
            .and_then(|part| part.as_os_str().to_str());
        if owner.is_some_and(|owner| owner != bot_id) {
            return Some("CROSS_BOT_MEMORY_FORBIDDEN");
        }
    }
    if !memory_enabled {
        return Some("MEMORY_DISABLED");
    }
    None
}

/// 待审批票据的会话归属观察者（M3-12/ADR-011）。
///
/// 权限服务在**同一会话的待审批票据计数**发生 `0→1`（首张票据入队）与 `1→0`
/// （最后一张票据摘除）时通知观察者；观察者**只上报**等待态变化，会话状态的落行与
/// `session.status_changed` 广播仍只由 `SessionManager` 执行（DoD1 静态检查口径：
/// 本模块不得出现会话状态写入调用）。
///
/// 组合根两阶段装配：`PermissionService` 构造后、`SessionManager` 就绪时经
/// [`PermissionService::set_pending_observer`] 注入；未注入时语义与 M2-03 一致
/// （不产生等待态写入）。
pub trait PendingTicketObserver: Send + Sync + 'static {
    /// 同会话 pending 计数 `0→1`（进入等待审批）。
    fn on_pending(&self, session_id: SessionId) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;

    /// 同会话 pending 计数 `1→0`（退出等待审批）。
    fn on_pending_cleared(
        &self,
        session_id: SessionId,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

/// 权限服务错误（稳定错误码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionError {
    /// `resource` 不在 D9 资源清单内。
    InvalidResource {
        resource: String,
    },
    /// 决议目标不在待审批队列（已决议/已超时/不存在）。
    NotPending {
        request_id: String,
    },
    /// 会话不存在（`permissions.session_id` FK）。
    SessionNotFound {
        session_id: SessionId,
    },
    Storage {
        code: String,
        message: String,
    },
    Pipeline {
        code: String,
        message: String,
    },
    Internal {
        reason: String,
    },
}

impl PermissionError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidResource { .. } => "invalid_permission_resource",
            Self::NotPending { .. } => "permission_not_pending",
            Self::SessionNotFound { .. } => "session_not_found",
            Self::Storage { .. } => "storage_error",
            Self::Pipeline { .. } => "pipeline_error",
            Self::Internal { .. } => "internal",
        }
    }
}

impl std::fmt::Display for PermissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidResource { resource } => {
                write!(f, "权限资源不在 D9 清单内：{resource}")
            }
            Self::NotPending { request_id } => {
                write!(
                    f,
                    "审批请求不在待决议队列（已决议/已超时/不存在）：{request_id}"
                )
            }
            Self::SessionNotFound { session_id } => write!(f, "会话不存在：{session_id}"),
            Self::Storage { code, message } => write!(f, "存储错误（{code}）：{message}"),
            Self::Pipeline { code, message } => write!(f, "事件管线错误（{code}）：{message}"),
            Self::Internal { reason } => write!(f, "权限服务内部错误：{reason}"),
        }
    }
}

impl std::error::Error for PermissionError {}

impl From<StoreError> for PermissionError {
    fn from(error: StoreError) -> Self {
        Self::Storage {
            code: error.code().to_owned(),
            message: error.to_string(),
        }
    }
}

impl From<PipelineError> for PermissionError {
    fn from(error: PipelineError) -> Self {
        Self::Pipeline {
            code: error.code().to_owned(),
            message: error.to_string(),
        }
    }
}

/// 会话授权键（D9：`session` 作用域仅限具体 target）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GrantKey {
    session_id: String,
    resource: String,
    action: String,
    canonical_target: String,
}

/// 会话权限基准绑定（M7-08 / ADR-014 附录 B 不变量 11 / R15）。
///
/// 基准在**会话创建时固定**：`Root` = 创建时 `sessions.workspace_id` 对应工作区根；
/// `DataDir` = `workspace_id IS NULL` 的数据目录基准。`workspace_set` 换根与
/// `session_workspace_assign` 改派**均不重算**既有会话的绑定（防改派放大权限）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BaselineBinding {
    /// 数据目录基准（不可变的初始策略引擎）。
    DataDir,
    /// 创建时工作区根（canonical 路径）。
    Root(std::path::PathBuf),
}

/// 会话配置（`sessions.config`）中的权限基准快照段与键名（M7-08 实现级登记）。
///
/// 存储落点：`sessions.config.aether.workspace_baseline_root`（JSON；`null` = 数据目录，
/// 字符串 = 创建时工作区根，**键缺失** = 未登记（升级前/非命令路径创建的会话，
/// 沿用 P0 缺省基准以保持兼容）。核心自有键空间以 `aether` 段与适配器私有键隔离
/// （键空间登记见 `docs/M7-08-证据.md` §实现级记录；不新增迁移/列，ADR-026 A-1
/// 未为 M7-08 预分配迁移位）。
pub const SESSION_CONFIG_BASELINE_SECTION: &str = "aether";
/// 基准键（见 [`SESSION_CONFIG_BASELINE_SECTION`]）。
pub const SESSION_CONFIG_BASELINE_KEY: &str = "workspace_baseline_root";

/// 读取 `sessions.config` 中的权限基准快照。
///
/// 返回 `None` = 未登记（无键，调用方按 P0 缺省基准兼容）；`Some(None)` = 数据目录；
/// `Some(Some(path))` = 创建时工作区根。形态非法（非字符串/空串）按未登记处理并告警
/// （fail-safe：不把未知内容当作基准）。
pub fn session_baseline_from_config(
    config: &serde_json::Value,
) -> Option<Option<std::path::PathBuf>> {
    let section = config
        .get(SESSION_CONFIG_BASELINE_SECTION)
        .and_then(serde_json::Value::as_object)?;
    let value = section.get(SESSION_CONFIG_BASELINE_KEY)?;
    match value {
        serde_json::Value::Null => Some(None),
        serde_json::Value::String(root) if !root.is_empty() => {
            Some(Some(std::path::PathBuf::from(root)))
        }
        other => {
            tracing::warn!(
                value = %other,
                "sessions.config 的权限基准快照形态非法，按未登记处理（fail-safe）"
            );
            None
        }
    }
}

/// 把权限基准快照写入会话配置副本（保持既有适配器键不变）。
///
/// `root = None` → 写入 JSON `null`（数据目录基准；与「键缺失 = 未登记」区分）。
pub fn config_with_session_baseline(
    config: &serde_json::Value,
    root: Option<&std::path::Path>,
) -> serde_json::Value {
    let mut updated = match config {
        serde_json::Value::Object(object) => serde_json::Value::Object(object.clone()),
        _ => serde_json::json!({}),
    };
    let Some(object) = updated.as_object_mut() else {
        return updated;
    };
    let section = object
        .entry(SESSION_CONFIG_BASELINE_SECTION.to_owned())
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    if !section.is_object() {
        *section = serde_json::Value::Object(serde_json::Map::new());
    }
    if let Some(section) = section.as_object_mut() {
        section.insert(
            SESSION_CONFIG_BASELINE_KEY.to_owned(),
            match root {
                Some(root) => serde_json::Value::String(root.to_string_lossy().to_string()),
                None => serde_json::Value::Null,
            },
        );
    }
    updated
}

/// 一次权限评估的会话上下文（M7-08：档位 + 固定基准）。
#[derive(Debug, Clone)]
struct SessionPolicyContext {
    permission_mode: PermissionMode,
    /// `None` = 未登记基准（P0 兼容：使用缺省引擎）。
    baseline: Option<BaselineBinding>,
    /// ADR-047：单 Bot 会话的 Bot 权限交集（普通助手会话为 `None`）。
    bot_permission: Option<BotPermission>,
    /// ADR-047：Bot 记忆开关（关闭时拒绝 `memory.*` 目标）。
    bot_memory_enabled: bool,
    /// ADR-047：Bot id（记忆跨目录拦截）。
    bot_id: Option<String>,
}

impl SessionPolicyContext {
    fn default_context() -> Self {
        Self {
            permission_mode: PermissionMode::default(),
            baseline: None,
            bot_permission: None,
            bot_memory_enabled: false,
            bot_id: None,
        }
    }
}

#[derive(Default)]
struct PermissionInner {
    /// 待审批台账（启动时从 `permissions` 表恢复）。
    queue: ApprovalQueue,
    /// 等待者（每请求独立 oneshot；核心内等待）。
    waiters: HashMap<String, oneshot::Sender<PermissionResolution>>,
    /// 会话/持久授权（`session` + `always` 决议；启动时从 `permissions` 表重建）。
    grants: HashSet<GrantKey>,
    /// 用户自定义权限规则快照（M6-01/ADR-019：启动加载 + 规则 CRUD 后刷新）。
    rules: Vec<PermissionRule>,
}

struct ServiceInner {
    config: PermissionConfig,
    clock: SharedClock,
    /// 缺省策略引擎（M7-08/R15：当前工作区绑定或数据目录；供**未登记基准**的会话
    /// 与无会话请求使用。`workspace_set` 换根仅更新本引擎——既有会话的基准由
    /// [`ServiceInner::session_baselines`] 固定，不随换根漂移）。
    default_policy: Mutex<Arc<PolicyEngine>>,
    /// 数据目录基准引擎（不可变；`workspace_id IS NULL` 会话的基准）。
    base_policy: Arc<PolicyEngine>,
    /// 会话 → 创建时基准（进程内缓存；启动后按 `sessions.config` 快照懒加载）。
    session_baselines: Mutex<HashMap<String, BaselineBinding>>,
    /// 基准根 → 策略引擎缓存（同一根共享；canonicalize 失败 → fail-closed deny）。
    baseline_engines: Mutex<HashMap<std::path::PathBuf, Arc<PolicyEngine>>>,
    write: WriteQueue,
    reads: ReadPool,
    pipeline: EventPipeline,
    inner: Mutex<PermissionInner>,
    background: Mutex<Vec<JoinHandle<()>>>,
    /// 等待态观察者（M3-12/ADR-011；`None` = 未装配 → 不产生等待态写入）。
    observer: Mutex<Option<Arc<dyn PendingTicketObserver>>>,
}

/// 权限服务（克隆共享同一实例）。
#[derive(Clone)]
pub struct PermissionService {
    inner: Arc<ServiceInner>,
}

impl PermissionService {
    pub fn new(
        config: PermissionConfig,
        clock: SharedClock,
        policy: PolicyEngine,
        write: WriteQueue,
        reads: ReadPool,
        pipeline: EventPipeline,
    ) -> Self {
        let base_policy = Arc::new(policy);
        Self {
            inner: Arc::new(ServiceInner {
                config,
                clock,
                default_policy: Mutex::new(Arc::clone(&base_policy)),
                base_policy,
                session_baselines: Mutex::new(HashMap::new()),
                baseline_engines: Mutex::new(HashMap::new()),
                write,
                reads,
                pipeline,
                inner: Mutex::new(PermissionInner::default()),
                background: Mutex::new(Vec::new()),
                observer: Mutex::new(None),
            }),
        }
    }

    pub fn config(&self) -> &PermissionConfig {
        &self.inner.config
    }

    /// 装配等待态观察者（M3-12/ADR-011；组合根在 `SessionManager` 就绪后调用）。
    ///
    /// 观察者只接收「同会话 pending 计数 0↔1」通知，不参与策略/审批决策；
    /// 未装配时本服务语义与 M2-03 完全一致。
    pub fn set_pending_observer(&self, observer: Arc<dyn PendingTicketObserver>) {
        *lock_observer(&self.inner) = Some(observer);
    }

    /// 当前**缺省**策略引擎绑定的工作区根（canonical；新会话的缺省基准）。
    ///
    /// M7-08/R15：既有会话的权限基准按其创建时快照（[`Self::session_baseline_root`]），
    /// 不随本值变化（`workspace_set` 换根仅对新会话生效）。
    pub fn workspace_root_path(&self) -> std::path::PathBuf {
        lock_default_policy(&self.inner)
            .workspace_root()
            .to_path_buf()
    }

    /// 换绑**缺省**工作区根（M3-08 `workspace_set`；ADR-004 决策 3 + ADR-026 / R15）。
    ///
    /// `workspace_set` 换根仅对新会话生效：同步重建缺省 [`PolicyEngine`]（路径守卫
    /// canonicalize 必须成功）；**仅影响后续新建会话**（其基准在创建时由
    /// [`Self::set_session_baseline`] 固定）与未登记基准的会话；既有会话保持创建时
    /// 基准，不因换根而漂移（R15：防既有会话静默切到新基准）。
    pub fn set_workspace_root(
        &self,
        root: &std::path::Path,
    ) -> Result<(), aether_security::PathGuardError> {
        let policy = Arc::new(PolicyEngine::new(root)?);
        *lock_default_policy(&self.inner) = policy;
        Ok(())
    }

    /// 固定会话权限基准（M7-08/R15；会话创建与改派路径调用）。
    ///
    /// `root = None` → 数据目录基准（创建时 `workspace_id IS NULL`）。写入进程内
    /// 缓存后，该会话的权限评估立即使用此基准；调用方同时把同一基准持久化到
    /// `sessions.config.aether.workspace_baseline_root`（见
    /// [`config_with_session_baseline`]），使跨重启语义不变。
    pub fn set_session_baseline(&self, session_id: &SessionId, root: Option<&std::path::Path>) {
        let binding = match root {
            Some(root) => BaselineBinding::Root(root.to_path_buf()),
            None => BaselineBinding::DataDir,
        };
        lock_session_baselines(&self.inner).insert(session_id.as_str().to_owned(), binding);
    }

    /// 会话已登记的权限基准根（诊断/测试；`None` = 数据目录或未登记）。
    pub fn session_baseline_root(&self, session_id: &SessionId) -> Option<std::path::PathBuf> {
        match lock_session_baselines(&self.inner).get(session_id.as_str()) {
            Some(BaselineBinding::Root(root)) => Some(root.clone()),
            _ => None,
        }
    }

    /// 会话是否已登记权限基准（诊断/测试；区分「数据目录基准」与「未登记」）。
    pub fn has_session_baseline(&self, session_id: &SessionId) -> bool {
        lock_session_baselines(&self.inner).contains_key(session_id.as_str())
    }

    /// 启动时恢复待审批（DoD3：核心重启后 pending 恢复）。
    ///
    /// 返回恢复的待审批数量；等待者天然不存在（原请求方已随核心退出），仅恢复台账
    /// 供巡检超时与 `permissions_pending` 查询。
    pub async fn restore_pending(&self) -> Result<usize, PermissionError> {
        let pending = self.inner.reads.permissions_pending(None).await?;
        let mut inner = lock_inner(&self.inner);
        let mut restored = 0usize;
        for record in pending {
            let ticket = ticket_from_record(&record);
            if inner.queue.insert(ticket) {
                restored += 1;
            }
        }
        Ok(restored)
    }

    /// 待审批清单（`permissions_pending` 命令语义；可按会话过滤）。
    pub fn pending_list(&self, session_id: Option<&SessionId>) -> Vec<ApprovalTicket> {
        let inner = lock_inner(&self.inner);
        match session_id {
            Some(session_id) => inner.queue.pending_for_session(session_id.as_str()),
            None => inner.queue.pending(),
        }
    }

    /// 加载/刷新用户自定义权限规则快照（M6-01/ADR-019：启动加载 + CRUD 后刷新）。
    ///
    /// 规则行无法映射为合法模型（枚举非法等）→ 跳过并告警（fail-closed 至矩阵：
    /// 无效规则不参与判定，不无限放开）。返回生效规则数。
    pub async fn restore_rules(&self) -> Result<usize, PermissionError> {
        let records = self.inner.reads.permission_rules().await?;
        let mut rules = Vec::with_capacity(records.len());
        for record in records {
            match rule_from_record(&record) {
                Some(rule) => rules.push(rule),
                None => {
                    tracing::warn!(
                        rule_id = record.id.as_str(),
                        "权限规则行无法解析，已跳过（fail-closed：不参与判定）"
                    );
                }
            }
        }
        let count = rules.len();
        lock_inner(&self.inner).rules = rules;
        Ok(count)
    }

    /// 以「规则行 → 模型」同源口径加载**规则子集**快照（M6-02 误配率抽查操作细节：
    /// 单规则判定环境隔离）。
    ///
    /// 语义与 [`Self::restore_rules`] 完全一致（同一 `rule_from_record` 映射与
    /// fail-closed 跳过），仅按 `only_ids` 过滤；`only_ids=[]` → 清空快照。
    /// 返回生效规则数。抽查为**只读判定**，不改变规则行与业务语义。
    pub async fn restore_rules_subset(
        &self,
        only_ids: &[String],
    ) -> Result<usize, PermissionError> {
        let records = self.inner.reads.permission_rules().await?;
        let mut rules = Vec::new();
        for record in records {
            if !only_ids.iter().any(|id| id == &record.id) {
                continue;
            }
            match rule_from_record(&record) {
                Some(rule) => rules.push(rule),
                None => {
                    tracing::warn!(
                        rule_id = record.id.as_str(),
                        "权限规则行无法解析，已跳过（fail-closed：不参与判定）"
                    );
                }
            }
        }
        let count = rules.len();
        lock_inner(&self.inner).rules = rules;
        Ok(count)
    }

    /// 重建持久授权匹配集（M6-01/ADR-019 附录 A-2：核心启动加载
    /// `scope IN ('session','always') AND status='resolved' AND decision='allow'` 的行）。
    ///
    /// 历史行（旧口径存的原始 `target`）加载时尝试 canonicalize；失败 → 该行不命中并
    /// 告警（fail-closed）。返回重建的授权数。
    pub async fn restore_grants(&self) -> Result<usize, PermissionError> {
        let records = self.inner.reads.permission_grants().await?;
        let mut restored = 0usize;
        let mut inner = lock_inner(&self.inner);
        for record in records {
            let Some(session_id) = record.session_id.as_deref() else {
                continue; // 无会话归属的授权行不适用（会话级概念）。
            };
            match canonicalize_free_path(&record.target) {
                Ok(canonical) => {
                    inner.grants.insert(GrantKey {
                        session_id: session_id.to_owned(),
                        resource: record.resource.clone(),
                        action: record.action.clone(),
                        canonical_target: canonical.to_string_lossy().to_string(),
                    });
                    restored += 1;
                }
                Err(violation) => {
                    tracing::warn!(
                        session_id,
                        target = record.target.as_str(),
                        reason = violation.reason().as_str(),
                        "历史授权行 canonicalize 失败，不命中并告警（fail-closed）"
                    );
                }
            }
        }
        Ok(restored)
    }

    /// 当前规则快照（测试/诊断）。
    pub fn rules_snapshot(&self) -> Vec<PermissionRule> {
        lock_inner(&self.inner).rules.clone()
    }

    /// 请求一次工具调用权限（阻塞至决议/超时）。
    pub async fn request(
        &self,
        request: PermissionRequest,
    ) -> Result<PermissionResolution, PermissionError> {
        self.request_cancellable(request, None).await
    }

    /// 请求一次工具调用权限；等待可被取消树级联取消（M2-05：权限等待可取消）。
    ///
    /// `cancel` 命中（`interrupt`/`dispose`/父会话取消）时，待审批票据按 deny 收口
    /// （落库 `resolved` + `permission.resolved(deny)` 事件 + 审计 `permission.cancelled`），
    /// 返回 `timed_out=false` 的 deny 决议；决议与取消并发时以票据摘除为仲裁，不丢决议。
    ///
    /// 决策顺序（M6-01/ADR-019 §2.1，不可逆序）：
    /// ① 档位矩阵为硬边界（按会话解析 `permission_mode`；矩阵 deny 不被规则/授权放宽）；
    /// ② 矩阵 allow → 命中 `deny` 规则收紧（含顶档）；
    /// ③ 矩阵 ask → `deny` 规则优先；否则命中 `allow` 规则或 `session`/`always` 授权
    ///    免逐次审批；否则进入完整审批流。
    pub async fn request_cancellable(
        &self,
        request: PermissionRequest,
        cancel: Option<&RunCancelToken>,
    ) -> Result<PermissionResolution, PermissionError> {
        let resource = PermissionResource::from_code(&request.resource).ok_or_else(|| {
            PermissionError::InvalidResource {
                resource: request.resource.clone(),
            }
        })?;
        // 档位与权限基准按会话解析（ADR-014 决策 3 + M7-08/R15：基准在创建时固定；
        // 未登记基准的会话沿用缺省引擎以保持 P0 兼容）。
        let context = self.session_policy_context(&request).await;
        if let Some(bot_id) = context.bot_id.as_deref() {
            let data_dir = self.inner.base_policy.workspace_root();
            if let Some(code) =
                bot_memory_denial(&request, bot_id, context.bot_memory_enabled, data_dir)
            {
                let reason = format!("Bot 记忆边界拒绝：{code}");
                self.audit(
                    &request,
                    "system",
                    "permission.denied_by_policy",
                    "deny",
                    Some(reason.clone()),
                    Some(code),
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Deny,
                    scope: None,
                    reason,
                    timed_out: false,
                });
            }
        }
        let policy_request = PolicyRequest {
            resource,
            action: &request.action,
            target: request.target.as_deref(),
            content_bytes: request.content_bytes,
            permission_mode: context.permission_mode,
        };
        // 同步评估（不跨 await 持有锁）：会话基准引擎 / 缺省引擎。
        let verdict = match context.baseline.as_ref() {
            Some(binding) => match self.baseline_policy(binding) {
                Ok(policy) => policy.evaluate(&policy_request),
                Err(reason) => PolicyVerdict {
                    decision: PolicyDecision::Deny,
                    requested_target: request.target.clone(),
                    canonical_target: None,
                    reason: format!(
                        "会话权限基准根不可用（{reason}）；fail-closed deny（R15：基准固定，\
                         不回退到换根后的缺省基准）"
                    ),
                },
            },
            None => lock_default_policy(&self.inner).evaluate(&policy_request),
        };
        let requested_target = request.target.clone();
        let canonical_target = verdict
            .canonical_target
            .as_ref()
            .map(|path| path.display().to_string());

        let mut policy_decision = verdict.decision;
        let mut bot_requires_approval = false;
        if let Some(bot) = &context.bot_permission {
            let session_decision = match policy_decision {
                PolicyDecision::Allow => PermissionDecision::Allow,
                PolicyDecision::Ask => PermissionDecision::Ask,
                PolicyDecision::Deny => PermissionDecision::Deny,
            };
            let bot_rule = bot.rule(resource.as_str()).unwrap_or(session_decision);
            let effective = bot_gate::stricter(bot_rule, session_decision);
            if effective == PermissionDecision::Deny {
                let reason = format!(
                    "Bot 权限交集拒绝：resource={}，bot_rule={}，session={}",
                    resource.as_str(),
                    bot_rule.as_str(),
                    session_decision.as_str()
                );
                self.audit(
                    &request,
                    "system",
                    "permission.denied_by_policy",
                    "deny",
                    Some(reason.clone()),
                    Some("bot_permission"),
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Deny,
                    scope: None,
                    reason,
                    timed_out: false,
                });
            }
            if bot_rule == PermissionDecision::Ask && effective == PermissionDecision::Ask {
                bot_requires_approval = true;
            }
            if effective == PermissionDecision::Ask && policy_decision == PolicyDecision::Allow {
                policy_decision = PolicyDecision::Ask;
            }
        }
        match policy_decision {
            PolicyDecision::Allow => {
                // ② 矩阵 allow：deny 规则可收紧；allow 规则不改变结果（审计呈现命中）。
                let outcome = self.evaluate_rules_for(&request, resource, &verdict);
                if let RuleOutcome::Deny { hits } = &outcome {
                    let rule = &hits[0];
                    let reason = format!(
                        "规则收紧：{} → deny（矩阵 allow 被 deny 规则覆盖；rule:{}）",
                        verdict.reason, rule.id
                    );
                    self.audit(
                        &request,
                        "system",
                        "permission.denied_by_policy",
                        "deny",
                        Some(reason.clone()),
                        Some(&format!("rule:{}", rule.id)),
                    )
                    .await?;
                    return Ok(PermissionResolution {
                        request_id: request.request_id,
                        decision: PermissionDecision::Deny,
                        scope: None,
                        reason,
                        timed_out: false,
                    });
                }
                let resolver = match &outcome {
                    RuleOutcome::Allow { hits } => Some(format!("rule:{}", hits[0].id)),
                    _ => None,
                };
                self.audit(
                    &request,
                    "system",
                    "permission.allowed_by_policy",
                    "allow",
                    Some(verdict.reason.clone()),
                    resolver.as_deref(),
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Allow,
                    scope: None,
                    reason: verdict.reason,
                    timed_out: false,
                });
            }
            PolicyDecision::Deny => {
                // ① 硬边界：规则/授权不可放宽（read_only 写、低档 exec/net、路径拒绝）。
                self.audit(
                    &request,
                    "system",
                    "permission.denied_by_policy",
                    "deny",
                    Some(verdict.reason.clone()),
                    None,
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Deny,
                    scope: None,
                    reason: verdict.reason,
                    timed_out: false,
                });
            }
            PolicyDecision::Ask => {}
        }

        // ③ 矩阵 ask：deny 规则优先；否则 allow 规则免审批；否则授权命中。
        let outcome = self.evaluate_rules_for(&request, resource, &verdict);
        match &outcome {
            RuleOutcome::Deny { hits } => {
                let rule = &hits[0];
                let reason = format!(
                    "规则命中 deny（matrix=ask；rule:{}）→ deny（已审计）",
                    rule.id
                );
                self.audit(
                    &request,
                    "system",
                    "permission.denied_by_policy",
                    "deny",
                    Some(reason.clone()),
                    Some(&format!("rule:{}", rule.id)),
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Deny,
                    scope: None,
                    reason,
                    timed_out: false,
                });
            }
            RuleOutcome::Allow { hits } if !bot_requires_approval => {
                let rule = &hits[0];
                let reason = format!(
                    "规则命中 allow（matrix=ask；rule:{}）→ 免逐次审批（已审计）",
                    rule.id
                );
                self.audit(
                    &request,
                    "system",
                    "permission.allowed_by_policy",
                    "allow",
                    Some(reason.clone()),
                    Some(&format!("rule:{}", rule.id)),
                )
                .await?;
                return Ok(PermissionResolution {
                    request_id: request.request_id,
                    decision: PermissionDecision::Allow,
                    scope: None,
                    reason,
                    timed_out: false,
                });
            }
            RuleOutcome::Allow { .. } => {}
            RuleOutcome::NoMatch => {}
        }

        // 持久授权命中（D9：`session`/`always` 作用域仅限具体 canonical target）。
        // Bot 自身要求 ask 时不得被既有授权绕过。
        if !bot_requires_approval {
            if let (Some(session_id), Some(canonical)) =
                (request.session_id.as_ref(), &canonical_target)
            {
                let key = GrantKey {
                    session_id: session_id.as_str().to_owned(),
                    resource: request.resource.clone(),
                    action: request.action.clone(),
                    canonical_target: canonical.clone(),
                };
                if lock_inner(&self.inner).grants.contains(&key) {
                    let reason =
                        format!("持久授权命中（session/always 作用域，target={canonical}）");
                    self.audit(
                        &request,
                        "system",
                        "permission.session_grant_hit",
                        "allow",
                        Some(reason.clone()),
                        Some("user"),
                    )
                    .await?;
                    return Ok(PermissionResolution {
                        request_id: request.request_id,
                        decision: PermissionDecision::Allow,
                        scope: Some(PermissionScope::Session),
                        reason,
                        timed_out: false,
                    });
                }
            }
        }

        // ask：入队 + 持久化 + permission.requested，然后等待。
        let now = self.inner.clock.now_ms();
        let id = ulid::generate();
        let ticket = ApprovalTicket {
            id: id.clone(),
            request_id: request.request_id.clone(),
            session_id: request.session_id.as_ref().map(|id| id.as_str().to_owned()),
            resource: request.resource.clone(),
            action: request.action.clone(),
            target: requested_target.clone(),
            canonical_target: canonical_target.clone(),
            requested_at: now,
        };
        let (tx, rx) = oneshot::channel();
        // M3-12/ADR-011：入队前判定该会话 pending 计数是否 `0→1`（首张票据）。
        // 竞争窗口安全：另一并发 ask 先插入时本判定为 `false`；两者均为 `true` 时
        // 观察者第二次上报命中 `SessionManager` 的状态守卫（非 running → no-op）。
        let first_pending_for_session = request.session_id.as_ref().is_some_and(|session_id| {
            lock_inner(&self.inner)
                .queue
                .pending_for_session(session_id.as_str())
                .is_empty()
        });
        // 审计先于票据入队：`pending_list` 一旦可见，`permission.requested` 审计必须已提交
        // （T6/DoD5 断言读取时序；避免“先可见、后审计”的竞态）。
        self.audit(
            &request,
            "agent",
            "permission.requested",
            "pending",
            Some(verdict.reason.clone()),
            None,
        )
        .await?;
        {
            let mut inner = lock_inner(&self.inner);
            if !inner.queue.insert(ticket.clone()) {
                return Err(PermissionError::Internal {
                    reason: format!("审批票据 id 冲突：{id}"),
                });
            }
            inner.waiters.insert(id.clone(), tx);
        }
        self.persist_permission(
            &id,
            &request,
            PermissionDecision::Ask,
            PermissionStatus::Pending,
            None,
            None,
        )
        .await?;
        if let (Some(session_id), Some(runtime_id)) =
            (request.session_id.as_ref(), request.runtime_id.as_ref())
        {
            self.emit(
                session_id,
                runtime_id,
                "permission.requested",
                json!({
                    "request_id": request.request_id,
                    "resource": request.resource,
                    "action": request.action,
                    "target": requested_target,
                }),
            )
            .await?;
        }
        if first_pending_for_session {
            self.notify_pending(request.session_id.as_ref()).await;
        }

        let resolution = self.wait_for_resolution(&id, rx, cancel).await?;
        Ok(resolution)
    }

    /// 等待审批决议（`permission.request` 等待段；M2-05 权限等待可取消）。
    ///
    /// 三路等待：决议（oneshot）/ 取消树级联（[`RunCancelToken`]）/ 兜底超时；
    /// 取消与决议并发时以「票据摘除」为仲裁——取消方摘到票据则按 deny 收口，
    /// 否则等待并返回实际决议（不丢决议、不死锁）。
    async fn wait_for_resolution(
        &self,
        id: &str,
        mut rx: oneshot::Receiver<PermissionResolution>,
        cancel: Option<&RunCancelToken>,
    ) -> Result<PermissionResolution, PermissionError> {
        if let Some(token) = cancel {
            if token.is_cancelled() {
                if let Some(resolution) = self.try_cancel_ticket(id).await? {
                    return Ok(resolution);
                }
            }
        }
        let wait_timeout = self.inner.config.wait_timeout;
        let cancelled = async {
            match cancel {
                Some(token) => token.cancelled().await,
                None => std::future::pending::<()>().await,
            }
        };
        let timeout = async {
            match wait_timeout {
                Some(limit) => tokio::time::sleep(limit).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::pin!(cancelled, timeout);
        tokio::select! {
            result = &mut rx => match result {
                Ok(resolution) => Ok(resolution),
                Err(_) => Err(PermissionError::Internal {
                    reason: "等待者通道被丢弃".to_owned(),
                }),
            },
            () = &mut cancelled => match self.try_cancel_ticket(id).await? {
                Some(resolution) => Ok(resolution),
                // 取消与决议并发：票据已被决议路径摘除 → 等待实际决议（不丢）。
                None => match rx.await {
                    Ok(resolution) => Ok(resolution),
                    Err(_) => Err(PermissionError::Internal {
                        reason: "等待者通道被丢弃".to_owned(),
                    }),
                },
            },
            () = &mut timeout => self.timeout_ticket(id).await,
        }
    }

    /// 用户决议（UI `permission.resolve` 语义）：`once` / `session` 授权，`deny` 拒绝。
    pub async fn resolve(
        &self,
        request_id: &str,
        decision: PermissionDecision,
        scope: Option<PermissionScope>,
    ) -> Result<ApprovalTicket, PermissionError> {
        let (ticket, waiter, cleared) = {
            let mut inner = lock_inner(&self.inner);
            let ticket = inner
                .queue
                .pending()
                .into_iter()
                .find(|ticket| ticket.request_id == request_id)
                .ok_or_else(|| PermissionError::NotPending {
                    request_id: request_id.to_owned(),
                })?;
            inner.queue.remove(&ticket.id);
            let waiter = inner.waiters.remove(&ticket.id);
            let cleared = cleared_session_after_removal(&inner, &ticket);
            (ticket, waiter, cleared)
        };
        // M3-12/ADR-011：票据摘除为唯一仲裁点——移除后该会话 pending 归零 → 上报回程。
        self.notify_pending_cleared(cleared).await;

        let resolved_at = self.inner.clock.now_ms();
        let (out_decision, out_scope) = match decision {
            PermissionDecision::Ask => (PermissionDecision::Deny, None),
            // M6-01/ADR-019：`always` 持久授权启用（移除 P0 的 Always 过滤）。
            PermissionDecision::Allow => (PermissionDecision::Allow, scope),
            PermissionDecision::Deny => (PermissionDecision::Deny, None),
        };
        // ADR-019 附录 A-2：`session`/`always` 授权行以 canonical target 覆写 `permissions.target`。
        let target_override = match out_scope {
            Some(PermissionScope::Session | PermissionScope::Always) => {
                ticket.canonical_target.clone()
            }
            _ => None,
        };
        let status = PermissionStatus::Resolved;
        let affected = self
            .inner
            .write
            .execute(StoreCommand::ResolvePermission {
                id: ticket.id.clone(),
                decision: out_decision,
                scope: out_scope,
                status,
                resolved_at,
                resolver: Some("user".to_owned()),
                target: target_override,
            })
            .await?;
        if let StoreOutcome::Applied { affected } = affected {
            if affected == 0 {
                return Err(PermissionError::NotPending {
                    request_id: request_id.to_owned(),
                });
            }
        }

        if let (Some(session_id), Some(runtime_id)) = (
            ticket.session_id.as_ref(),
            self.runtime_id_of(&ticket).await,
        ) {
            if let Ok(session_id) = SessionId::new(session_id.clone()) {
                self.emit(
                    &session_id,
                    &runtime_id,
                    "permission.resolved",
                    json!({
                        "request_id": ticket.request_id,
                        "decision": out_decision.as_str(),
                        "scope": out_scope.map(|scope| scope.as_str()),
                    }),
                )
                .await?;
            }
        }
        self.insert_audit(
            ticket.session_id.as_deref(),
            "user",
            "permission.resolved",
            &format!("{}:{}", ticket.resource, ticket.action),
            "resolved",
            Some(
                json!({
                    "request_id": ticket.request_id,
                    "decision": out_decision.as_str(),
                    "scope": out_scope.map(|scope| scope.as_str()),
                })
                .to_string(),
            ),
        )
        .await?;

        if out_decision == PermissionDecision::Allow
            && matches!(
                out_scope,
                Some(PermissionScope::Session | PermissionScope::Always)
            )
        {
            if let (Some(session_id), Some(canonical)) =
                (ticket.session_id.as_ref(), ticket.canonical_target.as_ref())
            {
                lock_inner(&self.inner).grants.insert(GrantKey {
                    session_id: session_id.clone(),
                    resource: ticket.resource.clone(),
                    action: ticket.action.clone(),
                    canonical_target: canonical.clone(),
                });
            }
        }

        let resolution = PermissionResolution {
            request_id: ticket.request_id.clone(),
            decision: out_decision,
            scope: out_scope,
            reason: "用户决议".to_owned(),
            timed_out: false,
        };
        // 唤醒等待者（若仍在本核心内等待）。
        if let Some(waiter) = waiter {
            let _ = waiter.send(resolution);
        }
        Ok(ticket)
    }

    /// 超时巡检单次执行：摘除超时票据 → `status=timeout` + `decision=deny` + 审计 +
    /// `permission.resolved`（decision=deny）→ 唤醒等待者（deny, timed_out）。
    pub async fn sweep_timeouts_once(&self) -> Vec<String> {
        let now = self.inner.clock.now_ms();
        let expired: Vec<ApprovalTicket> = {
            let mut inner = lock_inner(&self.inner);
            inner.queue.expire(now)
        };
        // M3-12/ADR-011：批量摘除后按会话判定 `1→0`（白名单去重，每会话至多一次回程）。
        let cleared = {
            let inner = lock_inner(&self.inner);
            let mut sessions: Vec<SessionId> = expired
                .iter()
                .filter_map(|ticket| cleared_session_after_removal(&inner, ticket))
                .collect();
            sessions.sort_by(|left, right| left.as_str().cmp(right.as_str()));
            sessions.dedup();
            sessions
        };
        let mut timed_out = Vec::new();
        for ticket in expired {
            let waiter = {
                let mut inner = lock_inner(&self.inner);
                inner.waiters.remove(&ticket.id)
            };
            if self.finalize_timeout(&ticket, waiter).await.is_ok() {
                timed_out.push(ticket.request_id);
            }
        }
        for session_id in cleared {
            self.notify_pending_cleared(Some(session_id)).await;
        }
        timed_out
    }

    /// 启动后台巡检（超时 deny；默认 1s 周期）。
    pub fn spawn_background(&self, handle: &Handle) -> usize {
        let inner = Arc::clone(&self.inner);
        let task = handle.spawn(async move {
            loop {
                let tick = inner.config.sweep_tick;
                tokio::time::sleep(tick).await;
                let service = PermissionService {
                    inner: Arc::clone(&inner),
                };
                let _ = service.sweep_timeouts_once().await;
            }
        });
        let mut background = lock_background(&self.inner);
        background.push(task);
        background.len()
    }

    pub async fn shutdown_background(&self) {
        let handles: Vec<JoinHandle<()>> = {
            let mut background = lock_background(&self.inner);
            background.drain(..).collect()
        };
        for handle in handles {
            handle.abort();
            let _ = handle.await;
        }
    }

    // ===== 内部 =====

    /// 等待态置位上报（M3-12/ADR-011）：未装配观察者 / 会话 id 非法 → no-op。
    async fn notify_pending(&self, session_id: Option<&SessionId>) {
        let Some(session_id) = session_id.cloned() else {
            return;
        };
        let observer = lock_observer(&self.inner).clone();
        if let Some(observer) = observer {
            observer.on_pending(session_id).await;
        }
    }

    /// 等待态回程上报（M3-12/ADR-011）：`None`（该会话仍有 pending / 无会话归属）→ no-op。
    async fn notify_pending_cleared(&self, session_id: Option<SessionId>) {
        let Some(session_id) = session_id else {
            return;
        };
        let observer = lock_observer(&self.inner).clone();
        if let Some(observer) = observer {
            observer.on_pending_cleared(session_id).await;
        }
    }

    async fn timeout_ticket(&self, id: &str) -> Result<PermissionResolution, PermissionError> {
        let (ticket, waiter, cleared) = {
            let mut inner = lock_inner(&self.inner);
            let ticket = inner
                .queue
                .remove(id)
                .ok_or_else(|| PermissionError::NotPending {
                    request_id: id.to_owned(),
                })?;
            let waiter = inner.waiters.remove(&ticket.id);
            let cleared = cleared_session_after_removal(&inner, &ticket);
            (ticket, waiter, cleared)
        };
        self.notify_pending_cleared(cleared).await;
        self.finalize_timeout(&ticket, waiter).await
    }

    /// 取消树级联（M2-05）：摘除待审批票据并按 deny 收口；票据已被决议/超时摘除时
    /// 返回 `None`（调用方回落到实际决议）。
    async fn try_cancel_ticket(
        &self,
        id: &str,
    ) -> Result<Option<PermissionResolution>, PermissionError> {
        let (ticket, waiter, cleared) = {
            let mut inner = lock_inner(&self.inner);
            let Some(ticket) = inner.queue.remove(id) else {
                return Ok(None);
            };
            let waiter = inner.waiters.remove(id);
            let cleared = cleared_session_after_removal(&inner, &ticket);
            (ticket, waiter, cleared)
        };
        self.notify_pending_cleared(cleared).await;
        self.finalize_cancelled(&ticket, waiter).await.map(Some)
    }

    /// 取消收口：落库 deny（`resolved`）+ `permission.resolved(deny)` 事件 +
    /// 审计 `permission.cancelled` + 唤醒等待者（deny，`timed_out=false`）。
    async fn finalize_cancelled(
        &self,
        ticket: &ApprovalTicket,
        waiter: Option<oneshot::Sender<PermissionResolution>>,
    ) -> Result<PermissionResolution, PermissionError> {
        let resolved_at = self.inner.clock.now_ms();
        let affected = self
            .inner
            .write
            .execute(StoreCommand::ResolvePermission {
                id: ticket.id.clone(),
                decision: PermissionDecision::Deny,
                scope: None,
                status: PermissionStatus::Resolved,
                resolved_at,
                resolver: Some("system".to_owned()),
                target: None,
            })
            .await?;
        if let StoreOutcome::Applied { affected } = affected {
            if affected == 0 {
                return Err(PermissionError::NotPending {
                    request_id: ticket.request_id.clone(),
                });
            }
        }
        if let (Some(session_id), Some(runtime_id)) =
            (ticket.session_id.as_ref(), self.runtime_id_of(ticket).await)
        {
            if let Ok(session_id) = SessionId::new(session_id.clone()) {
                self.emit(
                    &session_id,
                    &runtime_id,
                    "permission.resolved",
                    json!({
                        "request_id": ticket.request_id,
                        "decision": "deny",
                        "scope": Value::Null,
                    }),
                )
                .await?;
            }
        }
        self.insert_audit(
            ticket.session_id.as_deref(),
            "system",
            "permission.cancelled",
            &format!("{}:{}", ticket.resource, ticket.action),
            "cancelled",
            Some(
                json!({
                    "request_id": ticket.request_id,
                    "reason": "取消树级联（interrupt/dispose）",
                })
                .to_string(),
            ),
        )
        .await?;

        let resolution = PermissionResolution {
            request_id: ticket.request_id.clone(),
            decision: PermissionDecision::Deny,
            scope: None,
            reason: "会话取消（取消树级联）→ deny（已审计）".to_owned(),
            timed_out: false,
        };
        if let Some(waiter) = waiter {
            let _ = waiter.send(resolution.clone());
        }
        Ok(resolution)
    }

    /// 超时落库 + 审计 + 事件 + 唤醒等待者（票据须已从队列摘除）。
    async fn finalize_timeout(
        &self,
        ticket: &ApprovalTicket,
        waiter: Option<oneshot::Sender<PermissionResolution>>,
    ) -> Result<PermissionResolution, PermissionError> {
        let resolved_at = self.inner.clock.now_ms();
        let affected = self
            .inner
            .write
            .execute(StoreCommand::TimeoutPermission {
                id: ticket.id.clone(),
                resolved_at,
            })
            .await?;
        if let StoreOutcome::Applied { affected } = affected {
            if affected == 0 {
                return Err(PermissionError::NotPending {
                    request_id: ticket.request_id.clone(),
                });
            }
        }
        if let (Some(session_id), Some(runtime_id)) =
            (ticket.session_id.as_ref(), self.runtime_id_of(ticket).await)
        {
            if let Ok(session_id) = SessionId::new(session_id.clone()) {
                self.emit(
                    &session_id,
                    &runtime_id,
                    "permission.resolved",
                    json!({
                        "request_id": ticket.request_id,
                        "decision": "deny",
                        "scope": Value::Null,
                    }),
                )
                .await?;
            }
        }
        self.insert_audit(
            ticket.session_id.as_deref(),
            "system",
            "permission.timeout",
            &format!("{}:{}", ticket.resource, ticket.action),
            "timeout",
            Some(
                json!({
                    "request_id": ticket.request_id,
                    "timeout_ms": self.inner.config.ask_timeout_ms,
                })
                .to_string(),
            ),
        )
        .await?;

        let resolution = PermissionResolution {
            request_id: ticket.request_id.clone(),
            decision: PermissionDecision::Deny,
            scope: None,
            reason: format!(
                "审批超时 {}ms → deny（D9；已审计）",
                self.inner.config.ask_timeout_ms
            ),
            timed_out: true,
        };
        if let Some(waiter) = waiter {
            let _ = waiter.send(resolution.clone());
        }
        Ok(resolution)
    }

    /// 会话 runtime（事件信封 `runtime_id`）：读 `sessions.runtime_id`。
    async fn runtime_id_of(&self, ticket: &ApprovalTicket) -> Option<RuntimeId> {
        let session_id = ticket.session_id.as_ref()?;
        let session_id = SessionId::new(session_id.clone()).ok()?;
        self.inner
            .reads
            .session(&session_id)
            .await
            .ok()
            .flatten()
            .map(|session| session.runtime_id)
    }

    async fn persist_permission(
        &self,
        id: &str,
        request: &PermissionRequest,
        decision: PermissionDecision,
        status: PermissionStatus,
        scope: Option<PermissionScope>,
        resolved_at: Option<i64>,
    ) -> Result<(), PermissionError> {
        let record = PermissionRecord {
            id: id.to_owned(),
            session_id: request.session_id.as_ref().map(|id| id.as_str().to_owned()),
            request_id: Some(request.request_id.clone()),
            resource: request.resource.clone(),
            action: request.action.clone(),
            target: request.target.clone(),
            decision,
            scope,
            status,
            requested_at: self.inner.clock.now_ms(),
            resolved_at,
            resolver: None,
        };
        self.inner
            .write
            .execute(StoreCommand::InsertPermission { record })
            .await?;
        Ok(())
    }

    /// 按会话解析策略上下文：档位（M6-01/ADR-014 决策 3：判定权威入参）与
    /// 权限基准（M7-08/R15：创建时固定，改派/换根不重算）。
    ///
    /// 解析顺序：
    /// 1. 进程内基准缓存（会话创建 / 改派路径已同步登记）→ 只读会话取档位；
    /// 2. 缓存未命中 → 读会话行（一次），从 `sessions.config` 快照恢复基准并回填缓存
    ///    （跨重启语义不变）；
    /// 3. 快照**键缺失**（升级前/非命令路径创建的会话）→ 返回 `baseline=None`，
    ///    调用方沿用缺省引擎（P0 兼容；不静默切到某个新基准）。
    ///
    /// 会话不存在（回环竞态）或读取失败 → 缺省档 + 未登记基准（失败安全）。
    async fn session_policy_context(&self, request: &PermissionRequest) -> SessionPolicyContext {
        let Some(session_id) = request.session_id.as_ref() else {
            // 无会话归属（回环探针/系统请求）：沿用缺省引擎与缺省档。
            return SessionPolicyContext::default_context();
        };
        let cached = lock_session_baselines(&self.inner)
            .get(session_id.as_str())
            .cloned();
        match self.inner.reads.session(session_id).await {
            Ok(Some(session)) => {
                let baseline = match cached {
                    Some(binding) => Some(binding),
                    None => {
                        let resolved =
                            session_baseline_from_config(&session.config).map(|root| match root {
                                Some(root) => BaselineBinding::Root(root),
                                None => BaselineBinding::DataDir,
                            });
                        if let Some(binding) = &resolved {
                            lock_session_baselines(&self.inner)
                                .insert(session_id.as_str().to_owned(), binding.clone());
                        }
                        resolved
                    }
                };
                let bot_id = session.bot_id.as_ref().map(|id| id.as_str().to_owned());
                let (bot_permission, bot_memory_enabled) = match session.bot_id.as_ref() {
                    Some(bot_id) => match self.inner.reads.bot(bot_id).await {
                        Ok(Some(bot)) => (Some(bot.permission), bot.memory_enabled),
                        Ok(None) => {
                            tracing::warn!(
                                session_id = session_id.as_str(),
                                bot_id = bot_id.as_str(),
                                "单 Bot 会话引用的 Bot 不存在：按无 Bot 权限交集判定"
                            );
                            (None, false)
                        }
                        Err(error) => {
                            tracing::warn!(
                                session_id = session_id.as_str(),
                                bot_id = bot_id.as_str(),
                                error = %error,
                                "Bot 权限读取失败：fail-closed（无交集时仍走会话矩阵）"
                            );
                            (None, false)
                        }
                    },
                    None => (None, true),
                };
                SessionPolicyContext {
                    permission_mode: session.permission_mode,
                    baseline,
                    bot_permission,
                    bot_memory_enabled,
                    bot_id,
                }
            }
            Ok(None) => {
                tracing::warn!(
                    session_id = session_id.as_str(),
                    "会话不存在（回环竞态）：按缺省档 + 未登记基准判定"
                );
                SessionPolicyContext::default_context()
            }
            Err(error) => {
                tracing::warn!(
                    session_id = session_id.as_str(),
                    error = error.to_string().as_str(),
                    "会话档位读取失败，按缺省档 workspace_write 判定"
                );
                SessionPolicyContext::default_context()
            }
        }
    }

    /// 会话基准 → 策略引擎（数据目录基准复用不可变引擎；工作区根按根缓存）。
    fn baseline_policy(&self, binding: &BaselineBinding) -> Result<Arc<PolicyEngine>, String> {
        match binding {
            BaselineBinding::DataDir => Ok(Arc::clone(&self.inner.base_policy)),
            BaselineBinding::Root(root) => {
                if let Some(engine) = lock_baseline_engines(&self.inner).get(root).cloned() {
                    return Ok(engine);
                }
                let engine = Arc::new(PolicyEngine::new(root).map_err(|error| error.to_string())?);
                lock_baseline_engines(&self.inner).insert(root.clone(), Arc::clone(&engine));
                Ok(engine)
            }
        }
    }

    /// 规则层评估（M6-01/ADR-019）：快照 + 纯匹配。
    fn evaluate_rules_for(
        &self,
        request: &PermissionRequest,
        resource: PermissionResource,
        verdict: &aether_security::PolicyVerdict,
    ) -> RuleOutcome {
        let rules = lock_inner(&self.inner).rules.clone();
        evaluate_rules(
            &rules,
            resource,
            &request.action,
            request.target.as_deref(),
            verdict.canonical_target.as_deref(),
        )
    }

    async fn audit(
        &self,
        request: &PermissionRequest,
        actor: &str,
        action: &str,
        result: &str,
        detail: Option<String>,
        resolver: Option<&str>,
    ) -> Result<(), PermissionError> {
        self.insert_audit(
            request.session_id.as_ref().map(|id| id.as_str()),
            actor,
            action,
            &format!("{}:{}", request.resource, request.action),
            result,
            Some(
                json!({
                    "request_id": request.request_id,
                    "target": request.target,
                    "detail": detail,
                    "runtime_id": request.runtime_id.as_ref().map(|id| id.as_str()),
                    "resolver": resolver,
                })
                .to_string(),
            ),
        )
        .await
    }

    async fn insert_audit(
        &self,
        session_id: Option<&str>,
        actor: &str,
        action: &str,
        resource: &str,
        result: &str,
        detail: Option<String>,
    ) -> Result<(), PermissionError> {
        let record = AuditLogRecord {
            id: ulid::generate(),
            session_id: session_id.map(str::to_owned),
            runtime_id: None,
            actor: actor.to_owned(),
            action: action.to_owned(),
            resource: Some(resource.to_owned()),
            detail,
            result: Some(result.to_owned()),
            ts: self.inner.clock.now_ms(),
        };
        self.inner
            .write
            .execute(StoreCommand::InsertAudit { record })
            .await?;
        Ok(())
    }

    async fn emit(
        &self,
        session_id: &SessionId,
        runtime_id: &RuntimeId,
        event_type: &str,
        payload: Value,
    ) -> Result<(), PermissionError> {
        let mut object = serde_json::Map::with_capacity(ENVELOPE_FIELDS.len());
        object.insert("v".to_owned(), Value::from(EVENT_ENVELOPE_VERSION));
        object.insert("id".to_owned(), Value::from(ulid::generate()));
        object.insert("session_id".to_owned(), Value::from(session_id.as_str()));
        object.insert("run_id".to_owned(), Value::Null);
        object.insert("runtime_id".to_owned(), Value::from(runtime_id.as_str()));
        object.insert("seq".to_owned(), Value::from(0_u64));
        object.insert("ts".to_owned(), Value::from(self.inner.clock.now_ms()));
        object.insert("type".to_owned(), Value::from(event_type));
        object.insert("payload".to_owned(), payload);
        match self
            .inner
            .pipeline
            .submit(Value::Object(object))
            .await
            .map_err(PermissionError::from)?
        {
            SubmitOutcome::Persisted { .. } | SubmitOutcome::Buffered => Ok(()),
            SubmitOutcome::Duplicate { .. } => Ok(()),
            SubmitOutcome::DeadLettered { code, reason } => Err(PermissionError::Internal {
                reason: format!("权限事件被死信（{code}）：{reason}"),
            }),
        }
    }
}

fn ticket_from_record(record: &PermissionRecord) -> ApprovalTicket {
    ApprovalTicket {
        id: record.id.clone(),
        request_id: record
            .request_id
            .clone()
            .unwrap_or_else(|| record.id.clone()),
        session_id: record.session_id.clone(),
        resource: record.resource.clone(),
        action: record.action.clone(),
        target: record.target.clone(),
        canonical_target: None,
        requested_at: record.requested_at,
    }
}

/// 存储行 → 规则模型（枚举非法/字段无法解析 → `None`；调用方跳过并告警，fail-closed）。
fn rule_from_record(record: &PermissionRuleRecord) -> Option<PermissionRule> {
    Some(PermissionRule {
        id: record.id.clone(),
        name: record.name.clone(),
        resource: PermissionResource::from_code(&record.resource)?,
        action: record.action.clone(),
        target_kind: RuleTargetKind::from_code(&record.target_kind)?,
        target: record.target.clone(),
        decision: RuleDecision::from_code(&record.decision)?,
        priority: record.priority,
        enabled: record.enabled,
        created_at: record.created_at,
    })
}

/// 票据摘除后的「同会话 pending `1→0`」判定（M3-12/ADR-011）。
///
/// **调用方必须持有 `inner` 锁且票据已从队列移除**——摘除是唯一仲裁点，同一票据
/// 只会经一条移除路径（决议/超时/取消）摘除，故每会话的回程通知恰好一次。
/// 返回 `None`：票据无会话归属，或该会话仍有其他 pending 票据。
fn cleared_session_after_removal(
    inner: &PermissionInner,
    ticket: &ApprovalTicket,
) -> Option<SessionId> {
    let session = ticket.session_id.as_deref()?;
    if inner.queue.pending_for_session(session).is_empty() {
        SessionId::new(session.to_owned()).ok()
    } else {
        None
    }
}

fn lock_inner(inner: &Arc<ServiceInner>) -> std::sync::MutexGuard<'_, PermissionInner> {
    match inner.inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_default_policy(inner: &Arc<ServiceInner>) -> std::sync::MutexGuard<'_, Arc<PolicyEngine>> {
    match inner.default_policy.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_session_baselines(
    inner: &Arc<ServiceInner>,
) -> std::sync::MutexGuard<'_, HashMap<String, BaselineBinding>> {
    match inner.session_baselines.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_baseline_engines(
    inner: &Arc<ServiceInner>,
) -> std::sync::MutexGuard<'_, HashMap<std::path::PathBuf, Arc<PolicyEngine>>> {
    match inner.baseline_engines.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_background(inner: &Arc<ServiceInner>) -> std::sync::MutexGuard<'_, Vec<JoinHandle<()>>> {
    match inner.background.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_observer(
    inner: &Arc<ServiceInner>,
) -> std::sync::MutexGuard<'_, Option<Arc<dyn PendingTicketObserver>>> {
    match inner.observer.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// 路径违规 → 审计错误码（M2-10 证据字段）。
pub const fn path_violation_code(violation: &PathViolation) -> &'static str {
    violation.code()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_matches_d9() {
        let config = PermissionConfig::default();
        assert_eq!(config.ask_timeout_ms, 300_000, "D9：300s");
        assert_eq!(config.ask_timeout_ms, APPROVAL_TIMEOUT_MS);
        assert_eq!(config.sweep_tick, Duration::from_secs(1));
        assert!(config.wait_timeout.is_some());
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(
            PermissionError::InvalidResource {
                resource: "x".to_owned()
            }
            .code(),
            "invalid_permission_resource"
        );
        assert_eq!(
            PermissionError::NotPending {
                request_id: "r".to_owned()
            }
            .code(),
            "permission_not_pending"
        );
    }

    #[test]
    fn session_baseline_config_roundtrip_distinguishes_data_dir_from_unregistered() {
        // 未登记（无键）→ None（P0 兼容：沿用缺省引擎）。
        assert_eq!(session_baseline_from_config(&json!({})), None);
        assert_eq!(
            session_baseline_from_config(&json!({"native_id": "n-1"})),
            None
        );

        // 数据目录基准（显式 null）→ Some(None)。
        let data_dir = config_with_session_baseline(&json!({"native_id": "n-1"}), None);
        assert_eq!(data_dir["native_id"], "n-1", "不得覆盖适配器键");
        assert_eq!(
            session_baseline_from_config(&data_dir),
            Some(None),
            "null = 数据目录基准（与键缺失区分）"
        );

        // 工作区根 → Some(Some(root))；原子写入可重复（幂等）。
        let root = std::path::Path::new("C:/ws/a");
        let bound = config_with_session_baseline(&data_dir, Some(root));
        assert_eq!(
            session_baseline_from_config(&bound),
            Some(Some(std::path::PathBuf::from("C:/ws/a")))
        );
        assert_eq!(
            session_baseline_from_config(&config_with_session_baseline(&bound, Some(root))),
            Some(Some(std::path::PathBuf::from("C:/ws/a")))
        );

        // 形态非法（空串/非字符串）→ 未登记（fail-safe，不当作基准）。
        assert_eq!(
            session_baseline_from_config(&json!({"aether": {"workspace_baseline_root": ""}})),
            None
        );
        assert_eq!(
            session_baseline_from_config(&json!({"aether": {"workspace_baseline_root": 42}})),
            None
        );
        // 非对象 config 以空对象兜底，不 panic。
        assert_eq!(
            config_with_session_baseline(&json!("not-an-object"), None)["aether"]
                ["workspace_baseline_root"],
            serde_json::Value::Null
        );
    }

    fn memory_request(target: &str) -> PermissionRequest {
        PermissionRequest {
            request_id: "req-1".to_owned(),
            session_id: None,
            runtime_id: None,
            resource: "fs.write".to_owned(),
            action: "write".to_owned(),
            target: Some(target.to_owned()),
            content_bytes: Some(1),
        }
    }

    #[test]
    fn bot_memory_boundary_protects_workspace_and_cross_bot_paths() {
        let data_dir = std::path::Path::new("C:/AetherData");
        let bot_id = "01J00000000000000000000B01";
        assert_eq!(
            bot_memory_denial(&memory_request("AGENTS.md"), bot_id, true, data_dir),
            Some("WORKSPACE_MEMORY_PROTECTED")
        );
        assert_eq!(
            bot_memory_denial(
                &memory_request("C:/AetherData/bots/01J00000000000000000000B02/memory.md"),
                bot_id,
                true,
                data_dir
            ),
            Some("CROSS_BOT_MEMORY_FORBIDDEN")
        );
        assert_eq!(
            bot_memory_denial(
                &memory_request("C:/AetherData/bots/01J00000000000000000000B01/memory.md"),
                bot_id,
                false,
                data_dir
            ),
            Some("MEMORY_DISABLED")
        );
        assert_eq!(
            bot_memory_denial(&memory_request("src/main.rs"), bot_id, false, data_dir),
            None
        );
    }
}
