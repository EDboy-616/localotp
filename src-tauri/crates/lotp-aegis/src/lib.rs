//! lotp-aegis —— Aegis 官方备份格式（v1）的容器加解密。
//!
//! 【职责边界】这里只有容器层的密码学：整份 Aegis 容器文本 + 口令 进，内层 db JSON 文本 出
//! （`decrypt_db`）；反过来是 `encrypt_db`。条目的语义（type/info/digits…）由前端
//! `src/core/schema.ts` 与 `src/core/aegis.ts` 负责，本 crate 见到的 db 永远是一段不透明文本 ——
//! 与 `lotp-store`「后端只认 JSON 字符串」同一条不变量。
//!
//! 【口径出处】逐条来自官方 master 源码与文档（行号即官方 master），与 `src/core/aegis.ts`
//! 的 `AegisVaultPort` 接口注释、`tests/aegis-node-port.mjs` 的 node 第二实现三方对齐：
//! - 容器：顶层 `{version, header:{slots,params}, db}`，纯 UTF-8 JSON 文本；无 magic、无压缩
//!   （docs/vault.md L99、vault/VaultFile.java:39-49）。加密容器的 db 是 Base64 密文**字符串**、
//!   不含 tag（tag 在 header.params.tag；VaultFile.java:69-73）。
//! - KDF：scrypt，口令取**精确 UTF-8 字节**（CryptoUtils.toBytes，CryptoUtils.java:124-130），
//!   salt=32B 随机（CryptoUtils.java:113-115）、dkLen=32B；N=2^15、r=8、p=1（vault.md L49-53、
//!   CryptoUtils.java:32-37）—— 这是文件格式规定的口径，读写两侧都必须遵守，不存在「便宜档」。
//! - 双层 AES-256-GCM：key=32B、nonce=12B、tag=16B（CryptoUtils.java:27-30）。第 1 层口令派生
//!   槽密钥包 master key，第 2 层 master key 解 db 密文；两层 AAD=null（docs/decrypt.py:64/82 ——
//!   header 不受认证保护，vault.md L89-91 明说「The rest of the file is not」）。
//! - 编码：slot.salt / slot.key / slot.key_params.{nonce,tag} / header.params.{nonce,tag} 全部
//!   **小写 hex**（官方 Slot.toJson / CryptParameters.toJson 用 Hex.encode，encoding/Hex.java:21；
//!   官方加密样例实测 salt/key=64 hex、nonce/tag=24/32 hex）；仅 db 为带 padding 的标准 Base64。
//! - 槽：type 0x00 Raw / 0x01 Password / 0x02 Biometric（Slot.java:29-31）；未知槽型官方直接抛错
//!   （Slot.java:149-150）。biometric 槽的包裹密钥在 Android KeyStore 里，桌面端永远解不开 → 跳过；
//!   Raw 槽与口令无关 → 跳过。`repaired` / `is_backup` 是 vault.md 未记载但代码会写出的字段，
//!   官方用 optBoolean 容缺省（Slot.java:142-143）；**is_backup 不参与过滤** —— 官方加密导出可能
//!   只含 backup 槽（VaultRepository.java:166-169 + SlotList.java:80-95）。多口令槽逐个尝试。
//! - encrypt_db 产物口径：单 PasswordSlot（type=1、is_backup=true、repaired=false）、N=2^15/r=8/p=1。
//! - 已知边界（如实写入 UI，不假装）：口令以 String 过 IPC 与 vault_unlock 同款；旧版 Aegis 对
//!   >64 UTF-8 字节口令有 toBytesOld 修复口径（PasswordSlotDecryptTask.java:52-65、
//!   CryptoUtils.java:132-137），本 crate **不实现** —— 解不开旧版超长口令 vault 时会如实报
//!   口令不对，而不是假装解开。
//!
//! 【泄密纪律】错误信息只报位置与原因，绝不回显口令或 db 内容。

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use rand::RngCore;
use scrypt::Params as ScryptParams;
use serde_json::{json, Map, Value};
use thiserror::Error;
use zeroize::Zeroizing;

/// 官方 VaultFile.java:17 `public static final byte VERSION = 1`；fromJson 对 >1 直接拒绝。
pub const VAULT_VERSION: u64 = 1;
/// encrypt_db 产出档 = 官方当前口径（vault.md L49-53、CryptoUtils.java:32-37）。
pub const LOG_N: u8 = 15;
pub const R: u32 = 8;
pub const P: u32 = 1;
/// salt=32B（CryptoUtils.java:113-115 generateSalt）、master key=32B（CryptoUtils.java:28）。
pub const SALT_LEN: usize = 32;
pub const KEY_LEN: usize = 32;
/// nonce=12B、tag=16B（CryptoUtils.java:27-30）。
pub const NONCE_LEN: usize = 12;
pub const TAG_LEN: usize = 16;
/// 拒绝超过这个内存上界的槽内 n/r/p（防止有人改文件头把机器打满；同 lotp-store kdf.rs 的守卫）。
pub const MAX_MEMORY_MIB: usize = 1024;

#[derive(Debug, Error)]
pub enum AegisError {
    /// 口令不对，或口令槽被篡改 —— 与 lotp-store 的 BadKey 同一条不可区分原则：都不给任何部分结果。
    #[error("口令不对（或口令槽被篡改）")]
    BadPassphrase,
    /// 文件结构坏了 / hex、base64 解不开 / 长度对不上 / 认证失败。
    #[error("备份文件已损坏或被篡改：{0}")]
    Corrupt(String),
    /// 版本比本程序支持的新。
    #[error("备份格式不受支持：{0}")]
    Unsupported(String),
    /// 参数级错误（空口令、容器里没有可用的口令槽等）。
    #[error("{0}")]
    Invalid(String),
}

impl AegisError {
    /// 与 lotp-store 的 `IpcError.kind` 同一条稳定契约（前端 platform.ts 的 kind 映射认它）。
    pub fn kind(&self) -> &'static str {
        match self {
            AegisError::BadPassphrase => "bad-passphrase",
            AegisError::Corrupt(_) => "corrupt",
            AegisError::Unsupported(_) => "unsupported",
            AegisError::Invalid(_) => "invalid",
        }
    }
}

// ————————————————————————————————————————————————————————————
// 小工具：hex / base64 / uuid / 随机数
// ————————————————————————————————————————————————————————————

fn to_hex(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef"; // Hex.java:21 口径：一律小写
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
    let chars: Vec<u8> = s.as_bytes().to_vec();
    for pair in chars.chunks(2) {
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
        // 官方 Hex.java 解码大小写都认，读侧保持同宽；写侧永远小写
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

/// 官方条目/槽的 uuid 是 v4（VaultEntry.java:80-84）。不引 uuid crate：按 RFC 4122 §4.4 自己置位。
fn random_uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 10
    to_hex(&b[..])
        .chars()
        .enumerate()
        .fold(String::new(), |acc, (i, c)| {
            if i == 8 || i == 12 || i == 16 || i == 20 {
                format!("{acc}-{c}")
            } else {
                format!("{acc}{c}")
            }
        })
}

fn get_str<'a>(map: &'a Map<String, Value>, key: &str, what: &str) -> Result<&'a str, AegisError> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AegisError::Corrupt(format!("{what} 缺失或不是字符串")))
}

// ————————————————————————————————————————————————————————————
// 解密
// ————————————————————————————————————————————————————————————

/// 整份 Aegis 加密容器文本 + 口令 → 内层 db JSON 文本。
///
/// 明文备份（header.slots 与 header.params 同时为 null）不是本命令的业务：前端
/// `classifyAegis` 会分流到明文解析器，这里遇到非数组 slots 会显式报错指路。
pub fn decrypt_db(file_text: &str, passphrase: &str) -> Result<String, AegisError> {
    // serde_json 的报错只含行列号不含内容，但这里仍整体丢弃，统一用固定文案（泄密纪律）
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

    // 槽分类：type=1（Password）逐个试；type=0（Raw）/2（biometric）跳过；未知类型官方直接拒绝
    // （Slot.java:149-150）→ 这里 Corrupt。is_backup 不参与过滤（VaultRepository.java:166-169）。
    let mut password_slots = 0usize;
    let mut failed_slots = 0usize;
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
        failed_slots += 1;
    }

    if password_slots == 0 {
        return Err(AegisError::Invalid(
            "容器里没有可解的口令槽（biometric 槽在桌面端永远解不开；Raw 槽与口令无关）".into(),
        ));
    }
    let _ = failed_slots;
    Err(AegisError::BadPassphrase)
}

/// 试一个 Password 槽：解开 → 返回 db 明文（`Ok(Some)`）；口令不对/槽认证失败 → `Ok(None)`；
/// 文件形状或参数问题 → `Err(Corrupt)`。绝不回显口令与 db 内容。
fn try_password_slot(
    slot: &Map<String, Value>,
    passphrase: &str,
    db_nonce: &[u8],
    db_tag: &[u8],
    db_cipher: &[u8],
) -> Result<Option<String>, AegisError> {
    // repaired / is_backup：官方 optBoolean 容缺省（Slot.java:142-143），只读不判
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

    // 槽内 n/r/p：读槽内值但守内存上界（vault.md L49-53 的官方样例即 32768/8/1）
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

    // 第 1 层：口令（精确 UTF-8 字节，CryptoUtils.toBytes）→ scrypt → 槽密钥 → 解包 master key
    let slot_key = derive_slot_key(passphrase.as_bytes(), &salt, sp)?;
    let master = match unwrap_master(&slot_key, &nonce, &wrapped, &tag) {
        Some(m) => Zeroizing::new(m),
        None => return Ok(None), // 错口令与口令槽被篡改在 GCM 下不可区分，统一当口令不对
    };

    // 第 2 层：master key 解 db（两层 AAD=null，decrypt.py:64/82）。容器里 db 与 tag 分开存
    // （VaultFile.java:69-73），喂给 aead crate 前要按通行格式拼回密文‖tag
    let mut db_with_tag = Vec::with_capacity(db_cipher.len() + db_tag.len());
    db_with_tag.extend_from_slice(db_cipher);
    db_with_tag.extend_from_slice(db_tag);
    let plain = Aes256Gcm::new_from_slice(&master)
        .map_err(|e| AegisError::Invalid(format!("master key 长度异常：{e}")))?
        .decrypt(
            Nonce::from_slice(db_nonce),
            Payload {
                msg: db_with_tag.as_slice(),
                aad: b"", // AAD=null 的等价写法：空 aad
            },
        )
        .map_err(|_| {
            AegisError::Corrupt("db 密文认证失败（口令槽解开了，但 db 内容被篡改或损坏）".to_string())
        })?;

    String::from_utf8(plain)
        .map(Some)
        .map_err(|_| AegisError::Corrupt("db 明文不是合法 UTF-8".into()))
}

/// n/r/p → scrypt::Params，带 1024 MiB 内存上界（同 kdf.rs 的守卫）。n 必须是 2 的幂。
fn scrypt_params(n: u64, r: u64, p: u64) -> Result<ScryptParams, AegisError> {
    // n 必须是 2 的幂且 ≥ 2（log2 落在 1..64 内）；u64 上限内的 2 的幂最大 log2=63，天然满足
    if n < 2 || (n & (n - 1)) != 0 {
        return Err(AegisError::Corrupt(format!("口令槽 n={n} 不是合法的 2 的幂")));
    }
    let log_n = n.trailing_zeros() as u8;
    if r == 0 || r > u32::MAX as u64 || p == 0 || p >= u32::MAX as u64 {
        return Err(AegisError::Corrupt(format!("口令槽 r={r} / p={p} 超出合法范围")));
    }
    // scrypt 工作内存 ≈ 128 · r · n 字节；u64 内先算再比，防溢出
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

/// 解包 master key：GCM 认证失败 → None（口令不对）。密文尾部带 tag（aead 通行格式）。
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

// ————————————————————————————————————————————————————————————
// 加密
// ————————————————————————————————————————————————————————————

/// 内层 db JSON 文本 + 口令 → 整份 Aegis 加密容器文本。
///
/// 产物：单 PasswordSlot（type=1、is_backup=true、repaired=false）、N=2^15/r=8/p=1、
/// salt=32B、nonce=12B、tag=16B；slot.salt/key、key_params.{nonce,tag}、header.params.{nonce,tag}
/// 一律小写 hex，仅 db 为带 padding 的标准 Base64（不含 tag）。db 文本按不透明字节处理 ——
/// 语义校验在前端（schema.ts / aegis.ts），与本 crate 无关。
pub fn encrypt_db(db_text: &str, passphrase: &str) -> Result<String, AegisError> {
    if passphrase.is_empty() {
        return Err(AegisError::Invalid("口令不能为空".into()));
    }
    let master = Zeroizing::new(random_bytes(KEY_LEN));
    let salt = random_bytes(SALT_LEN);
    let nonce_slot = random_bytes(NONCE_LEN);
    let nonce_db = random_bytes(NONCE_LEN);

    // 第 1 层：口令 → scrypt → 槽密钥 → 包 master key
    let sp = ScryptParams::new(LOG_N, R, P, KEY_LEN)
        .map_err(|e| AegisError::Invalid(format!("scrypt 参数非法：{e}")))?;
    let slot_key = derive_slot_key(passphrase.as_bytes(), &salt, sp)?;
    let cipher = Aes256Gcm::new_from_slice(&slot_key)
        .map_err(|e| AegisError::Invalid(format!("槽密钥长度异常：{e}")))?;
    let wrapped_all = cipher
        .encrypt(Nonce::from_slice(&nonce_slot), Payload { msg: &master[..], aad: b"" })
        .map_err(|e| AegisError::Invalid(format!("包裹 master key 失败：{e}")))?;
    let (wrapped, tag_slot) = split_tag(&wrapped_all)?;

    // 第 2 层：master key 解 db 密文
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

/// aead 通行格式：密文尾部附 16 字节 tag。官方把 tag 拆出来单独存 JSON（CryptoUtils.java:75-83）。
fn split_tag(cipher_with_tag: &[u8]) -> Result<(&[u8], &[u8]), AegisError> {
    if cipher_with_tag.len() < TAG_LEN {
        return Err(AegisError::Corrupt("密文长度不足（连 tag 都放不下）".into()));
    }
    let at = cipher_with_tag.len() - TAG_LEN;
    Ok((&cipher_with_tag[..at], &cipher_with_tag[at..]))
}
