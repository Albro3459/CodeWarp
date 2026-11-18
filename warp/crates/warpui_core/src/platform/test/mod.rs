mod app;
mod delegate;

pub use app::App;
pub(crate) use delegate::WindowManager;
pub use delegate::{AppDelegate, FontDB, IntegrationTestDelegate};
#[cfg(test)]
pub(crate) use delegate::{DrawCall, Window};
