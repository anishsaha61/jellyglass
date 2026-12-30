// Clear glass: a rounded slab that refracts the already rendered page behind it.
// Everything is in physical pixels, colours are gamma-encoded like the rest of the UI.

struct Glass {
    screen: vec2f,
    centre: vec2f,
    half_size: vec2f,
    radius: f32,
    scale: f32,        // pixels per point
    bezel: f32,        // width of the bent edge
    bend: f32,         // how far the edge displaces the page
    frost: f32,        // 0 = sharp page, 1 = blurred page
    dim: f32,          // how much bright content is darkened so white text stays readable
    tint: vec4f,       // straight alpha
    rim: f32,
    shadow: f32,
    opacity: f32,
    pad: f32,
};

@group(0) @binding(0) var<uniform> g: Glass;
@group(1) @binding(0) var linear_clamp: sampler;
@group(1) @binding(1) var page: texture_2d<f32>;
@group(1) @binding(2) var soft: texture_2d<f32>;
@group(1) @binding(3) var wide: texture_2d<f32>;

const SHADOW_REACH = 22.0;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corner = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
    let px = g.centre + corner * (g.half_size + SHADOW_REACH * g.scale);
    let ndc = px / g.screen * 2.0 - 1.0;
    return vec4f(ndc.x, -ndc.y, 0.0, 1.0);
}

fn slab(p: vec2f) -> f32 {
    let q = abs(p) - g.half_size + g.radius;
    return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - g.radius;
}

fn outward(p: vec2f) -> vec2f {
    // Smooth everywhere, unlike the exact gradient, which jumps on the diagonals.
    let q = abs(p) - g.half_size + g.radius;
    let c = max(q, vec2f(0.0));
    let n = select(vec2f(step(q.y, q.x), step(q.x, q.y)), c, c.x + c.y > 0.001);
    return normalize(n + 1e-5) * sign(p + 1e-5);
}

fn soften(uv: vec2f) -> vec3f {
    let o = 1.0 / vec2f(textureDimensions(soft));
    return (textureSampleLevel(soft, linear_clamp, uv + o * vec2f(0.5, 1.0), 0.0).rgb
          + textureSampleLevel(soft, linear_clamp, uv + o * vec2f(-1.0, 0.5), 0.0).rgb
          + textureSampleLevel(soft, linear_clamp, uv + o * vec2f(-0.5, -1.0), 0.0).rgb
          + textureSampleLevel(soft, linear_clamp, uv + o * vec2f(1.0, -0.5), 0.0).rgb) * 0.25;
}

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.299, 0.587, 0.114)); }

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let p = pos.xy - g.centre;
    let d = slab(p);
    let cover = clamp(0.5 - d, 0.0, 1.0);

    // Soft shadow, only outside the slab (the slab itself is transparent).
    let below = slab(p - vec2f(0.0, 5.0 * g.scale));
    let s = 1.0 - smoothstep(-8.0 * g.scale, SHADOW_REACH * 0.75 * g.scale, below);
    let shadow = s * s * g.shadow * (1.0 - cover);
    if (cover <= 0.0) { return vec4f(0.0, 0.0, 0.0, shadow * g.opacity); }

    let n = outward(p);
    let edge = clamp(1.0 + d / g.bezel, 0.0, 1.0);      // 1 at the rim, 0 once the glass is flat
    // Slope of a quarter-round bevel: steep at the rim, zero where it meets the flat part.
    let slope = edge / sqrt(max(1.0 - edge * edge * 0.96, 0.04)) * 0.2;
    let shift = n * slope * g.bend;
    let r = textureSampleLevel(page, linear_clamp, (pos.xy - shift * 0.93) / g.screen, 0.0).r;
    let gb = textureSampleLevel(page, linear_clamp, (pos.xy - shift) / g.screen, 0.0).g;
    let b = textureSampleLevel(page, linear_clamp, (pos.xy - shift * 1.07) / g.screen, 0.0).b;
    let blurred = soften((pos.xy - shift) / g.screen);
    // Only a thin band at the rim stays sharp, which is what makes it read as a lens. Anywhere
    // further in, text from the page would collide with the labels on the glass.
    let clear = 0.75 * pow(edge, 7.0) * (1.0 - step(1.0, g.frost));
    var c = mix(vec3f(r, gb, b), blurred, g.frost * (1.0 - clear));

    // Bright pages get darkened, dark pages do not, judged on a wide blur so it never flickers.
    let behind = luma(textureSampleLevel(wide, linear_clamp, pos.xy / g.screen, 0.0).rgb);
    c *= 1.0 - g.dim * smoothstep(0.22, 0.85, behind);
    c = mix(vec3f(luma(c)), c, 1.18);
    c = mix(c, g.tint.rgb, g.tint.a);

    // Light from the top left: two opposite corners of the rim catch it.
    let facing = dot(n, normalize(vec2f(-0.45, -0.9)));
    let lit = 0.30 + 0.70 * facing * facing;
    let line = smoothstep(-1.5 * g.scale, -0.6 * g.scale, d);
    let glow = pow(edge, 5.0) * 0.16 * (0.35 + 0.65 * max(facing, 0.0));
    c += (line * lit * 0.44 + glow) * g.rim;

    let a = cover * g.opacity;
    return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)) * a, a + shadow * g.opacity * (1.0 - a));
}
