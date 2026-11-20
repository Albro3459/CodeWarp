use super::PanelHost;

fn t3_host() -> PanelHost {
    PanelHost {
        asset_base: "/api/warp/bundle".to_owned(),
        storage_prefix: "warp:".to_owned(),
    }
}

#[test]
fn asset_url_without_host_is_origin_and_path() {
    assert_eq!(
        PanelHost::default().asset_url("http://localhost:3773", "/assets/client/static/a-1.png"),
        "http://localhost:3773/assets/client/static/a-1.png"
    );
}

#[test]
fn asset_url_puts_asset_base_between_origin_and_path() {
    assert_eq!(
        t3_host().asset_url("http://localhost:3773", "/assets/client/static/a-1.png"),
        "http://localhost:3773/api/warp/bundle/assets/client/static/a-1.png"
    );
}

#[test]
fn storage_key_without_host_is_unchanged() {
    assert_eq!(PanelHost::default().storage_key("Theme"), "Theme");
}

#[test]
fn storage_key_adds_prefix() {
    assert_eq!(t3_host().storage_key("Theme"), "warp:Theme");
}
