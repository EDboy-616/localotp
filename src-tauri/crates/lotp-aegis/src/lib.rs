// Aegis v1 容器：scrypt 口令槽包裹 master key + AES-256-GCM 双层加密。
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use rand::RngCore;
use scrypt::Params as ScryptParams;
use serde_json::{json, Map, Value};
use thiserror::Error;
use zeroize::Zeroizing;

pub const VAULT_VERSION: u64 = 1;

pub const LOG_N: u8 = 15;
pub const R: u32 = 8;
pub const P: u32 = 1;

pub const SALT_LEN: usize = 32;
pub const KEY_LEN: usize = 32;

pub const NONCE_LEN: usize = 12;
pub const TAG_LEN: usize = 16;

pub const MAX_MEMORY_MIB: usize = 1024;

#[derive(Debug, Error)]
pub enum AegisError {

    #[error("口令不对（或口令槽被篡改）")]
    BadPassphrase,

    #[error("备份文件已损坏或被篡改：{0}")]
    Corrupt(String),

    #[error("备份格式不受支持：{0}")]
    Unsupported(String),

    #[error("{0}")]
    Invalid(String),
}

impl AegisError {

    pub fn kind(&self) -> &'static str {
        match self {
            AegisError::BadPassphrase => "bad-passphrase",
            AegisError::Corrupt(_) => "corrupt",
            AegisError::Unsupported(_) => "unsupported",
            AegisError::Invalid(_) => "invalid",
        }
    }
}

fn to_hex(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(TABLE[(b >> 4) as usize] as char);
        s.push(TABLE[(b & 0x0f) as usize] as char);
    }
    s
}

fn hex_to_bytes(s: &str, expect: usize, what: &str) -> Result<Vec<u8>, AegisError> {
    if s.len() != expect * 2 {
        return Err(AegisError::Corrupt(format!(
            "{what} 应为 {expect} 字节的 hex（{expect_chars} 个字符），实际 {} 个字符",
            s.len(),
            expect_chars = expect * 2
        )));
    }
    let mut out = Vec::with_capacity(expect);
    for pair in s.as_bytes().chunks(2) {
        let hi = hex_val(pair[0], what)?;
        let lo = hex_val(pair[1], what)?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_val(c: u8, what: &str) -> Result<u8, AegisError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),

        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(AegisError::Corrupt(format!("{what} 含非 hex 字符"))),
    }
}

fn b64_to_bytes(s: &str, what: &str) -> Result<Vec<u8>, AegisError> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|_| AegisError::Corrupt(format!("{what} 不是合法的带 padding 标准 Base64")))
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut v = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut v);
    v
}

fn random_uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = to_hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn get_str<'a>(map: &'a Map<String, Value>, key: &str, what: &str) -> Result<&'a str, AegisError> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AegisError::Corrupt(format!("{what} 缺失或不是字符串")))
}

pub fn decrypt_db(file_text: &str, passphrase: &str) -> Result<String, AegisError> {

    let root: Value = serde_json::from_str(file_text)
        .map_err(|_| AegisError::Corrupt("容器不是合法 JSON（Aegis v1 是纯 JSON 文本，没有二进制头）".into()))?;
    let obj = root
        .as_object()
        .ok_or_else(|| AegisError::Corrupt("顶层不是 JSON 对象".into()))?;

    let version = obj
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| AegisError::Corrupt("顶层 version 缺失或不是非负整数".into()))?;
    if version != VAULT_VERSION {
        return Err(AegisError::Unsupported(format!(
            "vault 版本 {version} 不受支持（仅 version {VAULT_VERSION}）"
        )));
    }

    let header = obj
        .get("header")
        .and_then(Value::as_object)
        .ok_or_else(|| AegisError::Corrupt("header 缺失或不是对象".into()))?;
    let slots = header.get("slots").ok_or_else(|| AegisError::Corrupt("header.slots 缺失".into()))?;
    let slots = slots
        .as_array()
        .ok_or_else(|| AegisError::Corrupt("header.slots 不是数组（若是 null 双 null 的明文备份，请走明文导入通道）".into()))?;
    let params = header
        .get("params")
        .and_then(Value::as_object)
        .ok_or_else(|| AegisError::Corrupt("header.params 缺失或不是对象".into()))?;
    let db_b64 = obj
        .get("db")
        .and_then(Value::as_str)
        .ok_or_else(|| AegisError::Corrupt("db 不是 Base64 密文字符串".into()))?;

    let db_nonce = hex_to_bytes(get_str(params, "nonce", "header.params.nonce")?, NONCE_LEN, "header.params.nonce")?;
    let db_tag = hex_to_bytes(get_str(params, "tag", "header.params.tag")?, TAG_LEN, "header.params.tag")?;
    let db_cipher = b64_to_bytes(db_b64, "db")?;

    let mut password_slots = 0usize;
    for slot in slots {
        let s = slot
            .as_object()
            .ok_or_else(|| AegisError::Corrupt("slots 里有非对象的槽".into()))?;
        let ty = s
            .get("type")
            .and_then(Value::as_i64)
            .ok_or_else(|| AegisError::Corrupt("槽缺少 type 字段".into()))?;
        match ty {
            1 => {}
            0 | 2 => continue,
            other => {
                return Err(AegisError::Corrupt(format!(
                    "槽类型 {other} 未知（官方对未知槽型直接拒绝，Slot.java:149-150）"
                )))
            }
        }
        password_slots += 1;

        if let Some(db_plain) = try_password_slot(s, passphrase, &db_nonce, &db_tag, &db_cipher)? {
            return Ok(db_plain);
        }
    }

    if password_slots == 0 {
        return Err(AegisError::Invalid(
            "容器里没有可解的口令槽（biometric 槽在桌面端永远解不开；Raw 槽与口令无关）".into(),
        ));
    }
    Err(AegisError::BadPassphrase)
}

fn try_password_slot(
    slot: &Map<String, Value>,
    passphrase: &str,
    db_nonce: &[u8],
    db_tag: &[u8],
    db_cipher: &[u8],
) -> Result<Option<String>, AegisError> {

    let salt_hex = get_str(slot, "salt", "口令槽 salt")?;
    let key_hex = get_str(slot, "key", "口令槽 key")?;
    let kp = slot
        .get("key_params")
        .and_then(Value::as_object)
        .ok_or_else(|| AegisError::Corrupt("口令槽 key_params 缺失或不是对象".into()))?;
    let nonce = hex_to_bytes(get_str(kp, "nonce", "key_params.nonce")?, NONCE_LEN, "key_params.nonce")?;
    let tag = hex_to_bytes(get_str(kp, "tag", "key_params.tag")?, TAG_LEN, "key_params.tag")?;
    let salt = hex_to_bytes(salt_hex, SALT_LEN, "salt")?;
    let wrapped = hex_to_bytes(key_hex, KEY_LEN, "key")?;

    let n = slot
        .get("n")
        .and_then(Value::as_u64)
        .ok_or_else(|| AegisError::Corrupt("口令槽 n 缺失或不是非负整数".into()))?;
    let r = slot
        .get("r")
        .and_then(Value::as_u64)
        .ok_or_else(|| AegisError::Corrupt("口令槽 r 缺失或不是非负整数".into()))?;
    let p = slot
        .get("p")
        .and_then(Value::as_u64)
        .ok_or_else(|| AegisError::Corrupt("口令槽 p 缺失或不是非负整数".into()))?;
    let sp = scrypt_params(n, r, p)?;

    let slot_key = derive_slot_key(passphrase.as_bytes(), &salt, sp)?;
    let master = match unwrap_master(&slot_key, &nonce, &wrapped, &tag) {
        Some(m) => Zeroizing::new(m),
        None => return Ok(None),
    };

    let mut db_with_tag = Vec::with_capacity(db_cipher.len() + db_tag.len());
    db_with_tag.extend_from_slice(db_cipher);
    db_with_tag.extend_from_slice(db_tag);
    let plain = Aes256Gcm::new_from_slice(&master)
        .map_err(|e| AegisError::Invalid(format!("master key 长度异常：{e}")))?
        .decrypt(
            Nonce::from_slice(db_nonce),
            Payload {
                msg: db_with_tag.as_slice(),
                aad: b"",
            },
        )
        .map_err(|_| {
            AegisError::Corrupt("db 密文认证失败（口令槽解开了，但 db 内容被篡改或损坏）".to_string())
        })?;

    String::from_utf8(plain)
        .map(Some)
        .map_err(|_| AegisError::Corrupt("db 明文不是合法 UTF-8".into()))
}

fn scrypt_params(n: u64, r: u64, p: u64) -> Result<ScryptParams, AegisError> {

    if n < 2 || (n & (n - 1)) != 0 {
        return Err(AegisError::Corrupt(format!("口令槽 n={n} 不是合法的 2 的幂")));
    }
    let log_n = n.trailing_zeros() as u8;
    if r == 0 || r > u32::MAX as u64 || p == 0 || p >= u32::MAX as u64 {
        return Err(AegisError::Corrupt(format!("口令槽 r={r} / p={p} 超出合法范围")));
    }

    let mem = 128u64
        .checked_mul(r)
        .and_then(|x| x.checked_mul(n))
        .ok_or_else(|| AegisError::Corrupt("口令槽 n/r/p 组合的内存需求溢出".into()))?;
    let limit = (MAX_MEMORY_MIB as u64) * 1024 * 1024;
    if mem > limit {
        return Err(AegisError::Corrupt(format!(
            "口令槽 n/r/p 要求 {} MiB 内存，超过上限 {MAX_MEMORY_MIB} MiB",
            mem / (1024 * 1024)
        )));
    }
    ScryptParams::new(log_n, r as u32, p as u32, KEY_LEN)
        .map_err(|e| AegisError::Corrupt(format!("scrypt 参数非法：{e}")))
}

fn derive_slot_key(password: &[u8], salt: &[u8], sp: ScryptParams) -> Result<Zeroizing<Vec<u8>>, AegisError> {
    let mut out = vec![0u8; KEY_LEN];
    scrypt::scrypt(password, salt, &sp, &mut out).map_err(|e| AegisError::Corrupt(format!("scrypt 失败：{e}")))?;
    Ok(Zeroizing::new(out))
}

fn unwrap_master(slot_key: &[u8], nonce: &[u8], wrapped: &[u8], tag: &[u8]) -> Option<Vec<u8>> {
    let mut data = Vec::with_capacity(wrapped.len() + tag.len());
    data.extend_from_slice(wrapped);
    data.extend_from_slice(tag);
    let cipher = Aes256Gcm::new_from_slice(slot_key).ok()?;
    let plain = cipher
        .decrypt(Nonce::from_slice(nonce), Payload { msg: data.as_slice(), aad: b"" })
        .ok()?;
    Some(plain)
}

pub fn encrypt_db(db_text: &str, passphrase: &str) -> Result<String, AegisError> {
    if passphrase.is_empty() {
        return Err(AegisError::Invalid("口令不能为空".into()));
    }
    let master = Zeroizing::new(random_bytes(KEY_LEN));
    let salt = random_bytes(SALT_LEN);
    let nonce_slot = random_bytes(NONCE_LEN);
    let nonce_db = random_bytes(NONCE_LEN);

    let sp = ScryptParams::new(LOG_N, R, P, KEY_LEN)
        .map_err(|e| AegisError::Invalid(format!("scrypt 参数非法：{e}")))?;
    let slot_key = derive_slot_key(passphrase.as_bytes(), &salt, sp)?;
    let cipher = Aes256Gcm::new_from_slice(&slot_key)
        .map_err(|e| AegisError::Invalid(format!("槽密钥长度异常：{e}")))?;
    let wrapped_all = cipher
        .encrypt(Nonce::from_slice(&nonce_slot), Payload { msg: &master[..], aad: b"" })
        .map_err(|e| AegisError::Invalid(format!("包裹 master key 失败：{e}")))?;
    let (wrapped, tag_slot) = split_tag(&wrapped_all)?;

    let db_cipher = Aes256Gcm::new_from_slice(&master)
        .map_err(|e| AegisError::Invalid(format!("master key 长度异常：{e}")))?
        .encrypt(
            Nonce::from_slice(&nonce_db),
            Payload {
                msg: db_text.as_bytes(),
                aad: b"",
            },
        )
        .map_err(|e| AegisError::Invalid(format!("加密 db 失败：{e}")))?;
    let (db_body, tag_db) = split_tag(&db_cipher)?;

    let container = json!({
        "version": VAULT_VERSION,
        "header": {
            "slots": [{
                "type": 1,
                "uuid": random_uuid_v4(),
                "key": to_hex(&wrapped),
                "key_params": { "nonce": to_hex(&nonce_slot), "tag": to_hex(&tag_slot) },
                "n": 1u64 << LOG_N,
                "r": R,
                "p": P,
                "salt": to_hex(&salt),
                "repaired": false,
                "is_backup": true,
            }],
            "params": { "nonce": to_hex(&nonce_db), "tag": to_hex(&tag_db) },
        },
        "db": base64::engine::general_purpose::STANDARD.encode(&db_body),
    });
    Ok(serde_json::to_string(&container).map_err(|e| AegisError::Invalid(format!("容器序列化失败：{e}")))?)
}

fn split_tag(cipher_with_tag: &[u8]) -> Result<(&[u8], &[u8]), AegisError> {
    if cipher_with_tag.len() < TAG_LEN {
        return Err(AegisError::Corrupt("密文长度不足（连 tag 都放不下）".into()));
    }
    let at = cipher_with_tag.len() - TAG_LEN;
    Ok((&cipher_with_tag[..at], &cipher_with_tag[at..]))
}
