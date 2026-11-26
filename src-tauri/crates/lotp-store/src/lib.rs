//! LocalOTP 的保管层。
//!
//! 分工：
//! - [`envelope`]：`.lotp` 文件的字节布局与 AES-256-GCM 信封（纯函数，无 IO）。
//! - [`kdf`]：主口令 → 主密钥（scrypt）。
//! - [`store`]：进程内状态机 + 原子落盘 + 错口令限速。
//!
//! 这一层**故意不认识**「条目」长什么样：负载是前端 `src/core/schema.ts` 产出的 JSON，
//! 后端只负责把它变成打不开的字节、以及把字节变回来。

mod envelope;
mod device;
mod error;
mod kdf;
mod store;

pub use envelope::{Header, IV_LEN, MAGIC, SALT_LEN, VERSION};
pub use error::{IpcError, StoreError};
pub use kdf::{KdfParams, KEY_LEN};
pub use store::{
    LocalRecoveryPreview, Status, Store, CLOCK_FILE, DEVICE_FILE, ESCAPE_FILE, RECOVERY_FILE, VAULT_FILE,
};
