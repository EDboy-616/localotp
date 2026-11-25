//! Windows 当前用户的 DPAPI。仅在 Rust 内处理设备口令，不向 WebView 返回密钥。
use crate::StoreError;
use zeroize::Zeroizing;

#[cfg(windows)]
pub fn protect(input: &[u8]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    dpapi(input, true)
}

#[cfg(windows)]
pub fn unprotect(input: &[u8]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    dpapi(input, false)
}

#[cfg(windows)]
fn dpapi(input: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use zeroize::Zeroize;
    if input.is_empty() || input.len() > 65536 {
        return Err(StoreError::Invalid("设备密钥文件长度异常。".into()));
    }
    let data = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // DPAPI 在本次调用中只读 data。仅使用当前用户范围，禁止弹 UI；成功的 out 由 LocalFree 释放。
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &data,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &data,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    };
    if ok == 0 {
        return Err(StoreError::Invalid(
            if protect {
                "Windows 无法保护本机设备密钥。"
            } else {
                "当前 Windows 用户无法打开设备密钥，或密钥文件已损坏。"
            }
            .into(),
        ));
    }
    if out.pbData.is_null() {
        return Err(StoreError::Invalid("Windows 返回的设备密钥为空。".into()));
    }
    // SAFETY: 成功时缓冲区由 DPAPI 分配，长度是其返回值；复制后擦除 API 持有的明文。
    unsafe {
        let raw = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = Zeroizing::new(raw.to_vec());
        raw.zeroize();
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

#[cfg(not(windows))]
pub fn protect(_: &[u8]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    Err(StoreError::Invalid(
        "Windows 设备保护在当前平台不可用。".into(),
    ))
}
#[cfg(not(windows))]
pub fn unprotect(input: &[u8]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    protect(input)
}

/// 任何会替换主文件的 Windows 写者须持有同一个 mutex，直至所有文件发布完毕。
/// 进程崩溃时 Windows 释放所有权，无需删除持久化锁文件。
#[cfg(windows)]
pub struct Writer(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Writer {
    pub fn acquire(dir: &std::path::Path) -> Result<Self, StoreError> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_ABANDONED, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{CreateMutexW, WaitForSingleObject};
        let path = std::fs::canonicalize(dir).map_err(|source| StoreError::Io {
            context: "定位保管库写入目录".into(),
            source,
        })?;
        // 稳定的 FNV-1a 名称：大小写别名使用同一个锁。哈希碰撞仅会串行化两个库。
        let path = path.to_string_lossy().to_lowercase();
        let hash = std::ffi::OsStr::new(&path)
            .encode_wide()
            .flat_map(u16::to_le_bytes)
            .fold(0xcbf29ce484222325u64, |h, b| {
                (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
            });
        let name: Vec<u16> = format!("Global\\LocalOTP-Vault-{hash:016x}")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        // SAFETY: name 是本次调用内有效的零结尾 UTF-16 字符串。只有拿到所有权才返回 Writer。
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                return Err(StoreError::Io {
                    context: "创建保管库写入锁".into(),
                    source: std::io::Error::last_os_error(),
                });
            }
            if matches!(
                WaitForSingleObject(handle, 10_000),
                WAIT_OBJECT_0 | WAIT_ABANDONED
            ) {
                return Ok(Self(handle));
            }
            CloseHandle(handle);
        }
        Err(StoreError::Invalid(
            "保管库正被其他实例写入，请稍后重试。".into(),
        ))
    }
}

#[cfg(windows)]
impl Drop for Writer {
    fn drop(&mut self) {
        // SAFETY: Writer 只在获取它的同步线程内使用，每个成功的 acquire 对应一次释放。
        unsafe {
            windows_sys::Win32::System::Threading::ReleaseMutex(self.0);
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}
