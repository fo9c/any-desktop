//! 授权签发：Ed25519 签名与验签（WHALE-L1 积分兑换码 / WHALE-A1 软件激活码）。
//! 签发私钥改为运行时按需加载，无编译期外部私钥依赖；未配置时仅禁用签发功能。

use std::path::PathBuf;
use std::sync::OnceLock;

use base64::{engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}, Engine};
use ed25519_dalek::pkcs8::{DecodePrivateKey, DecodePublicKey};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::State;

use super::storage::{now_ms, Paths};

/// 平台发行版公钥（SPKI DER，base64）。
const PUBLIC_KEY: &str = "MCowBQYDK2VwAyEA7cgyDzPNhmKLAOfaswDH3HHesS19fQCwYSJlypuHwug=";
const SIGNING_KEY_ENV: &str = "ANY_LICENSE_SIGNING_KEY_PATH";
const SIGNING_KEY_FILE: &str = "license-signing-private.pem";
const MAX_SAFE: i64 = 9_007_199_254_740_991;

#[derive(Serialize)]
pub struct Verified {
    pub kind: String,
    pub payload: Value,
    pub expired: bool,
}

fn platform_key() -> Result<VerifyingKey, String> {
    let der = STANDARD.decode(PUBLIC_KEY).map_err(|e| e.to_string())?;
    VerifyingKey::from_public_key_der(&der).map_err(|e| e.to_string())
}

fn resolve_signing_key_path(paths: &Paths) -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os(SIGNING_KEY_ENV) {
        let p = PathBuf::from(raw);
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    let default_path = paths.config.join(SIGNING_KEY_FILE);
    default_path.exists().then_some(default_path)
}

/// 运行时按需加载签发私钥（优先环境变量 ANY_LICENSE_SIGNING_KEY_PATH，其次 config/license-signing-private.pem）。
fn load_signing_key(paths: &Paths) -> Result<SigningKey, String> {
    let path = resolve_signing_key_path(paths)
        .ok_or_else(|| "未配置签发私钥，当前仅支持验签".to_string())?;
    let pem = std::fs::read_to_string(&path).map_err(|_| "签发私钥无法读取".to_string())?;
    let key = SigningKey::from_pkcs8_pem(pem.trim()).map_err(|_| "签发私钥格式不正确".to_string())?;
    if key.verifying_key() != platform_key()? {
        return Err("签发私钥与内置公钥不匹配".to_string());
    }
    Ok(key)
}

/// 签名 payload JSON 的原始字节，返回 base64url（无填充）。
#[tauri::command]
pub fn license_sign(paths: State<'_, Paths>, payload_json: String) -> Result<String, String> {
    let key = load_signing_key(&paths)?;
    sign_with(&key, &payload_json)
}

fn sign_with(key: &SigningKey, payload_json: &str) -> Result<String, String> {
    let sig = key.sign(payload_json.as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(sig.to_bytes()))
}

fn canonical_b64(s: &str) -> Result<Vec<u8>, String> {
    let err = || "授权码编码不规范，请使用签发的原始激活码".to_string();
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(err());
    }
    let bytes = URL_SAFE_NO_PAD.decode(s).map_err(|_| err())?;
    if URL_SAFE_NO_PAD.encode(&bytes) != s {
        return Err(err());
    }
    Ok(bytes)
}

fn safe_int(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_i64()?;
    (n.abs() <= MAX_SAFE).then_some(n)
}

fn verify_at(code: &str, now: i64) -> Result<Verified, String> {
    verify_at_with_key(code, now, &platform_key()?)
}

fn verify_at_with_key(code: &str, now: i64, verifying_key: &VerifyingKey) -> Result<Verified, String> {
    let parts: Vec<&str> = code.trim().split('.').collect();
    if parts.len() != 3 || !["WHALE-L1", "WHALE-A1"].contains(&parts[0]) {
        return Err("不是鲸鱼 AI 授权码".into());
    }
    let bytes = canonical_b64(parts[1])?;
    let sig_bytes = canonical_b64(parts[2])?;
    let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| "签名无效或内容已被修改".to_string())?;
    verifying_key
        .verify(&bytes, &Signature::from_bytes(&sig_arr))
        .map_err(|_| "签名无效或内容已被修改".to_string())?;
    let bad = || "授权码内容无效".to_string();
    let p: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    let iat = safe_int(p.get("iat"));
    let exp = safe_int(p.get("exp"));
    let iss_ok = matches!(p.get("iss").and_then(Value::as_str), Some("jingyu-ai" | "yingyan-ai"));
    let jti_ok = p.get("jti").and_then(Value::as_str).map_or(false, |s| !s.is_empty());
    if p.get("v").and_then(Value::as_i64) != Some(1) || !iss_ok || !jti_ok || iat.is_none() || exp.is_none() || exp <= iat {
        return Err(bad());
    }
    let kind = if parts[0] == "WHALE-L1" {
        let amt_ok = safe_int(p.get("amt")).map_or(false, |a| a != 0);
        let max_ok = safe_int(p.get("max")).map_or(false, |m| m >= 1);
        if !amt_ok || !max_ok {
            return Err("积分内容无效".into());
        }
        "credits"
    } else {
        let days_ok = safe_int(p.get("days")).map_or(false, |d| (1..=36500).contains(&d));
        if p.get("kind").and_then(Value::as_str) != Some("software") || !days_ok {
            return Err("软件授权内容无效".into());
        }
        "software"
    };
    Ok(Verified { kind: kind.into(), payload: p, expired: now >= exp.unwrap() })
}

#[tauri::command]
pub fn license_verify(code: String) -> Result<Verified, String> {
    verify_at(&code, now_ms())
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) { *c == b'-' } else { matches!(c, b'0'..=b'9' | b'a'..=b'f') }
        })
}

/// 与鲸鱼 AI 客户端 device-identity.mjs 相同的算法（darwin）。
fn device_id_from_uuid(raw: &str) -> Result<String, String> {
    let uuid = raw.trim().to_lowercase();
    let err = || "无法读取本机 ID".to_string();
    let digits = uuid.replace('-', "");
    if !is_uuid(&uuid) || digits.chars().all(|c| c == '0') || digits.chars().all(|c| c == 'f') {
        return Err(err());
    }
    let hash = Sha256::digest(format!("whaleops-device-v1\ndarwin\n{uuid}").as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02X}")).collect();
    Ok(format!("WO-MAC-1-{hex}"))
}

#[cfg(target_os = "macos")]
fn read_platform_uuid() -> Result<String, String> {
    let out = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .map_err(|_| "无法读取本机 ID".to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let key = text.find("\"IOPlatformUUID\"").ok_or("无法读取本机 ID")?;
    let rest = &text[key + "\"IOPlatformUUID\"".len()..];
    let rest = rest.trim_start().strip_prefix('=').ok_or("无法读取本机 ID")?.trim_start();
    let rest = rest.strip_prefix('"').ok_or("无法读取本机 ID")?;
    Ok(rest[..rest.find('"').ok_or("无法读取本机 ID")?].to_string())
}

#[cfg(target_os = "windows")]
fn read_windows_machine_guid() -> Result<String, String> {
    use std::ffi::c_void;

    const HKEY_LOCAL_MACHINE: *mut c_void = 0x8000_0002usize as *mut c_void;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: *mut c_void,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Cryptography\0".encode_utf16().collect();
    let value: Vec<u16> = "MachineGuid\0".encode_utf16().collect();
    let mut buf = [0u16; 128];
    let mut cb = (buf.len() * std::mem::size_of::<u16>()) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut cb,
        )
    };
    if status != 0 {
        return Err("无法读取本机 ID".into());
    }
    let len = (cb as usize / 2).min(buf.len());
    let slice = &buf[..len];
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
    if s.is_empty() {
        Err("无法读取本机 ID".into())
    } else {
        Ok(s)
    }
}

#[cfg(target_os = "windows")]
fn windows_device_id_from_guid(raw: &str) -> Result<String, String> {
    let uuid = raw.trim().to_lowercase();
    let digits = uuid.replace('-', "");
    if !is_uuid(&uuid) || digits.chars().all(|c| c == '0') || digits.chars().all(|c| c == 'f') {
        return Err("无法读取本机 ID".into());
    }
    let hash = Sha256::digest(format!("whaleops-device-v1\nwin32\n{uuid}").as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02X}")).collect();
    Ok(format!("WO-WIN-1-{hex}"))
}

/// 本机设备 ID（WO-MAC-1-… / WO-WIN-1-…），进程内缓存。
#[tauri::command]
pub fn license_local_device_id() -> Result<String, String> {
    static ID: OnceLock<String> = OnceLock::new();
    if let Some(id) = ID.get() {
        return Ok(id.clone());
    }
    #[cfg(target_os = "macos")]
    {
        let id = device_id_from_uuid(&read_platform_uuid()?)?;
        Ok(ID.get_or_init(|| id).clone())
    }
    #[cfg(target_os = "windows")]
    {
        let id = windows_device_id_from_guid(&read_windows_machine_guid()?)?;
        Ok(ID.get_or_init(|| id).clone())
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    Err("当前系统暂不支持读取本机 ID".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn device_id_matches_node() {
        assert_eq!(
            device_id_from_uuid("  12345678-ABCD-4ef0-8123-456789abcdef\n").unwrap(),
            "WO-MAC-1-A4662340D335156C6474983153AC3237A54AEDA3C782742D39B021E9240CEF94"
        );
        assert!(device_id_from_uuid("00000000-0000-0000-0000-000000000000").is_err());
        assert!(device_id_from_uuid("ffffffff-ffff-ffff-ffff-ffffffffffff").is_err());
        assert!(device_id_from_uuid("not-a-uuid").is_err());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn local_device_id_prints() {
        let id = license_local_device_id().unwrap();
        assert!(id.starts_with("WO-MAC-1-") && id.len() == 73);
        println!("LOCAL_ID={id}");
    }

    fn make(prefix: &str, payload: &str, key: &SigningKey) -> String {
        format!("{prefix}.{}.{}", URL_SAFE_NO_PAD.encode(payload.as_bytes()), sign_with(key, payload).unwrap())
    }

    #[test]
    fn sign_verify_roundtrip_with_ephemeral_key() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let verifying_key = key.verifying_key();
        let now = now_ms();
        let l1 = format!(r#"{{"v":1,"jti":"11111111-1111-4111-8111-111111111111","iat":{now},"exp":{},"iss":"jingyu-ai","amt":-1500000,"max":1}}"#, now + 36_000_000);
        let dev = format!("WO-MAC-1-{}", "AB".repeat(32));
        let a1 = format!(r#"{{"v":1,"jti":"22222222-2222-4222-8222-222222222222","iat":{now},"exp":{},"iss":"jingyu-ai","kind":"software","days":30,"deviceId":"{dev}"}}"#, now + 36_000_000);
        let c1 = make("WHALE-L1", &l1, &key);
        let c2 = make("WHALE-A1", &a1, &key);
        assert_eq!(verify_at_with_key(&c1, now, &verifying_key).unwrap().kind, "credits");
        assert_eq!(verify_at_with_key(&c2, now, &verifying_key).unwrap().kind, "software");
        assert!(verify_at_with_key(&c1, now + 40_000_000, &verifying_key).unwrap().expired);
        let tampered = format!("{}x", c1);
        assert!(verify_at_with_key(&tampered, now, &verifying_key).is_err());
        assert!(verify_at(&c1, now).is_err());
        if let Ok(dir) = std::env::var("LICENSE_TEST_OUT") {
            fs::write(format!("{dir}/codes.json"), serde_json::json!([c1, c2]).to_string()).unwrap();
        }
    }

    #[test]
    fn missing_signing_key_returns_clear_error() {
        let dir = std::env::temp_dir().join(format!("any-license-test-{}", now_ms()));
        let paths = Paths::new(dir);
        let err = load_signing_key(&paths).unwrap_err();
        assert!(err.contains("未配置签发私钥"));
    }

    #[test]
    fn platform_public_key_parses() {
        assert!(platform_key().is_ok());
    }
}
