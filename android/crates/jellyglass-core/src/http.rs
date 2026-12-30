//! One shared, blocking HTTP agent for every Rust component (Jellyfin API, images, and later
//! Sonarr/Radarr), and the same trust policy as a rustls config for the download engine.
//!
//! TLS goes through `rustls-platform-verifier`. On Android that crate asks the system
//! `X509TrustManager`, built from `AndroidCAStore`, which contains the system CAs *and* the CAs
//! the user installed. The Android glue must call `rustls_platform_verifier::android::init_with_env`
//! before the first request.

use std::{sync::Arc, time::Duration};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

#[allow(deprecated)] // ring: the provider that cross-compiles with just the NDK clang
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// The app's one trust policy, for clients that take a rustls config.
pub fn tls_client_config() -> std::result::Result<rustls::ClientConfig, rustls::Error> {
    use rustls_platform_verifier::BuilderVerifierExt;
    Ok(rustls::ClientConfig::builder_with_provider(provider()).with_safe_default_protocol_versions()?.with_platform_verifier()?.with_no_client_auth())
}

/// Build an agent. `body_timeout` limits the whole body read; use `None` for large downloads.
pub fn agent(user_agent: &str, body_timeout: Option<Duration>) -> ureq::Agent {
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(provider())
        .root_certs(RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .user_agent(user_agent)
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_recv_response(Some(Duration::from_secs(20)))
        .timeout_recv_body(body_timeout)
        .http_status_as_error(false)
        .max_idle_connections_per_host(6)
        .build()
        .into()
}

#[cfg(test)]
mod tests {
    #[test]
    fn tls_config_builds() {
        super::tls_client_config().unwrap();
    }
}
