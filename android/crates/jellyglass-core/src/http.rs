//! One shared, blocking HTTP agent for every Rust component (Jellyfin API, images, and later
//! downloads and Sonarr/Radarr).
//!
//! TLS goes through `rustls-platform-verifier`. On Android that crate asks the system
//! `X509TrustManager`, built from `AndroidCAStore`, which contains the system CAs *and* the CAs
//! the user installed. The Android glue must call `rustls_platform_verifier::android::init_with_env`
//! before the first request.

use std::{sync::Arc, time::Duration};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

/// Build an agent. `body_timeout` limits the whole body read; use `None` for large downloads.
#[allow(deprecated)] // ring: the provider that cross-compiles with just the NDK clang
pub fn agent(user_agent: &str, body_timeout: Option<Duration>) -> ureq::Agent {
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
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
