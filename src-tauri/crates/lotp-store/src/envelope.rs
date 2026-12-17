// 信封：MAGIC(8)||ver(1)||aadLen||aad||cipherLen||cipher||tag(16)；AAD 全量参与 AES-256-GCM 认证。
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

const TAG_LEN: usize = 16;
const PREFIX_LEN: usize = 5 + 4 + 4;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Header {
    pub format: String,

    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub device: bool,
    pub kdf: KdfParams,

    pub salt: String,
    pub iv: String,
    pub created: u64,
    pub updated: u64,
}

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

pub fn inspect(bytes: &[u8]) -> Result<(u32, Header), StoreError> {
    let (version, header, _) = inspect_envelope(bytes)?;
    Ok((version, header))
}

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

    serde_json::from_slice::<serde_json::Value>(&out)
        .map_err(|e| StoreError::Corrupt(format!("解密结果不是合法 JSON：{e}")))?;
    Ok(out)
}

#[cfg(test)]
#[path = "../unit-tests/envelope_tests.rs"]
mod tests;
