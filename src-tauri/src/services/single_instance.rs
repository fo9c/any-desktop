//! Windows 单实例锁与托盘防残留：
//! - 防止 Windows 上「更新重启 / 开机自启 / 重复点击图标」同时拉起两个 Any 进程导致任务栏/托盘出现两个图标；
//! - 若已有实例运行，直接唤醒已有主窗口并退出新进程（不创建第二个托盘图标）；
//! - 自动更新安装或退出前主动释放互斥锁，保证新进程无缝接管。

#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::Mutex;

    type Handle = *mut core::ffi::c_void;
    type Hwnd = *mut core::ffi::c_void;

    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *const core::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> Handle;
        fn GetLastError() -> u32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> Hwnd;
        fn ShowWindow(h_wnd: Hwnd, n_cmd_show: i32) -> i32;
        fn SetForegroundWindow(h_wnd: Hwnd) -> i32;
    }

    static LOCK_HANDLE: Mutex<usize> = Mutex::new(0);

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    /// 尝试获取本用户会话的单实例互斥锁。若已存在运行中的 Any，则唤醒其主窗口并返回 false。
    pub fn acquire_or_focus_existing() -> bool {
        let name = wide("Local\\dev.fo9c.gongjutai.single_instance");
        unsafe {
            let h = CreateMutexW(core::ptr::null(), 0, name.as_ptr());
            if h.is_null() {
                return true;
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(h);
                focus_existing_main_window();
                return false;
            }
            if let Ok(mut guard) = LOCK_HANDLE.lock() {
                *guard = h as usize;
            }
            true
        }
    }

    fn focus_existing_main_window() {
        let title = wide("Any");
        unsafe {
            let hwnd = FindWindowW(core::ptr::null(), title.as_ptr());
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_SHOW);
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        }
    }

    /// 更新安装、重启或退出前主动释放单实例锁。
    pub fn release() {
        if let Ok(mut guard) = LOCK_HANDLE.lock() {
            let raw = *guard;
            *guard = 0;
            if raw != 0 {
                unsafe {
                    CloseHandle(raw as Handle);
                }
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    pub fn acquire_or_focus_existing() -> bool {
        true
    }
    pub fn release() {}
}

pub fn acquire_or_focus_existing() -> bool {
    imp::acquire_or_focus_existing()
}

pub fn release() {
    imp::release();
}
