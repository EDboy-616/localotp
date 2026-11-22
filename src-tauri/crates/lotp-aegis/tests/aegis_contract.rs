//! lotp-aegis 契约测试 —— 官方公开样例 + node 第二实现产物双向钉住，篡改矩阵 + 形状断言。
//!
//! 本测试只使用公开数据：
//! - `aegis_encrypted.public.json`：Aegis 官方仓库的公开加密测试样例原样入库
//!   （来源 beemdevelopment/Aegis master，路径 app/src/test/resources/com/beemdevelopment/aegis/importers/
//!   aegis_encrypted.json；配套公开测试口令为官方 docs/decrypt.py 第 7 行公布的 `test`）。
//!   官方 README 与 decrypt.py 都以此样例做解密演示，属公开发布的假数据。
//! - `aegis_encrypted.by-node-impl.json`：口径钉死 fixture —— 用**独立第二实现**
//!   （本仓库 `tests/aegis-node-port.mjs` 的 node:crypto 实现）加密「官方公开 db JSON + 官方公开
//!   测试口令 test」生成。生成方式：`node` 脚本调用该模块的 `encryptVault(JSON.stringify(官方样例
//!   解密产物), 'test')`，官方样例解密产物 = decrypt.py 可复现的结果（7 条假条目）。fixture 里的
//!   salt/nonce/tag 是这份冻结密文的组成部分，不是新种子入库。任何一边（node 第二实现 / Rust
//!   lotp-aegis）口径漂移，本文件或 `tests/aegis.test.ts` 的对应断言立刻红。
//!
//! 运行：`cargo test --workspace --manifest-path src-tauri/Cargo.toml`（或 pnpm test:rust）。

use lotp_aegis::{decrypt_db, encrypt_db, AegisError};
use serde_json::{json, Value};

/// 官方 docs/decrypt.py 第 7 行公布的公开测试口令（`password: test`）。
const PUBLIC_TEST_PASSPHRASE: &str = "test";
/// 本文件自造的测试口令常量（非任何真实凭据）。
const OWN_PASSPHRASE: &str = "contract-test-pass-0123456789";

const OFFICIAL: &str = include_str!("fixtures/aegis_encrypted.public.json");
const BY_NODE_IMPL: &str = include_str!("fixtures/aegis_encrypted.by-node-impl.json");

/// 解出内层 db 并返回解析后的 JSON（断言用）。
fn unwrap_db(file_text: &str, passphrase: &str) -> Value {
    let db_text = decrypt_db(file_text, passphrase).expect("解密应当成功");
    serde_json::from_str(&db_text).expect("内层 db 应是合法 JSON")
}

fn count_types(db: &Value) -> (usize, usize, usize) {
    let entries = db["entries"].as_array().expect("entries 应是数组");
    let mut totp = 0;
    let mut hotp = 0;
    let mut steam = 0;
    for e in entries {
        match e["type"].as_str().unwrap_or("") {
            "totp" => totp += 1,
            "hotp" => hotp += 1,
            "steam" => steam += 1,
            _ => {}
        }
    }
    (totp, hotp, steam)
}

fn is_lower_hex(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

// ————————————————————————————————————————————————————————————
// 官方样例与 node 第二实现产物：双向互认
// ————————————————————————————————————————————————————————————

#[test]
fn 官方加密样例用公开口令解出七条假条目() {
    let db = unwrap_db(OFFICIAL, PUBLIC_TEST_PASSPHRASE);
    assert_eq!(db["version"], 1);
    assert_eq!(db["entries"].as_array().unwrap().len(), 7);
    // 官方样例的条目构成：totp 3 + hotp 3 + steam 1（与前端 fixture 解析口径一致）
    let (totp, hotp, steam) = count_types(&db);
    assert_eq!((totp, hotp, steam), (3, 3, 1));
}

#[test]
fn node第二实现产物用公开口令能解() {
    let db = unwrap_db(BY_NODE_IMPL, PUBLIC_TEST_PASSPHRASE);
    assert_eq!(db["version"], 1);
    assert_eq!(db["entries"].as_array().unwrap().len(), 7);
    let (totp, hotp, steam) = count_types(&db);
    assert_eq!((totp, hotp, steam), (3, 3, 1));
}

#[test]
fn 官方样例与node产物解出的db逐字节一致() {
    let a = decrypt_db(OFFICIAL, PUBLIC_TEST_PASSPHRASE).unwrap();
    let b = decrypt_db(BY_NODE_IMPL, PUBLIC_TEST_PASSPHRASE).unwrap();
    assert_eq!(a, b, "两边解出的内层 db 文本应逐字节一致");
}

#[test]
fn 错口令被拒且不回显任何内容() {
    let err = decrypt_db(OFFICIAL, "definitely-not-the-password").unwrap_err();
    assert!(matches!(err, AegisError::BadPassphrase));
    // 泄密纪律：错误信息不含 db 密文片段、不含任何 hex 片段、不含正确口令
    let obj: Value = serde_json::from_str(OFFICIAL).unwrap();
    let db_fragment = &obj["db"].as_str().unwrap()[..24];
    let msg = err.to_string();
    assert!(!msg.contains(db_fragment), "错误信息不得回显 db 密文");
    assert!(!msg.contains("test"), "错误信息不得回显口令");
    assert!(msg.chars().all(|c| c.is_ascii() || !c.is_control()));
}

// ————————————————————————————————————————————————————————————
// encrypt_db 产物形状（官方 toJson 口径钉死）
// ————————————————————————————————————————————————————————————

#[test]
fn 产物形状钉死官方口径() {
    let db_text = r#"{"version":1,"entries":[]}"#;
    let out = encrypt_db(db_text, OWN_PASSPHRASE).unwrap();
    let root: Value = serde_json::from_str(&out).unwrap();

    assert_eq!(root["version"], 1);
    let slots = root["header"]["slots"].as_array().unwrap();
    assert_eq!(slots.len(), 1, "encrypt_db 产物应是单口令槽");
    let slot = &slots[0];
    assert_eq!(slot["type"], 1);
    assert_eq!(slot["is_backup"], true, "产物是 backup 槽（官方导出口径）");
    assert_eq!(slot["repaired"], false);
    assert_eq!(slot["n"], 32768);
    assert_eq!(slot["r"], 8);
    assert_eq!(slot["p"], 1);
    assert!(slot["uuid"].as_str().unwrap().len() == 36);
    // hex 一律小写：salt/key=64 hex、nonce/tag=24/32 hex（官方 fixture 实测口径）
    let salt = slot["salt"].as_str().unwrap();
    let key = slot["key"].as_str().unwrap();
    assert_eq!(salt.len(), 64, "salt 应为 32 字节 = 64 hex");
    assert_eq!(key.len(), 64, "被包裹的 master key 应为 32 字节 = 64 hex");
    assert!(is_lower_hex(salt) && is_lower_hex(key));
    let kp_nonce = slot["key_params"]["nonce"].as_str().unwrap();
    let kp_tag = slot["key_params"]["tag"].as_str().unwrap();
    assert_eq!(kp_nonce.len(), 24, "key_params.nonce 应为 24 hex");
    assert_eq!(kp_tag.len(), 32, "key_params.tag 应为 32 hex");
    assert!(is_lower_hex(kp_nonce) && is_lower_hex(kp_tag));
    let params_nonce = root["header"]["params"]["nonce"].as_str().unwrap();
    let params_tag = root["header"]["params"]["tag"].as_str().unwrap();
    assert_eq!(params_nonce.len(), 24, "header.params.nonce 应为 24 hex");
    assert_eq!(params_tag.len(), 32, "header.params.tag 应为 32 hex");
    assert!(is_lower_hex(params_nonce) && is_lower_hex(params_tag));
    // 仅 db 为带 padding 的标准 Base64（不含 tag）
    let db = root["db"].as_str().unwrap();
    assert_eq!(db.len() % 4, 0, "db Base64 应带 padding（长度 %4==0）");
    assert!(db
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '='));
}

#[test]
fn 自造口令往返逐字节一致() {
    let db_text = format!(r#"{{"version":1,"entries":[{{"type":"totp","name":"契约测试","issuer":"LocalOTP"}}]}}"#);
    let sealed = encrypt_db(&db_text, OWN_PASSPHRASE).unwrap();
    let opened = decrypt_db(&sealed, OWN_PASSPHRASE).unwrap();
    assert_eq!(opened, db_text);
}

#[test]
fn 含多字节utf8的口令按精确字节口径往返() {
    // 口令取精确 UTF-8 字节进 scrypt（CryptoUtils.toBytes）：多字节口令往返钉住这一口径
    let long_utf8 = "口令测试-超长口令-0123456789-ABCDEF-あいうえお-πππ";
    let db_text = r#"{"version":1,"entries":[]}"#;
    let sealed = encrypt_db(db_text, long_utf8).unwrap();
    let opened = decrypt_db(&sealed, long_utf8).unwrap();
    assert_eq!(opened, db_text);
}

#[test]
fn 超过六十四字节的口令往返仍成立() {
    // 已知边界的自证：本实现对加密与解密都用精确 UTF-8 字节，所以**自产自解**不受 64 字节
    // 口令影响。受限的是「解旧版 Aegis（repaired=false 且口令 >64 字节）的 toBytesOld 修复口径」，
    // 那条路官方没有公开样例，无法用 fixture 钉住 —— 边界如实写进 UI 文案，不在测试里假装覆盖。
    let long_pass = "p".repeat(100) + "长口令尾";
    let db_text = r#"{"version":1,"entries":[]}"#;
    let sealed = encrypt_db(db_text, &long_pass).unwrap();
    let opened = decrypt_db(&sealed, &long_pass).unwrap();
    assert_eq!(opened, db_text);
}

#[test]
fn 空口令加密被拒() {
    let err = encrypt_db(r#"{"version":1,"entries":[]}"#, "").unwrap_err();
    assert!(matches!(err, AegisError::Invalid(_)));
}

#[test]
fn rust加密产物用node公开口令互认往返() {
    // Rust encrypt_db → 自解 → 再解官方样例：三方（官方 / node / Rust）在同一会话里互认
    let db_from_official = decrypt_db(OFFICIAL, PUBLIC_TEST_PASSPHRASE).unwrap();
    let sealed = encrypt_db(&db_from_official, PUBLIC_TEST_PASSPHRASE).unwrap();
    let opened = decrypt_db(&sealed, PUBLIC_TEST_PASSPHRASE).unwrap();
    assert_eq!(opened, db_from_official);
    let err = decrypt_db(&sealed, "wrong").unwrap_err();
    assert!(matches!(err, AegisError::BadPassphrase));
}

// ————————————————————————————————————————————————————————————
// 篡改矩阵：任何一位被改都要落到正确的错误种类，绝不给部分结果
// ————————————————————————————————————————————————————————————

/// 把容器 JSON 里某路径的字符串改一位后重新序列化（hex/base64 值篡改的通用工具）。
fn tamper_str(file_text: &str, path: &[&str], at: usize) -> String {
    let mut root: Value = serde_json::from_str(file_text).unwrap();
    let target = path
        .iter()
        .take(path.len() - 1)
        .fold(&mut root, |acc, k| &mut acc[*k]);
    let key = path[path.len() - 1];
    let s = target[key].as_str().unwrap().to_string();
    let bytes = s.as_bytes().to_vec();
    let original = bytes[at];
    let replacement = if original == b'a' { b'b' } else { b'a' };
    target[key] = json!(String::from_utf8(bytes[..at].to_vec()).unwrap()
        + std::str::from_utf8(&[replacement]).unwrap()
        + std::str::from_utf8(&bytes[at + 1..]).unwrap());
    root.to_string()
}

fn flip_db_char(file_text: &str, at: usize) -> String {
    let mut root: Value = serde_json::from_str(file_text).unwrap();
    let s: Vec<char> = root["db"].as_str().unwrap().chars().collect();
    let original = s[at];
    let replacement = if original == 'A' { 'B' } else { 'A' };
    let mut out = String::new();
    for (i, c) in s.into_iter().enumerate() {
        out.push(if i == at { replacement } else { c });
    }
    root["db"] = json!(out);
    root.to_string()
}

#[test]
fn 篡改db密文一位即认证失败corrupt() {
    let tampered = flip_db_char(OFFICIAL, 10);
    let err = decrypt_db(&tampered, PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)), "实际：{err:?}");
}

#[test]
fn 篡改header_params_tag即认证失败corrupt() {
    let tampered = tamper_str(OFFICIAL, &["header", "params", "tag"], 4);
    let err = decrypt_db(&tampered, PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)), "实际：{err:?}");
}

#[test]
fn 篡改槽key即口令不对() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    let slot_key = root["header"]["slots"][0]["key"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = slot_key.chars().collect();
    chars[8] = if chars[8] == 'a' { 'b' } else { 'a' };
    root["header"]["slots"][0]["key"] = json!(chars.into_iter().collect::<String>());
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::BadPassphrase), "实际：{err:?}");
}

#[test]
fn 篡改槽salt即口令不对() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    let salt = root["header"]["slots"][0]["salt"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = salt.chars().collect();
    chars[6] = if chars[6] == 'a' { 'b' } else { 'a' };
    root["header"]["slots"][0]["salt"] = json!(chars.into_iter().collect::<String>());
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::BadPassphrase), "实际：{err:?}");
}

#[test]
fn 篡改槽nonce即口令不对() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    let nonce = root["header"]["slots"][0]["key_params"]["nonce"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = nonce.chars().collect();
    chars[3] = if chars[3] == 'a' { 'b' } else { 'a' };
    root["header"]["slots"][0]["key_params"]["nonce"] = json!(chars.into_iter().collect::<String>());
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::BadPassphrase), "实际：{err:?}");
}

// ————————————————————————————————————————————————————————————
// 结构拒收矩阵
// ————————————————————————————————————————————————————————————

#[test]
fn 高版本拒unsupported() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["version"] = json!(2);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Unsupported(_)));
}

#[test]
fn 明文备份形状_slots为null_走明文通道() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["header"]["slots"] = json!(null);
    root["header"]["params"] = json!(null);
    root["db"] = json!({ "version": 1, "entries": [] });
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    // 明文备份不是本命令的业务：显式报错指路，不误当加密容器解
    assert!(matches!(err, AegisError::Corrupt(_)));
    assert!(err.to_string().contains("明文"));
}

#[test]
fn 未知槽类型拒corrupt() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["header"]["slots"][0]["type"] = json!(5);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
    assert!(err.to_string().contains("未知"));
}

#[test]
fn biometric槽被跳过且无口令槽时报invalid() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["header"]["slots"][0]["type"] = json!(2);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Invalid(_)));
    assert!(err.to_string().contains("biometric"));
}

#[test]
fn raw槽被跳过且无口令槽时报invalid() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["header"]["slots"][0]["type"] = json!(0);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Invalid(_)));
}

#[test]
fn 槽内存参数超上界拒corrupt() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    // 2^31 × r=8 → 128·r·n = 2 TiB，远超 1024 MiB 上限
    root["header"]["slots"][0]["n"] = json!(2147483648u64);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
    assert!(err.to_string().contains("内存"));
}

#[test]
fn 非二幂的n拒corrupt() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["header"]["slots"][0]["n"] = json!(32767u64);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
}

#[test]
fn db不是字符串拒corrupt() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    root["db"] = json!(123);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
}

#[test]
fn 不是json的文本拒corrupt且不回显() {
    let err = decrypt_db("this is not json at all", PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
    assert!(!err.to_string().contains("not json"), "错误信息不得回显输入");
}

#[test]
fn hex位数不对拒corrupt() {
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    // salt 截掉两位：64 hex → 62 hex
    let salt = root["header"]["slots"][0]["salt"].as_str().unwrap();
    root["header"]["slots"][0]["salt"] = json!(&salt[..62]);
    let err = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap_err();
    assert!(matches!(err, AegisError::Corrupt(_)));
}

#[test]
fn 坏口令槽在前不影响好槽解开() {
    // 多口令槽逐个试：第一个槽 salt 被改（解不开），第二个槽是官方原槽 —— 应继续试到第二个
    let mut root: Value = serde_json::from_str(OFFICIAL).unwrap();
    let good_slot = root["header"]["slots"][0].clone();
    let mut bad_slot = good_slot.clone();
    let salt = bad_slot["salt"].as_str().unwrap().to_string();
    let mut chars: Vec<char> = salt.chars().collect();
    chars[0] = if chars[0] == 'a' { 'b' } else { 'a' };
    bad_slot["salt"] = json!(chars.into_iter().collect::<String>());
    root["header"]["slots"] = json!([bad_slot, good_slot]);
    let db = decrypt_db(&root.to_string(), PUBLIC_TEST_PASSPHRASE).unwrap();
    let parsed: Value = serde_json::from_str(&db).unwrap();
    assert_eq!(parsed["entries"].as_array().unwrap().len(), 7);
}

#[test]
fn is_backup槽原样可解_官方样例无此字段也原样可解() {
    // node 第二实现产物带 is_backup=true；官方样例完全没有该字段 —— 两个都必须可解，
    // 钉住「is_backup 不参与过滤」（VaultRepository.java:166-169 的 backup 槽导出口径）
    assert!(decrypt_db(BY_NODE_IMPL, PUBLIC_TEST_PASSPHRASE).is_ok());
    assert!(decrypt_db(OFFICIAL, PUBLIC_TEST_PASSPHRASE).is_ok());
}
