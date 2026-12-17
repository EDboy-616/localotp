// scrypt 参数校验与派生（内存上限 1 GiB）。
use zeroize::Zeroizing;

use crate::error::StoreError;

pub const LOG_N: u8 = 17;
pub const R: u32 = 8;
pub const P: u32 = 1;
pub const KEY_LEN: usize = 32;

pub const MAX_MEMORY_MIB: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KdfParams {
    pub name: String,

    pub log_n: u8,
    pub r: u32,
    pub p: u32,
    pub key_len: usize,
}

impl Default for KdfParams {
    fn default() -> Self {
        KdfParams {
            name: "scrypt".into(),
            log_n: LOG_N,
            r: R,
            p: P,
            key_len: KEY_LEN,
        }
    }
}

impl KdfParams {

    pub fn dev_default() -> Self {
        KdfParams {
            log_n: 14,
            ..Default::default()
        }
    }

    pub fn label(&self) -> String {
        format!("{} N=2^{}（约 {} MiB）", self.name, self.log_n, self.memory_mib())
    }

    pub fn memory_mib(&self) -> usize {

        let bytes = 1u64.checked_shl(self.log_n.into())
            .and_then(|n| n.checked_mul(128 * u64::from(self.r))).unwrap_or(u64::MAX);
        usize::try_from(bytes / (1024 * 1024)).unwrap_or(usize::MAX)
    }

    fn to_scrypt(&self) -> Result<scrypt::Params, StoreError> {
        if self.name != "scrypt" {
            return Err(StoreError::Corrupt(format!("未知 KDF：{}", self.name)));
        }
        let mib = self.memory_mib();
        if mib > MAX_MEMORY_MIB {
            return Err(StoreError::Corrupt(format!(
                "KDF 参数要求 {mib} MiB 内存，超过上限 {MAX_MEMORY_MIB} MiB"
            )));
        }
        scrypt::Params::new(self.log_n, self.r, self.p, self.key_len)
            .map_err(|e| StoreError::Corrupt(format!("KDF 参数非法：{e}")))
    }
}

pub fn derive_key(master: &str, salt: &[u8], params: &KdfParams) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    if master.is_empty() {
        return Err(StoreError::Invalid("主口令不能为空".into()));
    }
    if salt.len() < 16 {
        return Err(StoreError::Corrupt(format!("salt 只有 {} 字节", salt.len())));
    }
    let sp = params.to_scrypt()?;
    let mut out = vec![0u8; params.key_len];
    scrypt::scrypt(master.as_bytes(), salt, &sp, &mut out)
        .map_err(|e| StoreError::Corrupt(format!("scrypt 失败：{e}")))?;
    Ok(Zeroizing::new(out))
}

#[cfg(test)]
#[path = "../unit-tests/kdf_tests.rs"]
mod tests;
