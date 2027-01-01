//! Rust -> Kotlin. The class reference is taken at startup, because threads created by Rust cannot
//! look up app classes. Every call clears a pending Java exception and turns it into `None`.

use jellyglass_ui::Keyboard;
use jni::{
    jni_sig, jni_str,
    objects::{Global, JClass, JObject, JString, JValue},
    Env, JavaVM,
};

pub struct Bridge {
    vm: JavaVM,
    class: Global<JClass<'static>>,
}

impl Bridge {
    pub fn new(env: &mut Env) -> jni::errors::Result<Self> {
        let class = env.find_class(jni_str!("me/anishsaha/jellyglass/Bridge"))?;
        Ok(Self { vm: env.get_java_vm()?, class: env.new_global_ref(&class)? })
    }

    fn call<T>(&self, what: &str, f: impl FnOnce(&mut Env, &JClass) -> jni::errors::Result<T>) -> Option<T> {
        let r = self.vm.attach_current_thread(|env| -> jni::errors::Result<T> {
            let r = f(env, self.class.as_ref());
            if env.exception_check() {
                env.exception_clear();
            }
            r
        });
        r.map_err(|e| log::error!("Bridge.{what}: {e}")).ok()
    }

    /// Kotlin `null` becomes `None`.
    fn text(env: &mut Env, o: JObject) -> jni::errors::Result<Option<String>> {
        if o.is_null() {
            return Ok(None);
        }
        let s = env.cast_local::<JString>(o)?;
        Ok(Some(s.try_to_string(env)?))
    }

    pub fn encrypt(&self, plain: &str) -> Option<String> {
        self.call("encrypt", |env, class| {
            let s = env.new_string(plain)?;
            let r = env.call_static_method(class, jni_str!("encrypt"), jni_sig!((JString) -> JString), &[JValue::Object(&s)])?.l()?;
            Self::text(env, r)
        })?
    }

    pub fn decrypt(&self, sealed: &str) -> Option<String> {
        self.call("decrypt", |env, class| {
            let s = env.new_string(sealed)?;
            let r = env.call_static_method(class, jni_str!("decrypt"), jni_sig!((JString) -> JString), &[JValue::Object(&s)])?.l()?;
            Self::text(env, r)
        })?
    }

    pub fn clipboard(&self) -> Option<String> {
        self.call("clipboard", |env, class| {
            let r = env.call_static_method(class, jni_str!("clipboard"), jni_sig!(() -> JString), &[])?.l()?;
            Self::text(env, r)
        })?
    }

    /// `None` hides the keyboard. `restart`: forget the text typed so far, the field has changed.
    pub fn keyboard(&self, kind: Option<Keyboard>, restart: bool) {
        let kind = match kind {
            None => -1,
            Some(Keyboard::Plain) => 0,
            Some(Keyboard::Address) => 1,
            Some(Keyboard::Password) => 2,
            Some(Keyboard::Search) => 3,
        };
        self.call("keyboard", |env, class| env.call_static_method(class, jni_str!("keyboard"), jni_sig!((jint, jboolean) -> void), &[JValue::Int(kind), JValue::Bool(restart)])?.v());
    }

    /// False if no Activity is there to open it from.
    pub fn launch_player(&self, id: &str) -> bool {
        let opened = self.call("launchPlayer", |env, class| {
            let id = env.new_string(id)?;
            env.call_static_method(class, jni_str!("launchPlayer"), jni_sig!((JString) -> jboolean), &[JValue::Object(&id)])?.z()
        });
        opened.unwrap_or(false)
    }

    pub fn player_ready(&self, id: &str) {
        self.call("playerReady", |env, class| {
            let id = env.new_string(id)?;
            env.call_static_method(class, jni_str!("playerReady"), jni_sig!((JString) -> void), &[JValue::Object(&id)])?.v()
        });
    }

    pub fn close_player(&self, id: &str) {
        self.call("closePlayer", |env, class| {
            let id = env.new_string(id)?;
            env.call_static_method(class, jni_str!("closePlayer"), jni_sig!((JString) -> void), &[JValue::Object(&id)])?.v()
        });
    }

    pub fn download_service(&self, on: bool) {
        self.call("downloadService", |env, class| env.call_static_method(class, jni_str!("downloadService"), jni_sig!((jboolean) -> void), &[JValue::Bool(on)])?.v());
    }

    /// JSON, or `None` if Android cannot read the file.
    pub fn inspect_apk(&self, path: &str) -> Option<String> {
        self.call("inspectApk", |env, class| {
            let path = env.new_string(path)?;
            let r = env.call_static_method(class, jni_str!("inspectApk"), jni_sig!((JString) -> JString), &[JValue::Object(&path)])?.l()?;
            Self::text(env, r)
        })?
    }

    pub fn install_apk(&self, path: &str, sha256: &str) {
        self.call("installApk", |env, class| {
            let (path, sha256) = (env.new_string(path)?, env.new_string(sha256)?);
            env.call_static_method(class, jni_str!("installApk"), jni_sig!((JString, JString) -> void), &[JValue::Object(&path), JValue::Object(&sha256)])?.v()
        });
    }

    pub fn cancel_install(&self) {
        self.call("cancelInstall", |env, class| env.call_static_method(class, jni_str!("cancelInstall"), jni_sig!(() -> void), &[])?.v());
    }

    pub fn ask_install_permission(&self) {
        self.call("askInstallPermission", |env, class| env.call_static_method(class, jni_str!("askInstallPermission"), jni_sig!(() -> void), &[])?.v());
    }

    pub fn open_url(&self, url: &str) {
        self.call("openUrl", |env, class| {
            let url = env.new_string(url)?;
            env.call_static_method(class, jni_str!("openUrl"), jni_sig!((JString) -> void), &[JValue::Object(&url)])?.v()
        });
    }

    pub fn leave(&self) {
        self.call("leave", |env, class| env.call_static_method(class, jni_str!("leave"), jni_sig!(() -> void), &[])?.v());
    }
}
