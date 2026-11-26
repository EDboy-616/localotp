//! `.lotp` 信封 v1 的编解码（纯函数，不落盘，便于单测）。
//!
//! 文件布局（整数一律小端）：
//!
//! ```text
//! MAGIC   b"LOTP1"      5 字节
//! version u32           4 字节（当前 = 1）
//! hlen    u32           4 字节
//! header  JSON(UTF-8)   hlen 字节   ← 明文：KDF 参数 / salt / iv / 时间戳
//! blen    u64           8 字节
//! body    ...           AES-256-GCM 的密文，认证标签按 aead crate 的通行格式附在尾部
//! ```
//!
//! **AAD = MAGIC‖version‖hlen‖header**。改动版本号、KDF 参数、salt、iv、时间戳里的任何
//! 一个字节，标签校验都会失败 —— 这就是对「降级攻击」（把 N 改小、把 iv 换掉）的防线：
//! 改了就解不开，而不是解开后悄悄用弱参数继续跑。
//!
//! body 解密后是 `{format, version, entries, settings, ...}` 的 UTF-8 JSON。语义由前端
//! `src/core/schema.ts` 负责，本 crate 只把它当不透明字节，所以库格式的权威定义只有一处。

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use zeroize::Zeroizing;

use crate::error::StoreError;
use crate::kdf::KdfParams;

pub const MAGIC: &[u8; 5] = b"LOTP1";
pub const VERSION: u32 = 1;
pub const SALT_LEN: usize = 16;
pub const IV_LEN: usize = 12;
/// aead 通行格式：标签附在密文尾部。
const TAG_LEN: usize = 16;
const PREFIX_LEN: usize = 5 + 4 + 4;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Header {
    pub format: String,
    /// 设备托管的随机口令。旧库和便携快照均省略此字段；它与 salt 一起受 AAD 认证。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub device: bool,
    pub kdf: KdfParams,
    /// salt 不是秘密：它只保证「同一口令在不同库上派生出不同密钥」。
    pub salt: String,
    pub iv: String,
    pub created: u64,
    pub updated: u64,
}

/// 已解析、未解密的文件。
pub struct Sealed {
    pub header: Header,
    aad: Vec<u8>,
    body: Vec<u8>,
}

pub fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn b64decode(s: &str, expect: usize, what: &str) -> Result<Vec<u8>, StoreError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| StoreError::Corrupt(format!("{what} 不是合法 base64：{e}")))?;
    if bytes.len() != expect {
        return Err(StoreError::Corrupt(format!(
            "{what} 长度应为 {expect} 字节，实际 {}",
            bytes.len()
        )));
    }
    Ok(bytes)
}

fn build_aad(version: u32, header_bytes: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(PREFIX_LEN + header_bytes.len());
    aad.extend_from_slice(MAGIC);
    aad.extend_from_slice(&version.to_le_bytes());
    aad.extend_from_slice(&(header_bytes.len() as u32).to_le_bytes());
    aad.extend_from_slice(header_bytes);
    aad
}

/// 新库的文件头（salt / iv 由调用方用 CSPRNG 生成）。
pub fn new_header(now_ms: u64, salt: &[u8], iv: &[u8], kdf: KdfParams) -> Header {
    Header {
        format: "localotp".into(),
        device: false,
        kdf,
        salt: b64(salt),
        iv: b64(iv),
        created: now_ms,
        updated: now_ms,
    }
}

/// 加密 → 整份文件字节。每次写入都应换新 iv（见 `store.rs`）。
pub fn seal(key: &[u8], header: &Header, plaintext: &[u8]) -> Result<Vec<u8>, StoreError> {
    let header_bytes =
        serde_json::to_vec(header).map_err(|e| StoreError::Invalid(format!("无法序列化文件头：{e}")))?;
    let aad = build_aad(VERSION, &header_bytes);
    let iv = b64decode(&header.iv, IV_LEN, "iv")?;

    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| StoreError::Invalid(format!("主密钥长度不对：{e}")))?;
    let body = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|e| StoreError::Invalid(format!("加密失败：{e}")))?;

    let mut out = Vec::with_capacity(aad.len() + 8 + body.len());
    out.extend_from_slice(&aad);
    out.extend_from_slice(&(body.len() as u64).to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

fn inspect_envelope(bytes: &[u8]) -> Result<(u32, Header, usize), StoreError> {
    if bytes.len() < PREFIX_LEN + 8 + TAG_LEN {
        return Err(StoreError::Corrupt("文件太短，不像是一个 .lotp 库".into()));
    }
    if &bytes[..MAGIC.len()] != &MAGIC[..] {
        return Err(StoreError::Corrupt("魔数不匹配：这不是 LocalOTP 的库文件".into()));
    }
    let version = u32::from_le_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]);
    if version > VERSION {
        return Err(StoreError::Version {
            found: version,
            supported: VERSION,
        });
    }
    let hlen = u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
    if hlen > bytes.len() - PREFIX_LEN - 8 - TAG_LEN {
        return Err(StoreError::Corrupt("文件被截断".into()));
    }
    let aad_len = PREFIX_LEN + hlen;
    let header: Header = serde_json::from_slice(&bytes[PREFIX_LEN..aad_len])
        .map_err(|e| StoreError::Corrupt(format!("文件头不是合法 JSON：{e}")))?;
    if header.format != "localotp" {
        return Err(StoreError::Corrupt(format!(
            "format = {}，不是 localotp",
            header.format
        )));
    }
    if header.kdf.key_len != crate::kdf::KEY_LEN {
        return Err(StoreError::Corrupt(format!(
            "主密钥长度声明为 {}，本程序只用 {}",
            header.kdf.key_len,
            crate::kdf::KEY_LEN
        )));
    }
    // 头部声明的 log_n 决定要分配多少内存；先把明显离谱的挡在派生之前。
    let mib = header.kdf.memory_mib();
    if mib > crate::kdf::MAX_MEMORY_MIB {
        return Err(StoreError::Corrupt(format!(
            "文件头声明的 KDF 需要 {mib} MiB，超过上限 {} MiB",
            crate::kdf::MAX_MEMORY_MIB
        )));
    }

    let mut len_buf = [0u8; 8];
    len_buf.copy_from_slice(&bytes[aad_len..aad_len + 8]);
    let blen = u64::from_le_bytes(len_buf);
    let body_start = aad_len + 8;
    if (bytes.len() - body_start) as u64 != blen {
        return Err(StoreError::Corrupt(format!(
            "密文长度对不上：声明 {blen}，实际 {}",
            bytes.len() - body_start
        )));
    }
    Ok((version, header, aad_len))
}

/// 验证文件结构并读取头部，跳过密文字节的复制。
pub fn inspect(bytes: &[u8]) -> Result<(u32, Header), StoreError> {
    let (version, header, _) = inspect_envelope(bytes)?;
    Ok((version, header))
}

/// 解析文件（不解密、不校验口令）。
pub fn unseal(bytes: &[u8]) -> Result<Sealed, StoreError> {
    let (_, header, aad_len) = inspect_envelope(bytes)?;
    Ok(Sealed {
        header,
        aad: bytes[..aad_len].to_vec(),
        body: bytes[aad_len + 8..].to_vec(),
    })
}

impl Sealed {
    pub fn salt(&self) -> Result<Vec<u8>, StoreError> {
        b64decode(&self.header.salt, SALT_LEN, "salt")
    }
}

/// 解密。认证不过一律 `BadKey` —— 不区分「口令错」与「文件被改」，也不给部分结果。
pub fn open(key: &[u8], sealed: &Sealed) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let iv = b64decode(&sealed.header.iv, IV_LEN, "iv")?;
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| StoreError::Invalid(format!("主密钥长度不对：{e}")))?;
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &sealed.body[..],
                aad: &sealed.aad[..],
            },
        )
        .map_err(|_| StoreError::BadKey)?;
    let out = Zeroizing::new(plain);
    // 到这里 key 已经对了，所以不是 JSON 就是真坏了。
    serde_json::from_slice::<serde_json::Value>(&out)
        .map_err(|e| StoreError::Corrupt(format!("解密结果不是合法 JSON：{e}")))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> Vec<u8> {
        (0..32).collect()
    }

    fn header(salt: &[u8], iv: &[u8]) -> Header {
        new_header(1_700_000_000_000, salt, iv, KdfParams::default())
    }

    const PLAIN: &str = r#"{"format":"localotp","version":1,"entries":[],"settings":{}}"#;

    #[test]
    fn 加密解密往返一致() {
        let bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let sealed = unseal(&bytes).unwrap();
        assert_eq!(inspect(&bytes).unwrap().0, VERSION);
        assert_eq!(&sealed.salt().unwrap(), &[1u8; 16]);
        let out = open(&key(), &sealed).unwrap();
        assert_eq!(out.as_slice(), PLAIN.as_bytes());
    }

    #[test]
    fn 错口令解不开() {
        let bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let sealed = unseal(&bytes).unwrap();
        let wrong = (32..64).collect::<Vec<u8>>();
        assert!(matches!(open(&wrong, &sealed), Err(StoreError::BadKey)));
    }

    #[test]
    fn 改任何一个字节都被标签拦下() {
        let good = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        // 头部、长度字段、密文、尾部标签各挑一处
        for pos in [
            PREFIX_LEN + 3,
            good.len() - 1,
            good.len() - 20,
            PREFIX_LEN + 200,
        ] {
            if pos >= good.len() {
                continue;
            }
            let mut bad = good.clone();
            bad[pos] ^= 0x01;
            match unseal(&bad) {
                Ok(s) => assert!(
                    matches!(open(&key(), &s), Err(StoreError::BadKey)),
                    "位置 {pos} 的改动竟然解开了"
                ),
                Err(e) => assert!(
                    matches!(
                        e,
                        StoreError::Corrupt(_) | StoreError::Version { .. }
                    ),
                    "位置 {pos} 出现了意外错误：{e:?}"
                ),
            }
        }
    }

    #[test]
    fn 只改文件头里的_scrypt_参数想降级会直接解不开() {
        // 攻击场景：把文件里的 log_n 从 17 改成 10（派生便宜 128 倍），指望程序照弱参数解开。
        // 实际：N 在 AAD 里 → 标签必然不过 → BadKey。
        let good = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let needle = b"\"log_n\":17";
        let haystack = &mut good[PREFIX_LEN..].to_vec();
        let pos = haystack
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("header 里应能找到 \"log_n\":17");
        haystack[pos + needle.len() - 1] = b'0'; // 17 → 10
        let mut tampered = good[..PREFIX_LEN].to_vec();
        tampered.extend_from_slice(haystack);

        let sealed = unseal(&tampered).expect("header 仍是合法 JSON，解析这一步不该失败");
        assert_eq!(sealed.header.kdf.log_n, 10);
        assert!(
            matches!(open(&key(), &sealed), Err(StoreError::BadKey)),
            "降级尝试必须解不开，而不是悄悄用弱参数继续"
        );
    }

    #[test]
    fn 版本号高于本程序时拒绝而不是硬解() {
        let mut bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        bytes[5] = 2;
        assert!(matches!(
            unseal(&bytes),
            Err(StoreError::Version {
                found: 2,
                supported: 1
            })
        ));
    }

    #[test]
    fn 非本库文件被魔数拒绝() {
        assert!(matches!(
            unseal(b"PK\x03\x04 something else entirely here"),
            Err(StoreError::Corrupt(_))
        ));
    }

    #[test]
    fn 长度字段与实际不符时报损坏而不是越界() {
        let mut bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let aad_len = PREFIX_LEN + u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
        bytes[aad_len] = 250; // blen 低位改大
        assert!(matches!(unseal(&bytes), Err(StoreError::Corrupt(_))));
    }

    #[test]
    fn 同一输入是纯函数() {
        let h = header(&[1u8; 16], &[2u8; 12]);
        assert_eq!(
            seal(&key(), &h, PLAIN.as_bytes()).unwrap(),
            seal(&key(), &h, PLAIN.as_bytes()).unwrap()
        );
    }
}
