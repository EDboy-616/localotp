    use super::*;

    fn key() -> Vec<u8> {
        (0..32).collect()
    }

    fn header(salt: &[u8], iv: &[u8]) -> Header {
        new_header(1_700_000_000_000, salt, iv, KdfParams::default())
    }

    const PLAIN: &str = r#"{"format":"localotp","version":1,"entries":[],"settings":{}}"#;

    #[test]
    fn 加密解密往返一致() {
        let bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let sealed = unseal(&bytes).unwrap();
        assert_eq!(inspect(&bytes).unwrap().0, VERSION);
        assert_eq!(&sealed.salt().unwrap(), &[1u8; 16]);
        let out = open(&key(), &sealed).unwrap();
        assert_eq!(out.as_slice(), PLAIN.as_bytes());
    }

    #[test]
    fn 错口令解不开() {
        let bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let sealed = unseal(&bytes).unwrap();
        let wrong = (32..64).collect::<Vec<u8>>();
        assert!(matches!(open(&wrong, &sealed), Err(StoreError::BadKey)));
    }

    #[test]
    fn 改任何一个字节都被标签拦下() {
        let good = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();

        for pos in [
            PREFIX_LEN + 3,
            good.len() - 1,
            good.len() - 20,
            PREFIX_LEN + 200,
        ] {
            if pos >= good.len() {
                continue;
            }
            let mut bad = good.clone();
            bad[pos] ^= 0x01;
            match unseal(&bad) {
                Ok(s) => assert!(
                    matches!(open(&key(), &s), Err(StoreError::BadKey)),
                    "位置 {pos} 的改动竟然解开了"
                ),
                Err(e) => assert!(
                    matches!(
                        e,
                        StoreError::Corrupt(_) | StoreError::Version { .. }
                    ),
                    "位置 {pos} 出现了意外错误：{e:?}"
                ),
            }
        }
    }

    #[test]
    fn 只改文件头里的_scrypt_参数想降级会直接解不开() {

        let good = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let needle = b"\"log_n\":17";
        let haystack = &mut good[PREFIX_LEN..].to_vec();
        let pos = haystack
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("header 里应能找到 \"log_n\":17");
        haystack[pos + needle.len() - 1] = b'0';
        let mut tampered = good[..PREFIX_LEN].to_vec();
        tampered.extend_from_slice(haystack);

        let sealed = unseal(&tampered).expect("header 仍是合法 JSON，解析这一步不该失败");
        assert_eq!(sealed.header.kdf.log_n, 10);
        assert!(
            matches!(open(&key(), &sealed), Err(StoreError::BadKey)),
            "降级尝试必须解不开，而不是悄悄用弱参数继续"
        );
    }

    #[test]
    fn 版本号高于本程序时拒绝而不是硬解() {
        let mut bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        bytes[5] = 2;
        assert!(matches!(
            unseal(&bytes),
            Err(StoreError::Version {
                found: 2,
                supported: 1
            })
        ));
    }

    #[test]
    fn 非本库文件被魔数拒绝() {
        assert!(matches!(
            unseal(b"PK\x03\x04 something else entirely here"),
            Err(StoreError::Corrupt(_))
        ));
    }

    #[test]
    fn 长度字段与实际不符时报损坏而不是越界() {
        let mut bytes = seal(&key(), &header(&[1u8; 16], &[2u8; 12]), PLAIN.as_bytes()).unwrap();
        let aad_len = PREFIX_LEN + u32::from_le_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
        bytes[aad_len] = 250;
        assert!(matches!(unseal(&bytes), Err(StoreError::Corrupt(_))));
    }

    #[test]
    fn 同一输入是纯函数() {
        let h = header(&[1u8; 16], &[2u8; 12]);
        assert_eq!(
            seal(&key(), &h, PLAIN.as_bytes()).unwrap(),
            seal(&key(), &h, PLAIN.as_bytes()).unwrap()
        );
    }
