//! Direct NDK calls, with stand-ins so that the crate also compiles (and is linted) on the host.

use jellyglass_app::core::redact::redact;
use jni::{objects::JObject, Env};
use raw_window_handle::{AndroidDisplayHandle, AndroidNdkWindowHandle, RawDisplayHandle, RawWindowHandle};
use std::{path::PathBuf, ptr::NonNull};

#[cfg(target_os = "android")]
mod ndk {
    use std::ffi::{c_char, c_int, c_void};
    #[link(name = "android")]
    extern "C" {
        pub fn ANativeWindow_fromSurface(env: *mut c_void, surface: *mut c_void) -> *mut c_void;
        pub fn ANativeWindow_acquire(window: *mut c_void);
        pub fn ANativeWindow_release(window: *mut c_void);
    }
    #[link(name = "log")]
    extern "C" {
        pub fn __android_log_write(priority: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }
    extern "C" {
        /// `value` must have room for 92 bytes.
        pub fn __system_property_get(name: *const c_char, value: *mut c_char) -> c_int;
    }
}

#[cfg(not(target_os = "android"))]
#[allow(non_snake_case)]
mod ndk {
    use std::ffi::{c_char, c_int, c_void};
    pub unsafe fn ANativeWindow_fromSurface(_: *mut c_void, _: *mut c_void) -> *mut c_void {
        std::ptr::null_mut()
    }
    pub unsafe fn ANativeWindow_acquire(_: *mut c_void) {}
    pub unsafe fn ANativeWindow_release(_: *mut c_void) {}
    pub unsafe fn __system_property_get(_: *const c_char, _: *mut c_char) -> c_int {
        0
    }
    pub unsafe fn __android_log_write(_: c_int, _: *const c_char, text: *const c_char) -> c_int {
        eprintln!("{}", std::ffi::CStr::from_ptr(text).to_string_lossy());
        0
    }
}

/// A counted reference to an `ANativeWindow`.
#[derive(PartialEq)]
pub struct Window(NonNull<std::ffi::c_void>);

// Safety: ANativeWindow is documented as usable from any thread, its count is atomic.
unsafe impl Send for Window {}

impl Window {
    pub fn from_surface(env: &Env, surface: &JObject) -> Option<Self> {
        // Safety: both pointers are valid during this native call. Returns an acquired window or null.
        NonNull::new(unsafe { ndk::ANativeWindow_fromSurface(env.get_raw().cast(), surface.as_raw().cast()) }).map(Self)
    }

    pub fn target(&self) -> wgpu::SurfaceTargetUnsafe {
        wgpu::SurfaceTargetUnsafe::RawHandle {
            raw_display_handle: Some(RawDisplayHandle::Android(AndroidDisplayHandle::new())),
            raw_window_handle: RawWindowHandle::AndroidNdk(AndroidNdkWindowHandle::new(self.0)),
        }
    }
}

impl Clone for Window {
    fn clone(&self) -> Self {
        unsafe { ndk::ANativeWindow_acquire(self.0.as_ptr()) };
        Self(self.0)
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        unsafe { ndk::ANativeWindow_release(self.0.as_ptr()) };
    }
}

struct Logcat;

impl log::Log for Logcat {
    fn enabled(&self, m: &log::Metadata) -> bool {
        // Libraries only when something is wrong; they may print URLs.
        m.level() <= if m.target().starts_with("jellyglass") { log::Level::Info } else { log::Level::Warn }
    }

    fn log(&self, r: &log::Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let priority = match r.level() {
            log::Level::Error => 6,
            log::Level::Warn => 5,
            log::Level::Info => 4,
            _ => 3,
        };
        let line = redact(&format!("{}: {}", r.target(), r.args())).replace('\0', " ");
        if let Ok(text) = std::ffi::CString::new(line) {
            unsafe { ndk::__android_log_write(priority, c"Jellyglass".as_ptr(), text.as_ptr()) };
        }
    }

    fn flush(&self) {}
}

pub fn init_logging() {
    if log::set_logger(&Logcat).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
        std::panic::set_hook(Box::new(|p| log::error!("panic: {p}\n{}", std::backtrace::Backtrace::force_capture())));
    }
}

#[cfg(target_os = "android")]
pub fn init_tls(env: &mut Env, context: JObject) -> jni::errors::Result<()> {
    rustls_platform_verifier::android::init_with_env(env, context)
}

#[cfg(not(target_os = "android"))]
pub fn init_tls(_: &mut Env, _: JObject) -> jni::errors::Result<()> {
    Ok(())
}

/// A system property, or "".
pub fn property(name: &std::ffi::CStr) -> String {
    let mut value = [0u8; 92];
    // Safety: `name` ends with a zero byte and the buffer has the documented size.
    let n = unsafe { ndk::__system_property_get(name.as_ptr(), value.as_mut_ptr().cast()) };
    String::from_utf8_lossy(&value[..(n.max(0) as usize).min(value.len())]).into_owned()
}

/// The phone's fonts for scripts Inter does not cover. Names differ between Android versions; the
/// first existing file of each group is used.
pub fn fonts() -> Vec<PathBuf> {
    const GROUPS: [&[&str]; 9] = [
        &["NotoSansDevanagari-VF.ttf", "NotoSansDevanagari-Regular.otf", "NotoSansDevanagari-Regular.ttf"],
        &["NotoSansBengali-VF.ttf", "NotoSansBengali-Regular.otf", "NotoSansBengali-Regular.ttf"],
        &["NotoSansTamil-VF.ttf", "NotoSansTamil-Regular.otf", "NotoSansTamil-Regular.ttf"],
        &["NotoSansTelugu-VF.ttf", "NotoSansTelugu-Regular.ttf"],
        &["NotoSansMalayalam-VF.ttf", "NotoSansMalayalam-Regular.otf", "NotoSansMalayalam-Regular.ttf"],
        &["NotoSansKannada-VF.ttf", "NotoSansKannada-Regular.ttf"],
        &["NotoNaskhArabic-Regular.ttf"],
        &["NotoSansSymbols-Regular-Subsetted.ttf"],
        &["NotoSansCJK-Regular.ttc"],
    ];
    GROUPS.iter().filter_map(|g| g.iter().map(|f| PathBuf::from("/system/fonts").join(f)).find(|p| p.exists())).collect()
}
