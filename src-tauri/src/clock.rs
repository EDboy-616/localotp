//! SNTP（RFC 4330）客户端 —— 全程序**唯一**会主动联网的代码。
//!
//! 为什么放在 Rust 侧而不是前端：HTTPS `Date` 头只有**一秒**精度，而且 `Date` 属于
//! 跨源页面的「安全响应头」白名单之外，webview 里的 fetch 根本读不到；而浏览器拿不到
//! UDP。SNTP 是 UDP/123，48 字节报文手写即可，不必引入 tokio 这样的运行时。
//!
//! 为什么默认开着：TOTP 是「双方各自算同一个数」的算法，本机钟差 > 一格（30s）就一定错，
//! 而 Windows 的默认 NTP 同步在睡眠唤醒后可能几十分钟不补 —— 用户看到的却是「密钥是不是
//! 抄错了」。把校时做准，是把这类假故障消掉。
//!
//! 隐私边界：本模块只发一个 SNTP 查询包（不含域名之外的任何数据，服务器只能看到本机 IP
//! 与「有人在对表」），收到的只有时间。不发送任何与保管库有关的东西，且它压根读不到保管库。

use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 1900-01-01 → 1970-01-01 的秒数（NTP 纪元比 Unix 早 70 年）。
const NTP_TO_UNIX_SECS: u64 = 2_208_988_800;
const PACKET_LEN: usize = 48;

/// 一次成功测量的结果。`offsetMs` 才是最终要用的量，其余用于显示与置信度。
#[derive(Debug, Clone, serde::Serialize)]
pub struct Probe {
    /// 校准时点的**真** Unix 毫秒（服务端 T2/T3 中点 + 半程传播）。
    pub unix_ms: u64,
    /// 同一瞬间的本机墙钟毫秒。
    pub wall_ms: u64,
    /// unix_ms − wall_ms，即要加到本机时间上的修正量。
    pub offset_ms: i64,
    /// 往返耗时（已扣掉服务端驻留）。
    pub rtt_ms: u64,
    /// 本次结果的可信半径：rtt/2 再加一点处理余量。
    pub confidence_ms: u64,
    pub server: String,
}

/// 手动实现而不是拉 thiserror：应用侧 crate 只想依赖 tauri / serde / lotp-store。
#[derive(Debug)]
pub enum ClockError {
    Resolve(String),
    Send(String),
    Timeout,
    Malformed(String),
    KoD,
}

impl std::fmt::Display for ClockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            ClockError::Resolve(e) => return write!(f, "解析 NTP 服务器地址失败：{e}"),
            ClockError::Send(e) => return write!(f, "网络发送失败：{e}"),
            ClockError::Timeout => "NTP 响应超时",
            ClockError::Malformed(e) => return write!(f, "响应格式不合法：{e}"),
            ClockError::KoD => "服务器拒绝提供时间（Kiss-o'-Death，stratum=0）",
        };
        f.write_str(s)
    }
}

impl std::error::Error for ClockError {}

fn u32_be(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// NTP 的 64 位定点时间（秒 + 分数）→ Unix 毫秒；秒字段早于 Unix 纪元（1970）返回 None。
/// 必须 checked_sub：毒报文的 T2 若小于纪元偏移，旧实现 debug 构建直接 panic、release 回绕
/// 成一个「未来」的时间戳，把中点法算出的 offset 拉出几十年的量级。
fn timestamp_to_unix_ms(seconds: u32, fraction: u32) -> Option<u64> {
    let secs = (seconds as u64).checked_sub(NTP_TO_UNIX_SECS)?;
    let frac_ms = (fraction as u64 * 1000) >> 32;
    Some(secs * 1000 + frac_ms)
}

fn now_wall_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// DNS 解析带截止时间。`to_socket_addrs()` 本身不接受超时：域名解析不出来时会挂在系统
/// 解析器的重试里（实测一个不存在的域名能挂十几秒），把「对表」按钮拖成不知死活。
/// 所以丢给一个短命线程去解析，调用方最多等 `timeout`；等不到就报失败 —— 出码不依赖网络，
/// 对表失败降级即可，但不能把界面挂在那里。
fn resolve_with_timeout(server: String, port: u16, timeout: Duration) -> Result<SocketAddr, ClockError> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let r = (server.as_str(), port).to_socket_addrs().and_then(|mut it| {
            it.next()
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "解析结果为空"))
        });
        let _ = tx.send(r);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(a)) => Ok(a),
        Ok(Err(e)) => Err(ClockError::Resolve(e.to_string())),
        Err(_) => Err(ClockError::Resolve(format!("解析超时（{} 毫秒）", timeout.as_millis()))),
    }
}

/// 打一次 SNTP。`server` 只允许主机名（端口固定 123），调用方给的字符串不做拼接转发。
pub fn probe(server: &str, timeout_ms: u64) -> Result<Probe, ClockError> {
    if server.trim().is_empty() || server.contains(' ') || server.contains(':') {
        return Err(ClockError::Resolve(server.to_string()));
    }
    let budget = Duration::from_millis(timeout_ms.max(200));
    // 解析与网络各拿一半预算，保证整个调用不会超过 timeout_ms 太多。
    let addr = resolve_with_timeout(server.to_string(), 123, budget / 2)?;

    // T1：发出前。用 Instant 计 RTT，避免本机墙钟在测量中途被系统调整污染结果。
    let t1_wall = now_wall_ms();
    let started = Instant::now();

    let sock = UdpSocket::bind(if cfg!(windows) {
        "0.0.0.0:0"
    } else {
        "127.0.0.1:0"
    })
    .map_err(|e| ClockError::Send(e.to_string()))?;
    sock.set_read_timeout(Some(budget)).map_err(|e| ClockError::Send(e.to_string()))?;
    sock.set_write_timeout(Some(budget)).map_err(|e| ClockError::Send(e.to_string()))?;

    let mut packet = [0u8; PACKET_LEN];
    packet[0] = 0b0010_0011; // LI = 0（无闰秒警告）, VN = 3, Mode = 3（client）
    sock.connect(addr)
        .map_err(|e| ClockError::Send(format!("{server}：{e}")))?;
    sock.send(&packet)
        .map_err(|e| ClockError::Send(format!("{server}：{e}")))?;

    let mut resp = [0u8; PACKET_LEN];
    let read = match sock.recv(&mut resp) {
        Ok(n) => n,
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
            return Err(ClockError::Timeout)
        }
        Err(e) => return Err(ClockError::Send(e.to_string())),
    };
    let rtt_ms = started.elapsed().as_millis() as u64;
    let t4_wall = now_wall_ms();

    if read < PACKET_LEN {
        return Err(ClockError::Malformed(format!("只有 {read} 字节，不足 48")));
    }
    let li_vn_mode = resp[0];
    let li = li_vn_mode >> 6;
    let version = (li_vn_mode >> 3) & 0b111;
    let mode = li_vn_mode & 0b111;
    let stratum = resp[1];
    if li == 3 {
        return Err(ClockError::Malformed("LI=3：时钟未同步".into()));
    }
    if version < 2 || version > 4 {
        return Err(ClockError::Malformed(format!("版本 {version} 不是 2–4")));
    }
    if mode != 4 && mode != 5 {
        return Err(ClockError::Malformed(format!("mode {mode} 不是 server/broadcast")));
    }
    if stratum == 0 {
        return Err(ClockError::KoD);
    }
    // T2（服务端收到）、T3（服务端发出）。参考实现里 T1==T2==T3 的单包服务器也算合法。
    let t2 = timestamp_to_unix_ms(u32_be(&resp, 32), u32_be(&resp, 36))
        .ok_or_else(|| ClockError::Malformed("T2 早于 Unix 纪元，报文自相矛盾".into()))?;
    let t3 = timestamp_to_unix_ms(u32_be(&resp, 40), u32_be(&resp, 44))
        .ok_or_else(|| ClockError::Malformed("T3 早于 Unix 纪元，报文自相矛盾".into()))?;
    if t3 < t2 {
        return Err(ClockError::Malformed("T3 早于 T2，报文自相矛盾".into()));
    }
    // 离谱值保护：2001-09-09（32 位秒回卷点）之前的一律当作未同步的 0 或垃圾。
    // T2 与 T3 过**同一道**闸：SNTP 是无认证 UDP，服务器名单用户可配，毒 T2 不挡的话
    // 中点法算出的 offset 能被拉出 ±27 年并随 serializeClock 持久化。
    for (name, t) in [("T2", t2), ("T3", t3)] {
        if t < 1_000_000_000_000 || t > 4_102_444_800_000 {
            return Err(ClockError::Malformed(format!("返回的{name}时间戳不在合理区间：{t}")));
        }
    }

    // 中点法：真实时刻 ≈ (T2+T3)/2（服务端处理的中点），本机在同一瞬间的墙钟 ≈ (T1+T4)/2。
    let true_mid = t2 / 2 + t3 / 2 + (t3 % 2).min(1); // 避免相加溢出的写法
    let wall_mid = t1_wall / 2 + t4_wall / 2;
    let offset_ms = true_mid as i64 - wall_mid as i64;

    // 服务端驻留时间要从 RTT 里扣掉，剩下的才是真实往返；置信半径取半程 + 50ms 余量。
    let dwell = t3.saturating_sub(t2);
    let net_rtt = rtt_ms.saturating_sub(dwell);
    let confidence_ms = net_rtt / 2 + 50;

    Ok(Probe {
        unix_ms: true_mid,
        wall_ms: wall_mid,
        offset_ms,
        rtt_ms: net_rtt,
        confidence_ms,
        server: server.to_string(),
    })
}

/// 依次试多台，第一个成功的就返回；全部失败时把最后一条错误带出去。
pub fn probe_any(servers: &[String], timeout_ms: u64) -> Result<Probe, ClockError> {
    let mut last = ClockError::Resolve("没有可用的 NTP 服务器".into());
    for s in servers {
        match probe(s, timeout_ms) {
            Ok(p) => return Ok(p),
            Err(e) => last = e,
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 定点时间换算与纪元偏移() {
        // NTP 纪元 0 → Unix 1900-01-01 → 负 2208988800 秒，这里只验合法区间的换算
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32, 0), Some(0));
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 + 1, 0), Some(1000));
        // 半程分数：0x8000_0000 = 0.5s
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32, 0x8000_0000), Some(500));
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 + 10, 0xFFFF_FFFF), Some(10_999));
        // 早于 Unix 纪元的秒字段必须拒绝而不是回绕/panic（毒报文 T2 的第一道闸）
        assert_eq!(timestamp_to_unix_ms(0, 0), None);
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 - 1, 0), None);
    }

    #[test]
    fn 非法服务器名不发包() {
        for bad in ["", " ", "a b", "127.0.0.1:123", "x:y"] {
            assert!(matches!(probe(bad, 200), Err(ClockError::Resolve(_))), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn 解析不出的域名在预算内失败而不是挂住() {
        // .invalid（RFC 2606）是保证解析不出来的顶级域。这一步不依赖网络通不通：
        // 通 → NXDOMAIN，不通 → 连接失败，两条路都必须在超时附近以 Resolve 错误返回。
        // 之前这里直接调 to_socket_addrs()，系统解析器的重试能把「对表」挂十几秒。
        let budget = Duration::from_millis(400);
        let t = Instant::now();
        let r = resolve_with_timeout("localotp.invalid".into(), 123, budget);
        let el = t.elapsed();
        assert!(r.is_err(), "假域名竟然解析成功了：{r:?}");
        assert!(
            el < budget + Duration::from_millis(1_500),
            "解析耗时 {el:?}，超时没起作用"
        );
    }

    #[test]
    fn 空服务器列表立即失败() {
        let t = Instant::now();
        assert!(matches!(probe_any(&[], 300), Err(ClockError::Resolve(_))));
        assert!(t.elapsed() < Duration::from_millis(200));
    }

    /// 需要联网，默认忽略；`cargo test -- --ignored` 手动跑。
    #[test]
    #[ignore]
    fn 真打一次_ntp_aliyun() {
        let p = probe("ntp.aliyun.com", 3000).expect("应能拿到时间");
        let skew = p.offset_ms.abs();
        assert!(skew < 5 * 86_400_000, "偏差 {skew}ms 大得不像话");
        println!("{p:?}");
    }
}
