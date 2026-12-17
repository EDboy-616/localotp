    use super::*;

    #[test]
    fn 定点时间换算与纪元偏移() {

        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32, 0), Some(0));
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 + 1, 0), Some(1000));

        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32, 0x8000_0000), Some(500));
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 + 10, 0xFFFF_FFFF), Some(10_999));

        assert_eq!(timestamp_to_unix_ms(0, 0), None);
        assert_eq!(timestamp_to_unix_ms(NTP_TO_UNIX_SECS as u32 - 1, 0), None);
    }

    fn test_response(stamp: [u8; 8]) -> [u8; PACKET_LEN] {
        let mut response = [0; PACKET_LEN];
        response[0] = 0b0010_0100;
        response[1] = 2;
        response[24..32].copy_from_slice(&stamp);
        response[32..40].copy_from_slice(&ntp_transmit_timestamp(Duration::from_millis(1_700_000_000_250)));
        response[40..48].copy_from_slice(&ntp_transmit_timestamp(Duration::from_millis(1_700_000_000_250)));
        response
    }

    #[test]
    fn 匹配请求后按中点计算偏移并拒绝其他请求的响应() {
        let sent = 1_700_000_000_000;
        let stamp = ntp_transmit_timestamp(Duration::from_millis(sent));
        let mut response = test_response(stamp);
        let valid = read_response(&response, stamp, sent, sent + 80, 80, "test").unwrap();
        assert_eq!(valid.offset_ms, 210);
        assert_eq!(valid.rtt_ms, 80);

        response[31] ^= 1;
        assert!(matches!(
            read_response(&response, stamp, sent, sent + 80, 80, "test"),
            Err(ClockError::Malformed(_))
        ));
    }

    #[test]
    fn 往返期间发生墙钟前跳或回拨都丢弃样本() {
        let sent = 1_700_000_000_000;
        let stamp = ntp_transmit_timestamp(Duration::from_millis(sent));
        let response = test_response(stamp);
        for received in [sent + 2000, sent - 1000] {
            assert!(matches!(
                read_response(&response, stamp, sent, received, 80, "test"),
                Err(ClockError::WallClockChanged)
            ));
        }
    }

    #[test]
    fn 非法服务器名不发包() {
        for bad in ["", " ", "a b", "127.0.0.1:123", "x:y"] {
            assert!(matches!(probe(bad, Duration::from_millis(200)), Err(ClockError::Resolve(_))), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn 解析不出的域名在预算内失败而不是挂住() {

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

    #[test]
    fn 多个服务器共享总对表时间() {
        let servers = ["first".into(), "second".into(), "third".into()];
        let mut timeouts = Vec::new();
        let result = probe_servers(&servers, Duration::from_secs(3), |_, timeout| {
            timeouts.push(timeout);
            Err(ClockError::Timeout)
        });
        assert!(matches!(result, Err(ClockError::Timeout)));
        assert_eq!(timeouts.len(), 3);
        assert!(timeouts[0] <= Duration::from_secs(1));
        assert!(timeouts[1] <= Duration::from_millis(1500));
        assert!(timeouts[2] <= Duration::from_secs(3));

        let exhausted = probe_servers(&servers, Duration::ZERO, |_, _| {
            panic!("耗尽总预算时不再探测")
        });
        assert!(matches!(exhausted, Err(ClockError::Timeout)));
    }

    #[test]
    #[ignore]
    fn 真打一次_ntp_aliyun() {
        let p = probe("ntp.aliyun.com", Duration::from_millis(3000)).expect("应能拿到时间");
        let skew = p.offset_ms.abs();
        assert!(skew < 5 * 86_400_000, "偏差 {skew}ms 大得不像话");
        println!("{p:?}");
    }
