use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Diagnostic status
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticStatus {
    Pass,
    Fail,
    Warning,
}

/// Individual diagnostic item result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticItem {
    pub status: DiagnosticStatus,
    /// Chinese fallback retained for older frontends and exported reports.
    pub message: String,
    /// Stable, language-independent identifier for `message`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Interpolation values for the localized message. Values are data, not
    /// translated sentences (for example a gateway address or latency).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub details: Value,
    pub duration_ms: u64,
}

impl DiagnosticItem {
    /// Construct an item without a localization code. This is useful when
    /// reading legacy data and in tests; production checks use `with_code`.
    pub fn new(
        status: DiagnosticStatus,
        message: impl Into<String>,
        details: Value,
        duration_ms: u64,
    ) -> Self {
        Self {
            status,
            message: message.into(),
            code: None,
            params: None,
            details,
            duration_ms,
        }
    }

    /// Attach a stable localization code and its interpolation parameters.
    pub fn with_code(mut self, code: impl Into<String>, params: Value) -> Self {
        self.code = Some(code.into());
        self.params = Some(params);
        self
    }
}

/// Repair action type
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum RepairType {
    #[serde(rename = "reset_network_stack")]
    ResetNetworkStack,
    #[serde(rename = "switch_dns")]
    SwitchDNS,
    #[serde(rename = "restore_auto_dns")]
    RestoreAutoDNS,
    #[serde(rename = "toggle_ipv6")]
    ToggleIPv6,
    #[serde(rename = "disconnect_abnormal")]
    DisconnectAbnormal,
    #[serde(rename = "release_renew_ip")]
    ReleaseRenewIP,
    #[serde(rename = "flush_dns_cache")]
    FlushDNSCache,
    #[serde(rename = "reset_adapter")]
    ResetAdapter,
    #[serde(rename = "restart_network_service")]
    RestartNetworkService,
}

/// How disruptive a repair is; recommendations are ordered safest first.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum RepairRisk {
    /// No connectivity interruption (e.g. flushing a cache).
    Low,
    /// Brief interruption or a persistent but reversible setting change.
    Medium,
    /// Needs admin rights and may drop the connection or require a reboot.
    High,
}

/// Recommended repair action
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepairAction {
    pub action_type: RepairType,
    /// Chinese fallbacks retained for compatibility with older frontends.
    pub name: String,
    pub description: String,
    /// Stable localization code for the name and description. It mirrors
    /// `action_type` today, but keeps the localization contract explicit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub priority: u8, // 1-10, lower is higher priority
    pub estimated_time_seconds: u64,
    pub risk: RepairRisk,
}

/// Whether a quick-fix type is implemented on the running platform.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepairCapability {
    pub fix_type: String,
    pub supported: bool,
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
}

/// A non-automated diagnostic hint with a stable localization code.
/// `DiagnosticResult.hints` remains as the legacy string-only representation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticHint {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub message: String,
}

impl DiagnosticHint {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            params: None,
            message: message.into(),
        }
    }
}

/// Structured rejection returned by `apply_quick_fix`.
///
/// Tauri serializes this object as the command rejection payload. `detail`
/// deliberately contains the original OS/command output and is not translated.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepairError {
    pub code: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl RepairError {
    pub fn new(code: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            detail: detail.into(),
            params: None,
        }
    }

    pub fn with_params(mut self, params: Value) -> Self {
        self.params = Some(params);
        self
    }
}

/// Complete diagnostic result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticResult {
    pub overall_status: DiagnosticStatus,
    pub network_connectivity: DiagnosticItem,
    pub ip_configuration: DiagnosticItem,
    pub dns_resolution: DiagnosticItem,
    pub network_quality: DiagnosticItem,
    /// Keys of the checks whose status is not `pass`
    /// (`network_connectivity`, `ip_configuration`, `dns_resolution`,
    /// `network_quality`). This, not `recommendations.len()`, is the number
    /// of problems found.
    pub problem_checks: Vec<String>,
    pub recommendations: Vec<RepairAction>,
    /// Legacy string-only guidance, retained for older frontends and reports.
    pub hints: Vec<String>,
    /// Structured guidance used by the localized frontend.
    #[serde(default)]
    pub hint_items: Vec<DiagnosticHint>,
    pub timestamp: i64,
}
