/// Config an embedding page sets in `window.warpPanelHost` before Warp starts. Missing fields
/// stay empty, so pages that don't set it see no change.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PanelHost {
    /// Path prefix for Warp's static assets, e.g. `/api/warp/bundle`. Starts with `/` and has no
    /// trailing `/`, since it sits between the origin and a path that starts with `/`.
    pub asset_base: String,
    /// Prefix for every localStorage key Warp uses, e.g. `warp:`.
    pub storage_prefix: String,
}

impl PanelHost {
    /// Builds the absolute URL for a domain-relative asset URL.
    pub fn asset_url(&self, origin: &str, relative_url: &str) -> String {
        format!("{origin}{}{relative_url}", self.asset_base)
    }

    /// Returns the localStorage key Warp stores `key` under.
    pub fn storage_key(&self, key: &str) -> String {
        format!("{}{key}", self.storage_prefix)
    }
}

/// Returns the host config, read from the page once.
#[cfg(target_family = "wasm")]
pub fn panel_host() -> &'static PanelHost {
    static HOST: std::sync::OnceLock<PanelHost> = std::sync::OnceLock::new();
    HOST.get_or_init(|| {
        let host = js_sys::Reflect::get(&gloo::utils::window(), &"warpPanelHost".into());
        let field = |name: &str| {
            host.as_ref()
                .ok()
                .and_then(|host| js_sys::Reflect::get(host, &name.into()).ok())
                .and_then(|value| value.as_string())
                .unwrap_or_default()
        };
        PanelHost {
            asset_base: field("assetBase"),
            storage_prefix: field("storagePrefix"),
        }
    })
}

#[cfg(test)]
#[path = "panel_host_tests.rs"]
mod tests;
