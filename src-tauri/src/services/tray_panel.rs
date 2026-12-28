//! 菜单栏小窗口：把 tray 窗口换成原生菜单栏面板（NSPanel 子类）。
//! - 弹出时不激活整个 App（主窗口不会跟着跳到前面），在所有桌面、全屏应用上都能直接出现；
//! - 顶部精确贴齐系统菜单栏底边（兼容刘海屏与普通屏），底部保留 18pt 柔和圆角；
//! - 出现：140ms 原地淡入（不越过菜单栏边界）；收起：110ms 淡出后再移出屏幕；
//! - 开/关状态由这里统一记录（不再靠「250 毫秒内失焦」的计时器猜）。
#![cfg(target_os = "macos")]

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;

use block2::RcBlock;
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{msg_send, sel};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use tauri::{AppHandle, Manager, WebviewWindow};

static OPEN: AtomicBool = AtomicBool::new(false);
/// 每次开 / 关加一；收起动画结束时如果期间又打开了，就不再移出屏幕
static SEQ: AtomicU64 = AtomicU64::new(0);

const SHOW_SECS: f64 = 0.14;
const HIDE_SECS: f64 = 0.11;
/// 面板贴紧菜单栏底边（0pt 缝隙）；左右离屏幕边缘的最小安全距离（pt）
const GAP: f64 = 0.0;
const MARGIN: f64 = 8.0;

// NSWindowStyleMaskNonactivatingPanel；NSStatusWindowLevel；
// 集合行为：所有桌面 | 固定（不随 Exposé 移动）| 不进 ⌘` 循环 | 可出现在全屏应用上
const NONACTIVATING: usize = 1 << 7;
const STATUS_LEVEL: isize = 25;
const BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

extern "C-unwind" fn yes(_: *mut AnyObject, _: Sel) -> Bool {
    Bool::YES
}
extern "C-unwind" fn no(_: *mut AnyObject, _: Sel) -> Bool {
    Bool::NO
}

/// NSPanel 子类：能成为键窗口（接收键盘、失焦时收到通知），但不成为主窗口
fn panel_class() -> &'static AnyClass {
    static C: OnceLock<&'static AnyClass> = OnceLock::new();
    C.get_or_init(|| {
        let sup = AnyClass::get(c"NSPanel").expect("NSPanel");
        let mut b = ClassBuilder::new(c"GJTTrayPanel", sup).expect("GJTTrayPanel");
        unsafe {
            b.add_method(sel!(canBecomeKeyWindow), yes as extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool);
            b.add_method(sel!(canBecomeMainWindow), no as extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool);
        }
        b.register()
    })
}

fn ns(w: &WebviewWindow) -> Option<&'static AnyObject> {
    w.ns_window().ok().map(|p| unsafe { &*(p as *const AnyObject) })
}

/// 启动时调用一次：换成面板类、设置层级和集合行为，初始完全透明
pub fn install(w: &WebviewWindow) {
    let Some(obj) = ns(w) else { return };
    unsafe {
        AnyObject::set_class(obj, panel_class());
        let mask: usize = msg_send![obj, styleMask];
        let _: () = msg_send![obj, setStyleMask: mask | NONACTIVATING];
        let _: () = msg_send![obj, setFloatingPanel: true];
        let _: () = msg_send![obj, setHidesOnDeactivate: false];
        let _: () = msg_send![obj, setBecomesKeyOnlyIfNeeded: false];
        let _: () = msg_send![obj, setLevel: STATUS_LEVEL];
        let _: () = msg_send![obj, setCollectionBehavior: BEHAVIOR];
        let _: () = msg_send![obj, setAlphaValue: 0.0f64];
    }
}

/// 在 apply_vibrancy 之后调用：让毛玻璃与内容视图只保留底部两角圆角，顶部直角无缝贴紧系统菜单栏。
pub fn configure_flush_corners(w: &WebviewWindow, radius: f64) {
    let Some(obj) = ns(w) else { return };
    unsafe {
        let content: *const AnyObject = msg_send![obj, contentView];
        if content.is_null() {
            return;
        }
        let content = &*content;
        apply_bottom_only_radius(content, radius);
        let subviews: *const AnyObject = msg_send![content, subviews];
        if !subviews.is_null() {
            let subviews = &*subviews;
            let count: usize = msg_send![subviews, count];
            for i in 0..count {
                let sv: *const AnyObject = msg_send![subviews, objectAtIndex: i];
                if !sv.is_null() {
                    apply_bottom_only_radius(&*sv, radius);
                }
            }
        }
    }
}

unsafe fn apply_bottom_only_radius(view: &AnyObject, radius: f64) {
    let _: () = msg_send![view, setWantsLayer: true];
    let layer: *const AnyObject = msg_send![view, layer];
    if layer.is_null() {
        return;
    }
    let layer = &*layer;
    let flipped: Bool = msg_send![layer, isGeometryFlipped];
    // CALayer 默认 y 向上时 MinY (1|2) 为底部两角；若翻转 y 向下则 MaxY (4|8) 为底部两角
    let bottom_corners: usize = if flipped.as_bool() {
        (1 << 2) | (1 << 3)
    } else {
        (1 << 0) | (1 << 1)
    };
    let _: () = msg_send![layer, setCornerRadius: radius];
    let _: () = msg_send![layer, setMaskedCorners: bottom_corners];
    let _: () = msg_send![layer, setMasksToBounds: true];
}

/// 用系统动画改窗口透明度（和位置），结束后回调
unsafe fn animate(obj: &'static AnyObject, secs: f64, alpha: f64, frame: Option<NSRect>, done: impl Fn() + 'static) {
    let Some(ctx_cls) = AnyClass::get(c"NSAnimationContext") else { return };
    let timing: Option<&AnyObject> = AnyClass::get(c"CAMediaTimingFunction").map(|c| {
        let name = NSString::from_str("easeOut");
        let f: &AnyObject = msg_send![c, functionWithName: &*name];
        f
    });
    let timing = timing.map(|t| t as *const AnyObject as usize);
    let changes = RcBlock::new(move |ctx: *mut AnyObject| {
        let ctx = &*ctx;
        let _: () = msg_send![ctx, setDuration: secs];
        if let Some(t) = timing {
            let _: () = msg_send![ctx, setTimingFunction: t as *const AnyObject];
        }
        let a: &AnyObject = msg_send![obj, animator];
        let _: () = msg_send![a, setAlphaValue: alpha];
        if let Some(f) = frame {
            let _: () = msg_send![a, setFrame: f, display: true];
        }
    });
    let completion = RcBlock::new(move || done());
    let _: () = msg_send![ctx_cls, runAnimationGroup: &*changes, completionHandler: &*completion];
}

pub fn is_open() -> bool {
    OPEN.load(Ordering::SeqCst)
}

pub fn show(app: &AppHandle) {
    let Some(w) = app.get_webview_window("tray") else { return };
    let Some(obj) = ns(&w) else { return };
    OPEN.store(true, Ordering::SeqCst);
    SEQ.fetch_add(1, Ordering::SeqCst);
    unsafe {
        let cur: NSRect = msg_send![obj, frame];
        let target = below_tray(app, &w, cur.size).unwrap_or(cur);
        let _: () = msg_send![obj, setAlphaValue: 0.0f64];
        let _: () = msg_send![obj, setFrame: target, display: true];
        let _: () = msg_send![obj, orderFrontRegardless];
        let _: () = msg_send![obj, makeKeyWindow];
        animate(obj, SHOW_SECS, 1.0, None, || {});
    }
}

/// 前端内容高度变化时，原子更新窗口尺寸并始终把顶边锁死在菜单栏底边，绝不漂移。
pub fn resize(app: &AppHandle, width: f64, height: f64) {
    let Some(w) = app.get_webview_window("tray") else { return };
    let Some(obj) = ns(&w) else { return };
    let size = NSSize::new(width.max(200.0), height.max(120.0));
    unsafe {
        let cur: NSRect = msg_send![obj, frame];
        let target = below_tray(app, &w, size)
            .unwrap_or_else(|| NSRect::new(NSPoint::new(cur.origin.x, cur.origin.y + cur.size.height - size.height), size));
        let _: () = msg_send![obj, setFrame: target, display: true];
    }
}

pub fn hide(app: &AppHandle) {
    if !OPEN.swap(false, Ordering::SeqCst) {
        return;
    }
    let Some(w) = app.get_webview_window("tray") else { return };
    let Some(obj) = ns(&w) else { return };
    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    unsafe {
        animate(obj, HIDE_SECS, 0.0, None, move || {
            if SEQ.load(Ordering::SeqCst) == seq && !OPEN.load(Ordering::SeqCst) {
                let _: () = msg_send![obj, orderOut: std::ptr::null::<AnyObject>()];
            }
        });
    }
}

/// 面板贴紧菜单栏图标正下方（水平居中对齐图标，顶边无缝贴合所在屏幕的菜单栏底边）。
fn below_tray(app: &AppHandle, w: &WebviewWindow, size: NSSize) -> Option<NSRect> {
    let r = app.tray_by_id("main-tray")?.rect().ok()??;
    let scale = w.scale_factor().unwrap_or(2.0);
    // 托盘图标的位置：以主屏左上角为原点、y 向下的全局坐标；换成点
    let p = r.position.to_logical::<f64>(scale);
    let s = r.size.to_logical::<f64>(scale);
    unsafe {
        let screens: &AnyObject = msg_send![AnyClass::get(c"NSScreen")?, screens];
        let n: usize = msg_send![screens, count];
        if n == 0 {
            return None;
        }
        let primary: &AnyObject = msg_send![screens, objectAtIndex: 0usize];
        let pf: NSRect = msg_send![primary, frame];
        // Cocoa 坐标：以主屏左下角为原点、y 向上
        let cx = p.x + s.width / 2.0;
        let mut top = pf.size.height - (p.y + s.height) - GAP;
        let mut x = cx - size.width / 2.0;
        for i in 0..n {
            let sc: &AnyObject = msg_send![screens, objectAtIndex: i];
            let f: NSRect = msg_send![sc, frame];
            if cx >= f.origin.x
                && cx <= f.origin.x + f.size.width
                && top <= f.origin.y + f.size.height + GAP + s.height + 1.0
                && top >= f.origin.y
            {
                // 取所在屏幕 visibleFrame 顶边作为真实菜单栏底边，精准适配刘海屏与外接显示器
                let vf: NSRect = msg_send![sc, visibleFrame];
                let menubar_bottom = vf.origin.y + vf.size.height;
                if menubar_bottom < f.origin.y + f.size.height {
                    top = menubar_bottom - GAP;
                }
                x = x.min(f.origin.x + f.size.width - size.width - MARGIN).max(f.origin.x + MARGIN);
                break;
            }
        }
        Some(NSRect::new(NSPoint::new(x, top - size.height), size))
    }
}

/// 鼠标是否正停在菜单栏图标上（这时失焦交给图标的点击去处理开关，避免「先收起又被点开」）
pub fn cursor_on_tray(app: &AppHandle) -> bool {
    let Some(tray) = app.tray_by_id("main-tray") else { return false };
    let Ok(Some(r)) = tray.rect() else { return false };
    let Ok(c) = app.cursor_position() else { return false };
    let scale = app.get_webview_window("tray").and_then(|w| w.scale_factor().ok()).unwrap_or(2.0);
    let p = r.position.to_physical::<f64>(scale);
    let s = r.size.to_physical::<f64>(scale);
    c.x >= p.x && c.x <= p.x + s.width && c.y >= p.y && c.y <= p.y + s.height
}
