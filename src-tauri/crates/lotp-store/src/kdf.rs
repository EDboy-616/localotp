//! scrypt → 256 位主密钥。参数写进信封头并作为 AAD 的一部分，所以将来可以调参而
//! 旧库仍可解（认证不过就等于「参数被改过」）。

use zeroize::Zeroizing;

use crate::error::StoreError;

/// N = 2^LOG_N、r、p。N=2^17 r=8 p=1 → 占用 128·N·r ≈ 128 MiB，单次约 0.2–0.5 秒，
/// 与 Keepassxc 默认档同量级：本机解锁可接受，离线爆破成本高。
pub const LOG_N: u8 = 17;
pub const R: u32 = 8;
pub const P: u32 = 1;
pub const KEY_LEN: usize = 32;
/// 拒绝超过这个内存上界的参数组合（防止有人改文件头把机器打满）。
pub const MAX_MEMORY_MIB: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KdfParams {
    pub name: String,
    /// scrypt 的 N 以 log2 存储，避免文件里出现 131072 这种容易被改动一位的数字。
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
    /// 只给 **debug 构建**用来快速冒烟：N=2^14（8 MiB）。
    /// 参数写进信封头，所以开发期建的库将来照样能解；正式构建永远是 `default()` 的 2^17。
    pub fn dev_default() -> Self {
        KdfParams {
            log_n: 14,
            ..Default::default()
        }
    }

    /// 给用户看的口径。界面上「用了多硬的 KDF」这句话必须来自后端，
    /// 不能在前端写死 2^17 —— 那样 debug 构建就在撒谎。
    pub fn label(&self) -> String {
        format!("{} N=2^{}（约 {} MiB）", self.name, self.log_n, self.memory_mib())
    }

    pub fn memory_mib(&self) -> usize {
        // scrypt 工作内存 ≈ 128 · r · N 字节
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

/// 主口令 → 主密钥。返回 Zeroizing，离开作用域即清零。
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
mod tests {
    use super::*;

    #[test]
    fn 默认参数占用一百多兆内存() {
        assert_eq!(KdfParams::default().memory_mib(), 128);
    }

    #[test]
    fn 同一口令同一盐得到同一密钥且与口令绑定() {
        let salt = [7u8; 16];
        // 测试用小参数（1 MiB 级），别在单测里跑 0.5 秒的正式档位
        let p = KdfParams {
            name: "scrypt".into(),
            log_n: 12,
            r: 8,
            p: 1,
            key_len: 32,
        };
        let a = derive_key("correct horse", &salt, &p).unwrap();
        let b = derive_key("correct horse", &salt, &p).unwrap();
        let c = derive_key("correct horsE", &salt, &p).unwrap();
        assert_eq!(a.as_slice(), b.as_slice());
        assert_ne!(a.as_slice(), c.as_slice());
        assert_eq!(a.len(), 32);
    }

    #[test]
    fn 空口令与短盐一律拒绝() {
        let p = KdfParams {
            log_n: 12,
            ..Default::default()
        };
        assert!(matches!(derive_key("", &[1u8; 16], &p), Err(StoreError::Invalid(_))));
        assert!(matches!(derive_key("x", &[1u8; 8], &p), Err(StoreError::Corrupt(_))));
    }

    #[test]
    fn 改过的内存上界生效() {
        let p = KdfParams {
            name: "scrypt".into(),
            log_n: 30,
            r: 8,
            p: 1,
            key_len: 32,
        };
        assert!(p.memory_mib() > MAX_MEMORY_MIB);
        assert!(matches!(p.to_scrypt(), Err(StoreError::Corrupt(_))));
    }
}
