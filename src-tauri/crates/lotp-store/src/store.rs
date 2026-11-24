//! 落盘与状态机：谁是权威（磁盘上的 `.lotp` 文件）、怎么写坏不了、错口令怎么限速。
//!
//! 语义（库里有哪些字段、条目合不合法）**不在这里** —— 那是前端 `src/core/schema.ts`
//! 的职责，本 crate 只把负载当成一段 UTF-8 JSON 字节。这样库格式的权威定义只有一处。

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use rand::RngCore as _;
use zeroize::Zeroizing;

use crate::envelope::{self, Header, IV_LEN, SALT_LEN};
use crate::error::StoreError;
use crate::kdf::{self, KdfParams};

pub const VAULT_FILE: &str = "vault.lotp";
pub const CLOCK_FILE: &str = "clock.json";

/// 连续错多少次之后开始加时；每次额外等待 500ms × 次数，最多 5 秒。
const THROTTLE_AFTER: u32 = 3;
const THROTTLE_STEP_MS: u64 = 500;
const THROTTLE_MAX_MS: u64 = 5_000;
static INIT_SEQ: AtomicU64 = AtomicU64::new(0);

/// 进程级首次建库互斥。Store 实例锁看不见同目录的另一个实例，所以键是
/// 规范化后的库文件绝对路径，而不是实例地址。硬链接与 create_new 仍是最终兜底。
fn init_lock_for(dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut key = canonical.join(VAULT_FILE).to_string_lossy().into_owned();
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    let mut table = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    table
        .entry(key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// 只清理本次 create_new 创建的文件；绝不按文件名模式或固定 tmp 名清理。
struct InitTemp {
    path: PathBuf,
}

impl Drop for InitTemp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn create_init_temp(target: &Path, bytes: &[u8]) -> Result<InitTemp, StoreError> {
    let nonce = random_bytes(16);
    let nonce = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let seq = INIT_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = target.with_extension(format!(
        "lotp.init-{}-{seq}-{nonce}.tmp",
        std::process::id()
    ));
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|source| StoreError::Io {
            context: format!("独占创建 {:?}", tmp),
            source,
        })?;
    let cleanup = InitTemp { path: tmp.clone() };
    f.write_all(bytes).map_err(|source| StoreError::Io {
        context: format!("写入 {:?}", tmp),
        source,
    })?;
    f.sync_all().map_err(|source| StoreError::Io {
        context: "刷盘失败".into(),
        source,
    })?;
    drop(f);
    Ok(cleanup)
}

fn publish_init(tmp: &InitTemp, target: &Path) -> Result<(), StoreError> {
    if target.exists() {
        return Err(StoreError::Invalid("库已存在，不会被覆盖".into()));
    }
    // 同目录、同文件系统上的原子不覆盖发布；不支持硬链接就失败关闭，
    // 绝不退回会覆盖目标文件的 rename。
    std::fs::hard_link(&tmp.path, target).map_err(|source| {
        if source.kind() == std::io::ErrorKind::AlreadyExists {
            StoreError::Invalid("库已存在，不会被覆盖".into())
        } else {
            StoreError::Io {
                context: format!("不覆盖发布 {:?}", target),
                source,
            }
        }
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Status {
    pub exists: bool,
    /// `"absent"`（还没建库） / `"locked"` / `"unlocked"`。
    /// 界面靠它区分「该去建库」和「该问口令」，只给一个 bool 会把两件事混起来。
    pub state: &'static str,
    pub format_version: Option<u32>,
}

struct Unlocked {
    key: Zeroizing<Vec<u8>>,
    header: Header,
}

#[derive(Default)]
struct Attempts {
    fails: u32,
}

pub struct Store {
    dir: PathBuf,
    /// 新建/换口令时用的 KDF 参数。已存在的库一律按**文件头里写的**参数派生，
    /// 所以改这里不会影响旧库能不能解开。测试用低参数跑，生产用默认档。
    kdf: KdfParams,
    unlocked: Mutex<Option<Unlocked>>,
    attempts: Mutex<Attempts>,
}

impl Store {
    pub fn new(dir: impl AsRef<Path>) -> Self {
        Self::with_kdf(dir, KdfParams::default())
    }

    pub fn with_kdf(dir: impl AsRef<Path>, kdf: KdfParams) -> Self {
        Store {
            dir: dir.as_ref().to_path_buf(),
            kdf,
            unlocked: Mutex::new(None),
            attempts: Mutex::new(Attempts::default()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn vault_path(&self) -> PathBuf {
        self.dir.join(VAULT_FILE)
    }

    pub fn clock_path(&self) -> PathBuf {
        self.dir.join(CLOCK_FILE)
    }

    pub fn is_locked(&self) -> bool {
        self.unlocked.lock().map(|g| g.is_none()).unwrap_or(false)
    }

    /// 连错了几次（UI 可用来提示「再错 N 次就要开始等」，也让测试能直接看状态而不是猜时间）。
    pub fn failure_count(&self) -> u32 {
        self.attempts.lock().map(|a| a.fails).unwrap_or(0)
    }

    /// 新建库会用哪一档 KDF，给界面文案用。**已存在的库按文件头里的参数走**，
    /// 所以这个值不代表「当前库的强度」，别拿它做判断。
    pub fn kdf_label(&self) -> String {
        self.kdf.label()
    }

    // ---------- 只读 ----------

    /// 不派生密钥、不解密，只看魔数与版本，所以很便宜。
    pub fn status(&self) -> Result<Status, StoreError> {
        match std::fs::read(self.vault_path()) {
            Ok(bytes) => {
                let sealed = envelope::unseal(&bytes)?;
                Ok(Status {
                    exists: true,
                    state: if self.is_locked() {
                        "locked"
                    } else {
                        "unlocked"
                    },
                    format_version: Some(sealed.version),
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Status {
                exists: false,
                state: "absent",
                format_version: None,
            }),
            Err(source) => Err(StoreError::Io {
                context: format!("读取 {:?}", self.vault_path()),
                source,
            }),
        }
    }

    // ---------- 首启 ----------

    /// 建库。**已存在时绝不覆盖**（覆盖等于把用户的库删了）。
    pub fn init(&self, master: &str, payload_json: &str) -> Result<(), StoreError> {
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::Io {
            context: format!("创建目录 {:?}", self.dir),
            source,
        })?;
        // 同一目录的多个 Store 共享这把进程级路径锁；派生与发布全程持锁。
        let init_lock = init_lock_for(&self.dir);
        let _init_guard = init_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.assert_payload_json(payload_json)?;
        // 派生用的 salt 必须就是写进文件头的那个 salt —— 之前这里各生成各的，
        // 结果建库当场能读（内存里有 key），重新解锁却永远 BadKey。契约测试抓到的。
        let (key, salt) = self.derive_new(master)?;
        let header = self.fresh_header_with(salt)?;
        let bytes = envelope::seal(&key, &header, payload_json.as_bytes())?;
        let tmp = create_init_temp(&self.vault_path(), &bytes)?;
        // 故意在独占临时文件创建并刷盘之后再查目标：负向测试覆盖真正的发布竞争，
        // 也避免「提前看到目标就返回」掩盖临时文件清理问题。
        publish_init(&tmp, &self.vault_path())?;
        // 建库即视为已解锁（首启流程：设口令 → 立刻进空库，不再要一次口令）
        *self.lock_state()? = Some(Unlocked { key, header });
        self.reset_attempts();
        // InitTemp 的 Drop 在这里清理自身 tmp；清理失败不会把已发布结果误报为失败。
        Ok(())
    }

    // ---------- 解锁 / 上锁 ----------

    pub fn unlock(&self, master: &str) -> Result<String, StoreError> {
        self.throttle();
        let bytes = std::fs::read(self.vault_path()).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => StoreError::Missing,
            _ => StoreError::Io {
                context: format!("读取 {:?}", self.vault_path()),
                source: e,
            },
        })?;
        let sealed = envelope::unseal(&bytes)?;
        let salt = sealed.salt()?;
        let key = kdf::derive_key(master, &salt, &sealed.header.kdf)?;
        match envelope::open(&key, &sealed) {
            Ok(plain) => {
                let text = String::from_utf8(plain.to_vec())
                    .map_err(|_| StoreError::Corrupt("库内容不是 UTF-8".into()))?;
                *self.lock_state()? = Some(Unlocked {
                    key,
                    header: sealed.header.clone(),
                });
                self.reset_attempts();
                Ok(text)
            }
            Err(e @ StoreError::BadKey) => {
                self.count_failure();
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    pub fn lock(&self) -> Result<(), StoreError> {
        // 把 Some 换成 None 就会 drop 掉 Zeroizing —— 密钥在这里归零。
        // 注意：这只覆盖我们自己持有的那一份；前端 JS 里的明文条目无法可靠清零，
        // README 如实声明这一点。
        let mut g = self.lock_state()?;
        *g = None;
        Ok(())
    }

    /// 已解锁时读内存副本（不碰磁盘）。
    pub fn read(&self) -> Result<String, StoreError> {
        let bytes = std::fs::read(self.vault_path()).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => StoreError::Missing,
            _ => StoreError::Io {
                context: "读取库文件".into(),
                source: e,
            },
        })?;
        let g = self.lock_state()?;
        let Some(state) = g.as_ref() else {
            return Err(StoreError::Missing);
        };
        let sealed = envelope::unseal(&bytes)?;
        // 用内存里的 key 重新解一遍磁盘内容：磁盘被外部改过就报错，而不是拿缓存糊过去。
        let plain = envelope::open(&state.key, &sealed)?;
        drop(g);
        String::from_utf8(plain.to_vec())
            .map_err(|_| StoreError::Corrupt("库内容不是 UTF-8".into()))
    }

    pub fn write(&self, payload_json: &str) -> Result<(), StoreError> {
        self.assert_payload_json(payload_json)?;
        let mut g = self.lock_state()?;
        let Some(state) = g.as_mut() else {
            return Err(StoreError::Missing);
        };
        let iv = random_bytes(IV_LEN);
        let mut header = state.header.clone();
        header.iv = envelope::b64(&iv);
        header.updated = now_ms();
        let bytes = envelope::seal(&state.key, &header, payload_json.as_bytes())?;
        self.write_atomic(&bytes)?;
        state.header = header;
        Ok(())
    }

    pub fn change_master(&self, old: &str, new: &str) -> Result<(), StoreError> {
        if new.is_empty() {
            return Err(StoreError::Invalid("新主口令不能为空".into()));
        }
        // 先用旧口令走一次正常解锁（错口令会在这里失败并计数）
        let payload = self.unlock(old)?;
        let (key, salt) = self.derive_new(new)?;
        let header = self.fresh_header_with(salt)?;
        let bytes = envelope::seal(&key, &header, payload.as_bytes())?;
        self.write_atomic(&bytes)?;
        *self.lock_state()? = Some(Unlocked { key, header });
        self.reset_attempts();
        Ok(())
    }

    // ---------- clock.json 侧袋（明文，不含任何秘密） ----------

    pub fn clock_load(&self) -> Result<Option<String>, StoreError> {
        match std::fs::read(self.clock_path()) {
            Ok(bytes) => {
                Ok(Some(String::from_utf8(bytes).map_err(|_| {
                    StoreError::Corrupt("clock.json 不是 UTF-8".into())
                })?))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(StoreError::Io {
                context: "读取 clock.json".into(),
                source,
            }),
        }
    }

    pub fn clock_save(&self, raw: &str) -> Result<(), StoreError> {
        if raw.len() > 4096 {
            return Err(StoreError::Invalid("clock.json 太大".into()));
        }
        // 只接受 JSON 对象，拒绝把别的东西塞进这个明文文件
        let v: serde_json::Value = serde_json::from_str(raw)
            .map_err(|e| StoreError::Invalid(format!("clock.json 不是合法 JSON：{e}")))?;
        if !v.is_object() {
            return Err(StoreError::Invalid("clock.json 必须是一个对象".into()));
        }
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::Io {
            context: format!("创建目录 {:?}", self.dir),
            source,
        })?;
        let mut f = std::fs::File::create(self.clock_path()).map_err(|source| StoreError::Io {
            context: "创建 clock.json".into(),
            source,
        })?;
        f.write_all(raw.as_bytes())
            .map_err(|source| StoreError::Io {
                context: "写入 clock.json".into(),
                source,
            })?;
        f.sync_all().ok();
        Ok(())
    }

    // ---------- 内部 ----------

    fn fresh_header_with(&self, salt: Vec<u8>) -> Result<Header, StoreError> {
        let iv = random_bytes(IV_LEN);
        Ok(envelope::new_header(now_ms(), &salt, &iv, self.kdf.clone()))
    }

    /// 用**本 Store 配置的** KDF 参数派生（已存在的库另说：解锁一律按文件头里的参数）。
    fn derive_new(&self, master: &str) -> Result<(Zeroizing<Vec<u8>>, Vec<u8>), StoreError> {
        let salt = random_bytes(SALT_LEN);
        let key = kdf::derive_key(master, &salt, &self.kdf)?;
        Ok((key, salt))
    }

    fn assert_payload_json(&self, payload_json: &str) -> Result<(), StoreError> {
        let v: serde_json::Value = serde_json::from_str(payload_json)
            .map_err(|e| StoreError::Invalid(format!("负载不是合法 JSON：{e}")))?;
        if !v.is_object() {
            return Err(StoreError::Invalid("负载必须是一个 JSON 对象".into()));
        }
        Ok(())
    }

    /// 临时文件 + fsync + rename；rename 前把旧库留一份 `.bak`。
    /// 断电/杀进程时最坏回到上一版，不会得到一个写了一半的库。
    fn write_atomic(&self, bytes: &[u8]) -> Result<(), StoreError> {
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::Io {
            context: format!("创建目录 {:?}", self.dir),
            source,
        })?;
        let target = self.vault_path();
        let tmp = target.with_extension("lotp.tmp");
        {
            let mut f = std::fs::File::create(&tmp).map_err(|source| StoreError::Io {
                context: format!("创建 {:?}", tmp),
                source,
            })?;
            f.write_all(bytes).map_err(|source| StoreError::Io {
                context: format!("写入 {:?}", tmp),
                source,
            })?;
            f.sync_all().map_err(|source| StoreError::Io {
                context: "刷盘失败".into(),
                source,
            })?;
        }
        if target.exists() {
            let bak = target.with_extension("lotp.bak");
            let _ = std::fs::remove_file(&bak);
            std::fs::copy(&target, &bak).map_err(|source| StoreError::Io {
                context: format!("备份到 {:?}", bak),
                source,
            })?;
        }
        std::fs::rename(&tmp, &target).map_err(|source| StoreError::Io {
            context: format!("替换 {:?}", target),
            source,
        })?;
        Ok(())
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, Option<Unlocked>>, StoreError> {
        self.unlocked
            .lock()
            .map_err(|_| StoreError::Invalid("内部状态锁被污染".into()))
    }

    fn count_failure(&self) {
        if let Ok(mut a) = self.attempts.lock() {
            a.fails = a.fails.saturating_add(1);
        }
    }

    fn reset_attempts(&self) {
        if let Ok(mut a) = self.attempts.lock() {
            a.fails = 0;
        }
    }

    /// 错口令的代价随次数线性上升，**以「慢」的形式交付，不是拒绝对错的人**：
    /// 连错 3 次之后，每次尝试先罚站 0.5s×n（封顶 5s）再真去派生密钥。
    /// 这样正确的口令永远进得去（只是慢），也不用维护「冷却到期」这类状态机。
    ///
    /// 这**不是**防离线爆破的手段（文件在手就能离线试，真正的门槛是 scrypt 的 128 MiB/次），
    /// 它只让「有人在你背后连按回车」变难受。
    fn throttle(&self) {
        let fails = self.attempts.lock().map(|a| a.fails).unwrap_or(0);
        if fails < THROTTLE_AFTER {
            return;
        }
        let wait = ((fails - THROTTLE_AFTER + 1) as u64 * THROTTLE_STEP_MS).min(THROTTLE_MAX_MS);
        std::thread::sleep(std::time::Duration::from_millis(wait));
    }
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut v = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut v);
    v
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
