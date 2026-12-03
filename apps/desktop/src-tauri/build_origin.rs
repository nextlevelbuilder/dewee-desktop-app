/// Whether a build's Dewee Cloud target is an https origin exactly as the issuer compares it:
/// lowercase letters, digits, `-` and `.` in the host, no port, path or trailing slash.
fn is_plain_origin(value: &str) -> bool {
    let Some(host) = value.strip_prefix("https://") else {
        return false;
    };
    let label = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    host.split('.').all(label)
}
