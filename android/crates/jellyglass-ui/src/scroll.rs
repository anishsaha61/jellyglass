//! Touch scrolling. egui's nested scroll areas let an inner horizontal row swallow vertical drags,
//! so this has one gesture for the whole screen: it locks to an axis once the finger has moved, then
//! belongs to the innermost region under the finger that scrolls on that axis.

use egui::{Id, Pos2, Rect, Vec2};
use std::collections::HashMap;

/// Movement before a touch becomes a drag, points. Below this it is a tap.
pub const SLOP: f32 = 8.0;
/// Fling friction, 1/s. Velocity decays as e^(-k t), like iOS's normal deceleration rate.
const FRICTION: f32 = 2.1;
/// Stiffness of the bounce back from beyond the end.
const SPRING: f32 = 13.0;
const MAX_FLING: f32 = 9000.0;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Axis {
    X,
    Y,
}

#[derive(Default, Clone, Copy, Debug)]
struct State {
    offset: f32,
    velocity: f32,
    max: f32,
    pages: Option<Pages>,
}

/// Scrolls in whole pages, without an end in either direction.
#[derive(Clone, Copy, Debug)]
struct Pages {
    width: f32,
    /// The page at rest, or on the way to it.
    target: f32,
    stiffness: f32,
}

/// Speed that turns a page however short the swipe was, points per second.
const FLICK: f32 = 150.0;
/// Part of a page that turns it however slow the swipe was.
const FAR: f32 = 0.3;

impl State {
    fn overshoot(&self) -> f32 {
        if self.pages.is_some() {
            return 0.0;
        }
        self.offset - self.offset.clamp(0.0, self.max)
    }

    fn drag(&mut self, delta: f32, extent: f32) {
        // The further past the end, the heavier it gets.
        let past = (self.overshoot().abs() / extent.max(1.0)).min(1.0);
        let target = self.offset + delta;
        if self.pages.is_some() {
            self.offset = target;
            self.velocity = 0.0;
            return;
        }
        let outward = self.overshoot() * delta > 0.0 || !(0.0..=self.max).contains(&target);
        self.offset += if outward { delta * 0.5 * (1.0 - past).powi(2) } else { delta };
        self.velocity = 0.0;
    }

    /// The finger is off: choose the page to stop at, never more than one from where it was.
    fn turn(&mut self) {
        let Some(p) = &mut self.pages else { return };
        let at = self.offset / p.width;
        let to = if self.velocity > FLICK {
            at.floor() + 1.0
        } else if self.velocity < -FLICK {
            at.ceil() - 1.0
        } else {
            p.target + if at - p.target > FAR { 1.0 } else if at - p.target < -FAR { -1.0 } else { 0.0 }
        };
        p.target = to.clamp(p.target - 1.0, p.target + 1.0);
        p.stiffness = SPRING;
    }

    /// Advance a fling or bounce; exact in `dt`, so the feel does not depend on frame rate.
    /// Returns whether it is still moving.
    fn step(&mut self, dt: f32) -> bool {
        let (over, k) = match self.pages {
            Some(p) => (self.offset - p.target * p.width, p.stiffness),
            None => (self.overshoot(), SPRING),
        };
        if over != 0.0 {
            // Critically damped spring towards the edge, or the page.
            let b = self.velocity + k * over;
            let e = (-k * dt).exp();
            let next = (over + b * dt) * e;
            self.velocity = (self.velocity - k * b * dt) * e;
            let edge = self.pages.map_or(self.offset - over, |p| p.target * p.width);
            // Settled, or came back across the edge.
            if (next.abs() < 0.4 && self.velocity.abs() < 20.0) || next * over < 0.0 {
                self.offset = edge;
                self.velocity = 0.0;
                return false;
            }
            self.offset = edge + next;
            return true;
        }
        if self.velocity == 0.0 || self.pages.is_some() {
            self.velocity = 0.0;
            return false;
        }
        let e = (-FRICTION * dt).exp();
        self.offset += self.velocity * (1.0 - e) / FRICTION;
        self.velocity *= e;
        if self.velocity.abs() < 12.0 {
            self.velocity = 0.0;
        }
        self.velocity != 0.0 || self.overshoot() != 0.0
    }
}

struct Region {
    id: Id,
    axis: Axis,
    rect: Rect,
}

struct Gesture {
    origin: Pos2,
    last: Pos2,
    axis: Option<Axis>,
    target: Option<Id>,
}

#[derive(Default)]
pub struct Scroll {
    states: HashMap<Id, State>,
    /// Regions drawn last frame.
    regions: Vec<Region>,
    gesture: Option<Gesture>,
    /// The current touch stopped a fling, so lifting the finger must not count as a tap.
    caught: bool,
    released: Option<(Id, f32)>,
}

pub struct Touch {
    pub down: bool,
    /// Where the finger came down, if it did since the last frame. During a slow frame it may have
    /// moved on since, or even left.
    pub pressed: Option<Pos2>,
    pub pos: Option<Pos2>,
    pub velocity: Vec2,
    pub dt: f32,
}

impl Scroll {
    /// Call once per frame before drawing. `blocked`: the touch started on floating chrome.
    /// Returns whether another frame is needed.
    pub fn update(&mut self, t: &Touch, blocked: bool) -> bool {
        self.released = None;
        let regions = std::mem::take(&mut self.regions);
        let find = |p: Pos2, axis: Axis| regions.iter().rev().find(|r| r.axis == axis && r.rect.contains(p));

        if let Some(p) = t.pressed {
            self.caught = false;
            if !blocked {
                self.gesture = Some(Gesture { origin: p, last: p, axis: None, target: None });
                for axis in [Axis::X, Axis::Y] {
                    if let Some(s) = find(p, axis).and_then(|r| self.states.get_mut(&r.id)) {
                        self.caught |= s.velocity.abs() > 60.0;
                        s.velocity = 0.0;
                    }
                }
            }
        }
        if let (Some(g), Some(p)) = (&mut self.gesture, t.pos) {
            let moved = p - g.origin;
            if g.axis.is_none() && moved.length() > SLOP {
                let axis = if moved.x.abs() > moved.y.abs() { Axis::X } else { Axis::Y };
                g.axis = Some(axis);
                g.target = find(g.origin, axis).map(|r| r.id);
                g.last = g.origin + moved.normalized() * SLOP; // swallow the slop, so the page does not jump
            }
            if let (Some(axis), Some(id)) = (g.axis, g.target) {
                let along = |v: Vec2| if axis == Axis::X { v.x } else { v.y };
                let extent = regions.iter().find(|r| r.id == id).map_or(600.0, |r| along(r.rect.size()));
                let s = self.states.entry(id).or_default();
                s.drag(-along(p - g.last), extent);
                g.last = p;
                if !t.down {
                    s.velocity = -along(t.velocity).clamp(-MAX_FLING, MAX_FLING);
                    s.turn();
                    self.released = Some((id, s.overshoot()));
                }
            }
        }
        if !t.down {
            self.gesture = None;
        }
        let held = self.gesture.as_ref().and_then(|g| g.target);
        let mut moving = false;
        for (id, s) in &mut self.states {
            if Some(*id) != held {
                moving |= s.step(t.dt);
            }
        }
        moving
    }

    pub fn offset(&self, id: Id) -> f32 {
        self.states.get(&id).map_or(0.0, |s| s.offset)
    }

    /// Declare a scrollable region drawn this frame, with the length of its content.
    pub fn region(&mut self, id: Id, axis: Axis, rect: Rect, content: f32) {
        let view = if axis == Axis::X { rect.width() } else { rect.height() };
        self.states.entry(id).or_default().max = (content - view).max(0.0);
        self.regions.push(Region { id, axis, rect });
    }

    /// Declare a region that turns pages of `width`. Returns where it is, in pages: any number, also
    /// negative.
    pub fn pages(&mut self, id: Id, rect: Rect, width: f32) -> f32 {
        let s = self.states.entry(id).or_default();
        let p = s.pages.get_or_insert(Pages { width, target: 0.0, stiffness: SPRING });
        if p.width != width {
            // The screen was turned.
            s.offset *= width / p.width;
            p.width = width;
        }
        self.regions.push(Region { id, axis: Axis::X, rect });
        s.offset / width
    }

    /// Glide to the next page, slower than after a swipe.
    pub fn next_page(&mut self, id: Id) {
        if let Some(p) = self.states.get_mut(&id).and_then(|s| s.pages.as_mut()) {
            p.target += 1.0;
            p.stiffness = 7.0;
        }
    }

    /// Be at a page at once.
    pub fn set_page(&mut self, id: Id, page: f32) {
        if let Some((s, p)) = self.states.get_mut(&id).and_then(|s| s.pages.map(|p| (s, p))) {
            s.offset = page * p.width;
            s.velocity = 0.0;
            s.pages = Some(Pages { target: page, ..p });
        }
    }

    /// A finger is on the page.
    pub fn touching(&self) -> bool {
        self.gesture.is_some()
    }

    pub fn reset(&mut self, id: Id) {
        self.states.remove(&id);
    }

    /// Move by `by`, e.g. to bring a text field out from under the keyboard. May go beyond the end;
    /// it springs back unless the content has grown by then.
    pub fn nudge(&mut self, id: Id, by: f32) {
        let s = self.states.entry(id).or_default();
        s.offset = (s.offset + by).max(0.0);
        s.velocity = 0.0;
    }

    /// Smoothly return to the top, for a second tap on the current tab.
    pub fn glide_to_top(&mut self, id: Id) {
        if let Some(s) = self.states.get_mut(&id) {
            s.velocity = -(s.offset + 8.0) * FRICTION;
        }
    }

    /// Whether a press should not be shown as pressed.
    pub fn is_dragging(&self) -> bool {
        self.caught || self.gesture.as_ref().is_some_and(|g| g.axis.is_some())
    }

    /// Whether a click reported this frame is a real tap.
    pub fn allows_tap(&self) -> bool {
        !self.is_dragging() && self.released.is_none()
    }

    /// The page was let go while pulled down by more than `distance`.
    pub fn pulled_down(&self, id: Id, distance: f32) -> bool {
        self.released.is_some_and(|(r, over)| r == id && over < -distance)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use egui::{pos2, vec2};

    const DT: f32 = 1.0 / 120.0;

    fn setup() -> (Scroll, Id, Id) {
        let (page, row) = (Id::unique("page"), Id::unique("row"));
        let mut s = Scroll::default();
        declare(&mut s, page, row);
        (s, page, row)
    }

    fn declare(s: &mut Scroll, page: Id, row: Id) {
        s.region(row, Axis::X, Rect::from_min_size(pos2(0.0, 100.0), vec2(400.0, 200.0)), 2000.0);
        s.region(page, Axis::Y, Rect::from_min_size(Pos2::ZERO, vec2(400.0, 800.0)), 3000.0);
    }

    fn swipe(s: &mut Scroll, page: Id, row: Id, by: Vec2) {
        let start = pos2(200.0, 200.0);
        for i in 0..=10 {
            let t = Touch { down: i < 10, pressed: (i == 0).then_some(start), pos: Some(start + by * (i as f32 / 10.0)), velocity: by / (10.0 * DT), dt: DT };
            s.update(&t, false);
            declare(s, page, row);
        }
    }

    fn settle(s: &mut Scroll, page: Id, row: Id) {
        for _ in 0..5000 {
            let more = s.update(&Touch { down: false, pressed: None, pos: None, velocity: Vec2::ZERO, dt: DT }, false);
            declare(s, page, row);
            if !more {
                return;
            }
        }
        panic!("never settles");
    }

    #[test]
    fn vertical_drag_that_starts_on_a_row_scrolls_the_page() {
        let (mut s, page, row) = setup();
        swipe(&mut s, page, row, vec2(6.0, -120.0));
        let at_release = s.offset(page);
        assert!(at_release > 90.0, "{at_release}");
        assert_eq!(s.offset(row), 0.0);
        assert!(!s.allows_tap());
        settle(&mut s, page, row);
        assert!(s.offset(page) > at_release + 100.0, "keeps gliding");
        assert!(s.offset(page) <= 2200.0);
    }

    #[test]
    fn horizontal_drag_scrolls_the_row_only() {
        let (mut s, page, row) = setup();
        swipe(&mut s, page, row, vec2(-120.0, 6.0));
        assert!(s.offset(row) > 90.0);
        assert_eq!(s.offset(page), 0.0);
    }

    #[test]
    fn pages_turn_one_at_a_time_and_leave_vertical_drags_alone() {
        let (page, hero) = (Id::unique("page"), Id::unique("hero"));
        let mut s = Scroll::default();
        fn declare(s: &mut Scroll, page: Id, hero: Id) -> f32 {
            s.region(page, Axis::Y, Rect::from_min_size(Pos2::ZERO, vec2(400.0, 800.0)), 3000.0);
            s.pages(hero, Rect::from_min_size(pos2(0.0, 100.0), vec2(400.0, 300.0)), 300.0)
        }
        // `frames` sets the speed.
        fn drag(s: &mut Scroll, page: Id, hero: Id, by: Vec2, frames: i32) -> f32 {
            for i in 0..=frames {
                let t = Touch { down: i < frames, pressed: (i == 0).then_some(pos2(200.0, 200.0)), pos: Some(pos2(200.0, 200.0) + by * (i as f32 / frames as f32)), velocity: by / (frames as f32 * DT), dt: DT };
                s.update(&t, false);
                declare(s, page, hero);
            }
            for _ in 0..2000 {
                let more = s.update(&Touch { down: false, pressed: None, pos: None, velocity: Vec2::ZERO, dt: DT }, false);
                let at = declare(s, page, hero);
                if !more {
                    return at;
                }
            }
            panic!("never settles");
        }
        declare(&mut s, page, hero);
        assert_eq!(drag(&mut s, page, hero, vec2(-60.0, 10.0), 10), 1.0, "a flick");
        assert_eq!(drag(&mut s, page, hero, vec2(-390.0, 0.0), 5), 2.0, "a hard flick: still one page");
        assert_eq!(drag(&mut s, page, hero, vec2(-60.0, 0.0), 200), 2.0, "slow and short: stays");
        assert_eq!(drag(&mut s, page, hero, vec2(-200.0, 0.0), 200), 3.0, "slow and far");
        assert_eq!(s.offset(page), 0.0);
        for _ in 0..4 {
            drag(&mut s, page, hero, vec2(80.0, 0.0), 10);
        }
        assert_eq!(declare(&mut s, page, hero), -1.0, "no end at the first page");
        assert_eq!(drag(&mut s, page, hero, vec2(20.0, -150.0), 10), -1.0);
        assert!(s.offset(page) > 100.0, "the page scrolls when dragged on the cards");
        // All of a swipe within one slow frame.
        s.update(&Touch { down: false, pressed: Some(pos2(300.0, 200.0)), pos: Some(pos2(100.0, 200.0)), velocity: Vec2::ZERO, dt: DT }, false);
        declare(&mut s, page, hero);
        assert_eq!(drag(&mut s, page, hero, Vec2::ZERO, 1), 0.0, "nothing is lost");
        s.set_page(hero, -1.0);
        s.next_page(hero);
        assert_eq!(drag(&mut s, page, hero, vec2(0.0, 0.0), 1), 0.0);
    }

    #[test]
    fn overscroll_resists_bounces_back_and_signals_refresh() {
        let (mut s, page, row) = setup();
        swipe(&mut s, page, row, vec2(0.0, 300.0));
        assert!(s.pulled_down(page, 40.0) && !s.pulled_down(row, 40.0));
        assert!(s.offset(page) < -40.0 && s.offset(page) > -200.0, "{}", s.offset(page));
        settle(&mut s, page, row);
        assert_eq!(s.offset(page), 0.0);
    }

    #[test]
    fn touch_that_catches_a_fling_is_not_a_tap() {
        let (mut s, page, row) = setup();
        let tap = |s: &mut Scroll| {
            for down in [true, false] {
                s.update(&Touch { down, pressed: down.then_some(pos2(200.0, 500.0)), pos: Some(pos2(200.0, 500.0)), velocity: Vec2::ZERO, dt: DT }, false);
                declare(s, page, row);
            }
            s.allows_tap()
        };
        swipe(&mut s, page, row, vec2(0.0, -150.0));
        assert!(!tap(&mut s));
        let stopped = s.offset(page);
        assert!(tap(&mut s));
        assert_eq!(s.offset(page), stopped);
    }
}
