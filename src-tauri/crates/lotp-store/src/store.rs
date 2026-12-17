// 保管库唯一入口：原子写、备份/恢复、换主口令、保护方式切换；任何失败路径都必须保住旧库。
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

pub const ESCAPE_FILE: &str = "vault.escape.lotp";

pub const RECOVERY_FILE: &str = "vault.recovery.lotp";

const ORPHAN_SUFFIX: &str = ".lotp";

const THROTTLE_AFTER: u32 = 3;
const THROTTLE_STEP_MS: u64 = 500;
const THROTTLE_MAX_MS: u64 = 5_000;
static INIT_SEQ: AtomicU64 = AtomicU64::new(0);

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
        .map_err(|source| StoreError::io(format!("独占创建 {:?}", tmp), source))?;
    let cleanup = InitTemp { path: tmp.clone() };
    f.write_all(bytes).map_err(|source| StoreError::io(format!("写入 {:?}", tmp), source))?;
    f.sync_all().map_err(|source| StoreError::io("刷盘失败", source))?;
    drop(f);
    Ok(cleanup)
}

fn publish_init(tmp: &InitTemp, target: &Path) -> Result<(), StoreError> {
    if target.exists() {
        return Err(StoreError::Invalid("库已存在，不会被覆盖".into()));
    }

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

    pub state: &'static str,
    pub format_version: Option<u32>,

    pub escape_available: bool,

    pub orphan_device_key: bool,
    pub local_backup_state: &'static str,
    pub local_backup_saved_at: Option<u64>,

    pub recovery_protection: Option<&'static str>,
}

#[derive(serde::Serialize)]
pub struct LocalRecoveryPreview {
    pub payload: String,
    pub revision: String,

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

    pub fn failure_count(&self) -> u32 {
        self.attempts.lock().map(|a| a.fails).unwrap_or(0)
    }

    pub fn kdf_label(&self) -> String {
        self.kdf.label()
    }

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

                    escape_available: header.device && self.escape_copy_intact(),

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

                let mut orphan_device_key = false;
                if self.sidecar_present()? {

                    orphan_device_key = self.device_master().is_err();
                }
                Ok(Status {
                    exists: false,
                    protection: if cfg!(windows) { "device" } else { "password" },
                    device_available: cfg!(windows),
                    state: "absent",
                    format_version: None,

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

    pub fn reconcile_local_backup(&self) -> Result<(), StoreError> {
        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let session = self.lock_state()?;
        let active = session.as_ref().ok_or(StoreError::Missing)?;
        let bytes = std::fs::read(self.vault_path()).map_err(io_error)?;
        let sealed = envelope::unseal(&bytes)?;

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

    fn escape_copy_intact(&self) -> bool {
        let Ok(bytes) = std::fs::read(self.escape_path()) else {
            return false;
        };
        match envelope::inspect(&bytes) {
            Ok((_, header)) => !header.device,
            Err(_) => false,
        }
    }

    pub fn init(&self, master: &str, payload_json: &str) -> Result<(), StoreError> {
        self.create_vault(Some(master), payload_json)
    }

    pub fn init_device(&self, payload_json: &str) -> Result<(), StoreError> {
        self.create_vault(None, payload_json)
    }

    fn create_vault(&self, password: Option<&str>, payload_json: &str) -> Result<(), StoreError> {
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::io(format!("创建目录 {:?}", self.dir), source))?;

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

        let (key, salt) = self.derive_new(master)?;
        let mut header = self.fresh_header_with(salt)?;
        header.device = password.is_none();
        let bytes = envelope::seal(&key, &header, payload_json.as_bytes())?;
        let tmp = create_init_temp(&self.vault_path(), &bytes)?;

        publish_init(&tmp, &self.vault_path())?;
        let _ = self.publish_local_backup(&bytes);

        *self.lock_state()? = Some(Unlocked { key, header, device_binding: device.map(|d| d.binding) });
        self.reset_attempts();

        Ok(())
    }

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

        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.lock_state()?;
        *g = None;
        Ok(())
    }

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

        let gate = init_lock_for(&self.dir);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let _writer = crate::device::Writer::acquire(&self.dir)?;
        let payload = Zeroizing::new(self.unlock_with(old, None)?);
        let (key, salt) = self.derive_new(new)?;
        let header = self.fresh_header_with(salt)?;
        let bytes = envelope::seal(&key, &header, payload.as_bytes())?;

        self.publish_local_backup(&bytes)?;
        if let Err(error) = self.write_atomic(&bytes) {
            self.repair_backup_after_failed_switch();
            return Err(error);
        }
        *self.lock_state()? = Some(Unlocked { key, header, device_binding: None });
        self.reset_attempts();
        Ok(())
    }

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

            let _ = std::fs::remove_file(self.dir.join(DEVICE_FILE));

            let _ = std::fs::remove_file(self.escape_path());
        }
        self.reset_attempts();
        Ok(())
    }

    fn sidecar_present(&self) -> Result<bool, StoreError> {
        self.dir.join(DEVICE_FILE).try_exists().map_err(io_error)
    }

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

        let v: serde_json::Value = serde_json::from_str(raw)
            .map_err(|e| StoreError::Invalid(format!("clock.json 不是合法 JSON：{e}")))?;
        if !v.is_object() {
            return Err(StoreError::Invalid("clock.json 必须是一个对象".into()));
        }
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::io(format!("创建目录 {:?}", self.dir), source))?;
        let mut f = std::fs::File::create(self.clock_path()).map_err(|source| StoreError::io("创建 clock.json", source))?;
        f.write_all(raw.as_bytes())
            .map_err(|source| StoreError::io("写入 clock.json", source))?;
        f.sync_all().ok();
        Ok(())
    }

    fn fresh_header_with(&self, salt: Vec<u8>) -> Result<Header, StoreError> {
        let iv = random_bytes(IV_LEN);
        Ok(envelope::new_header(now_ms(), &salt, &iv, self.kdf.clone()))
    }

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

    fn write_atomic(&self, bytes: &[u8]) -> Result<(), StoreError> {
        std::fs::create_dir_all(&self.dir).map_err(|source| StoreError::io(format!("创建目录 {:?}", self.dir), source))?;
        let target = self.vault_path();
        let tmp = target.with_extension("lotp.tmp");
        {
            let mut f = std::fs::File::create(&tmp).map_err(|source| StoreError::io(format!("创建 {:?}", tmp), source))?;
            f.write_all(bytes).map_err(|source| StoreError::io(format!("写入 {:?}", tmp), source))?;
            f.sync_all().map_err(|source| StoreError::io("刷盘失败", source))?;
        }
        if target.exists() {
            let bak = target.with_extension("lotp.bak");
            let _ = std::fs::remove_file(&bak);
            std::fs::copy(&target, &bak).map_err(|source| StoreError::io(format!("备份到 {:?}", bak), source))?;
        }
        std::fs::rename(&tmp, &target).map_err(|source| StoreError::io(format!("替换 {:?}", target), source))?;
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
