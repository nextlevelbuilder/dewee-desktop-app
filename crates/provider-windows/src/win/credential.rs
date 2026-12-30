//! Keeping a Credential Manager entry on this computer only.

use windows::core::PCWSTR;
use windows::Win32::Security::Credentials::{
    CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
};

/// Makes the generic credential `target` stay on this computer. A credential written with
/// enterprise persistence, the default of common libraries, follows a roaming profile to
/// the person's other computers. False when it cannot be read or written back.
pub fn keep_credential_on_this_computer(target: &str) -> bool {
    let target: Vec<u16> = target.encode_utf16().chain(Some(0)).collect();
    let mut found: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: the name is NUL-terminated; on success `found` is a block freed below.
    let read = unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None, &mut found) };
    if read.is_err() || found.is_null() {
        return false;
    }
    // SAFETY: the block holds a CREDENTIALW and what it points to, alive until CredFree.
    let kept = unsafe {
        if (*found).Persist == CRED_PERSIST_LOCAL_MACHINE {
            true
        } else {
            (*found).Persist = CRED_PERSIST_LOCAL_MACHINE;
            CredWriteW(found, 0).is_ok()
        }
    };
    // SAFETY: the block CredReadW allocated; its secret is wiped, then it is freed once.
    unsafe {
        let secret = (*found).CredentialBlob;
        if !secret.is_null() {
            for at in 0..(*found).CredentialBlobSize as usize {
                secret.add(at).write_volatile(0);
            }
        }
        CredFree(found.cast());
    }
    kept
}
