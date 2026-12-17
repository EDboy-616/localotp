    use super::*;

    #[test]
    fn 默认参数占用一百多兆内存() {
        assert_eq!(KdfParams::default().memory_mib(), 128);
    }

    #[test]
    fn 同一口令同一盐得到同一密钥且与口令绑定() {
        let salt = [7u8; 16];

        let p = KdfParams {
            name: "scrypt".into(),
            log_n: 12,
            r: 8,
            p: 1,
            key_len: 32,
        };
        let a = derive_key("correct horse", &salt, &p).unwrap();
        let b = derive_key("correct horse", &salt, &p).unwrap();
        let c = derive_key("correct horsE", &salt, &p).unwrap();
        assert_eq!(a.as_slice(), b.as_slice());
        assert_ne!(a.as_slice(), c.as_slice());
        assert_eq!(a.len(), 32);
    }

    #[test]
    fn 空口令与短盐一律拒绝() {
        let p = KdfParams {
            log_n: 12,
            ..Default::default()
        };
        assert!(matches!(derive_key("", &[1u8; 16], &p), Err(StoreError::Invalid(_))));
        assert!(matches!(derive_key("x", &[1u8; 8], &p), Err(StoreError::Corrupt(_))));
    }

    #[test]
    fn 改过的内存上界生效() {
        let p = KdfParams {
            name: "scrypt".into(),
            log_n: 30,
            r: 8,
            p: 1,
            key_len: 32,
        };
        assert!(p.memory_mib() > MAX_MEMORY_MIB);
        assert!(matches!(p.to_scrypt(), Err(StoreError::Corrupt(_))));
    }
