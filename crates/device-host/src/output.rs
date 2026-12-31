//! A successful action's output as the result's `output` object.
//!
//! The capture, display list and window list shapes follow the contract fixtures
//! (`device.result.*.json`). `apps.list` (`{apps: [{id, name, running, focused}]}`) and the
//! empty output of an input action follow the action table's own fields; no fixture pins
//! them. The `files.*` outputs follow the folder contract: `{entries, truncated}`,
//! `{content_base64, size_bytes, truncated}` and `{bytes_written}`. The `elements.*` outputs
//! follow the background element contract (ADR-039 §13); a window picture has its window
//! and image and no `capture_id`, scale or cursor.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dewee_desktop_control::{ActionOutput, Bounds, ElementView, ImageFormat};
use serde_json::{json, Map, Value};

fn bounds(b: &Bounds) -> Value {
    json!({ "x": b.x, "y": b.y, "width": b.width, "height": b.height })
}

fn mime(format: ImageFormat) -> &'static str {
    match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
    }
}

/// One element of an `elements.*` result: its value and flags only where they apply.
fn element(e: &ElementView) -> Value {
    let verbs: Vec<&str> = [(e.press, "press"), (e.set_value, "set_value")]
        .into_iter()
        .filter_map(|(offered, verb)| offered.then_some(verb))
        .collect();
    let mut out = json!({
        "element_id": e.element_id,
        "window_id": e.window.as_str(),
        "role": e.role.as_str(),
        "name": e.name,
        "enabled": e.enabled,
        "actions": verbs,
    });
    if let Some(value) = &e.value {
        out["value"] = json!(value);
    }
    if e.value_truncated {
        out["value_truncated"] = json!(true);
    }
    if e.secure {
        out["secure"] = json!(true);
    }
    out
}

/// The `output` of `output`, captured or listed at `at_ms`. `None` for a raw provider
/// frame, which the control session never returns.
pub fn encode_output(output: &ActionOutput, at_ms: u64) -> Option<Map<String, Value>> {
    let value = match output {
        ActionOutput::Frame(_) => return None,
        ActionOutput::Capture { capture_id, frame } => {
            let t = &frame.transform;
            let mut out = json!({
                "capture_id": capture_id.as_str(),
                "image": {
                    "mime": mime(frame.format),
                    "data_base64": STANDARD.encode(&frame.data),
                },
                "width": t.width,
                "height": t.height,
                "scale_factor": t.scale,
                "captured_at_ms": at_ms,
            });
            if let Some(display) = &t.display {
                out["display_id"] = json!(display.as_str());
            }
            if let Some(cursor) = &frame.cursor {
                out["cursor"] = json!({ "x": cursor.x, "y": cursor.y });
            }
            out
        }
        ActionOutput::Displays(displays) => json!({
            "displays": displays.iter().map(|d| json!({
                "id": d.id.as_str(),
                "bounds": bounds(&d.bounds),
                "scale_factor": d.scale_factor,
                "primary": d.primary,
            })).collect::<Vec<_>>()
        }),
        ActionOutput::Windows(windows) => json!({
            "windows": windows.iter().map(|w| json!({
                "id": w.id.as_str(),
                "app_id": w.app.as_str(),
                "title": w.title,
                "bounds": bounds(&w.bounds),
                "display_id": w.display.as_str(),
                "focused": w.focused,
                "minimized": w.minimized,
            })).collect::<Vec<_>>()
        }),
        ActionOutput::Apps(apps) => json!({
            "apps": apps.iter().map(|a| json!({
                "id": a.id.as_str(),
                "name": a.name,
                "running": a.running,
                "focused": a.focused,
            })).collect::<Vec<_>>()
        }),
        ActionOutput::FolderEntries { entries, truncated } => json!({
            "entries": entries.iter().map(|e| {
                let mut entry = json!({ "name": e.name, "kind": e.kind.as_str() });
                if let Some(size) = e.size_bytes {
                    entry["size_bytes"] = json!(size);
                }
                entry
            }).collect::<Vec<_>>(),
            "truncated": truncated,
        }),
        ActionOutput::FileContent {
            content,
            size_bytes,
            truncated,
        } => json!({
            "content_base64": STANDARD.encode(content),
            "size_bytes": size_bytes,
            "truncated": truncated,
        }),
        ActionOutput::Written { bytes_written } => json!({ "bytes_written": bytes_written }),
        ActionOutput::Elements {
            elements,
            truncated,
        } => json!({
            "elements": elements.iter().map(element).collect::<Vec<_>>(),
            "truncated": truncated,
        }),
        ActionOutput::Element(e) => element(e),
        ActionOutput::WindowPicture { window, picture } => json!({
            "window_id": window.as_str(),
            "image": {
                "mime": mime(picture.format),
                "data_base64": STANDARD.encode(&picture.data),
            },
            "width": picture.width,
            "height": picture.height,
            "captured_at_ms": at_ms,
        }),
        ActionOutput::Text(text) => json!({ "text": text }),
        ActionOutput::Done => json!({}),
    };
    match value {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_desktop_control::{
        AppId, AppInfo, CaptureId, CaptureTransform, DisplayId, DisplayInfo, Frame, PixelPoint,
        WindowId, WindowInfo,
    };

    fn fixture_output(name: &str) -> Value {
        let path = format!(
            "{}/../protocol/fixtures/v1/{name}",
            env!("CARGO_MANIFEST_DIR")
        );
        let v: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        v["outcome"]["output"].clone()
    }

    #[test]
    fn a_window_picture_matches_the_pinned_fixture() {
        let want = fixture_output("device.result.elements.capture.json");
        let data = STANDARD
            .decode(want["image"]["data_base64"].as_str().unwrap())
            .unwrap();
        let output = ActionOutput::WindowPicture {
            window: dewee_desktop_control::WindowId::new("w-4711").unwrap(),
            picture: dewee_desktop_control::Picture {
                format: ImageFormat::Png,
                data,
                width: 1,
                height: 1,
            },
        };
        let got = encode_output(&output, 1_764_921_600_250).unwrap();
        assert_eq!(Value::Object(got), want);
    }

    #[test]
    fn a_capture_has_the_fixture_shape() {
        let want = fixture_output("device.result.screen.capture.json");
        let data = STANDARD
            .decode(want["image"]["data_base64"].as_str().unwrap())
            .unwrap();
        let output = ActionOutput::Capture {
            capture_id: CaptureId::new("cap-0193a5b0-0001").unwrap(),
            frame: Frame {
                format: ImageFormat::Png,
                data,
                transform: CaptureTransform {
                    display: Some(DisplayId::new("1").unwrap()),
                    origin_x: 0.0,
                    origin_y: 0.0,
                    scale: 2.0,
                    width: 1,
                    height: 1,
                },
                cursor: Some(PixelPoint { x: 0, y: 0 }),
            },
        };
        let got = encode_output(&output, 1_764_921_600_250).unwrap();
        assert_eq!(Value::Object(got), want);
    }

    #[test]
    fn lists_have_the_fixture_shape() {
        let displays = ActionOutput::Displays(vec![
            DisplayInfo {
                id: DisplayId::new("1").unwrap(),
                bounds: Bounds {
                    x: 0,
                    y: 0,
                    width: 1512,
                    height: 982,
                },
                scale_factor: 2.0,
                primary: true,
            },
            DisplayInfo {
                id: DisplayId::new("2").unwrap(),
                bounds: Bounds {
                    x: 1512,
                    y: 0,
                    width: 2560,
                    height: 1440,
                },
                scale_factor: 1.0,
                primary: false,
            },
        ]);
        assert_eq!(
            Value::Object(encode_output(&displays, 0).unwrap()),
            fixture_output("device.result.displays.list.json")
        );

        let windows = ActionOutput::Windows(vec![WindowInfo {
            id: WindowId::new("w-4711").unwrap(),
            app: AppId::new("com.apple.Safari").unwrap(),
            title: "Dewee".into(),
            bounds: Bounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 800,
            },
            display: DisplayId::new("1").unwrap(),
            focused: true,
            minimized: false,
        }]);
        let mut want = fixture_output("device.result.windows.list.truncated.json");
        // The fixture was cut to fit; this list was not.
        want.as_object_mut().unwrap().remove("truncated");
        assert_eq!(Value::Object(encode_output(&windows, 0).unwrap()), want);
    }

    #[test]
    fn apps_text_and_input_outputs() {
        let apps = ActionOutput::Apps(vec![AppInfo {
            id: AppId::new("dev.dewee.fixture").unwrap(),
            name: "Dewee fixture".into(),
            running: true,
            focused: false,
        }]);
        assert_eq!(
            Value::Object(encode_output(&apps, 0).unwrap()),
            json!({"apps": [{"id": "dev.dewee.fixture", "name": "Dewee fixture", "running": true, "focused": false}]})
        );
        assert_eq!(
            Value::Object(encode_output(&ActionOutput::Text("hi".into()), 0).unwrap()),
            json!({"text": "hi"})
        );
        assert_eq!(
            Value::Object(encode_output(&ActionOutput::Done, 0).unwrap()),
            json!({})
        );
    }
}
