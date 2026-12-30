//! The HTTP boundary. The engine only needs "GET this URL with these headers, stream the body".

use std::fmt;

use bytes::Bytes;
use futures_util::{future::BoxFuture, stream::BoxStream};
use http::HeaderMap;

/// A GET request. The URL and headers may carry the access token, so `Debug` prints neither.
pub struct Request {
    pub url: String,
    pub headers: HeaderMap,
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Request { <redacted> }")
    }
}

pub struct Response {
    pub status: u16,
    pub headers: HeaderMap,
    /// Must yield an error (not just end) when the connection drops before the announced length.
    /// The engine also checks lengths itself whenever they are known.
    pub body: BoxStream<'static, Result<Bytes, TransportError>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportErrorKind {
    Network,
    /// Certificate rejected. Not retried.
    Tls,
    /// The request itself is invalid (e.g. malformed base URL). Not retried.
    InvalidRequest,
}

#[derive(Debug, Clone)]
pub struct TransportError {
    pub kind: TransportErrorKind,
    /// Should not contain the URL; the engine additionally removes the token from it.
    pub message: String,
}

/// Implement this to plug in another HTTP stack.
///
/// Futures and streams are polled on the engine's own Tokio runtime and dropped to abort a transfer. Stall timeouts
/// are applied by the engine; a connect timeout is up to the implementation. The transport must not decompress
/// bodies, and should use HTTP/1.1: over HTTP/2 all segments would share one TCP connection.
pub trait Transport: Send + Sync + 'static {
    fn get(&self, request: Request) -> BoxFuture<'static, Result<Response, TransportError>>;
}

#[cfg(feature = "reqwest-transport")]
pub use with_reqwest::ReqwestTransport;

#[cfg(feature = "reqwest-transport")]
mod with_reqwest {
    use std::{error::Error as _, time::Duration};

    use futures_util::{StreamExt, TryStreamExt};

    use super::*;
    use crate::{Error, ErrorKind};

    /// The ready-made transport: reqwest over HTTP/1.1, without a system proxy. It has no certificate roots of its
    /// own: what an `https://` server is checked against is entirely up to the injected configuration.
    #[derive(Clone)]
    pub struct ReqwestTransport(reqwest::Client);

    impl ReqwestTransport {
        /// The app passes a configuration using `rustls-platform-verifier`, so that Android decides which CAs are
        /// trusted, including user-installed ones. Plain `http://` works with any configuration.
        pub fn with_rustls_config(mut config: rustls::ClientConfig) -> Result<Self, Error> {
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            let client = reqwest::Client::builder()
                .user_agent(concat!("Jellyglass/", env!("CARGO_PKG_VERSION")))
                .http1_only()
                .no_proxy()
                .connect_timeout(Duration::from_secs(15))
                .tcp_keepalive(Duration::from_secs(30))
                .pool_max_idle_per_host(8)
                .use_preconfigured_tls(config)
                .build();
            client.map(Self).map_err(|e| Error::new(ErrorKind::Tls, format!("invalid TLS configuration: {}", describe(e).message)))
        }

        /// Use a client configured elsewhere. It must not have a total request timeout: a segment can take minutes.
        pub fn from_client(client: reqwest::Client) -> Self {
            Self(client)
        }
    }

    impl Transport for ReqwestTransport {
        fn get(&self, request: Request) -> BoxFuture<'static, Result<Response, TransportError>> {
            let pending = self.0.get(request.url).headers(request.headers).send();
            Box::pin(async move {
                let response = pending.await.map_err(describe)?;
                Ok(Response {
                    status: response.status().as_u16(),
                    headers: response.headers().clone(),
                    body: response.bytes_stream().map_err(describe).boxed(),
                })
            })
        }
    }

    fn describe(e: reqwest::Error) -> TransportError {
        let invalid = e.is_builder();
        let e = e.without_url();
        let mut message = e.to_string();
        let mut source = e.source();
        while let Some(s) = source {
            message = format!("{message}: {s}");
            source = s.source();
        }
        let kind = if message.contains("certificate") {
            TransportErrorKind::Tls
        } else if invalid {
            TransportErrorKind::InvalidRequest
        } else {
            TransportErrorKind::Network
        };
        TransportError { kind, message }
    }
}
