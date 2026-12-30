//! Kotlin -> Rust: the `external` functions of `me.anishsaha.jellyglass.Native`.
//!
//! Called on Java's main thread unless noted. They only leave a message and return, except
//! `surfaceDestroyed`, which Android requires to wait until the surface is no longer used.
//! `with_env` catches panics; the policy logs them and returns the type's default.

use crate::{bridge::Bridge, start, sys, Runtime, Startup};
use egui::{pos2, Event, ImeEvent, Key, PointerButton};
use jni::{
    errors::LogErrorAndDefault,
    objects::{JClass, JObject, JString},
    sys::{jboolean, jfloat, jint, jlong},
    Env, EnvUnowned,
};

type R<T> = jni::errors::Result<T>;

/// `export!(fn name(env, arg: Type, ...) -> Ret { body })`
macro_rules! export {
    ($(#[$m:meta])* fn $name:ident($env:ident $(, $arg:ident: $ty:ty)*) -> $ret:ty $body:block) => {
        $(#[$m])*
        #[no_mangle]
        #[allow(non_snake_case)]
        pub extern "system" fn $name<'l>(mut env: EnvUnowned<'l>, _: JClass<'l> $(, $arg: $ty)*) -> $ret {
            env.with_env(|$env: &mut Env<'l>| -> R<$ret> { $body }).resolve::<LogErrorAndDefault>()
        }
    };
}

export!(fn Java_me_anishsaha_jellyglass_Native_init(env, context: JObject<'l>, startup: JString<'l>) -> () {
    sys::init_logging();
    sys::init_tls(env, context)?;
    let text = startup.try_to_string(env)?;
    match serde_json::from_str::<Startup>(&text) {
        Ok(s) => start(Bridge::new(env)?, s),
        Err(e) => log::error!("bad startup message: {e}"),
    }
    Ok(())
});

export!(fn Java_me_anishsaha_jellyglass_Native_surfaceChanged(env, surface: JObject<'l>, width: jint, height: jint, density: jfloat) -> () {
    let window = sys::Window::from_surface(env, &surface);
    if let Some(r) = Runtime::get() {
        r.change(|i| {
            // Same surface with a new size: the render thread only reconfigures.
            if i.window != window {
                i.window = window;
                i.window_serial += 1;
            }
            i.size = [width.max(1) as u32, height.max(1) as u32];
            i.density = density;
        });
    }
    Ok(())
});

export!(fn Java_me_anishsaha_jellyglass_Native_surfaceDestroyed(_env) -> () {
    if let Some(r) = Runtime::get() {
        r.change(|i| i.window = None);
        let mut i = r.inbox();
        while i.in_use {
            i = r.signal.wait(i).unwrap_or_else(|e| e.into_inner());
        }
    }
    Ok(())
});

export!(fn Java_me_anishsaha_jellyglass_Native_insets(_env, top: jint, bottom: jint, keyboard: jint) -> () {
    if let Some(r) = Runtime::get() {
        r.change(|i| i.insets_px = [top as f32, bottom as f32, keyboard as f32]);
    }
    Ok(())
});

export!(
    /// `action`: 0 down, 1 move, 2 up, 3 cancel. Pixels.
    fn Java_me_anishsaha_jellyglass_Native_touch(_env, action: jint, x: jfloat, y: jfloat) -> () {
        if let Some(r) = Runtime::get() {
            r.change(|i| {
                let p = pos2(x, y) / i.density.max(0.1);
                let button = |pressed| Event::PointerButton { pos: p, button: PointerButton::Primary, pressed, modifiers: Default::default() };
                match action {
                    0 => i.events.extend([Event::PointerMoved(p), button(true)]),
                    1 => i.events.push(Event::PointerMoved(p)),
                    2 => {
                        i.events.push(button(false));
                        i.lifted = true;
                    }
                    // Released far away, so that it is no tap.
                    _ => i.events.extend([Event::PointerMoved(pos2(-9999.0, -9999.0)), button(false), Event::PointerGone]),
                }
            });
        }
        Ok(())
    }
);

export!(
    /// `kind`: 0 final text, 1 text still being composed.
    fn Java_me_anishsaha_jellyglass_Native_text(env, kind: jint, text: JString<'l>) -> () {
        let text = text.try_to_string(env)?;
        if let Some(r) = Runtime::get() {
            r.change(|i| i.events.push(Event::Ime(if kind == 0 { ImeEvent::Commit(text) } else { ImeEvent::Preedit { text, active_range_chars: None } })));
        }
        Ok(())
    }
);

export!(fn Java_me_anishsaha_jellyglass_Native_deleteText(_env, before: jint, after: jint) -> () {
    if let Some(r) = Runtime::get() {
        r.change(|i| i.events.push(Event::Ime(ImeEvent::DeleteSurrounding { before_chars: before.max(0) as usize, after_chars: after.max(0) as usize })));
    }
    Ok(())
});

export!(
    /// `key`: 0 backspace, 1 enter, 2 left, 3 right.
    fn Java_me_anishsaha_jellyglass_Native_key(_env, key: jint) -> () {
        let key = match key { 0 => Key::Backspace, 1 => Key::Enter, 2 => Key::ArrowLeft, _ => Key::ArrowRight };
        if let Some(r) = Runtime::get() {
            r.change(|i| i.events.extend([true, false].map(|pressed| Event::Key { key, physical_key: None, pressed, repeat: false, modifiers: Default::default() })));
        }
        Ok(())
    }
);

export!(fn Java_me_anishsaha_jellyglass_Native_back(_env) -> () {
    if let Some(r) = Runtime::get() {
        r.change(|i| i.backs += 1);
    }
    Ok(())
});

export!(
    /// JSON description of what to play, or "" if the process was restarted since.
    fn Java_me_anishsaha_jellyglass_Native_playRequest(env, id: jint) -> JString<'l> {
        env.new_string(Runtime::get().and_then(|r| r.player.request(id)).unwrap_or_default())
    }
);

export!(
    /// `kind`: 0 started, 1 progress, 2 stopped. Track numbers are Jellyfin's, -1 for none.
    fn Java_me_anishsaha_jellyglass_Native_playerEvent(_env, id: jint, kind: jint, position_ms: jlong, paused: jboolean, audio: jint, subtitle: jint) -> () {
        if let Some(r) = Runtime::get() {
            r.player.event(id, kind, position_ms, paused, audio, subtitle);
        }
        Ok(())
    }
);

export!(
    /// Blocks on the network: call from a worker thread. `level`: 1 convert audio, 2 convert video.
    /// Returns a new request, "ask" if only converting the video would work, or "" on failure.
    fn Java_me_anishsaha_jellyglass_Native_convert(env, id: jint, level: jint, position_ms: jlong, audio: jint, subtitle: jint) -> JString<'l> {
        env.new_string(Runtime::get().map(|r| r.player.convert(id, level, position_ms, audio, subtitle)).unwrap_or_default())
    }
);
