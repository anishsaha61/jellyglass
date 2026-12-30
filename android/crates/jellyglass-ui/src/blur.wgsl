// Fullscreen copy and dual-filter downsample.
@group(0) @binding(0) var linear_clamp: sampler;
@group(0) @binding(1) var src: texture_2d<f32>;

struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vs(@builtin(vertex_index) i: u32) -> V {
    let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return V(vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0), uv);
}

@fragment
fn copy(v: V) -> @location(0) vec4f { return vec4f(textureSampleLevel(src, linear_clamp, v.uv, 0.0).rgb, 1.0); }

@fragment
fn down(v: V) -> @location(0) vec4f {
    let o = 1.0 / vec2f(textureDimensions(src));
    var c = textureSampleLevel(src, linear_clamp, v.uv, 0.0).rgb * 4.0;
    c += textureSampleLevel(src, linear_clamp, v.uv + o, 0.0).rgb;
    c += textureSampleLevel(src, linear_clamp, v.uv - o, 0.0).rgb;
    c += textureSampleLevel(src, linear_clamp, v.uv + vec2f(o.x, -o.y), 0.0).rgb;
    c += textureSampleLevel(src, linear_clamp, v.uv + vec2f(-o.x, o.y), 0.0).rgb;
    return vec4f(c / 8.0, 1.0);
}
