//! `Store` 的行为契约测试 —— 与前端 `tests/vault.test.ts` 一一对应。
//!
//! 为什么要两份：前端那份跑的是内存假后端（能在浏览器/vitest 里跑），这份跑的是真正的
//! 落盘加密后端。两边的**语义**必须一致，否则换后端时 UI 会静默地按错误的假设写数据。
//!
//! 这里一律用低 KDF 参数（log_n=12，约 20ms），生产默认档由 `kdf.rs` 的单测覆盖。

use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use lotp_store::{KdfParams, Store, StoreError, RECOVERY_FILE};

const P0: &str = r#"{"format":"localotp","version":1,"entries":[]}"#;
const P1: &str = r#"{"format":"localotp","version":1,"entries":[{"id":"a"}]}"#;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let mut p = std::env::temp_dir();
        let uniq = format!(
            "lotp-test-{}-{}-{:?}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        );
        p.push(uniq);
        std::fs::create_dir_all(&p).expect("建临时目录");
        TempDir(p)
    }
    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fast_kdf() -> KdfParams {
    KdfParams {
        name: "scrypt".into(),
        log_n: 12,
        r: 8,
        p: 1,
        key_len: 32,
    }
}

fn store_in(dir: &TempDir) -> Store {
    Store::with_kdf(dir.path(), fast_kdf())
}

/// 隔离副本名字里被钉死的后缀。**承重**：`vault.device.orphan-*` 这种名字，
/// `.gitignore`（`vault.device` 是精确名匹配）与 `scripts/check-no-secret.mjs` 的 S3 判据
/// （`vault\.device$` 锚在行尾）**都看不见** —— 实测：`git check-ignore -v` 对
/// `vault.device.orphan-1234-0-aabbccdd` 报 NOT IGNORED，对加后缀的 `...lotp` 报
/// `.gitignore:8:*.lotp` 命中；node 复刻 S3 正则同样是 MISSED / CAUGHT 的分别。
/// 所以隔离副本必须以 `.lotp` 结尾，才能落进两道闸门**现有**的覆盖里。
const ORPHAN_SUFFIX: &str = ".lotp";

/// 隔离副本的命名前缀：由 store.rs 里 `quarantine_orphan_sidecar` 的**字符串拼接**得来。
/// 前缀与后缀合起来才是完整的哨兵 —— 谁改回 `Path::with_extension`（会产出 `vault.orphan-*`）
/// 或者把 `.lotp` 尾巴去掉，本文件的孤儿用例都会当场红。
fn orphan_prefix() -> String {
    format!("{}.orphan-", lotp_store::DEVICE_FILE)
}

/// 列出目录里的隔离副本（按名字排序，便于断言「恰好一份」），并顺手钉住名字仍在泄密闸门的视野里。
fn orphan_copies(dir: &TempDir) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(&orphan_prefix()))
        .collect();
    for n in &names {
        assert!(
            n.ends_with(ORPHAN_SUFFIX),
            "隔离副本 {n} 不再以 {ORPHAN_SUFFIX} 结尾：.gitignore 的 *.lotp 与 check-no-secret 的 S3 都会放过它"
        );
    }
    names.sort();
    names
}

// ---------------------------------------------------------------- 首启

#[test]
fn 新机器上没有库时状态是空而不是报错() {
    let dir = TempDir::new("fresh");
    let s = store_in(&dir);
    let st = s.status().unwrap();
    assert!(!st.exists);
    assert_eq!(st.format_version, None);
    assert!(!st.orphan_device_key, "干干净净的机器上没有 sidecar，也就没有孤儿");
    assert!(s.is_locked());
    assert!(matches!(s.read(), Err(StoreError::Missing)));
    assert!(matches!(s.unlock("x"), Err(StoreError::Missing)));
}

#[test]
fn 建库即空库且立即可读() {
    let dir = TempDir::new("init");
    let s = store_in(&dir);
    s.init("master-1", P0).unwrap();
    let st = s.status().unwrap();
    assert!(st.exists);
    assert_eq!(st.format_version, Some(1));
    assert!(!s.is_locked());
    assert_eq!(s.read().unwrap(), P0);
    assert!(dir.path().join("vault.lotp").exists());
}

#[test]
fn 三态能区分没建库与锁着() {
    // 界面全靠这三个值决定「去设主口令」还是「问口令」还是「直接进列表」，
    // 只给一个 exists 会把前两种混成一种（真机上就发生过：网页重载后卡在口令页）。
    let dir = TempDir::new("tri-state");
    let s = store_in(&dir);
    assert_eq!(s.status().unwrap().state, "absent");

    s.init("master-1", P0).unwrap();
    assert_eq!(s.status().unwrap().state, "unlocked");

    s.lock().unwrap();
    assert_eq!(s.status().unwrap().state, "locked");

    s.unlock("master-1").unwrap();
    assert_eq!(s.status().unwrap().state, "unlocked");

    // 换一个新的 Store 实例（模拟进程重开）：内存密钥不在了，必须回到 locked
    let s2 = store_in(&dir);
    assert_eq!(s2.status().unwrap().state, "locked");
}

#[test]
fn 已有库时init绝不覆盖() {
    let dir = TempDir::new("no-clobber");
    let s = store_in(&dir);
    s.init("master-1", P0).unwrap();
    let before = std::fs::read(dir.path().join("vault.lotp")).unwrap();

    let err = s.init("别的口令", P1).unwrap_err();
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    let after = std::fs::read(dir.path().join("vault.lotp")).unwrap();
    assert_eq!(before, after, "init 失败不得动过磁盘");
    // 原口令与原内容仍然有效
    s.lock().unwrap();
    assert_eq!(s.unlock("master-1").unwrap(), P0);
}

#[test]
fn 两个实例同时首次建库只有一个成功且无临时残留() {
    let dir = TempDir::new("concurrent-init");
    let a = store_in(&dir);
    let b = store_in(&dir);
    let barrier = Arc::new(Barrier::new(2));
    let ba = Arc::clone(&barrier);
    let bb = Arc::clone(&barrier);
    let (ra, rb) = std::thread::scope(|scope| {
        let ta = scope.spawn(|| {
            ba.wait();
            a.init("synthetic-master-a", P0)
        });
        let tb = scope.spawn(|| {
            bb.wait();
            b.init("synthetic-master-b", P1)
        });
        (ta.join().unwrap(), tb.join().unwrap())
    });
    assert_ne!(ra.is_ok(), rb.is_ok(), "必须恰好一个成功");
    let (winner, winner_pass, expected) = if ra.is_ok() {
        (&a, "synthetic-master-a", P0)
    } else {
        (&b, "synthetic-master-b", P1)
    };
    assert_eq!(winner.unlock(winner_pass).unwrap(), expected);
    assert!(winner
        .unlock(if winner_pass.ends_with('a') {
            "synthetic-master-b"
        } else {
            "synthetic-master-a"
        })
        .is_err());
    let mut names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    names.sort();
    assert_eq!(
        names,
        ["vault.lotp", RECOVERY_FILE],
        "成功后不得残留 init 临时文件"
    );
}

#[test]
fn 发布时目标已存在则原库不变且只清理自身临时文件() {
    let dir = TempDir::new("init-publish-existing");
    let s = store_in(&dir);
    s.init("synthetic-master-a", P0).unwrap();
    let target = dir.path().join("vault.lotp");
    let before = std::fs::read(&target).unwrap();
    let other = dir.path().join("keep-me.txt");
    std::fs::write(&other, b"synthetic other file").unwrap();
    let contender = store_in(&dir);
    assert!(contender.init("synthetic-master-b", P1).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), before);
    assert_eq!(std::fs::read(&other).unwrap(), b"synthetic other file");
    assert_eq!(contender.unlock("synthetic-master-a").unwrap(), P0);
    let mut names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    names.sort();
    assert_eq!(names.len(), 3, "不得残留本次 init 临时文件");
    assert!(!names.iter().any(|n| n.to_string_lossy().contains(".init-")));
}

#[test]
fn 空口令不能建库() {
    let dir = TempDir::new("empty-master");
    let s = store_in(&dir);
    assert!(matches!(s.init("", P0), Err(StoreError::Invalid(_))));
    assert!(!s.status().unwrap().exists);
}

#[test]
fn 解不开的孤儿设备密钥被隔离而不是把首启钉死() {
    // 从别的机器 / 别的账户拷过来的库目录里只有一份当前用户解不开的 vault.device，
    // 主库根本不存在。今天的行为是 status() 直接冒错、init 也被挡（store.rs 的孤儿分支），
    // 屏幕上还给一句「请使用便携备份恢复」—— 而此时压根没有库可恢复。
    // 这条放在模块顶层（不在 #[cfg(windows)] 内）：非 Windows 上 unprotect 本就恒错
    // （device.rs:78-87），所以「不可解 sidecar」在两个平台都成立，孤儿语义跨平台一致。
    let dir = TempDir::new("orphan-any-platform");
    let s = store_in(&dir);
    let sidecar = dir.path().join(lotp_store::DEVICE_FILE);
    std::fs::write(&sidecar, b"invalid").unwrap();

    let st = s.status().unwrap();
    assert!(!st.exists);
    assert_eq!(st.state, "absent");
    assert!(st.orphan_device_key, "解不开的 sidecar + 无主库 = 孤儿，不是错误");
    assert!(!st.escape_available);
    assert!(!dir.path().join(lotp_store::VAULT_FILE).exists(), "status 是只读的，不该顺手建库");
    assert_eq!(std::fs::read(&sidecar).unwrap(), b"invalid", "status 一个字节都不许动");

    s.init("master-1", P0).unwrap();
    assert!(!sidecar.exists(), "孤儿 sidecar 已让位给新建库");
    let orphans = orphan_copies(&dir);
    assert_eq!(orphans.len(), 1, "隔离副本恰好一份：{orphans:?}");
    assert!(orphans[0].starts_with(&orphan_prefix()));
    assert_eq!(
        std::fs::read(dir.path().join(&orphans[0])).unwrap(),
        b"invalid",
        "隔离是保留字节的改名，不是静默丢弃"
    );
    assert_eq!(s.unlock("master-1").unwrap(), P0);

    // 主库一旦提交，同一个孤儿场景必须退回 fail-closed：没有「重置」这回事。
    let again = store_in(&dir);
    let st = again.status().unwrap();
    assert!(st.exists);
    assert!(!st.orphan_device_key, "主库存在时孤儿分支必须不可达");
    assert!(matches!(again.init("master-2", P1), Err(StoreError::Invalid(_))));
}

// ---------------------------------------------------------------- 解锁 / 上锁

#[test]
fn 错口令解不开且不会污染库() {
    let dir = TempDir::new("bad-key");
    let s = store_in(&dir);
    s.init("master-1", P0).unwrap();
    s.lock().unwrap();

    assert!(matches!(s.unlock("master-2"), Err(StoreError::BadKey)));
    assert!(s.is_locked());
    assert!(matches!(s.read(), Err(StoreError::Missing)));
    // 库文件还在、还能用对口令打开
    assert_eq!(s.unlock("master-1").unwrap(), P0);
}

#[test]
fn 换进程后仍然只认口令() {
    let dir = TempDir::new("reopen");
    {
        let s = store_in(&dir);
        s.init("master-1", P0).unwrap();
        s.write(P1).unwrap();
    }
    // 新实例（模拟重开程序）
    let s2 = store_in(&dir);
    assert!(s2.is_locked(), "重开必须回到锁着的状态");
    assert!(matches!(s2.read(), Err(StoreError::Missing)));
    assert_eq!(s2.unlock("master-1").unwrap(), P1);
}

// ---------------------------------------------------------------- 写入

#[test]
fn 锁着的时候写不进去() {
    let dir = TempDir::new("locked-write");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    s.lock().unwrap();
    assert!(matches!(s.write(P1), Err(StoreError::Missing)));
    s.unlock("m").unwrap();
    assert_eq!(s.read().unwrap(), P0);
}

#[test]
fn 非法负载被拒且库里内容不变() {
    let dir = TempDir::new("bad-payload");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();

    for bad in ["不是 JSON", "[]", "null", "\"一个字符串\"", "{"] {
        assert!(
            matches!(s.write(bad), Err(StoreError::Invalid(_))),
            "{bad:?} 应被拒"
        );
    }
    assert_eq!(s.read().unwrap(), P0);
}

#[test]
fn 磁盘被外部改过时报错而不是拿内存副本糊过去() {
    let dir = TempDir::new("tamper");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    s.write(P1).unwrap();

    let path = dir.path().join("vault.lotp");
    let mut bytes = std::fs::read(&path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x01; // 改认证标签
    std::fs::write(&path, &bytes).unwrap();

    // 内存里还留着解锁状态，但 read 必须发现磁盘与密钥不再自洽
    let err = s.read().unwrap_err();
    assert!(
        matches!(err, StoreError::BadKey | StoreError::Corrupt(_)),
        "{err:?}"
    );
}

#[test]
fn 第二次写入会留下备份文件() {
    let dir = TempDir::new("bak");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    assert!(
        !dir.path().join("vault.lotp.bak").exists(),
        "首启不该有 .bak"
    );
    s.write(P1).unwrap();
    let bak = dir.path().join("vault.lotp.bak");
    assert!(bak.exists(), "覆盖前应留一份 .bak");
    assert!(
        !dir.path().join("vault.lotp.tmp").exists(),
        "临时文件要被改名掉"
    );
    assert_eq!(s.read().unwrap(), P1);
}

#[test]
fn local_backup_tracks_the_latest_committed_ciphertext_and_rotated_passphrase() {
    let dir = TempDir::new("local-backup-current");
    let store = store_in(&dir);
    let backup = dir.path().join(RECOVERY_FILE);
    assert_eq!(store.status().unwrap().local_backup_state, "none");
    store.init("synthetic-old", P0).unwrap();
    let first = std::fs::read(&backup).unwrap();
    assert_eq!(std::fs::read(store.vault_path()).unwrap(), first);
    assert_eq!(store.status().unwrap().local_backup_state, "current");
    assert!(store.status().unwrap().local_backup_saved_at.is_some());
    assert_eq!(store.status().unwrap().recovery_protection, None);

    store.write(P1).unwrap();
    assert_ne!(std::fs::read(&backup).unwrap(), first);
    assert_eq!(std::fs::read(&backup).unwrap(), std::fs::read(store.vault_path()).unwrap());
    assert_eq!(std::fs::read(dir.path().join("vault.lotp.bak")).unwrap(), first);

    store.change_master("synthetic-old", "synthetic-new").unwrap();
    assert!(store.preview_local_recovery(Some("synthetic-old")).is_err());
    assert_eq!(store.preview_local_recovery(Some("synthetic-new")).unwrap().payload, P1);
}

#[test]
fn backup_failure_does_not_undo_main_commit_and_can_retry_after_open() {
    let dir = TempDir::new("local-backup-retry");
    let store = store_in(&dir);
    let backup = dir.path().join(RECOVERY_FILE);
    std::fs::create_dir(&backup).unwrap();
    store.init("synthetic-master", P0).unwrap();
    assert_eq!(store.status().unwrap().local_backup_state, "retry");
    store.write(P1).unwrap();
    assert_eq!(store.read().unwrap(), P1);
    assert_eq!(store.status().unwrap().local_backup_state, "retry");

    std::fs::remove_dir(&backup).unwrap();
    let reopened = store_in(&dir);
    assert_eq!(reopened.unlock("synthetic-master").unwrap(), P1);
    reopened.reconcile_local_backup().unwrap();
    assert_eq!(reopened.status().unwrap().local_backup_state, "current");
    assert_eq!(std::fs::read(backup).unwrap(), std::fs::read(reopened.vault_path()).unwrap());
}

#[test]
fn local_recovery_handles_corrupt_or_missing_primary_and_preserves_original_bytes() {
    let dir = TempDir::new("local-backup-restore");
    let store = store_in(&dir);
    store.init("synthetic-master", P1).unwrap();
    let target = store.vault_path();
    let corrupt = b"synthetic broken vault";
    std::fs::write(&target, corrupt).unwrap();
    let reopened = store_in(&dir);
    let physical = reopened.status().unwrap();
    assert!(physical.exists);
    assert_eq!(physical.state, "recovery");
    assert_eq!(physical.recovery_protection, Some("password"));
    assert!(reopened.preview_local_recovery(Some("incorrect")).is_err());
    let preflight = reopened.preview_local_recovery(Some("synthetic-master")).unwrap();
    assert_eq!(preflight.payload, P1);
    assert!(preflight.primary_payload.is_none());
    assert_eq!(std::fs::read(&target).unwrap(), corrupt);
    std::fs::write(&target, b"synthetic different corruption").unwrap();
    assert!(reopened.restore_local_recovery(&preflight.revision, Some("synthetic-master")).is_err());
    std::fs::write(&target, corrupt).unwrap();
    assert_eq!(reopened.restore_local_recovery(&preflight.revision, Some("synthetic-master")).unwrap(), P1);
    let retained: Vec<_> = std::fs::read_dir(dir.path()).unwrap()
        .filter_map(|entry| {
            let entry = entry.unwrap();
            let name = entry.file_name();
            name.to_string_lossy().starts_with("vault.recovery.original-").then_some(entry.path())
        }).collect();
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0].extension().unwrap(), "lotp");
    assert_eq!(std::fs::read(&retained[0]).unwrap(), corrupt);
    assert_eq!(reopened.read().unwrap(), P1);

    std::fs::remove_file(&target).unwrap();
    let missing = store_in(&dir);
    assert_eq!(missing.status().unwrap().state, "recovery");
    assert!(!missing.status().unwrap().exists);
    assert!(missing.init("synthetic-master", P0).is_err());
    let preflight = missing.preview_local_recovery(Some("synthetic-master")).unwrap();
    assert_eq!(missing.restore_local_recovery(&preflight.revision, Some("synthetic-master")).unwrap(), P1);
    assert_eq!(missing.read().unwrap(), P1);
}

// ---------------------------------------------------------------- 改主口令

#[test]
fn 改口令后旧口令失效新口令有效() {
    let dir = TempDir::new("change-master");
    let s = store_in(&dir);
    s.init("old-pass", P1).unwrap();

    assert!(matches!(
        s.change_master("wrong", "new-pass"),
        Err(StoreError::BadKey)
    ));
    s.change_master("old-pass", "new-pass").unwrap();
    assert_eq!(s.read().unwrap(), P1);

    s.lock().unwrap();
    assert!(matches!(s.unlock("old-pass"), Err(StoreError::BadKey)));
    assert_eq!(s.unlock("new-pass").unwrap(), P1);
}

#[test]
fn 改口令不接受空的新口令() {
    let dir = TempDir::new("empty-new");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    assert!(matches!(
        s.change_master("m", ""),
        Err(StoreError::Invalid(_))
    ));
    // 失败后原口令仍可用
    s.lock().unwrap();
    assert_eq!(s.unlock("m").unwrap(), P0);
}

#[test]
fn 改口令会换掉盐所以同一口令的密文也不同() {
    let dir = TempDir::new("resalt");
    let s = store_in(&dir);
    s.init("same-pass", P0).unwrap();
    let first = std::fs::read(dir.path().join("vault.lotp")).unwrap();
    s.change_master("same-pass", "same-pass").unwrap();
    let second = std::fs::read(dir.path().join("vault.lotp")).unwrap();
    assert_ne!(first, second, "salt/iv 应重生成");
    assert_eq!(s.read().unwrap(), P0);
}

// ---------------------------------------------------------------- clock.json 侧袋

#[test]
fn 时钟偏移可读可写且不含密钥形状() {
    let dir = TempDir::new("clock");
    let s = store_in(&dir);
    assert_eq!(s.clock_load().unwrap(), None);

    let raw = r#"{"v":1,"offsetMs":-2500,"driftPpm":12,"measuredAt":1795300000000,"source":"sntp","confidenceMs":120,"calibratedTrueMs":1795300002500}"#;
    s.clock_save(raw).unwrap();
    assert_eq!(s.clock_load().unwrap().as_deref(), Some(raw));

    let on_disk = std::fs::read_to_string(dir.path().join("clock.json")).unwrap();
    // 明文文件里绝不该出现像 Base32 种子的东西
    assert!(!on_disk.contains("secret"), "clock.json 里出现了 secret");
}

#[test]
fn 时钟文件拒绝非对象与超大内容() {
    let dir = TempDir::new("clock-bad");
    let s = store_in(&dir);
    assert!(matches!(
        s.clock_save("[1,2,3]"),
        Err(StoreError::Invalid(_))
    ));
    assert!(matches!(
        s.clock_save("not json"),
        Err(StoreError::Invalid(_))
    ));
    let big = format!(r#"{{"v":1,"pad":"{}"}}"#, "x".repeat(5000));
    assert!(matches!(s.clock_save(&big), Err(StoreError::Invalid(_))));
    assert_eq!(s.clock_load().unwrap(), None);
}

// ---------------------------------------------------------------- 错口令代价

#[test]
fn 连错三次之后解锁变慢但正确口令仍然进得去() {
    use std::time::{Duration, Instant};
    let dir = TempDir::new("throttle");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    s.lock().unwrap();

    for i in 1..=3u32 {
        assert!(matches!(s.unlock("x"), Err(StoreError::BadKey)));
        assert_eq!(s.failure_count(), i, "第 {i} 次失败应计入次数");
    }
    // 第 4 次：先罚站 ≥500ms，再照旧报 BadKey
    let t = Instant::now();
    assert!(matches!(s.unlock("x"), Err(StoreError::BadKey)));
    assert!(
        t.elapsed() >= Duration::from_millis(400),
        "说好的罚站没发生"
    );
    assert_eq!(s.failure_count(), 4);

    // 正确的口令只是慢，不是进不去
    let t = Instant::now();
    assert_eq!(s.unlock("m").unwrap(), P0);
    assert!(t.elapsed() >= Duration::from_millis(400));
    assert_eq!(s.failure_count(), 0, "成功一次就该清零");

    // 计数已清零：下一次错误只记 1 次，不背着前面的账（时间断言交给上面那条）
    s.lock().unwrap();
    assert!(matches!(s.unlock("x"), Err(StoreError::BadKey)));
    assert_eq!(s.failure_count(), 1);
}

// ---------------------------------------------------------------- 版本 / 兼容

#[test]
fn 未来的库版本被明确拒绝而不是乱解() {
    let dir = TempDir::new("version");
    let s = store_in(&dir);
    s.init("m", P0).unwrap();
    let path = dir.path().join("vault.lotp");
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[5] = 9; // version u32 LE 的最低字节
    std::fs::write(&path, &bytes).unwrap();
    assert!(matches!(
        s.status(),
        Err(StoreError::Version { supported: 1, .. })
    ));
    assert!(matches!(s.unlock("m"), Err(StoreError::Version { .. })));
    let backup = dir.path().join(RECOVERY_FILE);
    std::fs::write(&backup, &bytes).unwrap();
    std::fs::remove_file(&path).unwrap();
    assert!(matches!(s.status(), Err(StoreError::Version { .. })));
    assert!(matches!(s.init("m", P0), Err(StoreError::Version { .. })));
    assert_eq!(std::fs::read(backup).unwrap(), bytes);
}

#[test]
fn 别的程序的文件不会被当成本库() {
    let dir = TempDir::new("foreign");
    std::fs::write(
        dir.path().join("vault.lotp"),
        b"just some text, not a vault at all",
    )
    .unwrap();
    let s = store_in(&dir);
    assert!(matches!(s.status(), Err(StoreError::Corrupt(_))));
    assert!(matches!(s.unlock("m"), Err(StoreError::Corrupt(_))));
}

#[cfg(windows)]
mod device_contract {
    use super::*;
    use lotp_store::{DEVICE_FILE, ESCAPE_FILE};
    use std::fs;
    const APP: &str = "public-app-lock";
    const BACKUP: &str = "public-backup-pass";

    #[test]
    fn independent_processes_publish_only_one_initial_protection() {
        use std::process::Command;
        const ROOT: &str = "LOCALOTP_TEST_CONCURRENT_DEVICE_ROOT";
        const ROLE: &str = "LOCALOTP_TEST_CONCURRENT_DEVICE_ROLE";
        if let Some(path) = std::env::var_os(ROOT) {
            let root = std::fs::canonicalize(path).unwrap();
            assert_eq!(root.parent(), Some(std::fs::canonicalize(std::env::temp_dir()).unwrap().as_path()));
            assert!(root.file_name().unwrap().to_string_lossy().starts_with("lotp-test-interprocess-"));
            let role = std::env::var(ROLE).unwrap();
            assert!(matches!(role.as_str(), "password" | "device"));
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !root.join("start").exists() {
                assert!(std::time::Instant::now() < deadline);
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let s = Store::with_kdf(&root, fast_kdf());
            // 标记文件名收敛为两个字面量：role 来自环境变量，不直接进路径，写点恒在已断言的 root 内。
            let (marker, result) = if role == "password" {
                ("password", s.init(APP, P1))
            } else {
                ("device", s.init_device(P0))
            };
            if let Err(e) = &result { assert!(matches!(e, StoreError::Invalid(_))); }
            fs::write(root.join(marker), if result.is_ok() { "won" } else { "lost" }).unwrap();
            return;
        }
        let dir = TempDir::new("interprocess");
        let mut children: Vec<_> = ["password", "device"].iter().map(|role| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "device_contract::independent_processes_publish_only_one_initial_protection"])
                .env(ROOT, dir.path()).env(ROLE, role)
                .stdout(std::process::Stdio::null()).spawn().unwrap()
        }).collect();
        fs::write(dir.path().join("start"), []).unwrap();
        for child in &mut children { assert!(child.wait().unwrap().success()); }
        let password = fs::read_to_string(dir.path().join("password")).unwrap() == "won";
        let device = fs::read_to_string(dir.path().join("device")).unwrap() == "won";
        assert_ne!(password, device);
        assert_eq!(dir.path().join(DEVICE_FILE).exists(), device);
        let restarted = store_in(&dir);
        if device { assert_eq!(restarted.unlock_device().unwrap(), P0); }
        else { assert_eq!(restarted.unlock(APP).unwrap(), P1); }
    }

    #[test]
    fn device_vault_survives_restart_and_exports_only_portable_password_backups() {
        let dir = TempDir::new("device");
        let s = store_in(&dir);
        assert_eq!(s.status().unwrap().protection, "device");
        s.init_device(P0).unwrap();
        s.write(P1).unwrap();
        let closed = store_in(&dir);
        let status = closed.status().unwrap();
        assert!(status.device_available);
        assert_eq!((status.state, status.protection), ("locked", "device"));
        assert_eq!(closed.unlock_device().unwrap(), P1);
        assert!(closed.snapshot(None).is_err());
        assert!(closed.snapshot(Some("")).is_err());
        let before = fs::read(s.vault_path()).unwrap();
        let portable = closed.snapshot(Some(BACKUP)).unwrap();
        assert_eq!(Store::open_snapshot(&portable, BACKUP).unwrap(), P1);
        assert!(Store::open_snapshot(&before, BACKUP).is_err());
        assert!(portable.starts_with(b"LOTP1") && portable != before);
        assert_eq!(fs::read(s.vault_path()).unwrap(), before);
        let other = TempDir::new("portable");
        let dst = store_in(&other);
        fs::write(dst.vault_path(), portable).unwrap();
        assert_eq!(dst.status().unwrap().protection, "password");
        assert!(dst.unlock(APP).is_err());
        assert_eq!(dst.unlock(BACKUP).unwrap(), P1);
        assert!(!other.path().join(DEVICE_FILE).exists());
        closed.lock().unwrap();
        assert!(closed.snapshot(Some(BACKUP)).is_err());
    }

    #[test]
    fn explicit_lock_changes_require_authority_and_old_sessions_cannot_write_back() {
        let dir = TempDir::new("device-lock");
        let s = store_in(&dir);
        s.init_device(P1).unwrap();
        let old = store_in(&dir);
        old.unlock_device().unwrap();
        s.enable_app_lock(APP).unwrap();
        assert!(!dir.path().join(DEVICE_FILE).exists());
        let protected = fs::read(s.vault_path()).unwrap();
        assert!(old.write(P0).is_err());
        assert!(s.unlock_device().is_err());
        let restart = store_in(&dir);
        assert_eq!(restart.status().unwrap().protection, "password");
        assert!(restart.preview_local_recovery(None).is_err());
        assert_eq!(restart.preview_local_recovery(Some(APP)).unwrap().payload, P1);
        assert!(restart.disable_app_lock(APP).is_err(), "必须先解锁本机库");
        assert_eq!(restart.unlock(APP).unwrap(), P1);
        assert!(restart.disable_app_lock("incorrect").is_err());
        assert_eq!(fs::read(s.vault_path()).unwrap(), protected);
        assert_eq!(restart.snapshot(None).unwrap(), protected);
        let restored_bak = TempDir::new("lock-bak");
        let backup = store_in(&restored_bak);
        fs::copy(s.vault_path().with_extension("lotp.bak"), backup.vault_path()).unwrap();
        assert_eq!(backup.unlock(APP).unwrap(), P1);
        restart.disable_app_lock(APP).unwrap();
        assert_eq!(fs::read(s.vault_path().with_extension("lotp.bak")).unwrap(), protected);
        assert!(s.write(P0).is_err(), "旧口令会话不得覆盖新设备库");
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P1);
        assert!(store_in(&dir).unlock(APP).is_err());
        assert_eq!(restart.preview_local_recovery(None).unwrap().payload, P1);
    }

    #[test]
    fn device_backup_preserves_the_last_copy_on_failure_and_restores_with_the_windows_key() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("device-local-backup");
        let store = store_in(&dir);
        let backup = dir.path().join(RECOVERY_FILE);
        store.init_device(P0).unwrap();
        let original = fs::read(&backup).unwrap();
        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(&backup).unwrap();
        store.write(P1).unwrap();
        assert_eq!(store.read().unwrap(), P1);
        assert_eq!(store.status().unwrap().local_backup_state, "retry");
        assert_eq!(fs::read(&backup).unwrap(), original);
        let candidate = store.preview_local_recovery(None).unwrap();
        assert_eq!(candidate.payload, P0);
        assert_eq!(candidate.primary_payload.as_deref(), Some(P1));
        assert!(store.enable_app_lock(APP).is_err(), "无法替换可免口令打开的副本时不能承诺已上锁");
        assert_eq!(store.status().unwrap().protection, "device");
        drop(blocker);

        store.reconcile_local_backup().unwrap();
        let reopened = store_in(&dir);
        fs::remove_file(reopened.vault_path()).unwrap();
        assert_eq!(reopened.status().unwrap().state, "recovery");
        let candidate = reopened.preview_local_recovery(None).unwrap();
        assert_eq!(candidate.payload, P1);
        assert_eq!(reopened.restore_local_recovery(&candidate.revision, None).unwrap(), P1);
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P1);
    }

    #[test]
    fn partial_transition_keeps_the_committed_vault_and_backup_password_protected() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("interrupted-transition");
        let s = store_in(&dir);
        s.init(APP, P1).unwrap();
        let original = fs::read(s.vault_path()).unwrap();
        // Windows 允许读，但拒绝最后一步 rename/delete，强制两次文件发布之间的失败。
        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(s.vault_path()).unwrap();
        assert!(s.disable_app_lock(APP).is_err());
        drop(blocker);
        assert_eq!(s.status().unwrap().protection, "password");
        assert_eq!(fs::read(s.vault_path()).unwrap(), original);
        assert_eq!(fs::read(s.vault_path().with_extension("lotp.bak")).unwrap(), original);
        // 三段发布（.bak → escape → 主库）的中途一致性：主库 rename 被挡住时，逃生件已经落盘，
        // 但它承载的就是当前主库那份口令版字节，主库没被销毁，status 也不把它报成逃生口。
        assert_eq!(fs::read(dir.path().join(ESCAPE_FILE)).unwrap(), original);
        assert!(!s.status().unwrap().escape_available, "主库还是口令保护，谈不上设备库逃生");
        assert!(s.unlock_device().is_err(), "未提交的 sidecar 无法解开口令库");
        assert_eq!(store_in(&dir).unlock(APP).unwrap(), P1);
        s.disable_app_lock(APP).unwrap();
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P1);
        assert_eq!(fs::read(dir.path().join(ESCAPE_FILE)).unwrap(), original);
        assert!(store_in(&dir).status().unwrap().escape_available);

        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(s.vault_path()).unwrap();
        assert!(s.enable_app_lock(APP).is_err());
        drop(blocker);
        // 开启方向不发布逃生件，而清除它排在主库发布之后：切换没成功就不许先毁掉副本。
        assert!(dir.path().join(ESCAPE_FILE).exists(), "主库还没转回口令保护，不得清除逃生件");
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P1);
        s.enable_app_lock(APP).unwrap();
        assert_eq!(store_in(&dir).unlock(APP).unwrap(), P1);
        assert!(!dir.path().join(ESCAPE_FILE).exists(), "主库回到口令保护后逃生件应被清除");
    }

    // ------------------------------------------------------------ P1：设备库逃生副本
    //
    // 设备模式的主钥匙是 DPAPI 包裹的随机口令，DPAPI 一失效（重装系统 / profile 损坏 /
    // 域密码重置且未备份）主库就永久打不开。逃生口是独立的 vault.escape.lotp：每次「关闭
    // 应用锁」把当时的口令版主库字节原样发布过去。它刻意不与 vault.lotp.bak 共用 —— .bak 是
    // 每次写入都轮换的断电回滚件（write_atomic），活不过第一次成功写入；这里的断言之一反转
    // 正是那件事（见 escape_copy_survives_later_writes_...）。
    // 测试口令沿用文件里的公开合成常量 APP / BACKUP，零真实凭据。

    /// 从 LOTP1 字节里取头部 JSON（布局见 envelope.rs 顶注：MAGIC 5 + version 4 + hlen 4）。
    fn escape_header(bytes: &[u8]) -> Vec<u8> {
        let hlen = u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
        bytes[13..13 + hlen].to_vec()
    }

    /// 用改过的头部 JSON 拼回整份文件（hlen/blen 都不动，所以结构仍然自洽）。
    fn escape_with_header(bytes: &[u8], header: &[u8]) -> Vec<u8> {
        let hlen = u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
        let mut out = bytes[..13].to_vec();
        out.extend_from_slice(header);
        out.extend_from_slice(&bytes[13 + hlen..]);
        out
    }

    #[test]
    fn escape_copy_survives_later_writes_and_reopens_the_vault_after_dpapi_loss() {
        let dir = TempDir::new("escape-survive");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        // 关闭先进几轮改动：逃生件必须承载「关闭那一刻」的负载，不是建库时的空库
        s.write(P1).unwrap();
        s.write(P0).unwrap();
        s.write(P1).unwrap();
        let at_disable = fs::read(s.vault_path()).unwrap();
        s.disable_app_lock(APP).unwrap();

        let escape = dir.path().join(ESCAPE_FILE);
        assert_eq!(fs::read(&escape).unwrap(), at_disable, "逃生件应等于关闭前的口令版主库");
        assert!(s.status().unwrap().escape_available);

        // 回归钉（旧缺陷的反面）：此后每一次成功写入都不得销毁逃生副本。
        for _ in 0..5 {
            s.write(P0).unwrap();
            s.write(P1).unwrap();
        }
        assert_eq!(fs::read(&escape).unwrap(), at_disable, "普通写入不得动逃生副本");
        assert!(s.status().unwrap().escape_available);
        // 对照：同一批写入里 .bak 被 write_atomic 轮换掉了 —— 这正是它当不了逃生件、
        // 必须另立 vault.escape.lotp 的原因（旧文档承诺的逃生口活不过第一次成功写入）。
        assert_ne!(
            fs::read(s.vault_path().with_extension("lotp.bak")).unwrap(),
            at_disable,
            ".bak 应当已被后续写入轮换（否则这条对照没有钉住任何东西）"
        );

        // 逃生件是一个标准 LOTP1 口令库：device=false 被 skip_serializing 省略，头部里
        // 根本没有这个字段 —— 不认识它的旧版二进制也会照样当普通口令库读，不会误判。
        let header = String::from_utf8(escape_header(&at_disable)).unwrap();
        assert!(header.contains("\"format\":\"localotp\""), "{header}");
        assert!(!header.contains("\"device\""), "逃生件头部不该出现 device 字段：{header}");
        // 同一份字节也满足便携快照的口径（open_snapshot 会拒绝设备保护头）。
        assert_eq!(Store::open_snapshot(&at_disable, APP).unwrap(), P1);

        // 模拟 DPAPI 失效：把逃生件改名成主库放进另一个目录，用关闭前的应用口令打开。
        let rescue = TempDir::new("escape-rescue");
        let r = store_in(&rescue);
        fs::copy(&escape, r.vault_path()).unwrap();
        let st = r.status().unwrap();
        assert!(st.exists);
        assert_eq!(st.protection, "password");
        assert!(!st.escape_available, "主库不是设备保护库时没有逃生口可言");
        assert!(r.unlock_device().is_err(), "逃生副本本身不受 DPAPI 保护");
        assert_eq!(r.unlock(APP).unwrap(), P1);
        assert!(!rescue.path().join(DEVICE_FILE).exists(), "恢复目录不该有 sidecar");
    }

    #[test]
    fn enabling_app_lock_clears_the_escape_copy() {
        let dir = TempDir::new("escape-clear");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        assert!(!dir.path().join(ESCAPE_FILE).exists(), "开启应用锁不该产出逃生件");
        s.disable_app_lock(APP).unwrap();
        assert!(dir.path().join(ESCAPE_FILE).exists());
        assert!(s.status().unwrap().escape_available);
        s.enable_app_lock(APP).unwrap();
        // 主库回到口令保护后，逃生件只剩「泄露已删账号」的坏处，与 sidecar 一并清除。
        assert!(!dir.path().join(ESCAPE_FILE).exists(), "重开应用锁要连逃生件一起清除");
        assert!(!dir.path().join(DEVICE_FILE).exists());
        assert!(!s.status().unwrap().escape_available);
        assert_eq!(store_in(&dir).unlock(APP).unwrap(), P0);
    }

    #[test]
    fn a_stuck_escape_copy_is_reported_unavailable_once_the_vault_uses_a_password() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("escape-stuck");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        s.disable_app_lock(APP).unwrap();
        let escape = dir.path().join(ESCAPE_FILE);
        // 以只读共享方式占住逃生件（索引器 / 杀软的典型占用），删除当场失败。
        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(&escape).unwrap();
        s.enable_app_lock(APP).unwrap();
        assert!(fs::metadata(&escape).is_ok(), "删除失败时残留件仍留在磁盘上（不谎报已清除）");
        let st = s.status().unwrap();
        assert_eq!(st.protection, "password");
        assert!(!st.escape_available, "主库已是口令库，残留件不得报成可用逃生口");
        drop(blocker);
        // 下一次成功关闭应用锁把它覆盖成新的逃生代次。
        let at_disable = fs::read(s.vault_path()).unwrap();
        s.disable_app_lock(APP).unwrap();
        assert_eq!(fs::read(&escape).unwrap(), at_disable);
        assert!(s.status().unwrap().escape_available);
    }

    #[test]
    fn each_disable_publishes_a_fresh_escape_generation() {
        let dir = TempDir::new("escape-generation");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        let gen1 = fs::read(s.vault_path()).unwrap();
        s.disable_app_lock(APP).unwrap();
        let escape = dir.path().join(ESCAPE_FILE);
        assert_eq!(fs::read(&escape).unwrap(), gen1);
        // 换一条应用口令再来一轮：逃生件只保留末次关闭那一代，不是历史存档。
        s.enable_app_lock(BACKUP).unwrap();
        let gen2 = fs::read(s.vault_path()).unwrap();
        s.disable_app_lock(BACKUP).unwrap();
        let published = fs::read(&escape).unwrap();
        assert_eq!(published, gen2);
        assert_ne!(published, gen1, "两次关闭各自换 salt/iv，逃生件不得停在旧一代");
        for (bytes, good, wrong) in [(&gen1[..], APP, BACKUP), (&gen2[..], BACKUP, APP)] {
            let rescue = TempDir::new("escape-gen");
            let r = store_in(&rescue);
            fs::write(r.vault_path(), bytes).unwrap();
            assert_eq!(r.unlock(good).unwrap(), P0);
            r.lock().unwrap();
            assert!(matches!(r.unlock(wrong), Err(StoreError::BadKey)));
        }
    }

    #[test]
    fn escape_available_only_means_the_copy_is_structurally_intact() {
        let dir = TempDir::new("escape-structure");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        s.disable_app_lock(APP).unwrap();
        let escape = dir.path().join(ESCAPE_FILE);
        let good = fs::read(&escape).unwrap();
        assert!(s.status().unwrap().escape_available);
        let aad_len = 13 + u32::from_le_bytes([good[9], good[10], good[11], good[12]]) as usize;

        // unseal 必炸的两处偏移：version（第 5 字节，抬高即 Version 错）与 blen（声明长度与
        // 实际不符即 Corrupt）。头部结构坏了 → 如实报 false，且主库读路径零影响、status 不冒错。
        for pos in [5usize, aad_len] {
            let mut bad = good.clone();
            bad[pos] ^= 0xFF;
            fs::write(&escape, &bad).unwrap();
            let st = s.status().unwrap();
            assert!(st.exists);
            assert_eq!(st.protection, "device");
            assert!(!st.escape_available, "偏移 {pos} 的头部破坏必须让逃生件报 false");
        }

        // 反面同样要钉住：unseal 只看头部结构与长度，不校验 GCM 标签、更不派生密钥。
        // 所以 true 只代表「结构完整」，UI 与 README 都不许把它说成「可以解开」。
        fs::write(&escape, &good).unwrap();
        assert!(s.status().unwrap().escape_available);
        let mut tag_flip = good.clone();
        let last = tag_flip.len() - 1;
        tag_flip[last] ^= 0x01; // 改认证标签：解不开，但结构仍然自洽
        fs::write(&escape, &tag_flip).unwrap();
        assert!(s.status().unwrap().escape_available, "标签要到 open 才校验，这里如实报结构完整");

        let mut header = escape_header(&good);
        let needle = b"\"salt\":\"";
        let at = header.windows(needle.len()).position(|w| w == needle).unwrap() + needle.len();
        header[at] = if header[at] == b'A' { b'B' } else { b'A' }; // 同长度的合法 base64 字符
        let salt_flip = escape_with_header(&good, &header);
        fs::write(&escape, &salt_flip).unwrap();
        assert!(s.status().unwrap().escape_available);
        // 这份「结构完整」的逃生件其实永远解不开了（头部进了 AAD）—— 口径必须诚实。
        let dead = TempDir::new("escape-dead");
        let d = store_in(&dead);
        fs::copy(&escape, d.vault_path()).unwrap();
        assert!(matches!(d.unlock(APP), Err(StoreError::BadKey)));
        fs::write(&escape, &good).unwrap();
        assert_eq!(fs::read(&escape).unwrap(), good);
    }

    #[test]
    fn a_blocked_escape_publish_aborts_the_disable_and_keeps_the_password_vault() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("escape-blocked");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        s.enable_app_lock(APP).unwrap();
        s.write(P1).unwrap();
        let original = fs::read(s.vault_path()).unwrap();
        // 逃生件被只读共享方式占住 → 覆盖它的 rename 失败。这里必须硬失败：
        // 静默降级会造出「用户以为有逃生件、实际没有」，正是这个 P1 要消灭的根因。
        let escape = dir.path().join(ESCAPE_FILE);
        fs::write(&escape, b"stale synthetic copy").unwrap();
        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(&escape).unwrap();
        let err = s.disable_app_lock(APP).unwrap_err();
        assert!(matches!(err, StoreError::Io { .. }), "逃生件发布失败必须冒错：{err:?}");
        drop(blocker);

        assert_eq!(fs::read(s.vault_path()).unwrap(), original, "主库一个字节都不许动");
        assert_eq!(fs::read(&escape).unwrap(), b"stale synthetic copy", "发布失败不得留下半个逃生件");
        // .bak 的既有双发布语义未改：失败路径上它等于当前主库（仍是可解的口令库）。
        assert_eq!(fs::read(s.vault_path().with_extension("lotp.bak")).unwrap(), original);
        let st = s.status().unwrap();
        assert_eq!(st.protection, "password");
        assert!(!st.escape_available);
        assert_eq!(s.read().unwrap(), P1, "切换失败后原口令会话照旧可用");
        // 三个 InitTemp 都由 Drop 自清理：目录里不许留下 .init- 临时件。
        let residue: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".init-"))
            .collect();
        assert!(residue.is_empty(), "残留临时文件：{residue:?}");
        // 解除占用后同一次关闭可以重做成功
        let at_disable = fs::read(s.vault_path()).unwrap();
        s.disable_app_lock(APP).unwrap();
        assert_eq!(fs::read(&escape).unwrap(), at_disable);
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P1);
    }

    #[test]
    fn missing_damaged_or_mismatched_device_credential_never_reinitializes_the_vault() {
        let dir = TempDir::new("missing-sidecar");
        let s = store_in(&dir);
        s.init_device(P1).unwrap();
        let path = dir.path().join(DEVICE_FILE);
        let primary = fs::read(s.vault_path()).unwrap();
        fs::remove_file(&path).unwrap();
        let other = TempDir::new("foreign-sidecar");
        store_in(&other).init_device(P0).unwrap();
        let wrong_blob = fs::read(other.path().join(DEVICE_FILE)).unwrap();
        for replacement in [None, Some(&b"invalid DPAPI"[..]), Some(wrong_blob.as_slice())] {
            if let Some(blob) = replacement { fs::write(&path, blob).unwrap(); }
            let restart = store_in(&dir);
            assert_eq!(restart.status().unwrap().protection, "device");
            assert!(restart.unlock_device().is_err());
            assert!(s.write(P0).is_err());
            assert!(s.enable_app_lock(APP).is_err());
            assert!(restart.init_device(P0).is_err());
            assert!(restart.init(APP, P0).is_err());
            assert_eq!(fs::read(s.vault_path()).unwrap(), primary);
        }
    }

    // ------------------------------------------------------------ P2：孤儿 sidecar 与首启死锁
    //
    // 判据只有一条线：主库 vault.lotp 是否已提交。
    //   没提交 → 解不开的 vault.device 是跨机拷贝 / 中断建库留下的残骸，改名隔离（保留字节）
    //            之后照常建库；status() 报 orphan_device_key=true 而不是冒错。
    //   已提交 → 一律 fail-closed：连状态字段都不去探测 sidecar，任何路径都不许碰它。
    // 隔离副本命名为 vault.device.orphan-<pid>-<seq>-<nonce>.lotp（store.rs 里字符串拼接；
    // .lotp 尾巴是承重，见 orphan_prefix()/ORPHAN_SUFFIX 上的实测说明），且刻意不包成
    // InitTemp —— 临时件的 Drop 会把它删掉，「保留字节供事后人工取回」当场失效。

    #[test]
    fn interrupted_device_creation_reuses_only_a_readable_existing_sidecar() {
        let dir = TempDir::new("staged-sidecar");
        let s = store_in(&dir);
        s.init_device(P1).unwrap();
        let staged = TempDir::new("orphan");
        let retry = store_in(&staged);
        let path = staged.path().join(DEVICE_FILE);
        // 一、不可解的孤儿。旧断言是 status().is_err() + 两条 init 全 err —— 那正是首启死锁
        // 本身（没有库、没有可解 sidecar、又被挡回去重建），现在反转成「如实报孤儿 + 能自救」。
        fs::write(&path, b"invalid").unwrap();
        let st = retry.status().unwrap();
        assert!(!st.exists);
        assert_eq!(st.state, "absent");
        assert!(st.orphan_device_key, "解不开的 sidecar + 无主库必须报孤儿");
        assert!(!st.escape_available, "缺少主库时不报告本机恢复副本");
        assert!(orphan_copies(&staged).is_empty(), "查询状态不能隔离文件");
        retry.init_device(P0).unwrap();
        let st = retry.status().unwrap();
        assert!(st.exists);
        assert!(!st.orphan_device_key, "已隔离并新建后不再报告旧密钥");
        assert!(!st.escape_available, "直接建立设备库不会产生本机恢复副本");
        // 孤儿是「改名移走」而不是就地覆盖：vault.device 现在是新库自己的、可解的密文。
        assert_ne!(fs::read(&path).unwrap(), b"invalid", "旧孤儿必须让位给新 sidecar");
        let orphans = orphan_copies(&staged);
        assert_eq!(orphans.len(), 1, "隔离副本恰好一份：{orphans:?}");
        assert!(
            orphans[0].starts_with(&orphan_prefix()) && orphans[0].ends_with(ORPHAN_SUFFIX),
            "隔离副本的前后缀都得钉死：少前缀认不出是谁的残骸，少 .lotp 就脱离 .gitignore/check-no-secret 的视野：{}",
            orphans[0]
        );
        assert_eq!(
            fs::read(staged.path().join(&orphans[0])).unwrap(),
            b"invalid",
            "隔离是改名保留字节，不是静默丢弃（用户也许还能恢复 DPAPI 主密钥）"
        );
        assert_eq!(store_in(&staged).unlock_device().unwrap(), P0, "新库用全新随机口令可解");
        // 留着隔离副本不影响之后每次正常打开（它是残骸，不参与状态机）
        assert_eq!(store_in(&staged).unlock_device().unwrap(), P0);

        // 二、可解 sidecar：语义一字不动 —— 复用原 binding，而不是重置（这一截保持原断言）。
        fs::remove_file(retry.vault_path()).unwrap(); // 回到「主库尚未提交」
        fs::remove_file(staged.path().join(RECOVERY_FILE)).unwrap();
        fs::copy(dir.path().join(DEVICE_FILE), &path).unwrap();
        let original = fs::read(&path).unwrap();
        let st = retry.status().unwrap();
        assert_eq!(st.state, "absent");
        assert!(!st.orphan_device_key, "解得开的 sidecar 不是孤儿");
        retry.init_device(P0).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original, "可解 sidecar 必须原样复用");
        assert_eq!(orphan_copies(&staged).len(), 1, "复用路径不得再产隔离副本");
        assert_eq!(store_in(&staged).unlock_device().unwrap(), P0);
    }

    #[test]
    fn password_init_quarantines_an_unreadable_orphan_but_never_a_readable_sidecar() {
        let dir = TempDir::new("readable-for-password-init");
        let s = store_in(&dir);
        s.init_device(P0).unwrap();
        let readable = fs::read(dir.path().join(DEVICE_FILE)).unwrap();

        // 可解 sidecar + 无主库：口令 init 照旧拒覆盖，sidecar 与目录分毫不动。
        // （那条「已有设备密钥，不能覆盖。」只保护解得开的 sidecar，语义未改。）
        let kept = TempDir::new("readable-sidecar");
        let kept_store = store_in(&kept);
        fs::write(kept.path().join(DEVICE_FILE), &readable).unwrap();
        let st = kept_store.status().unwrap();
        assert_eq!(st.state, "absent");
        assert!(!st.orphan_device_key);
        assert!(
            matches!(kept_store.init(APP, P1), Err(StoreError::Invalid(_))),
            "已有可解设备密钥时不许用口令建库覆盖"
        );
        assert_eq!(fs::read(kept.path().join(DEVICE_FILE)).unwrap(), readable);
        assert!(orphan_copies(&kept).is_empty(), "可解 sidecar 不得被隔离");

        // 不可解孤儿：口令 init 走同一条重置路径（首启两条路都不该卡死）。
        let fresh = TempDir::new("orphan-password-init");
        let fresh_store = store_in(&fresh);
        fs::write(fresh.path().join(DEVICE_FILE), b"invalid").unwrap();
        fresh_store.init(APP, P1).unwrap();
        assert!(!fresh.path().join(DEVICE_FILE).exists());
        let orphans = orphan_copies(&fresh);
        assert_eq!(orphans.len(), 1, "隔离副本恰好一份：{orphans:?}");
        assert_eq!(fs::read(fresh.path().join(&orphans[0])).unwrap(), b"invalid");
        assert_eq!(fresh_store.unlock(APP).unwrap(), P1);
        assert_eq!(store_in(&fresh).unlock(APP).unwrap(), P1);
    }

    #[test]
    fn a_blocked_quarantine_aborts_init_and_leaves_the_orphan_in_place() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("orphan-quarantine-blocked");
        let s = store_in(&dir);
        let path = dir.path().join(DEVICE_FILE);
        fs::write(&path, b"invalid").unwrap();
        assert!(s.status().unwrap().orphan_device_key);
        // 只读共享方式占住 sidecar：rename 需要对源持 DELETE 访问，这里当场失败。
        let blocker = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        let err = s.init_device(P0).unwrap_err();
        assert!(matches!(err, StoreError::Io { .. }), "隔离失败必须整次 init 报错：{err:?}");
        assert!(!s.vault_path().exists(), "隔离没成功就不该产出主库");
        assert_eq!(fs::read(&path).unwrap(), b"invalid", "fail-closed：sidecar 不许被改名或删掉");
        assert!(orphan_copies(&dir).is_empty(), "隔离失败不留半个副本");
        // 也不能因为设备 init 失败就退化成建口令库（那会绕开同一道 sidecar 检查）
        assert!(matches!(s.init(APP, P1), Err(StoreError::Io { .. })), "两条 init 路径共用同一判定");
        assert!(!s.vault_path().exists());
        drop(blocker);
        // 解除占用后同一个目录可以正常自救一次
        s.init_device(P0).unwrap();
        assert_eq!(orphan_copies(&dir).len(), 1);
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P0);
    }

    #[test]
    fn an_unreadable_sidecar_beside_a_committed_vault_is_never_quarantined() {
        // P2 的红线：孤儿分支只在「主库不存在」时可达。这份库已经提交（vault.lotp 在盘上），
        // sidecar 被换成解不开的字节 —— 那是「有库打不开」，不是残骸，一个字节都不许放松。
        let dir = TempDir::new("committed-vault-foreign-sidecar");
        let s = store_in(&dir);
        s.init_device(P1).unwrap();
        let primary = fs::read(s.vault_path()).unwrap();
        let path = dir.path().join(DEVICE_FILE);
        fs::write(&path, b"invalid").unwrap();

        let restart = store_in(&dir);
        let st = restart.status().unwrap();
        assert!(st.exists);
        assert_eq!(st.protection, "device");
        assert!(!st.orphan_device_key, "主库存在时孤儿分支必须不可达（主库分支从不探测 sidecar）");
        assert!(restart.unlock_device().is_err(), "DPAPI 解不开就是解不开，不许被重置绕过");
        assert!(matches!(restart.init_device(P0), Err(StoreError::Invalid(_))));
        assert!(matches!(restart.init(APP, P0), Err(StoreError::Invalid(_))));
        assert!(matches!(s.write(P0), Err(StoreError::Invalid(_))), "换过 sidecar 后旧会话不得写回");
        assert_eq!(fs::read(s.vault_path()).unwrap(), primary, "主库一个字节都不许动");
        assert_eq!(fs::read(&path).unwrap(), b"invalid", "解不开的 sidecar 也不许被改名或删掉");
        assert!(orphan_copies(&dir).is_empty(), "已提交库旁边不许出现隔离副本");
    }

    #[test]
    fn another_instance_never_sees_a_building_sidecar_as_an_orphan() {
        // 一个实例正在建库（sidecar 先发布、主库后发布），另一个实例只在旁边读 status()。
        // 不变量：可解 sidecar 在任何交错下都不是孤儿。这条不保证一定踩中那个窗口，
        // 它保证的是「只要踩中就绝不会误判」，顺带钉住 status() 只读、不会被建库锁饿死。
        let dir = TempDir::new("orphan-while-building");
        let a = store_in(&dir);
        let b = store_in(&dir);
        let gate = Arc::new(Barrier::new(2));
        let ga = gate.clone();
        let gb = gate.clone();
        let (built, orphans) = std::thread::scope(|scope| {
            let ta = scope.spawn(move || {
                ga.wait();
                a.init_device(P0)
            });
            let tb = scope.spawn(move || {
                gb.wait();
                let mut count = 0u32;
                for _ in 0..400 {
                    let st = b.status().expect("建库途中的可解 sidecar 不得让 status 冒错");
                    assert_eq!(st.state, if st.exists { "locked" } else { "absent" });
                    count += st.orphan_device_key as u32;
                }
                count
            });
            (ta.join().unwrap(), tb.join().unwrap())
        });
        built.unwrap();
        assert_eq!(orphans, 0, "任何一次 status 都不许把正在建的库报成孤儿");
        assert_eq!(store_in(&dir).unlock_device().unwrap(), P0);
        assert!(orphan_copies(&dir).is_empty(), "可解 sidecar 不该被隔离");
    }

    #[test]
    fn device_and_password_first_saves_cannot_replace_one_another() {
        let dir = TempDir::new("device-race");
        let gate = Arc::new(Barrier::new(2));
        let a = store_in(&dir);
        let b = store_in(&dir);
        let other = gate.clone();
        let a = std::thread::spawn(move || { other.wait(); a.init_device(P0) });
        gate.wait();
        let b = b.init(APP, P1);
        let a = a.join().unwrap();
        assert_ne!(a.is_ok(), b.is_ok());
        let s = store_in(&dir);
        if b.is_ok() {
            assert_eq!(s.status().unwrap().protection, "password");
            assert!(s.unlock_device().is_err());
            assert!(s.init_device(P0).is_err());
            assert!(!dir.path().join(DEVICE_FILE).exists());
            assert_eq!(s.unlock(APP).unwrap(), P1);
        } else {
            assert_eq!(s.unlock_device().unwrap(), P0);
        }
    }
}
