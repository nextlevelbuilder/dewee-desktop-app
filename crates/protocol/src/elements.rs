//! The background element actions (ADR-039 §13): actions on the accessibility elements of
//! one application, which need neither the foreground, the pointer, the keyboard nor the
//! clipboard. Their names, bounds and the shape of their results.

use crate::envelope::ProtocolError;
use serde_json::{Map, Value};

/// The background element actions, in the contract's order. They run only with presence
/// `background`, under a grant of one application, and a broker never lists them in an
/// attach, which an older Gateway would refuse.
pub const ELEMENT_ACTIONS: [&str; 4] = [
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
];

/// The most elements one `elements.find` result carries.
pub const MAX_ELEMENTS: usize = 100;
/// The longest element name a result shows, in characters.
pub const MAX_ELEMENT_NAME_CHARS: usize = 500;
/// The longest element value a result shows, in characters; a longer one is cut and says
/// `value_truncated`.
pub const MAX_ELEMENT_VALUE_CHARS: usize = 2_000;
/// The longest name an `elements.find` filters by, in characters.
pub const MAX_ELEMENT_NAME_FILTER_CHARS: usize = 200;

/// The platform-neutral roles a provider maps its accessibility roles to.
pub const ELEMENT_ROLES: [&str; 16] = [
    "button",
    "checkbox",
    "combobox",
    "group",
    "label",
    "link",
    "list",
    "listitem",
    "menuitem",
    "other",
    "radio",
    "slider",
    "tab",
    "textarea",
    "textfield",
    "window",
];

/// True for a background element action.
pub fn is_element_action(name: &str) -> bool {
    ELEMENT_ACTIONS.contains(&name)
}

/// Checks the success output of an element action: `elements.find` carries `elements` and
/// optionally `truncated`, `elements.read` one element's members, and `elements.press` and
/// `elements.set_value` nothing. Every refusal is `invalid_command`.
pub(crate) fn validate_element_output(
    action: &str,
    output: &Map<String, Value>,
) -> Result<(), ProtocolError> {
    let ok = match action {
        "elements.find" => {
            output.keys().all(|k| k == "elements" || k == "truncated")
                && output
                    .get("elements")
                    .and_then(Value::as_array)
                    .is_some_and(|list| {
                        list.len() <= MAX_ELEMENTS
                            && list.iter().all(|e| e.as_object().is_some_and(element))
                    })
        }
        "elements.read" => element(output),
        _ => output.is_empty(),
    };
    if ok {
        Ok(())
    } else {
        Err(ProtocolError::invalid("not a valid elements output"))
    }
}

/// True for an id of 1 to 120 characters of `[A-Za-z0-9._-]`.
fn is_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|id| {
        (1..=120).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })
}

/// True for a string of at most `max` characters.
fn text(value: Option<&Value>, max: usize) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| s.chars().count() <= max)
}

/// True for one element of a result. A secure element, such as a password field, carries no
/// value and offers no `set_value`.
fn element(e: &Map<String, Value>) -> bool {
    const MEMBERS: [&str; 9] = [
        "element_id",
        "window_id",
        "role",
        "name",
        "value",
        "value_truncated",
        "enabled",
        "actions",
        "secure",
    ];
    let flag = |name: &str| match e.get(name) {
        None => Some(false),
        Some(v) => v.as_bool(),
    };
    let (Some(truncated), Some(secure)) = (flag("value_truncated"), flag("secure")) else {
        return false;
    };
    let value = e.get("value");
    let Some(actions) = e.get("actions").and_then(Value::as_array) else {
        return false;
    };
    let verbs: Vec<&str> = actions.iter().filter_map(Value::as_str).collect();
    let verbs_ok = verbs.len() == actions.len()
        && verbs
            .iter()
            .enumerate()
            .all(|(i, v)| matches!(*v, "press" | "set_value") && !verbs[..i].contains(v));
    e.keys().all(|k| MEMBERS.contains(&k.as_str()))
        && is_id(e.get("element_id"))
        && is_id(e.get("window_id"))
        && e.get("role")
            .and_then(Value::as_str)
            .is_some_and(|r| ELEMENT_ROLES.contains(&r))
        && text(e.get("name"), MAX_ELEMENT_NAME_CHARS)
        && (value.is_none() || text(value, MAX_ELEMENT_VALUE_CHARS))
        && (!truncated || value.is_some())
        && e.get("enabled").is_some_and(Value::is_boolean)
        && verbs_ok
        && !(secure && (value.is_some() || verbs.contains(&"set_value")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn check(action: &str, output: Value) -> bool {
        let Value::Object(map) = output else {
            panic!("an object")
        };
        validate_element_output(action, &map).is_ok()
    }

    fn field() -> Value {
        json!({"element_id": "el-1", "window_id": "w-1", "role": "textfield", "name": "Title",
               "value": "x", "enabled": true, "actions": ["set_value"]})
    }

    #[test]
    fn a_result_carries_exactly_the_elements_members() {
        assert!(check("elements.read", field()));
        assert!(check("elements.find", json!({"elements": [field()]})));
        assert!(check("elements.press", json!({})));
        assert!(!check("elements.press", json!({"ok": true})));
        for (member, value) in [
            ("element_id", json!("a b")),
            ("role", json!("password")),
            ("name", json!("n".repeat(MAX_ELEMENT_NAME_CHARS + 1))),
            ("value", json!("v".repeat(MAX_ELEMENT_VALUE_CHARS + 1))),
            ("value", json!(null)),
            ("enabled", json!("yes")),
            ("actions", json!(["press", "press"])),
            ("actions", json!(["focus"])),
            ("secure", json!(true)),
            ("path", json!("/")),
        ] {
            let mut e = field();
            e[member] = value.clone();
            assert!(!check("elements.read", e), "{member}: {value}");
        }
        let many: Vec<Value> = (0..=MAX_ELEMENTS).map(|_| field()).collect();
        assert!(!check("elements.find", json!({"elements": many})));
    }
}
