//! 存储层的错误种类。`kind` 字段是给前端映射用的稳定契约（TS 侧 `UnlockErrorKind`
//! 一一对应），message 面向人类，不参与判定。

use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    /// 口令不对，或文件被篡改导致认证标签校验失败（两者在 AES-GCM 下不可区分，
    /// 也不该区分：都不给任何部分解密结果）。
    #[error("主口令不正确")]
    BadKey,

    /// 还没有库（首启状态）。
    #[error("库不存在")]
    Missing,

    /// 文件结构坏了 / base64 解不开 / 长度对不上。
    #[error("库文件已损坏：{0}")]
    Corrupt(String),

    /// 版本比本程序新（多半是别的机器或未来版本写的）。
    #[error("库格式版本为 {found}，本程序只支持 {supported}")]
    Version { found: u32, supported: u32 },

    /// 参数级错误（空主口令、负载不是合法 JSON 等）。
    #[error("{0}")]
    Invalid(String),

    // 注：错口令的惩罚是「让这次尝试慢下来」（见 store.rs 的 throttle），
    // 不是一种错误种类 —— 正确的口令任何时候都进得去。

    #[error("读写文件失败：{context}：{source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },
}

impl StoreError {
    /// 与前端 `unlockErrorKind()` 认的字符串保持一致。
    pub fn kind(&self) -> &'static str {
        match self {
            StoreError::BadKey => "bad-key",
            StoreError::Missing => "missing",
            StoreError::Corrupt(_) => "corrupt",
            StoreError::Version { .. } => "version",
            StoreError::Invalid(_) => "invalid",
            StoreError::Io { .. } => "io",
        }
    }
}

/// 跨 IPC 边界传给前端的错误载荷。
#[derive(serde::Serialize)]
pub struct IpcError {
    pub kind: &'static str,
    pub message: String,
}

impl From<StoreError> for IpcError {
    fn from(e: StoreError) -> Self {
        IpcError {
            kind: e.kind(),
            message: e.to_string(),
        }
    }
}
