// 错误类型与 IPC 错误映射（kind 是前端错误分支依据）。
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {

    #[error("主口令不正确")]
    BadKey,

    #[error("库不存在")]
    Missing,

    #[error("库文件已损坏：{0}")]
    Corrupt(String),

    #[error("库格式版本为 {found}，本程序只支持 {supported}")]
    Version { found: u32, supported: u32 },

    #[error("{0}")]
    Invalid(String),

    #[error("读写文件失败：{context}：{source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },
}

impl StoreError {
    pub fn io(context: impl Into<String>, source: std::io::Error) -> Self {
        StoreError::Io { context: context.into(), source }
    }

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
