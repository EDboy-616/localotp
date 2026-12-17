    use super::effective_close_to_tray;

    #[test]
    fn tray_unavailable_blocks_hide_even_when_every_switch_is_on() {

        for tray_enabled in [false, true] {
            for requested in [false, true] {
                assert!(
                    !effective_close_to_tray(false, tray_enabled, requested),
                    "tray_available=false, tray_enabled={tray_enabled}, requested={requested} 竟被允许隐藏"
                );
            }
        }
    }

    #[test]
    fn tray_available_still_requires_both_requests() {
        assert!(!effective_close_to_tray(true, false, false));
        assert!(!effective_close_to_tray(true, false, true));
        assert!(!effective_close_to_tray(true, true, false));
        assert!(effective_close_to_tray(true, true, true));
    }

    #[test]
    fn truth_table_admits_exactly_one_combination() {
        let true_cases: Vec<_> = [false, true]
            .into_iter()
            .flat_map(|a| {
                [false, true].into_iter().flat_map(move |b| {
                    [false, true].into_iter().map(move |c| (a, b, c))
                })
            })
            .filter(|(a, b, c)| effective_close_to_tray(*a, *b, *c))
            .collect();
        assert_eq!(true_cases, vec![(true, true, true)]);
    }
