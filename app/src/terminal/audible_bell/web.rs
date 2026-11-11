//! Module containing a web implementation of an audible bell, played by the embedding host page.
pub(super) struct AudibleBell;

impl AudibleBell {
    pub fn new() -> Self {
        Self
    }

    pub fn ring(&self) -> anyhow::Result<()> {
        if crate::platform::wasm::ring_bell_in_host() {
            Ok(())
        } else {
            Err(anyhow::anyhow!("the host page doesn't provide a bell"))
        }
    }
}
