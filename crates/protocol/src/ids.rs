//! Validated identifiers and opaque names. Each identifier kind is its own type, so an
//! agent id can never be passed where a session id is expected.

use serde::{Deserialize, Serialize};
use std::fmt;

/// Longest identifier accepted, in bytes.
pub const MAX_ID_LEN: usize = 128;
/// Longest resource reference accepted, in bytes.
pub const MAX_RESOURCE_LEN: usize = 512;
/// Longest action name accepted, in bytes.
pub const MAX_ACTION_LEN: usize = 64;

/// Why a name or identifier was refused. Never carries the refused input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameError {
    /// Empty string.
    Empty,
    /// Longer than the limit for its kind.
    TooLong,
    /// Contains a character outside the allowed set for its kind.
    InvalidChar,
}

impl fmt::Display for NameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Empty => "empty",
            Self::TooLong => "too long",
            Self::InvalidChar => "invalid character",
        })
    }
}

impl std::error::Error for NameError {}

fn check_id(s: &str) -> Result<(), NameError> {
    if s.is_empty() {
        return Err(NameError::Empty);
    }
    if s.len() > MAX_ID_LEN {
        return Err(NameError::TooLong);
    }
    if !s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        return Err(NameError::InvalidChar);
    }
    Ok(())
}

macro_rules! id_type {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        ///
        /// ASCII letters, digits and `.` `_` `:` `-`, at most [`MAX_ID_LEN`] bytes.
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            /// Validates and wraps `s`.
            pub fn new(s: impl Into<String>) -> Result<Self, NameError> {
                let s = s.into();
                check_id(&s)?;
                Ok(Self(s))
            }

            /// The identifier text.
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = NameError;
            fn try_from(s: String) -> Result<Self, NameError> {
                Self::new(s)
            }
        }

        impl From<$name> for String {
            fn from(v: $name) -> String {
                v.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

id_type!(
    /// PROPOSAL: one command, unique per issuing Gateway; the deduplication key.
    CommandId
);
id_type!(
    /// A person's approval of one command, issued by the Gateway.
    ApprovalId
);
id_type!(
    /// An agent's pending request for a grant, issued by the Gateway.
    RequestId
);
id_type!(
    /// PROPOSAL: correlates a command with its run, attempt and policy trace.
    TraceId
);
id_type!(
    /// PROPOSAL: the workspace (tenant) the grant and command belong to.
    TenantId
);
id_type!(
    /// PROPOSAL: the verified human requester the agent acts for.
    PrincipalId
);
id_type!(
    /// PROPOSAL: the enrolled installation (local) or isolated target that executes.
    DeviceId
);
id_type!(
    /// PROPOSAL: a target handle inside the device, as issued by the broker.
    TargetId
);
id_type!(
    /// PROPOSAL: the grant that authorises the command.
    GrantId
);
id_type!(
    /// PROPOSAL: the acting agent.
    AgentId
);
id_type!(
    /// PROPOSAL: the agent session the grant is bound to.
    SessionId
);

/// PROPOSAL: an opaque resource reference (an app, window, origin or folder, depending on
/// the provider). Printable, no control characters, at most [`MAX_RESOURCE_LEN`] bytes.
/// Compared exactly; there is no prefix or wildcard matching.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ResourceRef(String);

impl ResourceRef {
    /// Validates and wraps `s`.
    pub fn new(s: impl Into<String>) -> Result<Self, NameError> {
        let s = s.into();
        if s.is_empty() {
            return Err(NameError::Empty);
        }
        if s.len() > MAX_RESOURCE_LEN {
            return Err(NameError::TooLong);
        }
        if s.chars().any(char::is_control) || s.trim() != s {
            return Err(NameError::InvalidChar);
        }
        Ok(Self(s))
    }

    /// The reference text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for ResourceRef {
    type Error = NameError;
    fn try_from(s: String) -> Result<Self, NameError> {
        Self::new(s)
    }
}

impl From<ResourceRef> for String {
    fn from(v: ResourceRef) -> String {
        v.0
    }
}

/// PROPOSAL: an opaque action name. The action table that gives names meaning depends
/// on P0 and is not part of this crate. Lowercase ASCII letter first, then lowercase
/// letters, digits, `_` and `.`, at most [`MAX_ACTION_LEN`] bytes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ActionName(String);

impl ActionName {
    /// Validates and wraps `s`.
    pub fn new(s: impl Into<String>) -> Result<Self, NameError> {
        let s = s.into();
        let mut bytes = s.bytes();
        match bytes.next() {
            None => return Err(NameError::Empty),
            Some(b) if !b.is_ascii_lowercase() => return Err(NameError::InvalidChar),
            Some(_) => {}
        }
        if s.len() > MAX_ACTION_LEN {
            return Err(NameError::TooLong);
        }
        if !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.'))
        {
            return Err(NameError::InvalidChar);
        }
        Ok(Self(s))
    }

    /// The action name.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for ActionName {
    type Error = NameError;
    fn try_from(s: String) -> Result<Self, NameError> {
        Self::new(s)
    }
}

impl From<ActionName> for String {
    fn from(v: ActionName) -> String {
        v.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_accept_the_allowed_set_only() {
        assert!(AgentId::new("agent_01:a-b.c").is_ok());
        assert_eq!(AgentId::new(""), Err(NameError::Empty));
        assert_eq!(AgentId::new("a b"), Err(NameError::InvalidChar));
        assert_eq!(AgentId::new("a/b"), Err(NameError::InvalidChar));
        assert_eq!(AgentId::new("é"), Err(NameError::InvalidChar));
        assert_eq!(
            AgentId::new("a".repeat(MAX_ID_LEN + 1)),
            Err(NameError::TooLong)
        );
        assert!(AgentId::new("a".repeat(MAX_ID_LEN)).is_ok());
    }

    #[test]
    fn resources_are_printable_and_untrimmed() {
        assert!(ResourceRef::new("folder:Tài liệu/Báo cáo").is_ok());
        assert_eq!(ResourceRef::new(""), Err(NameError::Empty));
        assert_eq!(ResourceRef::new("a\nb"), Err(NameError::InvalidChar));
        assert_eq!(ResourceRef::new(" a"), Err(NameError::InvalidChar));
        assert_eq!(
            ResourceRef::new("x".repeat(MAX_RESOURCE_LEN + 1)),
            Err(NameError::TooLong)
        );
    }

    #[test]
    fn action_names_are_lowercase_identifiers() {
        assert!(ActionName::new("files.read").is_ok());
        assert!(ActionName::new("op_2").is_ok());
        assert_eq!(ActionName::new(""), Err(NameError::Empty));
        assert_eq!(ActionName::new("Read"), Err(NameError::InvalidChar));
        assert_eq!(ActionName::new("2op"), Err(NameError::InvalidChar));
        assert_eq!(ActionName::new("op-x"), Err(NameError::InvalidChar));
        assert_eq!(
            ActionName::new("a".repeat(MAX_ACTION_LEN + 1)),
            Err(NameError::TooLong)
        );
    }

    #[test]
    fn invalid_ids_are_refused_on_deserialize() {
        assert!(serde_json::from_str::<SessionId>("\"ok-1\"").is_ok());
        assert!(serde_json::from_str::<SessionId>("\"not ok\"").is_err());
    }
}
