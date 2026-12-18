//! The connected-source relay: the Google sign-in handoff and the source-agnostic typed
//! reads of the business mini-apps. The WebView sends a typed operation; this module checks
//! every field and builds the client-API path itself, so no path, header or query from the
//! WebView reaches the server as is. Google tokens never pass through the host: the server
//! hands back a browser link, and the person signs in or picks a file there.

use serde::Deserialize;
use serde_json::{json, Value};

use super::session::{workspace_path, ClientError, SessionManager};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SourcesOp {
    Bindings,
    Events,
    Rows,
    GoogleStatus,
    GoogleConnect,
    GoogleConfirm,
    GoogleCancel,
    SheetsPick,
    SheetsPickStatus,
}

impl SourcesOp {
    /// Whether the operation only reads (and so may be cancelled).
    pub fn is_read(self) -> bool {
        matches!(
            self,
            Self::Bindings
                | Self::Events
                | Self::Rows
                | Self::GoogleStatus
                | Self::SheetsPickStatus
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourcesRequest {
    pub workspace_id: String,
    pub op: SourcesOp,
    pub binding_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub scope: Option<String>,
    pub products: Option<Vec<String>>,
    pub name: Option<String>,
    pub preset: Option<String>,
    pub pick_id: Option<String>,
}

/// What a checked request becomes: a read with its query, or a step with its body.
#[derive(Debug, PartialEq)]
pub enum Planned {
    Read {
        path: String,
        query: Vec<(&'static str, String)>,
    },
    Step {
        path: String,
        body: Value,
    },
}

pub const MAX_EVENTS: u32 = 250;
pub const MAX_ROWS: u32 = 1000;
const MAX_OFFSET: u32 = 1_000_000;

fn invalid(what: &str) -> ClientError {
    ClientError::invalid(&format!("invalid {what}"))
}

/// A UUID in its canonical text form, lowercased.
fn source_id(value: Option<&String>, what: &str) -> Result<String, ClientError> {
    let v = value.ok_or_else(|| invalid(what))?;
    let bytes = v.as_bytes();
    let ok = bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        });
    if !ok {
        return Err(invalid(what));
    }
    Ok(v.to_ascii_lowercase())
}

/// An RFC 3339 instant as the events read takes it: digits and the date/time punctuation only.
fn instant(value: &str) -> Result<String, ClientError> {
    let ok = (16..=40).contains(&value.len())
        && value.as_bytes()[4] == b'-'
        && value.as_bytes()[10] == b'T'
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '-' | ':' | 'T' | 'Z' | '+' | '.'));
    if !ok {
        return Err(invalid("time range"));
    }
    Ok(value.to_string())
}

fn scope(value: Option<&String>) -> Result<&'static str, ClientError> {
    match value.map(String::as_str) {
        None | Some("personal") => Ok("personal"),
        Some("workspace") => Ok("workspace"),
        Some(_) => Err(invalid("connection scope")),
    }
}

fn bounded(value: Option<u32>, min: u32, max: u32, what: &str) -> Result<Option<u32>, ClientError> {
    match value {
        Some(v) if v < min || v > max => Err(invalid(what)),
        other => Ok(other),
    }
}

fn binding_name(value: Option<&String>) -> Result<String, ClientError> {
    let v = value.ok_or_else(|| invalid("source name"))?;
    let mut chars = v.chars();
    let first_ok = chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let ok = first_ok
        && v.len() <= 64
        && v.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if !ok {
        return Err(invalid("source name"));
    }
    Ok(v.clone())
}

/// Checks `request` and plans its relay call. Fields an operation does not read are refused.
pub fn plan(request: &SourcesRequest) -> Result<Planned, ClientError> {
    use SourcesOp::*;
    let r = request;
    let only = |allowed: &[&str]| -> Result<(), ClientError> {
        let present: [(&str, bool); 10] = [
            ("bindingId", r.binding_id.is_some()),
            ("from", r.from.is_some()),
            ("to", r.to.is_some()),
            ("limit", r.limit.is_some()),
            ("offset", r.offset.is_some()),
            ("scope", r.scope.is_some()),
            ("products", r.products.is_some()),
            ("name", r.name.is_some()),
            ("preset", r.preset.is_some()),
            ("pickId", r.pick_id.is_some()),
        ];
        match present.iter().find(|(k, set)| *set && !allowed.contains(k)) {
            Some((k, _)) => Err(invalid(k)),
            None => Ok(()),
        }
    };
    let ws = |tail: &str| workspace_path(&r.workspace_id, tail);
    Ok(match r.op {
        Bindings => {
            only(&[])?;
            Planned::Read {
                path: ws("sources/bindings")?,
                query: vec![],
            }
        }
        Events => {
            only(&["bindingId", "from", "to", "limit"])?;
            let mut query = vec![("binding", source_id(r.binding_id.as_ref(), "source")?)];
            if let Some(from) = &r.from {
                query.push(("from", instant(from)?));
            }
            if let Some(to) = &r.to {
                query.push(("to", instant(to)?));
            }
            if let Some(limit) = bounded(r.limit, 1, MAX_EVENTS, "event limit")? {
                query.push(("limit", limit.to_string()));
            }
            Planned::Read {
                path: ws("sources/events")?,
                query,
            }
        }
        Rows => {
            only(&["bindingId", "offset", "limit"])?;
            let mut query = vec![("binding", source_id(r.binding_id.as_ref(), "source")?)];
            if let Some(offset) = bounded(r.offset, 0, MAX_OFFSET, "row position")? {
                query.push(("offset", offset.to_string()));
            }
            if let Some(limit) = bounded(r.limit, 1, MAX_ROWS, "row limit")? {
                query.push(("limit", limit.to_string()));
            }
            Planned::Read {
                path: ws("sources/rows")?,
                query,
            }
        }
        GoogleStatus => {
            only(&[])?;
            Planned::Read {
                path: ws("connectors/google")?,
                query: vec![],
            }
        }
        SheetsPickStatus => {
            only(&["pickId"])?;
            let id = source_id(r.pick_id.as_ref(), "pick")?;
            Planned::Read {
                path: ws(&format!("connectors/google/sheets/pick/{id}"))?,
                query: vec![],
            }
        }
        GoogleConnect => {
            only(&["scope", "products"])?;
            let mut body = json!({ "scope": scope(r.scope.as_ref())? });
            if let Some(products) = &r.products {
                let mut out: Vec<&str> = Vec::new();
                for p in products {
                    let p = match p.as_str() {
                        "calendar" => "calendar",
                        "sheets" => "sheets",
                        _ => return Err(invalid("Google products")),
                    };
                    if !out.contains(&p) {
                        out.push(p);
                    }
                }
                if out.is_empty() {
                    return Err(invalid("Google products"));
                }
                body["products"] = json!(out);
            }
            Planned::Step {
                path: ws("connectors/google/connect")?,
                body,
            }
        }
        GoogleConfirm | GoogleCancel => {
            only(&["scope"])?;
            let tail = if r.op == GoogleConfirm {
                "connectors/google/confirm"
            } else {
                "connectors/google/cancel"
            };
            Planned::Step {
                path: ws(tail)?,
                body: json!({ "scope": scope(r.scope.as_ref())? }),
            }
        }
        SheetsPick => {
            only(&["scope", "name", "preset"])?;
            let preset = match r.preset.as_deref() {
                Some("stock") => "stock",
                Some("orders") => "orders",
                _ => return Err(invalid("table kind")),
            };
            let body = json!({
                "scope": scope(r.scope.as_ref())?,
                "name": binding_name(r.name.as_ref())?,
                "preset": preset,
            });
            Planned::Step {
                path: ws("connectors/google/sheets/pick")?,
                body,
            }
        }
    })
}

impl SessionManager {
    /// One checked connected-source call. A read is cancellable under `id`; a step never is.
    pub async fn sources(
        &self,
        request: &SourcesRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        match plan(request)? {
            Planned::Read { path, query } => self.relay_get(path, query, id).await,
            Planned::Step { path, body } => self.relay_step(path, body).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(op: SourcesOp) -> SourcesRequest {
        SourcesRequest {
            workspace_id: "ws_acme".into(),
            op,
            binding_id: None,
            from: None,
            to: None,
            limit: None,
            offset: None,
            scope: None,
            products: None,
            name: None,
            preset: None,
            pick_id: None,
        }
    }

    const ID: &str = "1B4E28BA-2FA1-11D2-883F-0016D3CCA427";

    #[test]
    fn an_events_read_names_its_binding_and_range_only() {
        let mut r = req(SourcesOp::Events);
        r.binding_id = Some(ID.into());
        r.from = Some("2026-12-18T00:00:00Z".into());
        r.limit = Some(50);
        assert_eq!(
            plan(&r).unwrap(),
            Planned::Read {
                path: "/api/client/v1/workspaces/ws_acme/sources/events".into(),
                query: vec![
                    ("binding", ID.to_ascii_lowercase()),
                    ("from", "2026-12-18T00:00:00Z".into()),
                    ("limit", "50".into())
                ],
            }
        );
    }

    #[test]
    fn a_bad_binding_range_or_limit_is_refused() {
        for (binding, from, limit) in [
            ("../x", None, None),
            (ID, Some("tomorrow"), None),
            (ID, None, Some(0)),
            (ID, None, Some(MAX_EVENTS + 1)),
        ] {
            let mut r = req(SourcesOp::Events);
            r.binding_id = Some(binding.into());
            r.from = from.map(Into::into);
            r.limit = limit;
            assert!(plan(&r).is_err(), "{binding} {from:?} {limit:?}");
        }
    }

    #[test]
    fn a_field_the_operation_does_not_read_is_refused() {
        let mut r = req(SourcesOp::Bindings);
        r.name = Some("stock".into());
        assert!(plan(&r).is_err());
        let mut r = req(SourcesOp::GoogleConfirm);
        r.pick_id = Some(ID.into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn a_pick_takes_a_preset_and_a_plain_name() {
        let mut r = req(SourcesOp::SheetsPick);
        r.name = Some("stock".into());
        r.preset = Some("stock".into());
        assert_eq!(
            plan(&r).unwrap(),
            Planned::Step {
                path: "/api/client/v1/workspaces/ws_acme/connectors/google/sheets/pick".into(),
                body: json!({ "scope": "personal", "name": "stock", "preset": "stock" }),
            }
        );
        r.name = Some("Stock list".into());
        assert!(plan(&r).is_err());
        r.name = Some("stock".into());
        r.preset = Some("payroll".into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn connect_keeps_known_products_once_and_refuses_others() {
        let mut r = req(SourcesOp::GoogleConnect);
        r.products = Some(vec!["calendar".into(), "calendar".into(), "sheets".into()]);
        assert_eq!(
            plan(&r).unwrap(),
            Planned::Step {
                path: "/api/client/v1/workspaces/ws_acme/connectors/google/connect".into(),
                body: json!({ "scope": "personal", "products": ["calendar", "sheets"] }),
            }
        );
        r.products = Some(vec!["gmail".into()]);
        assert!(plan(&r).is_err());
        r.products = Some(vec![]);
        assert!(plan(&r).is_err());
        r.products = None;
        r.scope = Some("everyone".into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn a_pick_status_names_only_a_uuid() {
        let mut r = req(SourcesOp::SheetsPickStatus);
        r.pick_id = Some(ID.into());
        assert!(
            matches!(plan(&r).unwrap(), Planned::Read { ref path, .. } if path.ends_with(&format!("sheets/pick/{}", ID.to_ascii_lowercase())))
        );
        r.pick_id = Some("1b4e28ba-2fa1-11d2-883f-0016d3cca427/../x".into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn a_bad_workspace_is_refused() {
        let mut r = req(SourcesOp::Bindings);
        r.workspace_id = "../admin".into();
        assert!(plan(&r).is_err());
    }

    #[test]
    fn reads_and_steps_are_told_apart() {
        assert!(SourcesOp::Rows.is_read());
        assert!(SourcesOp::SheetsPickStatus.is_read());
        assert!(!SourcesOp::GoogleConfirm.is_read());
        assert!(!SourcesOp::SheetsPick.is_read());
    }
}
