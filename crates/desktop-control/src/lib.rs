//! Provider-neutral desktop control for the Dewee Device Broker, following the upstream
//! Computer Use device contract, version 1.
//!
//! - [`DesktopAction`]: the contract's action table (displays, capture, apps and windows,
//!   wait, clipboard, pointer and keyboard), parsed and bounded before anything else sees
//!   it. [`check_command`] and [`parse_desktop_command`] add the mode check with the
//!   contract's failure codes.
//! - [`FilesAction`]: the folder actions (`files.list`, `files.read`, `files.write`) under a
//!   folder grant, checked with [`check_files_command`]; a [`FolderProvider`] carries them
//!   out beneath the folder the person picked, through the same session.
//! - [`ElementAction`]: the background element actions on one application, checked with
//!   [`check_elements_command`]; they reach the provider's accessibility interface and
//!   never the foreground, the pointer, the keyboard or the clipboard.
//! - [`GrantCreate`]: the grant request the device sends after native consent, checked as
//!   the Gateway checks it, `consent_id` included.
//! - [`GrantRequest`]: an agent's request for access, with its untrusted `reason` checked
//!   as bounded plain text before the consent dialog shows it.
//! - [`CaptureRegistry`]: pointer coordinates are in a capture's pixels; the session maps
//!   them to OS coordinates through the transform recorded with that capture, and refuses
//!   a stale capture with `capture_stale`.
//! - [`DesktopProvider`]: what an OS provider implements, on public, consented OS APIs.
//! - [`ControlSession`]: the only path from a command to a provider. It applies
//!   enablement (a beta against a non-production issuer, the `computer_use` server switch,
//!   and on-device consent), local policy, takeover, the provider's preflight, and the
//!   stop lanes, grant recheck and target resolution immediately before every effect.
//!
//! This crate contains no OS code. Providers live in their own crates and are reachable
//! only through [`ControlSession`]. With the `fake` feature (and in tests), `FakeProvider`
//! is an in-memory provider that never touches a real display or input device.

mod action;
mod approval_request;
mod capability;
mod capture;
mod command;
mod element_job;
mod elements;
mod files;
mod grant_create;
mod grant_request;
mod plain_text;
mod provider;
mod session;
mod workspace_rules;

#[cfg(any(test, feature = "fake"))]
mod fake;

pub use action::{
    combine_risk, os_modifier, ActionError, AppId, Button, CaptureId, CaptureTarget, DesktopAction,
    DisplayId, ImageFormat, Key, KeyCombo, Modifier, NamedKey, Os, OsModifier, PixelPoint, Region,
    WindowId, MAX_APP_ID_LEN, MAX_CAPTURE_ID_LEN, MAX_CLIPBOARD_CHARS, MAX_COORD, MAX_KEYS,
    MAX_SCROLL, MAX_SURFACE_ID_LEN, MAX_TYPE_CHARS, MAX_WAIT_MS,
};
pub use approval_request::{
    is_high_risk, parse_approval_cancelled, parse_approval_request, ApprovalCancelled,
    ApprovalPreview, ApprovalRequest, CancelReason, RequiredBy, HIGH_RISK_ACTIONS,
    MAX_PREVIEW_HEAD_BYTES,
};
pub use capability::Capability;
pub use capture::{
    CaptureRegistry, CaptureTransform, MapError, OsPoint, CAPTURE_TTL_MS, MAX_CAPTURES,
};
pub use command::{check_command, parse_desktop_command};
pub use element_job::{ElementJob, ElementOutcome};
pub use elements::{
    check_elements_command, is_elements_command, parse_elements_command, BackgroundReason,
    BackgroundSupport, ElementAction, ElementHandle, ElementNode, ElementQuery, ElementRole,
    ElementTarget, ElementView, FoundElements, SessionType, ELEMENT_TTL_MS, MAX_HELD_ELEMENTS,
};
#[cfg(any(test, feature = "fake"))]
pub use fake::{FakeProvider, Held, Hook, LiveDisplays, LiveTakeover, FAKE_TYPE_CHUNK};
pub use files::{
    action_access, check_files_command, is_files_command, parse_files_command, FilesAction,
    FolderProvider, WriteMode,
};
pub use grant_create::{
    parse_grant_create, GrantCreate, MAX_CONSENT_ID_LEN, MAX_CONTROL_GRANT_TTL_SECONDS,
    MAX_GRANT_TTL_SECONDS, MIN_GRANT_TTL_SECONDS,
};
pub use grant_request::{
    parse_grant_request, GrantRequest, MAX_AGENT_NAME_CHARS, MAX_GRANT_REASON_BYTES,
    MAX_GRANT_REASON_CHARS,
};
pub use plain_text::{is_plain_text, is_refused_in_plain_text};
pub use provider::{
    topmost_window_at, ActionOutput, AppInfo, Bounds, DesktopProvider, DisplayInfo,
    ElementLaneFactory, ElementLanes, EntryKind, FocusConstraint, FolderEntry, Frame, Permission,
    Picture, ProviderError, ProviderInfo, TakeoverSupport, WindowBinding, WindowInfo,
    MAX_ELEMENT_LANES,
};
pub use session::{Clock, ControlSession, Enablement, Received, Request, RunError};
pub use workspace_rules::RuleRisk;

#[cfg(test)]
mod element_tests;
#[cfg(test)]
mod session_tests;
