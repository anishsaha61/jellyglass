//! What the app and its interface ask of Android. Every call only posts to the main looper.

use crate::bridge::Bridge;
use jellyglass_app::Platform;
use jellyglass_ui::Host;
use std::sync::Arc;

pub struct Android {
    pub bridge: Arc<Bridge>,
}

impl Platform for Android {
    fn launch_player(&self, session_id: &str) -> Result<(), String> {
        if self.bridge.launch_player(session_id) {
            Ok(())
        } else {
            Err("no window to open the player from".into())
        }
    }

    fn player_ready(&self, session_id: &str) {
        self.bridge.player_ready(session_id);
    }

    fn close_player(&self, session_id: &str) {
        self.bridge.close_player(session_id);
    }

    /// A refusal by Android is reported by the service itself.
    fn start_download_service(&self) -> Result<(), String> {
        self.bridge.download_service(true);
        Ok(())
    }

    fn stop_download_service(&self) {
        self.bridge.download_service(false);
    }

    fn move_to_back(&self) {
        self.bridge.leave();
    }
}

impl Host for Android {
    fn leave(&self) {
        self.bridge.leave();
    }

    fn clipboard(&self) -> Option<String> {
        self.bridge.clipboard()
    }
}
