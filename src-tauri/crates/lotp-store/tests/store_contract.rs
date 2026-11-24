//! `Store` 的行为契约测试 —— 与前端 `tests/vault.test.ts` 一一对应。
//!
//! 为什么要两份：前端那份跑的是内存假后端（能在浏览器/vitest 里跑），这份跑的是真正的
//! 落盘加密后端。两边的**语义**必须一致，否则换后端时 UI 会静默地按错误的假设写数据。
//!
//! 这里一律用低 KDF 参数（log_n=12，约 20ms），生产默认档由 `kdf.rs` 的单测覆盖。

use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use lotp_store::{KdfParams, Store, StoreError};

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

// ---------------------------------------------------------------- 首启

#[test]
fn 新机器上没有库时状态是空而不是报错() {
    let dir = TempDir::new("fresh");
    let s = store_in(&dir);
    let st = s.status().unwrap();
    assert!(!st.exists);
    assert_eq!(st.format_version, None);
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
    let names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(
        names,
        vec![std::ffi::OsString::from("vault.lotp")],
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
    assert_eq!(names.len(), 2, "不得残留本次 init 临时文件");
    assert!(!names.iter().any(|n| n.to_string_lossy().contains(".init-")));
}

#[test]
fn 空口令不能建库() {
    let dir = TempDir::new("empty-master");
    let s = store_in(&dir);
    assert!(matches!(s.init("", P0), Err(StoreError::Invalid(_))));
    assert!(!s.status().unwrap().exists);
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
