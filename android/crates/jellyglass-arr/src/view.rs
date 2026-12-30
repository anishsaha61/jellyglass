//! Small pieces of screen state shared with the UI.

use std::collections::HashMap;
use std::time::Duration;

/// Queue refresh while the Requests screen is visible. Stop polling in the background.
pub const QUEUE_PAGE_POLL: Duration = Duration::from_secs(5);
/// Queue refresh for a badge on the home screen.
pub const QUEUE_BADGE_POLL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActionState {
    Pending,
    Sent,
    Failed(String),
}

/// Prevents double submits of "Search" / "Download" buttons. A key stays locked while pending and
/// after success; a failed one can be retried.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ActionLock {
    states: HashMap<String, ActionState>,
}

impl ActionLock {
    /// `true`: send the request now.
    pub fn begin(&mut self, key: &str) -> bool {
        if matches!(
            self.states.get(key),
            Some(ActionState::Pending | ActionState::Sent)
        ) {
            return false;
        }
        self.states.insert(key.to_string(), ActionState::Pending);
        true
    }

    pub fn succeeded(&mut self, key: &str) {
        self.states.insert(key.to_string(), ActionState::Sent);
    }

    pub fn failed(&mut self, key: &str, message: impl Into<String>) {
        self.states
            .insert(key.to_string(), ActionState::Failed(message.into()));
    }

    pub fn state(&self, key: &str) -> Option<&ActionState> {
        self.states.get(key)
    }
}
