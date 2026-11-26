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
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::envelope::{self, Header, IV_LEN, SALT_LEN};
use crate::error::StoreError;
use crate::kdf::{self, KdfParams};

pub const VAULT_FILE: &str = "vault.lotp";
pub const DEVICE_FILE: &str = "vault.device";
pub const CLOCK_FILE: &str = "clock.json";
/// 设备库的**逃生副本**：每次「关闭应用锁」成功时，把关闭前那一刻的口令版主库字节
/// 原样（不重加密、不换 salt/iv）发布到这个固定名，覆盖上一代。
///
/// 它与 `vault.lotp.bak` 是两个不互相兼任的角色：`.bak` 是**每次写入都轮换**的断电回滚件
/// （见 `write_atomic`），活不过第一次成功写入；逃生件只在「关闭应用锁」这一条路径上刷新，
/// `write_atomic` 永不触碰它。
///
/// DPAPI 失效时，用户可先保留整个原数据目录，再把 `vault.escape.lotp` 复制到新目录并命名为
/// `vault.lotp`，用关闭应用锁时的主口令打开。应用不会自动用这份副本替换主库；`status` 只核验结构。
///
/// 诚实边界：它固定在关闭时点，之后的增删不在里面；纯设备保护出生、从未开过应用锁的库
/// 从来没有口令存在过，数学上不存在逃生件（唯一出路仍是便携快照导出）。
pub const ESCAPE_FILE: &str = "vault.escape.lotp";
/// 最近提交的主库密文字节。`.bak` 用于上次写入回滚，逃生副本用于设备凭据失效。
pub const RECOVERY_FILE: &str = "vault.recovery.lotp";

/// 隔离副本的后缀，**承重**：见 `quarantine_orphan_sidecar` 的注释 —— 带 `.lotp` 结尾才会被
/// `.gitignore` 的 `*.lotp` 与 `scripts/check-no-secret.mjs` 的 S3 文件名判据看见。
/// 刻意做成私有常量而 `store_contract.rs` 里另写一份字面量：两侧对不上时测试该红。
const ORPHAN_SUFFIX: &str = ".lotp";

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
    pub protection: &'static str,
    pub device_available: bool,
    /// `"absent"`（还没建库） / `"locked"` / `"unlocked"` / `"recovery"`（主库无法打开）。
    /// 界面靠它区分「该去建库」和「该问口令」，只给一个 bool 会把两件事混起来。
    pub state: &'static str,
    pub format_version: Option<u32>,
    /// 逃生副本（`vault.escape.lotp`）此刻是否**结构完整**：主库是设备保护库 ∧ 逃生件存在 ∧
    /// 头部按 LOTP1 解析通过 ∧ 头部声明的是口令保护。
    ///
    /// 这只证明「文件头与长度字段自洽」，**不等于一定能解开**：GCM 标签要到 open 才校验，
    /// 而解开它靠的是关闭应用锁那一刻的应用主口令 —— 口令忘了或被改过，这里仍然是 true。
    /// 读逃生件时的任何错误（缺失、解析失败、IO 失败）一律归 false：宁可少报，
    /// 也绝不承诺「打不开的东西」。本字段不派生密钥、不解密（与 status 的便宜只读口径一致）。
    pub escape_available: bool,
    /// **孤儿设备密钥**：主库 `vault.lotp` 不存在 ∧ `vault.device` 存在 ∧ 当前用户解不开它。
    ///
    /// 典型来源是从别的机器/账户把库目录拷过来（DPAPI 密文只认原账户），或首次建库在中途被打断。
    /// 这时磁盘上**没有任何已提交的库**，所以这不是「有库打不开」，而是「一句都没说过要存什么」的
    /// 残骸：`state` 仍是 `"absent"`、`exists` 仍是 false，`init` / `init_device` 也不再被它挡住
    /// （改名隔离后照常建库）—— 修的是「status 冒错 → init 被挡 → 首启死锁」这个死结本身。
    ///
    /// 查询状态只报告检测结果。隔离发生在后续首次建库时，且可能因写入错误失败。
    ///
    /// 判据只在主库确认不存在（`NotFound`）时成立；主库存在的分支从不探测 sidecar，
    /// 因为那时 sidecar 是已提交库的一部分，一律 fail-closed（见 `create_vault` 的隔离条件）。
    pub orphan_device_key: bool,
    pub local_backup_state: &'static str,
    pub local_backup_saved_at: Option<u64>,
    /// 只表示同一保管库的副本结构完整，仍需验证密文及负载后才能恢复。
    pub recovery_protection: Option<&'static str>,
}

#[derive(serde::Serialize)]
pub struct LocalRecoveryPreview {
    pub payload: String,
    pub revision: String,
    /// 若同一凭据也能打开主库，由前端校验其条目，避免误将正常库替换为旧副本。
    pub primary_payload: Option<String>,
}

struct LocalRecovery {
    primary: Option<Vec<u8>>,
    bytes: Vec<u8>,
    sealed: envelope::Sealed,
}

impl LocalRecovery {
    fn revision(&self) -> String {
        let backup = Sha256::digest(&self.bytes);
        match &self.primary {
            Some(primary) => format!(
                "{}.{}",
                envelope::b64(&backup),
                envelope::b64(&Sha256::digest(primary))
            ),
            None => envelope::b64(&backup),
        }
    }
}

fn protection_name(device: bool) -> &'static str {
    if device { "device" } else { "password" }
}

fn compatible_recovery(primary: &Header, recovery: &Header) -> bool {
    primary.device == recovery.device && primary.salt == recovery.salt
}

struct Unlocked {
    key: Zeroizing<Vec<u8>>,
    header: Header,
    // 仅缓存 DPAPI 密文，用来发现会话期间 sidecar 丢失或被替换。
    device_binding: Option<Vec<u8>>,
}

struct DeviceMaster {
    password: Zeroizing<String>,
    binding: Vec<u8>,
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
    /// （逃生件字段同样只读文件头做结构自检，见 `escape_copy_intact`，不派生密钥。）
    pub fn status(&self) -> Result<Status, StoreError> {
        let backup_path = self.dir.join(RECOVERY_FILE);
        let backup = std::fs::read(&backup_path).ok().map(|bytes| {
            envelope::inspect(&bytes).map(|(_, header)| (bytes, header))
        });
        let valid_backup = backup.as_ref().and_then(|result| result.as_ref().ok());
        let backup_at = valid_backup
            .and_then(|_| std::fs::metadata(&backup_path).ok())
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|age| age.as_millis() as u64);
        let recovery_status = |exists, header: &Header| Status {
            exists,
            protection: protection_name(header.device),
            device_available: cfg!(windows),
            state: "recovery",
            format_version: Some(envelope::VERSION),
            escape_available: header.device && self.escape_copy_intact(),
            orphan_device_key: false,
            local_backup_state: "retry",
            local_backup_saved_at: backup_at,
            recovery_protection: Some(protection_name(header.device)),
        };
        match std::fs::read(self.vault_path()) {
            Ok(bytes) => {
                let (version, header) = match envelope::inspect(&bytes) {
                    Ok(parsed) => parsed,
                    Err(error @ StoreError::Corrupt(_)) => {
                        return valid_backup
                            .map(|(_, backup_header)| recovery_status(true, backup_header))
                            .ok_or(error);
                    }
                    Err(error) => return Err(error),
                };
                let current = valid_backup.is_some_and(|(backup, _)| *backup == bytes);
                let recovery_protection = valid_backup
                    .filter(|(_, backup_header)| compatible_recovery(&header, backup_header))
                    .map(|(_, backup_header)| protection_name(backup_header.device));
                Ok(Status {
                    exists: true,
                    protection: protection_name(header.device),
                    device_available: cfg!(windows),
                    state: if self.is_locked() {
                        "locked"
                    } else {
                        "unlocked"
                    },
                    format_version: Some(version),
                    // 逃生件只对「主库已交给 DPAPI」有意义：主库还是口令保护时它只是那份库的冗余
                    // 副本，报 false 免得这个字段暗示「还有个后备」。
                    escape_available: header.device && self.escape_copy_intact(),
                    // 主库已经提交 = 孤儿分支不可达：这里从不探测 sidecar，恒 false（fail-closed，
                    // sidecar 是已提交库的一部分，它的对错只由 unlock_device / write 那条链裁决）。
                    orphan_device_key: false,
                    local_backup_state: if current { "current" } else { "retry" },
                    local_backup_saved_at: recovery_protection.and(backup_at),
                    recovery_protection: if current { None } else { recovery_protection },
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match backup {
                    Some(Ok((_, header))) => return Ok(recovery_status(false, &header)),
                    Some(Err(error @ StoreError::Version { .. })) => return Err(error),
                    _ => {}
                }
                // 建库的发布提交点是主文件。若在已发布 sidecar 后中断，仅允许用**解得开**的原密钥重试
                // —— 可解 sidecar 这段行为与改动前逐字节一致（state == "absent"，不隔离）。
                // 解不开时它不属于任何已提交的库（主库根本不存在），继续冒错会把首启钉死：
                // status 报错 → init / init_device 同样被挡 → 屏幕上只剩「请使用便携备份恢复」，
                // 而此时压根没有库可恢复。所以这里降级成 `orphan_device_key` 状态字段，
                // 处置权交给 create_vault（改名隔离，字节留在盘上）。
                // 注意：`sidecar_present()` 自身的 IO 错误仍然冒 —— 那是目录读不了，不是密钥解不开。
                let mut orphan_device_key = false;
                if self.sidecar_present()? {
                    // device_master() 只做 DPAPI 解包与长度检查：不派生密钥、不碰网络，
                    // 口令解出来后立刻随 Zeroizing 落地销毁，不回显。
                    // 任何失败一律按「当前用户打不开」计，不去猜原因（重装系统 / 换账户 /
                    // 文件被截断，对用户的处置都一样）。
                    orphan_device_key = self.device_master().is_err();
                }
                Ok(Status {
                    exists: false,
                    protection: if cfg!(windows) { "device" } else { "password" },
                    device_available: cfg!(windows),
                    state: "absent",
                    format_version: None,
                    // 主库还不存在，就没有「设备库逃生」这回事（条件里有 header.device）。
                    escape_available: false,
                    orphan_device_key,
                    local_backup_state: "none",
                    local_backup_saved_at: None,
                    recovery_protection: None,
                })
            }
            Err(source) => Err(StoreError::Io {
                context: format!("读取 {:?}", self.vault_path()),
                source,
            }),
        }
    }

    fn publish_local_backup(&self, bytes: &[u8]) -> Result<(), StoreError> {
        let target = self.dir.join(RECOVERY_FILE);
        let tmp = create_init_temp(&target, bytes)?;
        std::fs::rename(&tmp.path, target).map_err(io_error)
    }

    /// 解锁后由前端在通过 payload 校验后调用。旧库与上次未能更新的副本可在这里补齐。
    pub fn reconcile_local_backup(&self) -> Result<(), StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let session = self.lock_state()?;
        let active = session.as_ref().ok_or(StoreError::Missing)?;
        let bytes = std::fs::read(self.vault_path()).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;
        // 上次通过 UI 校验的会话必须还对应主库的同一次写入。别补写其他进程的新版本。
        if sealed.header.iv != active.header.iv || sealed.header.salt != active.header.salt {
            return Err(StoreError::Invalid("主库已改变，暂未更新本机备份。".into()));
        }
        if std::fs::read(self.dir.join(RECOVERY_FILE)).is_ok_and(|backup| backup == bytes) {
            return Ok(());
        }
        envelope::open(&active.key, &sealed)?;
        self.publish_local_backup(&bytes)
    }

    fn escape_path(&self) -> PathBuf {
        self.dir.join(ESCAPE_FILE)
    }

    /// 逃生副本的结构自检：存在 ∧ `unseal` 通过 ∧ 头部声明为口令保护。
    /// 任何错误都吞成 `false`（包括 IO 失败）—— status 不许因为一个冗余副本读不动而冒错，
    /// 也不许把「读不到」报成「有备用」。注意这只到**结构**层：标签校验在 `envelope::open`
    /// 才发生，所以 true 不代表这份副本解得开（它还依赖关闭应用锁那一刻的主口令）。
    fn escape_copy_intact(&self) -> bool {
        let Ok(bytes) = std::fs::read(self.escape_path()) else {
            return false;
        };
        match envelope::inspect(&bytes) {
            Ok((_, header)) => !header.device,
            Err(_) => false,
        }
    }

    // ---------- 首启 ----------

    /// 建库。**已存在时绝不覆盖**（覆盖等于把用户的库删了）。
    pub fn init(&self, master: &str, payload_json: &str) -> Result<(), StoreError> {
        self.create_vault(Some(master), payload_json)
    }

    pub fn init_device(&self, payload_json: &str) -> Result<(), StoreError> {
        self.create_vault(None, payload_json)
    }

    fn create_vault(&self, password: Option<&str>, payload_json: &str) -> Result<(), StoreError> {
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::Io {
            context: format!("创建目录 {:?}", self.dir),
            source,
        })?;
        // 同一目录的多个 Store 共享这把进程级路径锁；派生与发布全程持锁。
        let init_lock = init_lock_for(&self.dir);
        let _init_guard = init_lock.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        self.assert_payload_json(payload_json)?;
        if self.vault_path().try_exists().map_err(io_error)? {
            return Err(StoreError::Invalid("库已存在，不会被覆盖".into()));
        }
        if let Ok(bytes) = std::fs::read(self.dir.join(RECOVERY_FILE)) {
            match envelope::inspect(&bytes) {
                Ok(_) => return Err(StoreError::Invalid("找到本机恢复副本，请先恢复保管库。".into())),
                Err(error @ StoreError::Version { .. }) => return Err(error),
                Err(_) => {}
            }
        }
        // 孤儿 sidecar 的安全重置。判据与 status() 的 `orphan_device_key` 同源，三件事必须同时成立：
        // 主库不存在 ∧ sidecar 存在 ∧ 当前用户解不开它。这里在两把锁之内复检，`!try_exists()`
        // 是双保险 —— 只要 vault.lotp 在，任何路径都不许碰 sidecar（已提交库一律 fail-closed）。
        // 没有已提交的主库，就没有任何数据是用这把设备口令加密过的，重置不丢可解数据；
        // 而「隔离」（改名保留字节）而非删除，连「用户其实能恢复 DPAPI 主密钥」这条极小的路也不堵死。
        // 隔离动作本身失败（被占用 / 权限）就整次 init 报错、目录原状：绝不静默跳过 sidecar 检查，
        // 那等于把「可解 sidecar 被覆盖」的通道重新打开。
        if !self.vault_path().try_exists().map_err(io_error)?
            && self.sidecar_present()?
            && self.device_master().is_err()
        {
            self.quarantine_orphan_sidecar()?;
        }
        let device = if password.is_none() { Some(self.prepare_device_master()?) } else { None };
        if device.is_none() && self.sidecar_present()? {
            return Err(StoreError::Invalid("已有设备密钥，不能覆盖。".into()));
        }
        let master = device.as_ref().map(|d| d.password.as_str()).or(password)
            .ok_or_else(|| StoreError::Invalid("缺少建库凭据。".into()))?;
        // 派生用的 salt 必须就是写进文件头的那个 salt —— 之前这里各生成各的，
        // 结果建库当场能读（内存里有 key），重新解锁却永远 BadKey。契约测试抓到的。
        let (key, salt) = self.derive_new(master)?;
        let mut header = self.fresh_header_with(salt)?;
        header.device = password.is_none();
        let bytes = envelope::seal(&key, &header, payload_json.as_bytes())?;
        let tmp = create_init_temp(&self.vault_path(), &bytes)?;
        // 即使有别的进程在前面的早期检查后抢先创建，也不得覆盖它。
        publish_init(&tmp, &self.vault_path())?;
        let _ = self.publish_local_backup(&bytes);
        // 建库即视为已解锁（首启流程：设口令 → 立刻进空库，不再要一次口令）
        *self.lock_state()? = Some(Unlocked { key, header, device_binding: device.map(|d| d.binding) });
        self.reset_attempts();
        // InitTemp 的 Drop 在这里清理自身 tmp；清理失败不会把已发布结果误报为失败。
        Ok(())
    }

    // ---------- 解锁 / 上锁 ----------

    pub fn unlock(&self, master: &str) -> Result<String, StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        self.unlock_with(master, None)
    }

    pub fn unlock_device(&self) -> Result<String, StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let master = self.device_master()?;
        self.unlock_with(&master.password, Some(master.binding))
    }

    fn unlock_with(&self, master: &str, binding: Option<Vec<u8>>) -> Result<String, StoreError> {
        self.throttle();
        let bytes = std::fs::read(self.vault_path()).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => StoreError::Missing,
            _ => StoreError::Io {
                context: format!("读取 {:?}", self.vault_path()),
                source: e,
            },
        })?;
        let sealed = envelope::unseal(&bytes)?;
        if sealed.header.device != binding.is_some() {
            return Err(StoreError::Invalid("保管库的保护方式与解锁方式不一致。".into()));
        }
        let salt = sealed.salt()?;
        let key = kdf::derive_key(master, &salt, &sealed.header.kdf)?;
        match envelope::open(&key, &sealed) {
            Ok(plain) => {
                let text = String::from_utf8(plain.to_vec())
                    .map_err(|_| StoreError::Corrupt("库内容不是 UTF-8".into()))?;
                *self.lock_state()? = Some(Unlocked {
                    key,
                    header: sealed.header.clone(),
                    device_binding: binding,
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
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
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
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.lock_state()?;
        let Some(state) = g.as_mut() else {
            return Err(StoreError::Missing);
        };
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        // 另一 Store 可能刚刚换过密钥。写回前验证磁盘身份，不让旧会话恢复旧保护。
        let bytes = std::fs::read(self.vault_path()).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;
        if sealed.header.salt != state.header.salt || sealed.header.device != state.header.device {
            return Err(StoreError::Invalid("保管库保护方式已改变，请重新打开。".into()));
        }
        if let Some(binding) = &state.device_binding {
            if self.read_device_blob()? != *binding {
                return Err(StoreError::Invalid("本机设备密钥已改变，保管库未写入。".into()));
            }
        }
        let iv = random_bytes(IV_LEN);
        let mut header = state.header.clone();
        header.iv = envelope::b64(&iv);
        header.updated = now_ms();
        let bytes = envelope::seal(&state.key, &header, payload_json.as_bytes())?;
        self.write_atomic(&bytes)?;
        state.header = header;
        let _ = self.publish_local_backup(&bytes);
        Ok(())
    }

    pub fn change_master(&self, old: &str, new: &str) -> Result<(), StoreError> {
        if new.is_empty() {
            return Err(StoreError::Invalid("新主口令不能为空".into()));
        }
        // 先用旧口令走一次正常解锁（错口令会在这里失败并计数）
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let payload = Zeroizing::new(self.unlock_with(old, None)?);
        let (key, salt) = self.derive_new(new)?;
        let header = self.fresh_header_with(salt)?;
        let bytes = envelope::seal(&key, &header, payload.as_bytes())?;
        // 先替换旧口令仍可打开的恢复件。主库切换失败时，原会话仍可补回原来的副本。
        self.publish_local_backup(&bytes)?;
        if let Err(error) = self.write_atomic(&bytes) {
            self.repair_backup_after_failed_switch();
            return Err(error);
        }
        *self.lock_state()? = Some(Unlocked { key, header, device_binding: None });
        self.reset_attempts();
        Ok(())
    }

    // ---------- 本机恢复 ----------

    fn local_recovery(&self) -> Result<LocalRecovery, StoreError> {
        let primary = match std::fs::read(self.vault_path()) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(io_error(err)),
        };
        let bytes = std::fs::read(self.dir.join(RECOVERY_FILE)).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;
        if let Some(primary) = &primary {
            match envelope::inspect(primary) {
                Ok((_, main)) if !compatible_recovery(&main, &sealed.header) => {
                    return Err(StoreError::Invalid("本机备份的保护方式与主库不一致。".into()));
                }
                Ok(_) | Err(StoreError::Corrupt(_)) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(LocalRecovery { primary, bytes, sealed })
    }

    fn open_local_recovery(
        &self,
        copy: &LocalRecovery,
        master: Option<&str>,
    ) -> Result<(String, Unlocked), StoreError> {
        self.throttle();
        let device = if copy.sealed.header.device { Some(self.device_master()?) } else { None };
        let password = device.as_ref().map(|key| key.password.as_str()).or(master)
            .ok_or_else(|| StoreError::Invalid("请输入应用锁口令。".into()))?;
        let key = kdf::derive_key(password, &copy.sealed.salt()?, &copy.sealed.header.kdf)?;
        let plaintext = envelope::open(&key, &copy.sealed).inspect_err(|error| {
            if matches!(error, StoreError::BadKey) {
                self.count_failure();
            }
        })?;
        let payload = String::from_utf8(plaintext.to_vec())
            .map_err(|_| StoreError::Corrupt("库内容不是 UTF-8".into()))?;
        self.reset_attempts();
        Ok((payload, Unlocked {
            key,
            header: copy.sealed.header.clone(),
            device_binding: device.map(|key| key.binding),
        }))
    }

    pub fn preview_local_recovery(&self, master: Option<&str>) -> Result<LocalRecoveryPreview, StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let copy = self.local_recovery()?;
        let (payload, active) = self.open_local_recovery(&copy, master)?;
        let primary_payload = copy.primary.as_ref()
            .and_then(|bytes| envelope::unseal(bytes).ok())
            .and_then(|sealed| envelope::open(&active.key, &sealed).ok())
            .and_then(|plain| String::from_utf8(plain.to_vec()).ok());
        Ok(LocalRecoveryPreview { payload, revision: copy.revision(), primary_payload })
    }

    pub fn restore_local_recovery(&self, revision: &str, master: Option<&str>) -> Result<String, StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let copy = self.local_recovery()?;
        if copy.revision() != revision {
            return Err(StoreError::Invalid("主库或副本已改变，请重新检查本机备份。".into()));
        }
        let (payload, new_state) = self.open_local_recovery(&copy, master)?;
        let mut state = self.lock_state()?;
        let target = self.vault_path();
        let temp = create_init_temp(&target, &copy.bytes)?;
        if let Some(primary) = copy.primary {
            let nonce = random_bytes(16).iter().map(|b| format!("{b:02x}")).collect::<String>();
            let original = self.dir.join(format!("vault.recovery.original-{}-{nonce}.lotp", now_ms()));
            let preservation = create_init_temp(&original, &primary)?;
            publish_init(&preservation, &original)?;
            std::fs::rename(&temp.path, target).map_err(io_error)?;
        } else {
            publish_init(&temp, &target)?;
        }
        *state = Some(new_state);
        Ok(payload)
    }

    fn repair_backup_after_failed_switch(&self) {
        if let Ok(original) = std::fs::read(self.vault_path()) {
            let _ = self.publish_local_backup(&original);
        }
    }

    // ---------- 可移植的完整备份 / 设备保护与应用锁 ----------

    pub fn open_snapshot(bytes: &[u8], password: &str) -> Result<String, StoreError> {
        let sealed = envelope::unseal(bytes)?;
        if sealed.header.device {
            return Err(StoreError::Invalid("这是设备保护的本机库。请在原设备导出有备份口令的快照。".into()));
        }
        let key = kdf::derive_key(password, &sealed.salt()?, &sealed.header.kdf)?;
        let plain = envelope::open(&key, &sealed)?;
        String::from_utf8(plain.to_vec()).map_err(|_| StoreError::Corrupt("快照内容不是 UTF-8".into()))
    }

    pub fn snapshot(&self, password: Option<&str>) -> Result<Vec<u8>, StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let bytes = std::fs::read(self.vault_path()).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;
        let Some(password) = password else {
            if sealed.header.device {
                return Err(StoreError::Invalid("请为便携备份设置备份口令。".into()));
            }
            return Ok(bytes);
        };
        check_new_password(password)?;
        let g = self.lock_state()?;
        let active = g.as_ref().ok_or(StoreError::Missing)?;
        let plaintext = envelope::open(&active.key, &sealed)?;
        let (key, salt) = self.derive_new(password)?;
        envelope::seal(&key, &self.fresh_header_with(salt)?, &plaintext)
    }

    pub fn enable_app_lock(&self, master: &str) -> Result<(), StoreError> {
        check_new_password(master)?;
        self.switch_protection(master, false)
    }

    pub fn disable_app_lock(&self, master: &str) -> Result<(), StoreError> {
        self.switch_protection(master, true)
    }

    fn switch_protection(&self, master: &str, to_device: bool) -> Result<(), StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let mut active = self.lock_state()?;
        let session = active.as_ref().ok_or(StoreError::Missing)?;
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        if let Some(binding) = &session.device_binding {
            if self.read_device_blob()? != *binding {
                return Err(StoreError::Invalid("本机设备密钥已改变，未切换应用锁。".into()));
            }
        }
        let bytes = std::fs::read(self.vault_path()).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;
        if sealed.header.device == to_device {
            return Err(StoreError::Invalid("保管库已使用该保护方式。".into()));
        }
        let plaintext = envelope::open(&session.key, &sealed)?;
        let device = if to_device {
            self.throttle();
            let verified = kdf::derive_key(master, &sealed.salt()?, &sealed.header.kdf)?;
            if let Err(e) = envelope::open(&verified, &sealed) {
                self.count_failure();
                return Err(e);
            }
            Some(self.prepare_device_master()?)
        } else {
            None
        };
        let new_password = device.as_ref().map(|d| d.password.as_str()).unwrap_or(master);
        let (key, salt) = self.derive_new(new_password)?;
        let mut header = self.fresh_header_with(salt)?;
        header.created = sealed.header.created;
        header.device = to_device;
        let sealed_new = envelope::seal(&key, &header, &plaintext)?;
        // 中断一致性：tmp(新主库) → .bak(原字节) → escape(原字节，仅关闭方向) → 三个发布点。
        // 关闭方向（to_device）多一个发布点：把关闭前那份口令版主库字节原样发布到独立逃生件
        // vault.escape.lotp（覆盖上一代），顺序是 .bak → escape → 主库。任一中断点上磁盘上的
        // vault.lotp 都还是关闭前那份可解的口令库，.bak 与逃生件都只是它的字节级副本；
        // 逃生件发布排在主库 rename 之前，不存在「口令库已销毁、逃生件未落盘」的窗口。
        // 逃生件的发布是**硬失败**，与 .bak 同一失败域（同目录、同 Writer 锁内）：宁可让这次
        // 关闭整体失败并保持口令保护，也绝不静默产出一个「用户以为有逃生件、其实没有」的设备库。
        // 开启方向（to_device=false）每个中断点上主库或 .bak 必有一份口令保护，逃生件缺席无害，
        // 故该方向不发布、只在成功后与 sidecar 一并清除。
        let tmp = create_init_temp(&self.vault_path(), &sealed_new)?;
        let bak = self.vault_path().with_extension("lotp.bak");
        let rollback = create_init_temp(&bak, if to_device { &bytes } else { &sealed_new })?;
        std::fs::rename(&rollback.path, bak).map_err(io_error)?;
        if to_device {
            let escape = self.escape_path();
            let copy = create_init_temp(&escape, &bytes)?;
            std::fs::rename(&copy.path, &escape).map_err(io_error)?;
        }
        if !to_device {
            // 应用锁开启后，自动副本也必须要求新口令，不能留下免口令的旧副本。
            self.publish_local_backup(&sealed_new)?;
        }
        if let Err(error) = std::fs::rename(&tmp.path, self.vault_path()) {
            if !to_device { self.repair_backup_after_failed_switch(); }
            return Err(io_error(error));
        }
        if to_device {
            let _ = self.publish_local_backup(&sealed_new);
        }
        *active = Some(Unlocked { key, header, device_binding: device.map(|d| d.binding) });
        if !to_device {
            // 此时旧密钥既不能解主库也不能解新 .bak。即使清理中断，下次仍按主库头启动。
            let _ = std::fs::remove_file(self.dir.join(DEVICE_FILE));
            // 主库已回到口令保护，逃生件只剩「泄露已删账号」的坏处，与 sidecar 同处删除。
            // 这里删除失败是刻意吞掉的（与上一行同级）：残留件从此不可见（escape_available
            // 只在主库为设备保护时才可能为 true），下一次成功关闭应用锁会把它覆盖掉。
            let _ = std::fs::remove_file(self.escape_path());
        }
        self.reset_attempts();
        Ok(())
    }

    fn sidecar_present(&self) -> Result<bool, StoreError> {
        self.dir.join(DEVICE_FILE).try_exists().map_err(io_error)
    }

    /// 把「解不开的孤儿 sidecar」改名隔离：字节留在库目录里供事后人工取回，**不是删除**。
    /// 只在 `create_vault` 判定「无已提交主库 ∧ sidecar 解不开」后、且在该函数持有的
    /// Writer 跨进程锁与进程内路径锁之内调用；主库存在时永不调用。
    ///
    /// 命名规则三件事都承重，改名字之前先读完：`vault.device.orphan-<pid>-<seq>-<nonce>.lotp`
    ///
    /// 1. 必须**字符串拼接**：`Path::with_extension` 会把 `vault.device` 的最后一段扩展名整段
    ///    替换掉，产出 `vault.orphan-*`。
    /// 2. 必须**以 `.lotp` 结尾**：`.lotp` 那一族后缀是两道泄密闸门**今天**认得的形状 ——
    ///    `.gitignore` 的 `*.lotp` 与 `scripts/check-no-secret.mjs` S3 的
    ///    `\.lotp(?:\.bak|\.tmp|\.init-[^/]+\.tmp)?$`。
    ///    带不带这个后缀结果完全不同（实测：`vault.device.orphan-1-2-aa` → git check-ignore 报
    ///    NOT IGNORED、S3 正则 MISSED；加 `.lotp` → `.gitignore:8 *.lotp` 命中、S3 CAUGHT）。
    ///    别信「有 vault.device 前缀就够了」——`.gitignore` 里 `vault.device` 是精确名匹配，
    ///    S3 里 `vault\.device$` 锚在行尾，两者都看不见任何带后缀的名字。
    ///    契约测试的 `orphan_copies()` 把前缀与后缀一起钉死，就是防着哪天改名把它挪出闸门视野。
    /// 3. 后缀只是闸门的抓手，**不是格式声明**：里面是 DPAPI 密文而非 LOTP1 信封；App 只按
    ///    精确文件名找库，绝不会去解它（真拿去 unseal 也只会得到 Corrupt）。
    ///
    /// 这里刻意不返回、也不持有 `InitTemp` 守卫：临时件的 `Drop` 会把文件删掉，
    /// 「保留字节供事后取回」当场失效。rename 失败原样冒错（调用方据此拒绝建库），不静默降级。
    fn quarantine_orphan_sidecar(&self) -> Result<(), StoreError> {
        let source = self.dir.join(DEVICE_FILE);
        let nonce = random_bytes(16);
        let nonce = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let seq = INIT_SEQ.fetch_add(1, Ordering::Relaxed);
        let target = self.dir.join(format!(
            "{}.orphan-{}-{}-{}{}",
            DEVICE_FILE,
            std::process::id(),
            seq,
            nonce,
            ORPHAN_SUFFIX
        ));
        std::fs::rename(&source, &target).map_err(|e| StoreError::Io {
            context: format!("隔离不可解的 {:?}", source),
            source: e,
        })
    }

    fn read_device_blob(&self) -> Result<Vec<u8>, StoreError> {
        let path = self.dir.join(DEVICE_FILE);
        let metadata = std::fs::metadata(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                StoreError::Invalid("本机设备密钥缺失。请使用便携备份恢复。".into())
            } else { io_error(e) }
        })?;
        if metadata.len() > 65536 { return Err(StoreError::Corrupt("设备密钥文件过大".into())); }
        std::fs::read(path).map_err(io_error)
    }

    fn device_master(&self) -> Result<DeviceMaster, StoreError> {
        let binding = self.read_device_blob()?;
        let raw = crate::device::unprotect(&binding)?;
        if raw.len() != 32 { return Err(StoreError::Corrupt("设备密钥长度异常".into())); }
        Ok(DeviceMaster { password: Zeroizing::new(envelope::b64(&raw)), binding })
    }

    fn prepare_device_master(&self) -> Result<DeviceMaster, StoreError> {
        if self.sidecar_present()? { return self.device_master(); }
        let raw = Zeroizing::new(random_bytes(32));
        let blob = crate::device::protect(&raw)?;
        let target = self.dir.join(DEVICE_FILE);
        let tmp = create_init_temp(&target, &blob)?;
        match std::fs::hard_link(&tmp.path, &target) {
            Ok(()) => Ok(DeviceMaster { password: Zeroizing::new(envelope::b64(&raw)), binding: blob.to_vec() }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => self.device_master(),
            Err(e) => Err(io_error(e)),
        }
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

fn check_new_password(password: &str) -> Result<(), StoreError> {
    if password.encode_utf16().count() < 8 {
        return Err(StoreError::Invalid("请使用至少 8 位的口令。".into()));
    }
    Ok(())
}

fn io_error(source: std::io::Error) -> StoreError {
    StoreError::Io { context: "访问保管库文件".into(), source }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
