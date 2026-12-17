// 全应用唯一出网代码：UDP/SNTP 校时；多服务器共享总预算，样本须匹配请求戳且无墙钟跳变。
use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const NTP_TO_UNIX_SECS: u64 = 2_208_988_800;
const PACKET_LEN: usize = 48;
const MAX_WALL_JUMP_MS: u64 = 100;

#[derive(Debug, Clone, serde::Serialize)]
pub struct Probe {

    pub unix_ms: u64,

    pub wall_ms: u64,

    pub offset_ms: i64,

    pub rtt_ms: u64,

    pub confidence_ms: u64,
    pub server: String,
}

#[derive(Debug)]
pub enum ClockError {
    Resolve(String),
    Send(String),
    Timeout,
    WallClockChanged,
    Malformed(String),
    KoD,
}

impl std::fmt::Display for ClockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            ClockError::Resolve(e) => return write!(f, "解析 NTP 服务器地址失败：{e}"),
            ClockError::Send(e) => return write!(f, "网络发送失败：{e}"),
            ClockError::Timeout => "NTP 响应超时",
            ClockError::WallClockChanged => "对表期间电脑时间已调整，请重试",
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

fn timestamp_to_unix_ms(seconds: u32, fraction: u32) -> Option<u64> {
    let secs = (seconds as u64).checked_sub(NTP_TO_UNIX_SECS)?;
    let frac_ms = (fraction as u64 * 1000) >> 32;
    Some(secs * 1000 + frac_ms)
}

fn unix_time_now() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

fn ntp_transmit_timestamp(unix: Duration) -> [u8; 8] {
    let seconds = unix.as_secs().wrapping_add(NTP_TO_UNIX_SECS) as u32;
    let fraction = (u64::from(unix.subsec_nanos()) << 32) / 1_000_000_000;
    ((u64::from(seconds) << 32) | fraction).to_be_bytes()
}

fn remaining_time(started: Instant, budget: Duration) -> Result<Duration, ClockError> {
    budget
        .checked_sub(started.elapsed())
        .filter(|remaining| !remaining.is_zero())
        .ok_or(ClockError::Timeout)
}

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

fn probe(server: &str, budget: Duration) -> Result<Probe, ClockError> {
    if server.trim().is_empty() || server.contains(' ') || server.contains(':') {
        return Err(ClockError::Resolve(server.to_string()));
    }
    let started = Instant::now();

    let addr = resolve_with_timeout(server.to_string(), 123, budget / 2)?;
    let sock = UdpSocket::bind(if cfg!(windows) {
        "0.0.0.0:0"
    } else {
        "127.0.0.1:0"
    })
    .map_err(|e| ClockError::Send(e.to_string()))?;
    sock.connect(addr)
        .map_err(|e| ClockError::Send(format!("{server}：{e}")))?;
    sock.set_write_timeout(Some(remaining_time(started, budget)?))
        .map_err(|e| ClockError::Send(e.to_string()))?;

    let sent = unix_time_now();
    let sample_started = Instant::now();
    let stamp = ntp_transmit_timestamp(sent);
    let mut packet = [0u8; PACKET_LEN];
    packet[0] = 0b0010_0011;
    packet[40..48].copy_from_slice(&stamp);
    sock.send(&packet)
        .map_err(|e| ClockError::Send(format!("{server}：{e}")))?;

    sock.set_read_timeout(Some(remaining_time(started, budget)?))
        .map_err(|e| ClockError::Send(e.to_string()))?;
    let mut resp = [0u8; PACKET_LEN];
    let read = match sock.recv(&mut resp) {
        Ok(n) => n,
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
            return Err(ClockError::Timeout)
        }
        Err(e) => return Err(ClockError::Send(e.to_string())),
    };
    let rtt_ms = sample_started.elapsed().as_millis() as u64;
    let received = unix_time_now();
    remaining_time(started, budget)?;
    read_response(
        &resp[..read],
        stamp,
        sent.as_millis() as u64,
        received.as_millis() as u64,
        rtt_ms,
        server,
    )
}

fn read_response(
    resp: &[u8],
    stamp: [u8; 8],
    t1_wall: u64,
    t4_wall: u64,
    rtt_ms: u64,
    server: &str,
) -> Result<Probe, ClockError> {
    if resp.len() < PACKET_LEN {
        return Err(ClockError::Malformed(format!("只有 {} 字节，不足 48", resp.len())));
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
    if mode != 4 {
        return Err(ClockError::Malformed(format!("mode {mode} 不是服务器响应")));
    }
    if resp[24..32] != stamp {
        return Err(ClockError::Malformed("返回时间戳与本次请求不符".into()));
    }
    if stratum == 0 {
        return Err(ClockError::KoD);
    }
    if stratum > 15 {
        return Err(ClockError::Malformed("服务器时钟层级无效".into()));
    }
    let wall_elapsed = t4_wall.checked_sub(t1_wall).ok_or(ClockError::WallClockChanged)?;
    if wall_elapsed.abs_diff(rtt_ms) > MAX_WALL_JUMP_MS {
        return Err(ClockError::WallClockChanged);
    }

    let t2 = timestamp_to_unix_ms(u32_be(resp, 32), u32_be(resp, 36))
        .ok_or_else(|| ClockError::Malformed("T2 早于 Unix 纪元，报文自相矛盾".into()))?;
    let t3 = timestamp_to_unix_ms(u32_be(resp, 40), u32_be(resp, 44))
        .ok_or_else(|| ClockError::Malformed("T3 早于 Unix 纪元，报文自相矛盾".into()))?;
    if t3 < t2 {
        return Err(ClockError::Malformed("T3 早于 T2，报文自相矛盾".into()));
    }

    for (name, t) in [("T2", t2), ("T3", t3)] {
        if t < 1_000_000_000_000 || t > 4_102_444_800_000 {
            return Err(ClockError::Malformed(format!("返回的{name}时间戳不在合理区间：{t}")));
        }
    }

    let true_mid = t2 + (t3 - t2) / 2;
    let wall_mid = t1_wall + wall_elapsed / 2;
    let offset_ms = true_mid as i64 - wall_mid as i64;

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

pub fn probe_any(servers: &[String], timeout_ms: u64) -> Result<Probe, ClockError> {
    probe_servers(servers, Duration::from_millis(timeout_ms), probe)
}

fn probe_servers(
    servers: &[String],
    budget: Duration,
    mut query: impl FnMut(&str, Duration) -> Result<Probe, ClockError>,
) -> Result<Probe, ClockError> {
    let started = Instant::now();
    let mut last = ClockError::Resolve("没有可用的 NTP 服务器".into());
    for (index, server) in servers.iter().enumerate() {
        let remaining_servers = u32::try_from(servers.len() - index).unwrap_or(u32::MAX);
        let share = remaining_time(started, budget)? / remaining_servers;
        match query(server, share) {
            Ok(p) => return remaining_time(started, budget).map(|_| p),
            Err(e) => last = e,
        }
    }
    Err(last)
}

#[cfg(test)]
#[path = "../unit-tests/clock_tests.rs"]
mod tests;
