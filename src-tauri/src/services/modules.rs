//! 模块描述与内置模块注册表（内存态，由前端 src/modules/*/manifest.ts 同步）。

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::monitor;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    Data,
    Script,
    Tools,
    Connect,
    Server,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Metric,
    Script,
    Monitor,
    Custom,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Source {
    HttpJson {
        url: String,
        pointer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
    },
    Script {
        path: String,
        #[serde(default, rename = "timeoutSec", skip_serializing_if = "Option::is_none")]
        timeout_sec: Option<u64>,
    },
    Tcp {
        host: String,
        port: u16,
    },
    HttpCheck {
        url: String,
    },
}

/// 与前端 `ModuleDef` 一一对应。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Module {
    pub id: String,
    pub title: String,
    pub icon: String,
    pub group: Group,
    pub kind: Kind,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
}

#[derive(Default)]
pub struct RegistryInner {
    pub builtins: Vec<Module>,
}

impl RegistryInner {
    pub fn effective(&self) -> Vec<Module> {
        self.builtins.clone()
    }
    pub fn find(&self, id: &str) -> Option<Module> {
        self.builtins.iter().find(|m| m.id == id).cloned()
    }
}

pub struct Registry(pub Mutex<RegistryInner>);

pub fn load(_paths: &super::storage::Paths) -> RegistryInner {
    RegistryInner::default()
}

/// 注册表变化后：通知前端 + 让调度器立即对齐。
fn changed<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.emit("modules-changed", ());
    monitor::reconcile(app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrySnapshot {
    pub modules: Vec<Module>,
}

#[tauri::command]
pub fn list_modules(reg: State<'_, Registry>) -> RegistrySnapshot {
    let r = reg.0.lock().unwrap();
    RegistrySnapshot { modules: r.effective() }
}

/// 主窗口启动时把 src/modules/*/manifest.ts 里的内置模块交给 Rust（调度器和托盘都要用）。
#[tauri::command]
pub fn sync_builtins<R: Runtime>(app: AppHandle<R>, modules: Vec<Module>) {
    {
        let reg = app.state::<Registry>();
        let mut r = reg.0.lock().unwrap();
        let mut ms = modules;
        for m in &mut ms {
            m.builtin = true;
        }
        if r.builtins == ms {
            return;
        }
        r.builtins = ms;
    }
    changed(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_json_roundtrip() {
        let json = r#"{"id":"x","title":"T","icon":"Globe","group":"server","kind":"monitor","builtin":false,
                       "refreshSec":30,"source":{"type":"tcp","host":"1.1.1.1","port":53}}"#;
        let m: Module = serde_json::from_str(json).unwrap();
        assert_eq!(m.source, Some(Source::Tcp { host: "1.1.1.1".into(), port: 53 }));
        let back = serde_json::to_value(&m).unwrap();
        assert_eq!(back["refreshSec"], 30);
        assert_eq!(back["source"]["type"], "tcp");
        let s: Module = serde_json::from_str(
            r#"{"id":"s","title":"S","icon":"Terminal","group":"script","kind":"script","builtin":false,
                "source":{"type":"script","path":"/a.sh","timeoutSec":600}}"#,
        )
        .unwrap();
        assert_eq!(s.source, Some(Source::Script { path: "/a.sh".into(), timeout_sec: Some(600) }));
    }
}
