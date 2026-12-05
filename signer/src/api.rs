//! The Euthyna API, as the signer reaches it: an https URL (plain http only to
//! this machine) and one HTTP client.

use std::time::Duration;

use anyhow::{Context, Result, bail};

/// `https://…`, or plain http only to this machine (development).
pub fn check_api_url(url: &str) -> Result<()> {
    let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
        .iter()
        .any(|prefix| url.starts_with(prefix));
    if url.starts_with("https://") || local {
        Ok(())
    } else {
        bail!("the API URL must be https (or localhost for development)")
    }
}

/// Built before `sudo` is dropped, so the system's CA certificates are read
/// whatever their permissions.
pub fn http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .context("could not set up HTTPS")
}

#[cfg(test)]
mod tests {
    use super::check_api_url;

    #[test]
    fn plain_http_only_to_this_machine() {
        assert!(check_api_url("https://api.euthyna.ai").is_ok());
        assert!(check_api_url("http://localhost:3000").is_ok());
        assert!(check_api_url("http://api.euthyna.ai").is_err());
    }
}
