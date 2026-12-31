//! What the supervisor asks of the server, as the signed-in person: the workspace's
//! Computer Use switch, enrolment, unenrolment and relay keys. The person's access token stays inside the
//! session manager; the supervisor only ever holds the relay key, which goes to the broker.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::watch;

use crate::auth::issuer::Issuer;
use crate::auth::session::{
    ClientError, ComputerEnrollment, ComputerTicket, DeviceGrantRevokeRequest, Installation,
    SessionManager, SessionView,
};

/// A future the supervisor can run on its own task.
pub type Pending<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Why a server call did not give what was asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GatewayFailure {
    /// Nobody is signed in.
    SignedOut,
    /// The sign-in was made without the `computer` scope: sign in again to use it.
    SignInAgain,
    /// Computer Use is off for this workspace or this sign-in.
    Off,
    /// The installation is not known (any more): enrol again.
    DeviceUnknown,
    /// The install key is enrolled elsewhere, or the installation limit was reached.
    EnrolmentRefused,
    /// The server refused the request for good (a client error it will answer the same way
    /// again): not tried again on its own.
    Refused,
    /// The server could not be reached or refused for now; try again later.
    Unavailable {
        /// When the server said to come back, if it did.
        retry_after_ms: Option<u64>,
    },
}

/// The server, as the supervisor uses it.
pub trait Gateway: Send + Sync {
    /// The signed-in account, while someone is signed in.
    fn session(&self) -> Option<String>;
    /// Changes whenever the session does, a token refresh included: tells a new sign-in of
    /// the same account apart from the one before.
    fn sign_in_mark(&self) -> u64;
    /// The certificate pins for the socket `ws_url` that `server`'s ticket named; see
    /// [`SessionManager::relay_pins`].
    fn server_pins(&self, server: &Issuer, ws_url: &str) -> Vec<String>;
    /// Changes whenever any server is pinned or unpinned.
    fn pin_changes(&self) -> watch::Receiver<()>;
    /// Whether the workspace reports Computer Use `on`.
    fn server_switch(&self, workspace_id: String) -> Pending<Result<bool, GatewayFailure>>;
    /// Enrols the install key as `account_id` and answers the device id.
    fn enroll(
        &self,
        account_id: String,
        workspace_id: String,
        public_key: String,
        platform: &'static str,
        broker_version: String,
    ) -> Pending<Result<String, GatewayFailure>>;
    /// Unenrols an installation of `account_id` for good. One the server no longer has, or
    /// one of a workspace the person is no longer in, is done with.
    fn unenroll(
        &self,
        account_id: String,
        installation: Installation,
    ) -> Pending<Result<(), GatewayFailure>>;
    /// Revokes one of the person's grants for good, under the one `key` of their press. One
    /// the server no longer has is done with.
    fn revoke_grant(
        &self,
        workspace_id: String,
        grant_id: String,
        key: String,
    ) -> Pending<Result<(), GatewayFailure>>;
    /// A relay key for the device.
    fn ticket(
        &self,
        workspace_id: String,
        device_id: String,
    ) -> Pending<Result<ComputerTicket, GatewayFailure>>;
}

/// Whether a capability read reports Computer Use `on`. The server reports it at the top
/// level, beside `features`, as `computer_use: {state}`; anything else is off.
pub fn switch_from_read(read: &Value) -> bool {
    read.get("computer_use")
        .and_then(|entry| entry.get("state"))
        .and_then(Value::as_str)
        == Some("on")
}

fn relay_code(error: &ClientError) -> &str {
    error
        .details
        .as_ref()
        .and_then(|d| d.get("relay_code"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn status(error: &ClientError) -> Option<u64> {
    error
        .details
        .as_ref()
        .and_then(|d| d.get("status"))
        .and_then(Value::as_u64)
}

/// What a relay failure means for Computer Use.
pub fn failure_of(error: &ClientError) -> GatewayFailure {
    match (error.code, relay_code(error), status(error)) {
        ("UNAUTHENTICATED", _, _) => GatewayFailure::SignedOut,
        (_, "scope_required", _) => GatewayFailure::SignInAgain,
        (_, "client_unavailable", _) | ("NOT_IMPLEMENTED" | "PERMISSION_DENIED", _, _) => {
            GatewayFailure::Off
        }
        ("TENANT_ACCESS_REVOKED", _, _) => GatewayFailure::Off,
        (_, _, Some(409)) => GatewayFailure::EnrolmentRefused,
        ("NOT_FOUND", _, _) => GatewayFailure::DeviceUnknown,
        // A request timeout is worth another try; other client errors are answered the
        // same way again.
        ("INVALID_REQUEST", _, s) if s != Some(408) => GatewayFailure::Refused,
        (_, _, Some(s)) if (400..500).contains(&s) && s != 408 && s != 429 => {
            GatewayFailure::Refused
        }
        _ => GatewayFailure::Unavailable {
            retry_after_ms: error.retry_after_ms,
        },
    }
}

/// The server through the signed-in session.
pub struct SessionGateway {
    pub manager: Arc<SessionManager>,
    /// The name this installation enrols under; none leaves the server's own.
    pub device_name: Option<&'static str>,
}

impl Gateway for SessionGateway {
    fn session(&self) -> Option<String> {
        match self.manager.snapshot().session {
            SessionView::SignedIn { account } => Some(account.id),
            SessionView::SignedOut { .. } => None,
        }
    }

    fn sign_in_mark(&self) -> u64 {
        self.manager.snapshot().generation
    }

    fn server_pins(&self, server: &Issuer, ws_url: &str) -> Vec<String> {
        self.manager.relay_pins(server, ws_url)
    }

    fn pin_changes(&self) -> watch::Receiver<()> {
        self.manager.pin_changes()
    }

    fn server_switch(&self, workspace_id: String) -> Pending<Result<bool, GatewayFailure>> {
        let manager = self.manager.clone();
        Box::pin(async move {
            match manager.capabilities(&workspace_id, None).await {
                Ok(read) => Ok(switch_from_read(&read)),
                // A server without the capability route has no Computer Use.
                Err(e) if relay_code(&e) == "not_json" => Ok(false),
                Err(e) => match failure_of(&e) {
                    GatewayFailure::DeviceUnknown
                    | GatewayFailure::EnrolmentRefused
                    | GatewayFailure::Refused
                    | GatewayFailure::SignInAgain => Err(GatewayFailure::Off),
                    other => Err(other),
                },
            }
        })
    }

    fn enroll(
        &self,
        account_id: String,
        workspace_id: String,
        public_key: String,
        platform: &'static str,
        broker_version: String,
    ) -> Pending<Result<String, GatewayFailure>> {
        let manager = self.manager.clone();
        let name = self.device_name;
        Box::pin(async move {
            let enrollment = ComputerEnrollment {
                public_key: &public_key,
                platform,
                broker_version: &broker_version,
                name,
            };
            manager
                .computer_enroll(&account_id, &workspace_id, &enrollment)
                .await
                .map_err(|e| failure_of(&e))
        })
    }

    fn unenroll(
        &self,
        account_id: String,
        installation: Installation,
    ) -> Pending<Result<(), GatewayFailure>> {
        let manager = self.manager.clone();
        Box::pin(async move {
            match manager.computer_unenroll(&account_id, &installation).await {
                // A removed member's installation is left to an owner or admin.
                Err(e) if e.code == "TENANT_ACCESS_REVOKED" => Ok(()),
                other => other.map_err(|e| failure_of(&e)),
            }
        })
    }

    fn revoke_grant(
        &self,
        workspace_id: String,
        grant_id: String,
        key: String,
    ) -> Pending<Result<(), GatewayFailure>> {
        let manager = self.manager.clone();
        Box::pin(async move {
            let request = DeviceGrantRevokeRequest {
                workspace_id,
                grant_id,
                idempotency_key: key,
            };
            match manager.device_grant_revoke(&request).await {
                Ok(_) => Ok(()),
                Err(e) if e.code == "NOT_FOUND" => Ok(()),
                Err(e) => Err(failure_of(&e)),
            }
        })
    }

    fn ticket(
        &self,
        workspace_id: String,
        device_id: String,
    ) -> Pending<Result<ComputerTicket, GatewayFailure>> {
        let manager = self.manager.clone();
        Box::pin(async move {
            manager
                .computer_ticket(&workspace_id, &device_id)
                .await
                .map_err(|e| failure_of(&e))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::api::ApiError;
    use crate::auth::session::map_api_error;
    use serde_json::json;

    #[test]
    fn reads_the_switch_at_the_top_level_and_anything_else_is_off() {
        assert!(switch_from_read(
            &json!({ "features": {}, "computer_use": { "state": "on" } })
        ));
        for read in [
            json!({ "features": {}, "computer_use": { "state": "off", "reason": "client_unavailable" } }),
            json!({ "features": { "computer_use": { "state": "on" } } }),
            json!({ "features": {}, "computer": { "state": "on" } }),
            json!({ "features": {}, "computer_use": { "state": "ON" } }),
            json!({ "features": {}, "computer_use": "on" }),
            json!({ "features": {} }),
        ] {
            assert!(!switch_from_read(&read), "{read}");
        }
    }

    fn refused(status: u16, code: &str, retry: Option<u64>) -> GatewayFailure {
        failure_of(&map_api_error(
            &ApiError::Status {
                status,
                code: code.into(),
                message: String::new(),
                retry_after_seconds: retry,
                reason: None,
                conflict_case: None,
                owner_can_reconnect: false,
            },
            true,
        ))
    }

    #[test]
    fn tells_an_off_switch_from_a_failure() {
        assert_eq!(
            refused(404, "client_unavailable", None),
            GatewayFailure::Off
        );
        assert_eq!(refused(403, "forbidden", None), GatewayFailure::Off);
        assert_eq!(
            refused(403, "scope_required", None),
            GatewayFailure::SignInAgain
        );
        assert_eq!(
            refused(401, "unauthenticated", None),
            GatewayFailure::SignedOut
        );
        assert_eq!(
            refused(404, "not_found", None),
            GatewayFailure::DeviceUnknown
        );
        assert_eq!(
            refused(409, "failed_precondition", None),
            GatewayFailure::EnrolmentRefused
        );
        assert_eq!(
            refused(400, "invalid_request", None),
            GatewayFailure::Refused
        );
        assert_eq!(refused(422, "", None), GatewayFailure::Refused);
        assert_eq!(
            refused(408, "", None),
            GatewayFailure::Unavailable {
                retry_after_ms: None
            }
        );
        assert_eq!(
            refused(429, "rate_limited", Some(7)),
            GatewayFailure::Unavailable {
                retry_after_ms: Some(7000)
            }
        );
        assert_eq!(
            refused(503, "", None),
            GatewayFailure::Unavailable {
                retry_after_ms: None
            }
        );
        // A session change while the call ran is not a sign-out: the call is tried again.
        assert_eq!(
            failure_of(&ClientError::account_changed()),
            GatewayFailure::Unavailable {
                retry_after_ms: None
            }
        );
        assert_eq!(
            failure_of(&map_api_error(&ApiError::Network, true)),
            GatewayFailure::Unavailable {
                retry_after_ms: None
            }
        );
    }
}
