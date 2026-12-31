use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::Duration;

const SERVICE_NAME: &str = "com.saledge.desktop";
const ALLOWED_SECRET_NAMES: [&str; 3] = ["geminiApiKey", "eInvoiceApiKey", "eInvoiceGspUrl"];
const MAX_BODY_BYTES: usize = 64 * 1024;

pub struct KeychainBridge {
    pub url: String,
    pub token: String,
}

#[derive(Deserialize)]
struct PutSecretPayload {
    value: String,
}

pub fn generate_token() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).map_err(|e| format!("Failed to generate bridge token: {e}"))?;
    let mut hex = String::with_capacity(64);
    for byte in buf {
        hex.push_str(&format!("{byte:02x}"));
    }
    Ok(hex)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_allowed_secret(name: &str) -> bool {
    ALLOWED_SECRET_NAMES.contains(&name)
}

fn probe_os_keychain() -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE_NAME, "__saledge_probe__")
        .map_err(|e| format!("keyring init failed: {e}"))?;
    match entry.get_password() {
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!("OS keychain probe failed: {err}")),
    }
}

fn keychain_get(name: &str) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(SERVICE_NAME, name).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(val) => {
            let trimmed = val.trim().to_string();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed))
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

fn keychain_set(name: &str, value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE_NAME, name).map_err(|e| e.to_string())?;
    entry.set_password(value).map_err(|e| e.to_string())
}

fn keychain_delete(name: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE_NAME, name).map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

fn write_json_response(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn handle_connection(mut stream: TcpStream, expected_token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut auth_header = String::new();
    let mut content_length: usize = 0;

    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    break;
                }
                if let Some((key, val)) = trimmed.split_once(':') {
                    let key_lower = key.trim().to_ascii_lowercase();
                    let val_trimmed = val.trim();
                    if key_lower == "authorization" {
                        auth_header = val_trimmed.to_string();
                    } else if key_lower == "content-length" {
                        content_length = val_trimmed.parse::<usize>().unwrap_or(0);
                    }
                }
            }
            Err(_) => return,
        }
    }

    let expected_auth = format!("Bearer {expected_token}");
    if !constant_time_eq(auth_header.as_bytes(), expected_auth.as_bytes()) {
        write_json_response(
            &mut stream,
            401,
            "Unauthorized",
            r#"{"error":"Unauthorized"}"#,
        );
        return;
    }

    if content_length > MAX_BODY_BYTES {
        write_json_response(
            &mut stream,
            413,
            "Payload Too Large",
            r#"{"error":"Payload too large"}"#,
        );
        return;
    }

    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_bytes).is_err() {
        write_json_response(
            &mut stream,
            400,
            "Bad Request",
            r#"{"error":"Incomplete request body"}"#,
        );
        return;
    }

    match (method, path) {
        ("GET", "/health") => {
            write_json_response(&mut stream, 200, "OK", r#"{"ok":true}"#);
        }
        ("GET", "/secrets") => {
            let mut map: HashMap<&str, String> = HashMap::new();
            for name in ALLOWED_SECRET_NAMES {
                match keychain_get(name) {
                    Ok(Some(val)) => {
                        map.insert(name, val);
                    }
                    Ok(None) => {}
                    Err(err) => {
                        let body =
                            json!({ "error": format!("Keychain read failed: {err}") }).to_string();
                        write_json_response(&mut stream, 503, "Service Unavailable", &body);
                        return;
                    }
                }
            }
            let body = json!({ "secrets": map }).to_string();
            write_json_response(&mut stream, 200, "OK", &body);
        }
        _ if path.starts_with("/secrets/") => {
            let name = &path["/secrets/".len()..];
            if !is_allowed_secret(name) {
                write_json_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    r#"{"error":"Unknown secret name"}"#,
                );
                return;
            }
            match method {
                "GET" => match keychain_get(name) {
                    Ok(val) => {
                        let body = json!({ "value": val }).to_string();
                        write_json_response(&mut stream, 200, "OK", &body);
                    }
                    Err(err) => {
                        let body =
                            json!({ "error": format!("Keychain read failed: {err}") }).to_string();
                        write_json_response(&mut stream, 503, "Service Unavailable", &body);
                    }
                },
                "PUT" => {
                    let parsed: Result<PutSecretPayload, _> = serde_json::from_slice(&body_bytes);
                    let Ok(payload) = parsed else {
                        write_json_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            r#"{"error":"Invalid JSON body"}"#,
                        );
                        return;
                    };
                    let trimmed = payload.value.trim();
                    let op = if trimmed.is_empty() {
                        keychain_delete(name)
                    } else {
                        keychain_set(name, trimmed)
                    };
                    match op {
                        Ok(()) => write_json_response(&mut stream, 200, "OK", r#"{"ok":true}"#),
                        Err(err) => {
                            let body = json!({ "error": format!("Keychain write failed: {err}") })
                                .to_string();
                            write_json_response(&mut stream, 503, "Service Unavailable", &body);
                        }
                    }
                }
                "DELETE" => match keychain_delete(name) {
                    Ok(()) => write_json_response(&mut stream, 200, "OK", r#"{"ok":true}"#),
                    Err(err) => {
                        let body = json!({ "error": format!("Keychain delete failed: {err}") })
                            .to_string();
                        write_json_response(&mut stream, 503, "Service Unavailable", &body);
                    }
                },
                _ => write_json_response(
                    &mut stream,
                    405,
                    "Method Not Allowed",
                    r#"{"error":"Method not allowed"}"#,
                ),
            }
        }
        _ => write_json_response(&mut stream, 404, "Not Found", r#"{"error":"Not found"}"#),
    }
}

/// Starts an authenticated loopback HTTP bridge exposing the OS keychain to
/// the Node API sidecar. On headless Linux where Secret Service is unavailable,
/// logs an explicit warning and returns `None` so the sidecar falls back cleanly
/// to the encrypted file secret store.
pub fn start_keychain_bridge() -> Option<KeychainBridge> {
    if let Err(err) = probe_os_keychain() {
        eprintln!(
            "[SalEdge] WARNING: OS keychain unavailable ({err}); falling back to encrypted file secret store."
        );
        return None;
    }

    let token = match generate_token() {
        Ok(t) => t,
        Err(err) => {
            eprintln!("[SalEdge] WARNING: {err}; falling back to encrypted file secret store.");
            return None;
        }
    };

    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(err) => {
            eprintln!(
                "[SalEdge] WARNING: Failed to bind keychain bridge ({err}); falling back to encrypted file secret store."
            );
            return None;
        }
    };

    let Ok(addr) = listener.local_addr() else {
        eprintln!("[SalEdge] WARNING: Failed to inspect keychain bridge address; falling back to encrypted file secret store.");
        return None;
    };

    let thread_token = token.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            handle_connection(stream, &thread_token);
        }
    });

    Some(KeychainBridge {
        url: format!("http://127.0.0.1:{}", addr.port()),
        token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_checks_exact_match() {
        assert!(constant_time_eq(b"secret-token", b"secret-token"));
        assert!(!constant_time_eq(b"secret-token", b"secret-tokeN"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }

    #[test]
    fn allowed_secret_names_are_restricted() {
        assert!(is_allowed_secret("geminiApiKey"));
        assert!(is_allowed_secret("eInvoiceApiKey"));
        assert!(is_allowed_secret("eInvoiceGspUrl"));
        assert!(!is_allowed_secret("arbitraryKey"));
        assert!(!is_allowed_secret("../etc/passwd"));
    }
}
