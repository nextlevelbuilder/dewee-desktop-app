//! Certificates and keys made while the tests run; nothing secret is committed. Shared by
//! the pin verifier's unit tests and the relay's tests over TLS.

#![allow(dead_code)]

use rcgen::{
    date_time_ymd, BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair,
    KeyUsagePurpose,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

/// A CA: its certificate, and what signs with it.
pub struct Ca {
    pub cert: CertificateDer<'static>,
    issuer: Issuer<'static, KeyPair>,
    params: CertificateParams,
    key_der: Vec<u8>,
}

fn ca_params(name: &str) -> CertificateParams {
    let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
    params.distinguished_name.push(DnType::CommonName, name);
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params
}

impl Ca {
    fn new(cert: CertificateDer<'static>, params: CertificateParams, key: KeyPair) -> Self {
        let key_der = key.serialize_der();
        Self {
            cert,
            issuer: Issuer::new(params.clone(), key),
            params,
            key_der,
        }
    }

    /// A self-signed root.
    pub fn root(name: &str) -> Self {
        let key = KeyPair::generate().unwrap();
        let params = ca_params(name);
        let cert = params.self_signed(&key).unwrap().der().clone();
        Self::new(cert, params, key)
    }

    /// An intermediate CA signed by `self`.
    pub fn intermediate(&self, name: &str) -> Self {
        let key = KeyPair::generate().unwrap();
        let params = ca_params(name);
        let cert = params.signed_by(&key, &self.issuer).unwrap().der().clone();
        Self::new(cert, params, key)
    }

    /// The same CA, with the same name and key, signed again by `parent` for other dates.
    pub fn reissued(
        &self,
        parent: &Ca,
        from: (i32, u8, u8),
        to: (i32, u8, u8),
    ) -> CertificateDer<'static> {
        let mut params = self.params.clone();
        params.not_before = date_time_ymd(from.0, from.1, from.2);
        params.not_after = date_time_ymd(to.0, to.1, to.2);
        let key = KeyPair::try_from(self.key_der.as_slice()).unwrap();
        params
            .signed_by(&key, &parent.issuer)
            .unwrap()
            .der()
            .clone()
    }

    /// A server certificate for `name` signed by `self`, with its private key.
    pub fn leaf(&self, name: &str) -> (CertificateDer<'static>, PrivateKeyDer<'static>) {
        let key = KeyPair::generate().unwrap();
        let params = CertificateParams::new(vec![name.to_string()]).unwrap();
        let cert = params.signed_by(&key, &self.issuer).unwrap().der().clone();
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
        (cert, key)
    }
}
