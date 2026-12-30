//! Reviewing a server's certificate, pinning its CA and removing that pin, and what the
//! native windows say while doing it (`plans/reports/261203-1530-design-tls-server-pin.md`,
//! §6). Free of Tauri, so the whole decision runs in tests; `server_trust_commands` shows
//! the windows.
//!
//! The WebView only asks for a review. Which window opens is decided here from what the
//! server presents now, and only the person's answer in that window stores a pin. A pin
//! narrows what the operating system trusts: nothing here adds trust.

use serde::Serialize;
use x509_cert::der::Decode;
use x509_cert::Certificate;

use super::api::Api;
use super::issuer::Issuer;
use super::loopback::PageLocale;
use super::managed::{CertificatePin, ManagedConfig};
use super::pinning::{pin_of, Observation, PinnedVerifier};
use super::session::Logger;
use super::tls_pins::{self, PinSource, PinStore, StoredPin};

/// Longest certificate field shown or logged: it comes from an untrusted server.
const MAX_FIELD: usize = 128;
/// Most certificates one window lists.
const MAX_LISTED: usize = 5;

/// What the windows show about one certificate. The text is cleaned (`clean`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertificateFacts {
    pub subject: String,
    pub issuer: String,
    pub pin: CertificatePin,
    pub not_before: String,
    pub not_after: String,
}

/// What a review found, which is also which window opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Review {
    /// The operating system refuses the certificate.
    Untrusted {
        /// The server's own certificate.
        server: Option<CertificateFacts>,
        /// The certificates the server sent above its own.
        sent: Vec<CertificateFacts>,
        /// Who issued the highest certificate sent, when that issuer was not sent.
        missing_issuer: Option<String>,
    },
    /// Trusted, not pinned, and this CA may be pinned.
    Offer { ca: CertificateFacts },
    /// Trusted, but the server sends no CA certificate that could be pinned.
    NotPinnable,
    /// Trusted; this version applies no pin.
    NotInThisVersion,
    /// Trusted; the organization does not let the person pin.
    ByPolicy,
    /// Trusted; the server has `tls_server_trust` off, so nothing is offered.
    ServerOff,
    /// Pinned, and the chain runs through the pin.
    Pinned {
        source: PinSource,
        pins: Vec<CertificatePin>,
    },
    /// Trusted by the operating system, but not through the pin.
    Mismatch {
        source: PinSource,
        pinned: Vec<CertificatePin>,
        sent: Vec<CertificateFacts>,
    },
    /// No certificate was received.
    Unreachable,
    /// The certificate received was a proxy's, not the server's.
    Proxy,
}

/// One server in Settings. No key hash leaves the host this way.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedServer {
    pub origin: String,
    pub host: String,
    /// `organization` or `person`.
    pub source: &'static str,
    /// Whether the pin is applied to connections now.
    pub applied: bool,
    pub subject: Option<String>,
    pub pinned_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustList {
    /// Whether the person may pin a server with this version and this policy.
    pub available: bool,
    pub servers: Vec<TrustedServer>,
    /// Origins that have `tls_server_trust` off, so the person cannot pin them.
    pub off: Vec<String>,
}

pub struct ServerTrust<'a> {
    pub api: &'a Api,
    pub managed: &'a ManagedConfig,
    pub pins: &'a PinStore,
    /// Whether this build applies pins.
    pub pinning: bool,
    pub log: &'a Logger,
}

/// Characters that show as nothing, or change how the text around them is laid out: the
/// format, filler and other default-ignorable ones.
fn invisible(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{00ad}' | '\u{034f}' | '\u{0600}'..='\u{0605}' | '\u{061c}' | '\u{06dd}'
            | '\u{070f}' | '\u{0890}'..='\u{0891}' | '\u{08e2}' | '\u{115f}'..='\u{1160}'
            | '\u{17b4}'..='\u{17b5}' | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{2800}' | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}'
            | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}'
            | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}')
}

/// Text from a certificate, safe to show and log: no control, format or filler characters,
/// every run of spaces or line breaks one space, and at most `MAX_FIELD` characters.
pub fn clean(text: &str) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in text.chars() {
        if c.is_whitespace() {
            space = !out.is_empty();
        } else if !invisible(c) {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    out.chars().take(MAX_FIELD).collect()
}

/// A certificate's name inside a window, between quotes it cannot close, so it never reads
/// as a line of the window's own.
fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace(['"', '\u{201c}', '\u{201d}'], "'"))
}

fn facts(der: &[u8]) -> Option<CertificateFacts> {
    let cert = Certificate::from_der(der).ok()?;
    let tbs = cert.tbs_certificate();
    let validity = tbs.validity();
    Some(CertificateFacts {
        subject: clean(&tbs.subject().to_string()),
        issuer: clean(&tbs.issuer().to_string()),
        pin: pin_of(der)?,
        not_before: validity.not_before.to_date_time().to_string(),
        not_after: validity.not_after.to_date_time().to_string(),
    })
}

fn sent_above_leaf(seen: &Observation) -> Vec<CertificateFacts> {
    seen.intermediates
        .iter()
        .filter_map(|c| facts(c))
        .take(MAX_LISTED)
        .collect()
}

/// The issuer of the highest certificate the server sent (its own, if it sent no other),
/// unless that certificate issued itself.
fn missing_issuer(seen: &Observation) -> Option<String> {
    let top = seen.intermediates.last().unwrap_or(&seen.end_entity);
    let top = facts(top)?;
    (top.issuer != top.subject).then_some(top.issuer)
}

impl ServerTrust<'_> {
    /// The pins `origin` has, whether or not this version or policy applies them. An
    /// organization's pins stand in place of the person's.
    fn pins_of(&self, origin: &Issuer) -> Result<Option<(PinSource, Vec<CertificatePin>)>, String> {
        if let Some((pinned, pins)) = tls_pins::organization_pins(self.managed) {
            if pinned == origin.as_str() {
                return Ok(Some((PinSource::Organization, pins.to_vec())));
            }
        }
        Ok(self
            .pins
            .load()?
            .into_iter()
            .find(|entry| entry.origin == *origin)
            .map(|entry| {
                (
                    PinSource::Person,
                    entry.pins.into_iter().map(|p| p.pin).collect(),
                )
            }))
    }

    /// Look at what `origin` presents now. Nothing is sent to the server.
    pub async fn review(&self, origin: &Issuer) -> Review {
        match self.api.observe(origin).await {
            Some(seen) => self.judge(origin, &seen),
            None => Review::Unreachable,
        }
    }

    /// What `seen`, recorded on a connection for `origin`, comes to.
    fn judge(&self, origin: &Issuer, seen: &Observation) -> Review {
        if !seen.is_for(origin) {
            return Review::Proxy;
        }
        if !seen.trusted {
            return Review::Untrusted {
                server: facts(&seen.end_entity),
                sent: sent_above_leaf(seen),
                missing_issuer: missing_issuer(seen),
            };
        }
        // Only a pin the connections apply can mismatch.
        if self.api.is_pinned(origin) {
            let Ok(Some((source, pins))) = self.pins_of(origin) else {
                return Review::Unreachable;
            };
            let provider = rustls::crypto::aws_lc_rs::default_provider();
            let Ok(base) = self.api.base_verifier() else {
                return Review::Unreachable;
            };
            let check = PinnedVerifier::new(base, pins.clone(), &provider).check_pins(
                &seen.end_entity,
                &seen.intermediates,
                &seen.server_name,
                seen.now,
            );
            return match check {
                Ok(()) => Review::Pinned { source, pins },
                Err(refusal) => {
                    (self.log)(&format!(
                        "TLS pins: {}: {refusal}; the pin is kept",
                        origin.as_str()
                    ));
                    Review::Mismatch {
                        source,
                        pinned: pins,
                        sent: sent_above_leaf(seen),
                    }
                }
            };
        }
        if !self.pinning {
            return Review::NotInThisVersion;
        }
        if !tls_pins::person_allowed(self.managed) {
            return Review::ByPolicy;
        }
        if self.pins.is_server_off(origin) {
            return Review::ServerOff;
        }
        match seen
            .chain()
            .topmost_ca(self.api.algorithms())
            .and_then(|ca| facts(ca))
        {
            Some(ca) => Review::Offer { ca },
            None => Review::NotPinnable,
        }
    }

    /// The person confirmed `ca` for `origin` in the native window: store the pin and apply
    /// it to every client of that origin.
    pub fn pin(&self, origin: &Issuer, ca: &CertificateFacts, now_ms: u64) -> Result<(), String> {
        if !self.pinning || !tls_pins::person_allowed(self.managed) {
            return Err("pinning is not allowed here".into());
        }
        if tls_pins::organization_pins_origin(self.managed, origin) {
            return Err("the organization pins this server".into());
        }
        if self.pins.is_server_off(origin) {
            return Err("the server has tls_server_trust off".into());
        }
        self.pins.add(
            origin,
            StoredPin {
                pin: ca.pin.clone(),
                subject: ca.subject.clone(),
                pinned_at: now_ms,
            },
        )?;
        self.api.set_pins(origin, std::slice::from_ref(&ca.pin));
        (self.log)(&format!(
            "TLS pins: {} pinned by the person to {}",
            origin.as_str(),
            ca.pin
        ));
        Ok(())
    }

    /// Remove the person's pin for `origin`. An organization's pin stays. Returns whether
    /// there was one.
    pub fn remove(&self, origin: &Issuer) -> Result<bool, String> {
        let removed = self.pins.remove(origin)?;
        if removed {
            if !tls_pins::organization_pins_origin(self.managed, origin) {
                self.api.set_pins(origin, &[]);
            }
            (self.log)(&format!(
                "TLS pins: the person's pin for {} removed",
                origin.as_str()
            ));
        }
        Ok(removed)
    }

    /// Every pinned server, for Settings. An unreadable pin file is an error, never an
    /// empty list.
    pub fn list(&self) -> Result<TrustList, String> {
        let person_allowed = tls_pins::person_allowed(self.managed);
        let organization = tls_pins::organization_pins(self.managed)
            .and_then(|(origin, _)| Issuer::parse(origin).ok());
        let mut servers = Vec::new();
        if let Some(origin) = &organization {
            servers.push(TrustedServer {
                origin: origin.as_str().to_string(),
                host: origin.host(),
                source: "organization",
                applied: self.pinning,
                subject: None,
                pinned_at: None,
            });
        }
        for entry in self.pins.load()? {
            // The organization's pin stands in place of the person's, which can still be
            // removed.
            let overridden = organization.as_ref() == Some(&entry.origin);
            let first = entry.pins.first();
            servers.push(TrustedServer {
                origin: entry.origin.as_str().to_string(),
                host: entry.origin.host(),
                source: "person",
                applied: self.pinning && person_allowed && !overridden,
                subject: first.map(|p| clean(&p.subject)),
                pinned_at: first.map(|p| p.pinned_at),
            });
        }
        Ok(TrustList {
            available: self.pinning && person_allowed,
            servers,
            off: self.pins.servers_off(),
        })
    }
}

/// A native window: what it says and its buttons. `confirm` is the only button that does
/// anything; closing the window is `dismiss`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub title: String,
    pub body: String,
    pub confirm: Option<String>,
    pub dismiss: String,
    /// Set when `confirm` must not be the default button: `dismiss` is then first, and this
    /// is the label of a third button that closing the window or Escape stands for.
    pub cancel: Option<String>,
}

fn pick(locale: PageLocale, en: &str, vi: &str) -> String {
    match locale {
        PageLocale::En => en,
        PageLocale::Vi => vi,
    }
    .to_string()
}

fn certificate_text(locale: PageLocale, c: &CertificateFacts) -> String {
    match locale {
        // The key comes first: nothing the server wrote stands above it.
        PageLocale::En => format!(
            "Key: {}\nName: {}\nValid: {} to {}",
            c.pin,
            quoted(&c.subject),
            c.not_before,
            c.not_after
        ),
        PageLocale::Vi => format!(
            "Khóa: {}\nTên: {}\nHiệu lực: {} đến {}",
            c.pin,
            quoted(&c.subject),
            c.not_before,
            c.not_after
        ),
    }
}

/// The server's own certificate: its name and when it is valid.
fn server_certificate_text(locale: PageLocale, c: &CertificateFacts) -> String {
    match locale {
        PageLocale::En => format!(
            "The server's certificate:\nName: {}\nValid: {} to {}",
            quoted(&c.subject),
            c.not_before,
            c.not_after
        ),
        PageLocale::Vi => format!(
            "Chứng chỉ của máy chủ:\nTên: {}\nHiệu lực: {} đến {}",
            quoted(&c.subject),
            c.not_before,
            c.not_after
        ),
    }
}

fn certificates_text(locale: PageLocale, certs: &[CertificateFacts]) -> String {
    certs
        .iter()
        .map(|c| certificate_text(locale, c))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn pin_lines(pins: &[CertificatePin]) -> String {
    pins.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

/// A window that only explains.
fn notice(locale: PageLocale, title: String, body: String) -> Window {
    Window {
        title,
        body,
        confirm: None,
        dismiss: pick(locale, "Close", "Đóng"),
        cancel: None,
    }
}

/// The window for `review` of `origin`.
pub fn review_window(review: &Review, origin: &str, locale: PageLocale) -> Window {
    let l = locale;
    match review {
        Review::Untrusted {
            server,
            sent,
            missing_issuer,
        } => {
            let mut body = pick(
                l,
                &format!("This computer does not trust the certificate of {origin}. Nothing was sent to the server."),
                &format!("Máy tính này không tin cậy chứng chỉ của {origin}. Chưa có gì được gửi tới máy chủ."),
            );
            if let Some(server) = server {
                body.push_str("\n\n");
                body.push_str(&server_certificate_text(l, server));
            }
            if !sent.is_empty() {
                body.push_str("\n\n");
                body.push_str(&pick(
                    l,
                    "Certificate authorities the server sent:",
                    "Các tổ chức cấp chứng chỉ mà máy chủ gửi:",
                ));
                body.push_str("\n\n");
                body.push_str(&certificates_text(l, sent));
            }
            if let Some(issuer) = missing_issuer {
                let issuer = quoted(issuer);
                body.push_str("\n\n");
                body.push_str(&pick(
                    l,
                    &format!("Issued by (not sent by the server): {issuer}"),
                    &format!("Được cấp bởi (máy chủ không gửi kèm): {issuer}"),
                ));
            }
            body.push_str("\n\n");
            body.push_str(&pick(
                l,
                "If your organization uses its own certificate authority, ask your IT admin to install it on this computer through the operating system or device management, then try again. Dewee never adds trust itself.",
                "Nếu tổ chức của bạn dùng tổ chức cấp chứng chỉ riêng, hãy nhờ quản trị viên CNTT cài nó lên máy này qua hệ điều hành hoặc công cụ quản lý thiết bị, rồi thử lại. Dewee không bao giờ tự thêm độ tin cậy.",
            ));
            notice(
                l,
                pick(l, "Certificate not trusted", "Chứng chỉ không được tin cậy"),
                body,
            )
        }
        Review::Offer { ca } => Window {
            title: pick(
                l,
                "Trust only this certificate authority?",
                "Chỉ tin cậy tổ chức cấp chứng chỉ này?",
            ),
            body: format!(
                "{}\n\n{}\n\n{}",
                pick(
                    l,
                    &format!("For {origin} only, Dewee will also require the server's certificate to come from this authority. Connections through any other one are refused, even if this computer trusts it."),
                    &format!("Chỉ với {origin}, Dewee sẽ yêu cầu thêm chứng chỉ máy chủ phải đến từ tổ chức này. Kết nối qua tổ chức khác sẽ bị từ chối, kể cả khi máy tính này tin cậy nó."),
                ),
                certificate_text(l, ca),
                pick(
                    l,
                    "Compare the key with the one your IT admin gave you: if someone is already intercepting this network, you would be trusting theirs. You can remove this later in Settings.",
                    "Hãy so khóa với khóa mà quản trị viên CNTT đưa cho bạn: nếu mạng này đang bị chặn giữa đường, bạn sẽ tin cậy chứng chỉ của kẻ đó. Bạn có thể gỡ sau trong Cài đặt.",
                ),
            ),
            // Guarded like removal: the page can raise this window, so Return must not pin.
            confirm: Some(pick(l, "Trust only this", "Chỉ tin cậy cái này")),
            dismiss: pick(l, "Don't pin", "Không ghim"),
            cancel: Some(pick(l, "Cancel", "Hủy")),
        },
        Review::NotPinnable => notice(
            l,
            pick(l, "This server can't be pinned yet", "Chưa thể ghim máy chủ này"),
            pick(
                l,
                &format!("This computer trusts {origin}, but the server does not send its certificate authority's certificate. Ask your IT admin to configure the server to send it."),
                &format!("Máy tính này tin cậy {origin}, nhưng máy chủ không gửi chứng chỉ của tổ chức cấp. Hãy nhờ quản trị viên CNTT cấu hình máy chủ gửi kèm."),
            ),
        ),
        Review::NotInThisVersion => notice(
            l,
            pick(l, "Certificate trusted", "Chứng chỉ được tin cậy"),
            pick(
                l,
                &format!("This computer trusts the certificate of {origin}. This version of Dewee can't limit it to one certificate authority."),
                &format!("Máy tính này tin cậy chứng chỉ của {origin}. Phiên bản Dewee này chưa thể giới hạn vào một tổ chức cấp chứng chỉ."),
            ),
        ),
        Review::ByPolicy => notice(
            l,
            pick(l, "Set by your organization", "Do tổ chức của bạn quy định"),
            pick(
                l,
                &format!("This computer trusts the certificate of {origin}. Your organization does not allow limiting it to one certificate authority here."),
                &format!("Máy tính này tin cậy chứng chỉ của {origin}. Tổ chức của bạn không cho phép giới hạn vào một tổ chức cấp chứng chỉ trên máy này."),
            ),
        ),
        Review::Pinned { source, pins } => notice(
            l,
            pick(l, "Certificate authority required", "Đã yêu cầu tổ chức cấp chứng chỉ"),
            format!(
                "{}\n\n{}",
                match source {
                    PinSource::Organization => pick(
                        l,
                        &format!("Your organization requires this certificate authority for {origin}."),
                        &format!("Tổ chức của bạn yêu cầu tổ chức cấp chứng chỉ này cho {origin}."),
                    ),
                    PinSource::Person => pick(
                        l,
                        &format!("You require this certificate authority for {origin}. You can remove this in Settings."),
                        &format!("Bạn yêu cầu tổ chức cấp chứng chỉ này cho {origin}. Bạn có thể gỡ trong Cài đặt."),
                    ),
                },
                pin_lines(pins),
            ),
        ),
        Review::Mismatch {
            source,
            pinned,
            sent,
        } => notice(
            l,
            pick(l, "Warning: the certificate authority changed", "Cảnh báo: tổ chức cấp chứng chỉ đã đổi"),
            format!(
                "{}\n\n{}\n{}\n\n{}\n{}\n\n{}",
                pick(
                    l,
                    &format!("{origin} no longer uses the required certificate authority. Dewee blocked the connection; nothing was sent."),
                    &format!("{origin} không còn dùng tổ chức cấp chứng chỉ được yêu cầu. Dewee đã chặn kết nối; chưa có gì được gửi."),
                ),
                pick(l, "Required:", "Yêu cầu:"),
                pin_lines(pinned),
                pick(l, "Presented now:", "Máy chủ đang đưa ra:"),
                certificates_text(l, sent),
                match source {
                    PinSource::Organization => pick(
                        l,
                        "Your organization set this requirement. Contact your IT admin.",
                        "Tổ chức của bạn đặt yêu cầu này. Hãy liên hệ quản trị viên CNTT.",
                    ),
                    PinSource::Person => pick(
                        l,
                        "Check with your IT admin first. Only if they changed it, remove the requirement in Settings, then review the certificate again.",
                        "Hãy hỏi quản trị viên CNTT trước. Chỉ khi họ đã đổi, hãy gỡ yêu cầu trong Cài đặt rồi xem lại chứng chỉ.",
                    ),
                },
            ),
        ),
        Review::ServerOff => notice(
            l,
            pick(l, "Turned off for this server", "Máy chủ này đã tắt tính năng"),
            pick(
                l,
                &format!("This computer trusts the certificate of {origin}. The server has certificate pinning turned off, so Dewee can't limit it to one certificate authority. A workspace owner or admin can turn it on."),
                &format!("Máy tính này tin cậy chứng chỉ của {origin}. Máy chủ đã tắt tính năng ghim chứng chỉ nên Dewee không thể giới hạn vào một tổ chức cấp chứng chỉ. Chủ sở hữu hoặc quản trị viên không gian làm việc có thể bật lại."),
            ),
        ),
        Review::Proxy => notice(
            l,
            pick(l, "A proxy answered", "Proxy đã trả lời"),
            pick(
                l,
                &format!("A proxy on this network answered instead of {origin}, so Dewee couldn't read the server's certificate. Nothing was sent. Ask your IT admin to let this server bypass the proxy."),
                &format!("Một proxy trên mạng này đã trả lời thay cho {origin} nên Dewee không đọc được chứng chỉ của máy chủ. Chưa có gì được gửi. Hãy nhờ quản trị viên CNTT cho máy chủ này đi thẳng, không qua proxy."),
            ),
        ),
        Review::Unreachable => notice(
            l,
            pick(l, "Couldn't read the certificate", "Không đọc được chứng chỉ"),
            pick(
                l,
                &format!("Dewee couldn't reach {origin}. Check VPN or office network, then try again."),
                &format!("Dewee không kết nối được {origin}. Kiểm tra VPN hoặc mạng công ty rồi thử lại."),
            ),
        ),
    }
}

/// The window asked before the person's pin is removed. Closing it keeps the pin.
pub fn remove_window(origin: &str, locale: PageLocale) -> Window {
    Window {
        title: pick(
            locale,
            "Remove the certificate requirement?",
            "Gỡ yêu cầu chứng chỉ?",
        ),
        body: pick(
            locale,
            &format!("Dewee will accept any certificate this computer trusts for {origin}."),
            &format!("Dewee sẽ chấp nhận mọi chứng chỉ mà máy tính này tin cậy cho {origin}."),
        ),
        confirm: Some(pick(locale, "Remove", "Gỡ")),
        dismiss: pick(locale, "Keep", "Giữ lại"),
        cancel: Some(pick(locale, "Cancel", "Hủy")),
    }
}

#[cfg(test)]
#[path = "server_trust_tests.rs"]
mod tests;
