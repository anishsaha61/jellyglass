//! Kotlin -> Rust: the `external` functions of `me.anishsaha.jellyglass.Native`.
//!
//! Called on Java's main thread unless noted. They only leave a message and return, except
//! `surfaceDestroyed`, which Android requires to wait until the surface is no longer used.
//! `with_env` catches panics; the policy logs them and returns the type's default.

use crate::{bridge::Bridge, init, now, platform::install_result, start, sys, Runtime, Startup};
use egui::{pos2, vec2, Event, ImeEvent, Key, PointerButton};
use jellyglass_app::{core::playback::PlayerState, DownloadCmd, Msg, PlayerEvent, PlayerFailure, ServiceStop};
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

export!(fn Java_me_anishsaha_jellyglass_Native_init(env) -> () {
    sys::init_logging();
    init(Bridge::new(env)?);
    Ok(())
});

export!(
    /// Call from a worker thread, once, after `init`.
    fn Java_me_anishsaha_jellyglass_Native_start(env, context: JObject<'l>, startup: JString<'l>) -> () {
        sys::init_tls(env, context)?;
        let text = startup.try_to_string(env)?;
        match serde_json::from_str::<Startup>(&text) {
            Ok(s) => start(s),
            Err(e) => log::error!("bad startup message: {e}"),
        }
        Ok(())
    }
);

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

export!(fn Java_me_anishsaha_jellyglass_Native_insets(_env, top: jint, bottom: jint, keyboard: jint, left: jint, right: jint) -> () {
    if let Some(r) = Runtime::get() {
        r.change(|i| i.insets_px = [top, bottom, keyboard, left, right].map(|v| v as f32));
    }
    Ok(())
});

export!(
    /// `action`: 0 down, 1 move, 2 up, 3 cancel. Pixels; with 2 also the finger's speed, per second.
    fn Java_me_anishsaha_jellyglass_Native_touch(_env, action: jint, x: jfloat, y: jfloat, speed_x: jfloat, speed_y: jfloat) -> () {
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
                        i.speed = vec2(speed_x, speed_y);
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

fn send(msg: Msg) {
    if let Some(r) = Runtime::get() {
        r.send(msg);
    }
}

export!(
    /// Whether any Activity of the app is on screen.
    fn Java_me_anishsaha_jellyglass_Native_visible(_env, on: jboolean) -> () {
        send(if on { Msg::Shown } else { Msg::Hidden });
        Ok(())
    }
);

export!(fn Java_me_anishsaha_jellyglass_Native_networkAvailable(_env) -> () {
    send(Msg::NetworkAvailable);
    Ok(())
});

export!(
    /// JSON description of what to play, or "" if this is not known (yet): the process was
    /// restarted. Then call `playerRestored` and wait for `Bridge.playerReady` or `closePlayer`.
    /// Contains the access token.
    fn Java_me_anishsaha_jellyglass_Native_playRequest(env, id: JString<'l>) -> JString<'l> {
        let id = id.try_to_string(env)?;
        let app = Runtime::get().and_then(|r| r.app.get());
        env.new_string(app.and_then(|a| a.play_request(&id)).unwrap_or_default())
    }
);

export!(fn Java_me_anishsaha_jellyglass_Native_playerRestored(env, id: JString<'l>) -> () {
    send(Msg::PlayerRestored { session_id: id.try_to_string(env)? });
    Ok(())
});

export!(
    /// `kind`: 0 started, 1 progress, 2 stopped, 3 the chosen track needs a new stream,
    /// failed because of 4 a decoder, 5 the network, 6 something else.
    /// Track numbers are Jellyfin's, -1 for none.
    fn Java_me_anishsaha_jellyglass_Native_playerEvent(env, id: JString<'l>, kind: jint, position_ms: jlong, paused: jboolean, audio: jint, subtitle: jint) -> () {
        let event = match kind {
            0 => PlayerEvent::Started,
            1 => PlayerEvent::Progress,
            2 => PlayerEvent::Stopped,
            3 => PlayerEvent::SwitchTrack,
            4 => PlayerEvent::Failed(PlayerFailure::Decoder),
            5 => PlayerEvent::Failed(PlayerFailure::Network),
            _ => PlayerEvent::Failed(PlayerFailure::Other),
        };
        let track = |i: jint| (i >= 0).then_some(i);
        let state = PlayerState { position_ms, paused, audio_index: track(audio), subtitle_index: track(subtitle) };
        send(Msg::Player { session_id: id.try_to_string(env)?, event, state, at: now() });
        Ok(())
    }
);

export!(
    /// `what`: 0 the service runs, 1 Android's time limit ended it, 2 Android refused to start it.
    fn Java_me_anishsaha_jellyglass_Native_downloadService(_env, what: jint) -> () {
        send(match what {
            0 => Msg::DownloadServiceStarted,
            1 => Msg::DownloadServiceStopped(ServiceStop::TimeLimit),
            _ => Msg::DownloadServiceStopped(ServiceStop::Refused),
        });
        Ok(())
    }
);

export!(fn Java_me_anishsaha_jellyglass_Native_pauseDownloads(_env) -> () {
    send(Msg::Download(DownloadCmd::PauseAll));
    Ok(())
});

export!(
    /// `status`: see `install_result`.
    fn Java_me_anishsaha_jellyglass_Native_appInstall(env, status: jint, detail: JString<'l>) -> () {
        let detail = detail.try_to_string(env)?;
        if let Some(result) = install_result(status, &detail) {
            send(Msg::AppInstall(result));
        }
        Ok(())
    }
);

export!(
    /// For the notification: JSON with `title`, `text` and `percent` (-1: unknown). May wait for a
    /// frame to be drawn, so not from the main thread.
    fn Java_me_anishsaha_jellyglass_Native_downloadStatus(env) -> JString<'l> {
        let summary = Runtime::get().and_then(|r| r.app.get()).map(|a| a.read(|s| s.downloads.summary())).unwrap_or_default();
        let (title, text, percent) = jellyglass_ui::words::notification(&summary);
        env.new_string(serde_json::json!({ "title": title, "text": text, "percent": percent.map_or(-1, i64::from) }).to_string())
    }
);
