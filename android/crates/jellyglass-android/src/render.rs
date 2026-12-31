//! The render thread: owns the app and the GPU, draws only when something changed.

use crate::{insets, sys, Runtime};
use egui::{pos2, vec2, Event, RawInput, Rect, ViewportId};
use jellyglass_ui::{
    gpu::{limits, Gpu},
    Config, Keyboard, Ui,
};
use std::time::{Duration, Instant};

struct Screen {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    serial: u32,
    /// Dropped after the surface that points at it.
    _window: sys::Window,
}

pub fn run(config: Config) {
    let r = Runtime::get().expect("started by the runtime");
    let mut trace = config.trace.then(Trace::default);
    let mut ui = Ui::new(config);

    let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
    desc.backends = wgpu::Backends::VULKAN | wgpu::Backends::GL;
    desc.flags = wgpu::InstanceFlags::empty();
    let instance = wgpu::Instance::new(desc);
    // The GPU objects outlive the surface, so textures survive leaving and reopening the app.
    let mut gpu: Option<(Gpu, wgpu::Adapter)> = None;
    let mut screen: Option<Screen> = None;
    let start = Instant::now();
    let mut next_frame: Option<Instant> = None;
    let mut keyboard: Option<Keyboard> = None;
    let mut gone = false;

    loop {
        // ---- wait for something to do
        let mut inbox = r.inbox();
        let (window, serial) = loop {
            let lost = screen.as_ref().is_some_and(|s| s.serial != inbox.window_serial || inbox.window.is_none());
            if lost {
                screen = None; // before Android takes the surface back
                inbox.in_use = false;
                r.signal.notify_all();
                continue;
            }
            let now = Instant::now();
            if inbox.window.is_some() {
                if inbox.dirty || next_frame.is_some_and(|t| t <= now) || screen.is_none() {
                    inbox.in_use = true;
                    break (inbox.window.clone(), inbox.window_serial);
                }
                let wait = next_frame.map_or(Duration::from_secs(3600), |t| t - now);
                inbox = r.signal.wait_timeout(inbox, wait).unwrap_or_else(|e| e.into_inner()).0;
            } else {
                inbox = r.signal.wait(inbox).unwrap_or_else(|e| e.into_inner());
            }
        };
        let size = inbox.size;
        drop(inbox);

        // ---- surface
        if screen.is_none() {
            let Some(window) = window else { continue };
            match open(&instance, &mut gpu, window, serial, size) {
                Ok(s) => screen = Some(s),
                Err(e) => {
                    log::error!("cannot draw: {e}");
                    let mut inbox = r.inbox();
                    inbox.in_use = false;
                    if inbox.window_serial == serial {
                        inbox.window = None; // wait for the next surface instead of spinning
                    }
                    r.signal.notify_all();
                    continue;
                }
            }
        }
        let (Some(s), Some((gpu, _))) = (&mut screen, &mut gpu) else { continue };
        if [s.config.width, s.config.height] != size {
            [s.config.width, s.config.height] = size;
            s.surface.configure(&gpu.device, &s.config);
        }

        // Acquire first: it waits for the display, so the input read afterwards is the newest.
        use wgpu::CurrentSurfaceTexture as T;
        let texture = match s.surface.get_current_texture() {
            T::Success(t) | T::Suboptimal(t) => t,
            T::Outdated | T::Lost => {
                s.surface.configure(&gpu.device, &s.config);
                next_frame = Some(Instant::now() + Duration::from_millis(16));
                continue;
            }
            T::Timeout | T::Occluded | T::Validation => {
                r.inbox().dirty = false;
                next_frame = Some(Instant::now() + Duration::from_millis(100));
                continue;
            }
        };

        // ---- input
        let mut inbox = r.inbox();
        inbox.dirty = false;
        let mut events = std::mem::take(&mut inbox.events);
        let backs = std::mem::take(&mut inbox.backs);
        let density = inbox.density.max(0.5);
        let covered = insets(inbox.insets_px, density);
        let lifted = std::mem::take(&mut inbox.lifted);
        let speed = inbox.speed / density;
        drop(inbox);
        if lifted {
            ui.lifted(speed);
        }
        if std::mem::take(&mut gone) && !events.iter().any(|e| matches!(e, Event::PointerButton { .. })) {
            events.insert(0, Event::PointerGone);
        }
        gone = lifted;
        for _ in 0..backs {
            ui.back();
        }

        // ---- draw
        let rect = Rect::from_min_size(pos2(0.0, 0.0), vec2(size[0] as f32, size[1] as f32) / density);
        let mut input = RawInput {
            screen_rect: Some(rect),
            time: Some(start.elapsed().as_secs_f64()),
            focused: true,
            max_texture_side: Some(gpu.device.limits().max_texture_dimension_2d as usize),
            events,
            ..Default::default()
        };
        input.viewports.entry(ViewportId::ROOT).or_default().native_pixels_per_point = Some(density);
        let mut frame = ui.frame(input, covered);
        if let Some(t) = &mut trace {
            frame.repaint_after = frame.repaint_after.min(t.note(ui.marks(), density));
        }
        gpu.render(&texture.texture.create_view(&Default::default()), size, frame.pixels_per_point, frame.jobs, frame.textures);
        gpu.queue.present(texture);

        // ---- afterwards
        next_frame = if gone { Some(Instant::now()) } else { Instant::now().checked_add(frame.repaint_after) };
        // Also after every tap, because the person may have closed the keyboard themselves.
        if frame.keyboard != keyboard || ((lifted || frame.restart_input) && frame.keyboard.is_some()) {
            r.bridge.keyboard(frame.keyboard, frame.keyboard != keyboard || frame.restart_input);
            keyboard = frame.keyboard;
        }
    }
}

/// Logs the names and places (pixels) of buttons when they have changed, for `ci/emulator.sh`.
#[derive(Default)]
struct Trace {
    logged: Vec<(String, Rect)>,
    at: Option<Instant>,
    serial: u32,
}

impl Trace {
    const PAUSE: Duration = Duration::from_millis(250);

    /// Returns when to look again.
    fn note(&mut self, marks: &[(String, Rect)], density: f32) -> Duration {
        if marks == self.logged {
            return Duration::MAX;
        }
        if self.at.is_some_and(|t| t.elapsed() < Self::PAUSE) {
            return Self::PAUSE;
        }
        self.logged = marks.to_vec();
        self.at = Some(Instant::now());
        self.serial += 1;
        for (name, r) in marks {
            let c = r.center() * density;
            log::info!("UI {} {:.0} {:.0} {name}", self.serial, c.x, c.y);
        }
        log::info!("UI {} end", self.serial);
        Duration::MAX
    }
}

fn open(instance: &wgpu::Instance, gpu: &mut Option<(Gpu, wgpu::Adapter)>, window: sys::Window, serial: u32, size: [u32; 2]) -> Result<Screen, String> {
    // Safety: `Screen` keeps the window alive for as long as the surface.
    let surface = unsafe { instance.create_surface_unsafe(window.target()) }.map_err(|e| e.to_string())?;
    if gpu.is_none() {
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions { compatible_surface: Some(&surface), ..Default::default() })).map_err(|e| e.to_string())?;
        let info = adapter.get_info();
        log::info!("GPU: {} ({:?}, {})", info.name, info.backend, info.driver_info);
        let device = wgpu::DeviceDescriptor { required_limits: limits(&adapter), ..Default::default() };
        let (device, queue) = pollster::block_on(adapter.request_device(&device)).map_err(|e| e.to_string())?;
        // The UI blends in gamma space, so never an sRGB format.
        let formats = surface.get_capabilities(&adapter).formats;
        let format = formats.iter().copied().find(|f| matches!(f, wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Bgra8Unorm)).or(formats.first().copied()).ok_or("no surface format")?;
        log::info!("surface format {format:?} of {formats:?}");
        *gpu = Some((Gpu::new(device, queue, format), adapter));
    }
    let (g, adapter) = gpu.as_ref().ok_or("no GPU")?;
    let mut config = surface.get_default_config(adapter, size[0], size[1]).ok_or("surface not supported")?;
    config.format = g.format;
    config.present_mode = wgpu::PresentMode::Fifo;
    config.desired_maximum_frame_latency = 2;
    surface.configure(&g.device, &config);
    Ok(Screen { surface, config, serial, _window: window })
}
