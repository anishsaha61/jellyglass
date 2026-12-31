//! Renders one egui frame with real glass.
//!
//! egui emits a flat list of primitives. Two markers cut it into three levels:
//!
//! 1. the page: wallpaper, artwork, text. Rendered to an offscreen texture and blurred down.
//! 2. controls in the page: buttons, switches, fields. Drawn onto the same texture; their glass reads
//!    the smaller copies of level 1.
//! 3. floating chrome: tab bar, header buttons, dialogs. Drawn on the screen over a copy of the page;
//!    their glass reads the page with its controls, blurred again if there were any.
//!
//! So the cost is one or two chains of small blur passes, whatever the number of panels. No panel
//! ever has a blur of its own.

use bytemuck::{Pod, Zeroable};
use egui::{epaint::{PaintCallback, Primitive}, vec2, ClippedPrimitive, Color32, Context, CornerRadius, Id, LayerId, Order, Painter, Rect, Stroke, StrokeKind, TexturesDelta};
use egui_wgpu::{CallbackResources, CallbackTrait, Renderer, RendererOptions, ScreenDescriptor};
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
    Arc,
};

/// Look of one glass panel. Lengths in points.
#[derive(Clone, Copy, Debug)]
pub struct Glass {
    pub radius: f32,
    pub bezel: f32,
    pub bend: f32,
    pub frost: f32,
    pub dim: f32,
    pub tint: Color32,
    pub rim: f32,
    pub shadow: f32,
    pub opacity: f32,
    /// 0 to 1: a finger is on it.
    pub press: f32,
    /// 0 to 1: blur so wide that text behind the panel leaves no trace.
    pub melt: f32,
}

impl Glass {
    /// Floating chrome: nearly clear, strong lens at the edge.
    pub const CLEAR: Self = Self { radius: 999.0, bezel: 17.0, bend: 30.0, frost: 0.96, dim: 0.46, tint: Color32::from_rgba_premultiplied(4, 4, 7, 46), rim: 1.0, shadow: 0.42, opacity: 1.0, press: 0.0, melt: 0.0 };
    /// The tab bar: posters and their titles scroll under its labels.
    pub const BAR: Self = Self { melt: 0.8, dim: 0.56, tint: Color32::from_rgba_premultiplied(5, 5, 9, 76), ..Self::CLEAR };
    /// Any button in the page: the clearest of all, with a bright rim.
    pub const CONTROL: Self = Self { radius: 999.0, bezel: 11.0, bend: 22.0, frost: 0.92, dim: 0.40, tint: Color32::from_rgba_premultiplied(17, 17, 18, 18), rim: 0.95, shadow: 0.0, opacity: 1.0, press: 0.0, melt: 0.0 };
    /// A bead lying on another panel, e.g. the selected tab.
    pub const BEAD: Self = Self { radius: 999.0, bezel: 12.0, bend: 20.0, frost: 0.96, dim: 0.46, tint: Color32::from_rgba_premultiplied(32, 32, 34, 34), rim: 0.9, shadow: 0.0, opacity: 1.0, press: 0.0, melt: 0.0 };
    /// Menus and dialogs, which carry text and need more separation.
    pub const SHEET: Self = Self { radius: 30.0, bezel: 20.0, bend: 34.0, frost: 1.0, dim: 0.55, tint: Color32::from_rgba_premultiplied(10, 10, 14, 120), rim: 0.9, shadow: 0.6, opacity: 1.0, press: 0.0, melt: 0.0 };
}

static REDUCED: AtomicBool = AtomicBool::new(false);

/// Tinted panels instead of lenses, for people who find the refraction distracting.
pub fn set_reduced(on: bool) {
    REDUCED.store(on, Relaxed);
}

static BLACK: AtomicBool = AtomicBool::new(false);

/// The page is pure black: glass has nothing to bend there, so it gets some light of its own.
pub fn set_black(on: bool) {
    BLACK.store(on, Relaxed);
}

/// A little white over the tint.
fn lift(tint: Color32) -> Color32 {
    tint.blend(Color32::from_white_alpha(16))
}

/// Where the controls of the page are painted: over all of the page, below everything that floats.
pub fn controls_layer() -> LayerId {
    LayerId::new(Order::Middle, Id::unique("controls"))
}

#[derive(Clone, Copy, PartialEq)]
enum Level {
    Controls,
    Chrome,
}

fn mark(ctx: &Context, level: Level) {
    let callback = PaintCallback { rect: ctx.content_rect(), callback: Arc::new(level) };
    ctx.layer_painter(controls_layer()).add(egui::Shape::Callback(callback));
}

/// Call before anything is drawn on [`controls_layer`], and [`end_controls`] after the last.
pub fn begin_controls(ctx: &Context) {
    mark(ctx, Level::Controls);
}

pub fn end_controls(ctx: &Context) {
    mark(ctx, Level::Chrome);
}

/// The one way to draw glass. Which level it belongs to follows from the painter's layer.
pub fn glass(painter: &Painter, rect: Rect, mut style: Glass) {
    // Callbacks do not take part in the painter's fading by themselves.
    style.opacity *= painter.opacity();
    let reach = if style.shadow > 0.0 { 24.0 } else { 0.0 };
    if style.opacity <= 0.0 || !rect.is_positive() || !painter.ctx().content_rect().intersects(rect.expand(reach)) {
        return;
    }
    let control = painter.layer_id() == controls_layer();
    if !control && style.shadow <= 0.0 {
        // Lies on another panel, which has already blurred what is behind.
        style.melt = 0.92;
    }
    if BLACK.load(Relaxed) {
        style.tint = lift(style.tint);
    }
    if REDUCED.load(Relaxed) {
        let own = style.tint.a() as f32 / 255.0;
        if control {
            // Plain shapes: no second blur, no reads of the page.
            let radius = CornerRadius::same(style.radius.min(rect.size().min_elem() / 2.0).min(255.0) as u8);
            let base = Color32::from_rgba_premultiplied(44, 45, 52, 225).gamma_multiply(1.0 - own);
            painter.rect_filled(rect, radius, base);
            painter.rect_filled(rect, radius, style.tint);
            painter.rect_filled(rect, radius, Color32::from_white_alpha((style.press * 40.0) as u8));
            painter.rect_stroke(rect, radius, Stroke::new(0.7, Color32::from_white_alpha(46)), StrokeKind::Inside);
            return;
        }
        let tint = if own > 0.6 { style.tint } else { Color32::from_rgba_premultiplied(26, 27, 34, 215) };
        style = Glass { bend: 0.0, frost: 1.0, dim: 0.32, tint, ..style };
    }
    painter.add(egui_wgpu::Callback::new_paint_callback(rect, Panel { rect, style, control, slot: AtomicU32::new(u32::MAX) }));
}

/// Glass that shows a finger on it: `k` is the scale from `widgets::tap`.
pub fn pressed(rect: Rect, k: f32, style: Glass) -> (Rect, Glass) {
    let press = ((1.0 - k) / 0.035).clamp(0.0, 1.0);
    // Swells by the same distance on every side, so wide buttons do not grow sideways.
    (rect.expand2(vec2(1.0, 1.0) * press * 2.0), Glass { press, ..style })
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Uniform {
    screen: [f32; 2],
    centre: [f32; 2],
    half_size: [f32; 2],
    radius: f32,
    scale: f32,
    bezel: f32,
    bend: f32,
    frost: f32,
    dim: f32,
    tint: [f32; 4],
    rim: f32,
    shadow: f32,
    opacity: f32,
    press: f32,
    melt: f32,
    pad: [f32; 3],
}

const MAX_PANELS: u32 = 128;
const STRIDE: u64 = 256; // the largest min_uniform_buffer_offset_alignment any device may ask for

/// Lives in egui-wgpu's callback resources, where the panels find it.
struct GlassResources {
    chrome: wgpu::RenderPipeline,
    control: wgpu::RenderPipeline,
    uniforms: wgpu::Buffer,
    uniform_group: wgpu::BindGroup,
    /// Read by chrome: the page, its smooth blur, its widest blur.
    page_group: Option<wgpu::BindGroup>,
    /// Read by controls, which are drawn onto the page itself: the half-size copy and blurs.
    control_group: Option<wgpu::BindGroup>,
    used: u32,
}

struct Panel {
    rect: Rect,
    style: Glass,
    control: bool,
    slot: AtomicU32,
}

impl CallbackTrait for Panel {
    fn prepare(&self, _: &wgpu::Device, queue: &wgpu::Queue, screen: &ScreenDescriptor, _: &mut wgpu::CommandEncoder, res: &mut CallbackResources) -> Vec<wgpu::CommandBuffer> {
        if let Some(r) = res.get_mut::<GlassResources>().filter(|r| r.used < MAX_PANELS) {
            let k = screen.pixels_per_point;
            let half = self.rect.size() * 0.5 * k;
            let c = self.rect.center() * k;
            let short = half.x.min(half.y);
            let s = &self.style;
            let u = Uniform {
                screen: screen.size_in_pixels.map(|v| v as f32),
                centre: [c.x, c.y],
                half_size: [half.x, half.y],
                radius: (s.radius * k).min(short),
                scale: k,
                bezel: (s.bezel * k).min(short * 0.9).max(1.0),
                bend: s.bend * k,
                frost: s.frost,
                dim: s.dim,
                tint: egui::Rgba::from(s.tint).to_rgba_unmultiplied_gamma(s.tint),
                rim: s.rim,
                shadow: s.shadow,
                opacity: s.opacity,
                press: s.press,
                melt: s.melt,
                pad: [0.0; 3],
            };
            queue.write_buffer(&r.uniforms, r.used as u64 * STRIDE, bytemuck::bytes_of(&u));
            self.slot.store(r.used, Relaxed);
            r.used += 1;
        }
        Vec::new()
    }

    fn paint(&self, info: egui::PaintCallbackInfo, pass: &mut wgpu::RenderPass<'static>, res: &CallbackResources) {
        let slot = self.slot.load(Relaxed);
        let Some(r) = res.get::<GlassResources>() else { return };
        let (group, pipeline) = if self.control { (&r.control_group, &r.control) } else { (&r.page_group, &r.chrome) };
        let (Some(group), true) = (group, slot < MAX_PANELS) else { return };
        let [w, h] = info.screen_size_px;
        pass.set_viewport(0.0, 0.0, w as f32, h as f32, 0.0, 1.0);
        pass.set_scissor_rect(0, 0, w, h); // the shadow reaches outside the panel
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &r.uniform_group, &[slot * STRIDE as u32]);
        pass.set_bind_group(1, group, &[]);
        pass.draw(0..4, 0..1);
    }
}

trait UnmultipliedGamma {
    fn to_rgba_unmultiplied_gamma(self, c: Color32) -> [f32; 4];
}
impl UnmultipliedGamma for egui::Rgba {
    fn to_rgba_unmultiplied_gamma(self, c: Color32) -> [f32; 4] {
        c.to_srgba_unmultiplied().map(|v| v as f32 / 255.0)
    }
}

/// Page texture and its blurred copies; recreated when the size changes.
struct Targets {
    size: [u32; 2],
    page: wgpu::TextureView,
    page_src: wgpu::BindGroup,
    /// (target, source to read) for each downsample step.
    chain: Vec<(wgpu::TextureView, wgpu::BindGroup)>,
}

pub struct Gpu {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub format: wgpu::TextureFormat,
    renderer: Renderer,
    sampler: wgpu::Sampler,
    blur_layout: wgpu::BindGroupLayout,
    page_layout: wgpu::BindGroupLayout,
    copy: wgpu::RenderPipeline,
    down: wgpu::RenderPipeline,
    targets: Option<Targets>,
}

fn texture_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
        count: None,
    }
}

fn sampler_entry() -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None }
}

impl Gpu {
    pub fn new(device: wgpu::Device, queue: wgpu::Queue, format: wgpu::TextureFormat) -> Self {
        let mut renderer = Renderer::new(&device, format, RendererOptions::default());
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        let layout = |entries: &[wgpu::BindGroupLayoutEntry]| device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries });
        let blur_layout = layout(&[sampler_entry(), texture_entry(1)]);
        let page_layout = layout(&[sampler_entry(), texture_entry(1), texture_entry(2), texture_entry(3)]);
        let uniform_layout = layout(&[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: true, min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<Uniform>() as u64) },
            count: None,
        }]);

        let pipeline = |source: &str, fragment: &str, layouts: &[Option<&wgpu::BindGroupLayout>], topology, blend| {
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some(fragment), source: wgpu::ShaderSource::Wgsl(source.into()) });
            let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: layouts, immediate_size: 0 });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(fragment),
                layout: Some(&layout),
                vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                primitive: wgpu::PrimitiveState { topology, ..Default::default() },
                depth_stencil: None,
                multisample: Default::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some(fragment),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState { format, blend, write_mask: wgpu::ColorWrites::ALL })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let blur_src = include_str!("blur.wgsl");
        let triangles = wgpu::PrimitiveTopology::TriangleList;
        let copy = pipeline(blur_src, "copy", &[Some(&blur_layout)], triangles, None);
        let down = pipeline(blur_src, "down", &[Some(&blur_layout)], triangles, None);
        let panels = |fragment| pipeline(include_str!("glass.wgsl"), fragment, &[Some(&uniform_layout), Some(&page_layout)], wgpu::PrimitiveTopology::TriangleStrip, Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING));
        let (chrome, control) = (panels("fs"), panels("fs_control"));

        let uniforms = device.create_buffer(&wgpu::BufferDescriptor { label: Some("glass"), size: STRIDE * MAX_PANELS as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let uniform_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &uniform_layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &uniforms, offset: 0, size: wgpu::BufferSize::new(std::mem::size_of::<Uniform>() as u64) }) }],
        });
        renderer.callback_resources.insert(GlassResources { chrome, control, uniforms, uniform_group, page_group: None, control_group: None, used: 0 });
        Self { device, queue, format, renderer, sampler, blur_layout, page_layout, copy, down, targets: None }
    }

    fn resize(&mut self, size: [u32; 2]) {
        if self.targets.as_ref().is_some_and(|t| t.size == size) {
            return;
        }
        let texture = |div: u32| {
            self.device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("page"),
                    size: wgpu::Extent3d { width: (size[0] / div).max(1), height: (size[1] / div).max(1), depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: self.format,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                })
                .create_view(&Default::default())
        };
        let group = |layout: &wgpu::BindGroupLayout, views: &[&wgpu::TextureView]| {
            let mut entries = vec![wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::Sampler(&self.sampler) }];
            entries.extend(views.iter().zip(1..).map(|(v, binding)| wgpu::BindGroupEntry { binding, resource: wgpu::BindingResource::TextureView(v) }));
            self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout, entries: &entries })
        };
        let views = [1, 2, 4, 8, 16, 32].map(texture);
        let page_group = group(&self.page_layout, &[&views[0], &views[4], &views[5]]);
        let control_group = group(&self.page_layout, &[&views[1], &views[3], &views[5]]);
        let page_src = group(&self.blur_layout, &[&views[0]]);
        let sources: Vec<_> = views[..5].iter().map(|v| group(&self.blur_layout, &[v])).collect();
        let mut views = views.into_iter();
        let page = views.next().expect("six views");
        self.targets = Some(Targets { size, page, page_src, chain: views.zip(sources).collect() });
        if let Some(r) = self.renderer.callback_resources.get_mut::<GlassResources>() {
            r.page_group = Some(page_group);
            r.control_group = Some(control_group);
        }
    }

    /// Draw one frame into `target`. Returns once the commands are submitted.
    pub fn render(&mut self, target: &wgpu::TextureView, size: [u32; 2], pixels_per_point: f32, mut jobs: Vec<ClippedPrimitive>, mut textures: TexturesDelta) {
        let (controls, chrome) = cut(&mut jobs);
        self.resize(size);
        let screen = ScreenDescriptor { size_in_pixels: size, pixels_per_point };
        for (id, deltas) in &textures.set {
            for delta in deltas {
                self.renderer.update_texture(&self.device, &self.queue, *id, delta);
            }
        }
        if let Some(r) = self.renderer.callback_resources.get_mut::<GlassResources>() {
            r.used = 0;
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        let extra = self.renderer.update_buffers(&self.device, &self.queue, &mut encoder, &jobs, &screen);

        // The renderer walks its vertex buffers in step with the job list, so jobs can't be left out;
        // an empty clip rect makes it skip them correctly.
        let clips: Vec<Rect> = jobs.iter().map(|j| j.clip_rect).collect();
        let only = |jobs: &mut [ClippedPrimitive], range: std::ops::Range<usize>| {
            for (i, j) in jobs.iter_mut().enumerate() {
                j.clip_rect = if range.contains(&i) { clips[i] } else { Rect::ZERO };
            }
        };
        let has_glass = |range: std::ops::Range<usize>| jobs[range].iter().any(|j| matches!(j.primitive, Primitive::Callback(_)));
        let (in_page, floating) = (has_glass(controls..chrome), has_glass(chrome..jobs.len()));
        match &self.targets {
            Some(t) if in_page || floating => {
                // Without glass among them the controls are part of the page.
                let page_end = if in_page { controls } else { chrome };
                let blur = |encoder: &mut wgpu::CommandEncoder| {
                    for (view, source) in &t.chain {
                        quad(&mut begin(encoder, view, CLEAR), &self.down, source);
                    }
                };
                only(&mut jobs, 0..page_end);
                self.renderer.render(&mut begin(&mut encoder, &t.page, CLEAR), &jobs, &screen);
                blur(&mut encoder);
                let mut rest = page_end;
                if in_page && floating {
                    only(&mut jobs, controls..chrome);
                    self.renderer.render(&mut begin(&mut encoder, &t.page, wgpu::LoadOp::Load), &jobs, &screen);
                    blur(&mut encoder);
                    rest = chrome;
                }
                only(&mut jobs, rest..clips.len());
                let mut pass = begin(&mut encoder, target, CLEAR);
                quad(&mut pass, &self.copy, &t.page_src);
                self.renderer.render(&mut pass, &jobs, &screen);
            }
            _ => self.renderer.render(&mut begin(&mut encoder, target, CLEAR), &jobs, &screen),
        }
        self.queue.submit(extra.into_iter().chain([encoder.finish()]));
        for id in &textures.free {
            self.renderer.free_texture(id);
        }
        textures.clear(); // applied
    }
}

/// Take the markers out of the list. Returns where the controls and where the chrome begin.
fn cut(jobs: &mut Vec<ClippedPrimitive>) -> (usize, usize) {
    let mut take = |level: Level| {
        let at = jobs.iter().position(|j| matches!(&j.primitive, Primitive::Callback(c) if c.callback.downcast_ref() == Some(&level)));
        at.inspect(|i| drop(jobs.remove(*i)))
    };
    let controls = take(Level::Controls);
    let chrome = take(Level::Chrome);
    let end = jobs.len();
    (controls.unwrap_or(end), chrome.unwrap_or(end))
}

const CLEAR: wgpu::LoadOp<wgpu::Color> = wgpu::LoadOp::Clear(wgpu::Color::BLACK);

fn begin(encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView, load: wgpu::LoadOp<wgpu::Color>) -> wgpu::RenderPass<'static> {
    encoder
        .begin_render_pass(&wgpu::RenderPassDescriptor {
            label: None,
            color_attachments: &[Some(wgpu::RenderPassColorAttachment { view, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load, store: wgpu::StoreOp::Store } })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        })
        .forget_lifetime()
}

fn quad(pass: &mut wgpu::RenderPass<'static>, pipeline: &wgpu::RenderPipeline, source: &wgpu::BindGroup) {
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, source, &[]);
    pass.draw(0..3, 0..1);
}

/// Render without a window and read the pixels back (RGBA). Used by tests and the screenshot tool.
pub mod headless {
    use super::*;

    pub fn gpu() -> Result<Gpu, String> {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::VULKAN | wgpu::Backends::GL;
        let instance = wgpu::Instance::new(desc);
        let adapter = pollster::block_on(instance.request_adapter(&Default::default())).map_err(|e| e.to_string())?;
        log::info!("adapter: {:?}", adapter.get_info());
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor { required_limits: super::limits(&adapter), ..Default::default() })).map_err(|e| e.to_string())?;
        Ok(Gpu::new(device, queue, wgpu::TextureFormat::Rgba8Unorm))
    }

    pub fn capture(gpu: &mut Gpu, size: [u32; 2], ppp: f32, jobs: Vec<ClippedPrimitive>, textures: TexturesDelta) -> Vec<u8> {
        let extent = wgpu::Extent3d { width: size[0], height: size[1], depth_or_array_layers: 1 };
        let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: gpu.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        gpu.render(&texture.create_view(&Default::default()), size, ppp, jobs, textures);
        let row = (size[0] * 4).next_multiple_of(256);
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: (row * size[1]) as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(texture.as_image_copy(), wgpu::TexelCopyBufferInfo { buffer: &buffer, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: None } }, extent);
        gpu.queue.submit([encoder.finish()]);
        buffer.slice(..).map_async(wgpu::MapMode::Read, |r| r.expect("map"));
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).expect("poll");
        let data = buffer.slice(..).get_mapped_range().expect("mapped");
        data.chunks(row as usize).flat_map(|r| r[..size[0] as usize * 4].to_vec()).collect()
    }
}

/// What every GLES 3 class phone has, plus the device's own texture size.
pub fn limits(adapter: &wgpu::Adapter) -> wgpu::Limits {
    wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glass_stands_out_from_black() {
        for style in [Glass::CLEAR, Glass::BAR, Glass::CONTROL, Glass::BEAD, Glass::SHEET] {
            let lit = lift(style.tint);
            // Premultiplied over black, the colour is what is seen.
            assert!(lit.r() >= style.tint.r() + 8 && lit.r() >= 16, "{lit:?}");
            assert!(lit.a() < 200, "still glass: {lit:?}");
        }
    }
}
