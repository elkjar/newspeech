// Reverb and delay across a song change. Each song in a set has its own effect
// settings, and both units take a new setting at once: a size or time move under
// a ringing tail steps its level or cuts it. So each unit is a pair. At a song
// change the running one keeps its settings and rings out with no new input, and
// the new song gets the other one, empty, with its own settings.

use crate::delay::DelayBus;
use crate::reverb::ReverbBus;

// A tail rings untouched for HOLD, then fades over FADE: a delay saved with
// runaway feedback would otherwise never end.
const HOLD_SECS: f32 = 8.0;
const FADE_SECS: f32 = 6.0;
// A tail this quiet for this long is over.
const QUIET: f32 = 1e-5;
const QUIET_SECS: f32 = 4.5; // longer than the longest delay time

struct Tail {
  left: u32,
  fade: u32,
  hold_and_fade: u32,
  quiet: u32,
  quiet_max: u32,
}

impl Tail {
  fn new(sample_rate: u32) -> Self {
    let n = |secs: f32| (secs * sample_rate as f32) as u32;
    Self {
      left: 0,
      fade: n(FADE_SECS),
      hold_and_fade: n(HOLD_SECS + FADE_SECS),
      quiet: 0,
      quiet_max: n(QUIET_SECS),
    }
  }

  fn start(&mut self) {
    self.left = self.hold_and_fade;
    self.quiet = 0;
  }

  // Add one block of the tail to the output.
  fn mix(&mut self, tail: [&[f32]; 2], out_l: &mut [f32], out_r: &mut [f32]) {
    let mut peak = 0f32;
    for i in 0..out_l.len() {
      let g = (self.left as f32 / self.fade as f32).min(1.0);
      self.left = self.left.saturating_sub(1);
      let (l, r) = (tail[0][i], tail[1][i]);
      if !(l.is_finite() && r.is_finite()) {
        self.left = 0;
        return;
      }
      peak = peak.max(l.abs()).max(r.abs());
      out_l[i] += l * g;
      out_r[i] += r * g;
    }
    self.quiet = if peak < QUIET { self.quiet + out_l.len() as u32 } else { 0 };
    if self.quiet > self.quiet_max {
      self.left = 0;
    }
  }
}

#[derive(Clone, Copy, Default, PartialEq)]
pub struct DelayParams {
  pub seconds: f32,
  pub feedback: f32,
  pub pingpong: f32,
  pub lofi: f32,
}

pub struct FxPair {
  // Boxed so a handover swaps pointers, not half a megabyte of delay lines.
  reverb: Box<ReverbBus>,
  reverb_old: Box<ReverbBus>,
  reverb_tail: Tail,
  delay: Box<DelayBus>,
  delay_old: Box<DelayBus>,
  delay_tail: Tail,
  delay_params: DelayParams,
  delay_old_params: DelayParams,
  silence: Vec<f32>,
  l: Vec<f32>,
  r: Vec<f32>,
}

impl FxPair {
  pub fn new(sample_rate: u32, max_frames: usize) -> Self {
    Self {
      reverb: Box::new(ReverbBus::new(sample_rate)),
      reverb_old: Box::new(ReverbBus::new(sample_rate)),
      reverb_tail: Tail::new(sample_rate),
      delay: Box::new(DelayBus::new(sample_rate)),
      delay_old: Box::new(DelayBus::new(sample_rate)),
      delay_tail: Tail::new(sample_rate),
      delay_params: DelayParams::default(),
      delay_old_params: DelayParams::default(),
      silence: vec![0.0; max_frames],
      l: vec![0.0; max_frames],
      r: vec![0.0; max_frames],
    }
  }

  // The song changed. Call before the new song's settings are set. A tail still
  // ringing from the change before keeps its unit; then the settings move in
  // place, as a knob does.
  pub fn hand_over(&mut self) {
    if self.reverb_tail.left == 0 {
      std::mem::swap(&mut self.reverb, &mut self.reverb_old);
      self.reverb.clear();
      self.reverb_tail.start();
    }
    if self.delay_tail.left == 0 {
      std::mem::swap(&mut self.delay, &mut self.delay_old);
      self.delay.clear();
      self.delay_old_params = self.delay_params;
      self.delay_tail.start();
    }
  }

  pub fn clear(&mut self) {
    self.reverb.clear();
    self.reverb_old.clear();
    self.delay.clear();
    self.delay_old.clear();
    self.reverb_tail.left = 0;
    self.delay_tail.left = 0;
  }

  pub fn set_reverb(&mut self, size: f32, diffusion: f32, damping: f32) {
    self.reverb.set_size(size);
    self.reverb.set_diffusion(diffusion);
    self.reverb.set_damping(damping);
    // 100% wet: the reverb is a send and return, and each instrument's reverb
    // send is the only amount control.
    self.reverb.set_mix(1.0);
  }

  pub fn reverb_block(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
    self.reverb.process_block(in_l, in_r, out_l, out_r);
    // The tank is recursive: one non-finite sample would latch it dead until
    // Panic. Flush it instead of folding it into the mix.
    if !(out_l[0].is_finite() && out_r[0].is_finite()) {
      self.reverb.clear();
      out_l.fill(0.0);
      out_r.fill(0.0);
    }
    let n = out_l.len();
    if self.reverb_tail.left > 0 {
      let (l, r) = (&mut self.l[..n], &mut self.r[..n]);
      self.reverb_old.process_block(&self.silence[..n], &self.silence[..n], l, r);
      self.reverb_tail.mix([l, r], out_l, out_r);
    }
  }

  pub fn delay_block(&mut self, in_l: &[f32], in_r: &[f32], out_l: &mut [f32], out_r: &mut [f32], p: DelayParams) {
    let n = out_l.len();
    self.delay_params = p;
    self.delay.process_block(in_l, in_r, out_l, out_r, n, p.seconds, p.feedback, p.pingpong, p.lofi);
    if self.delay_tail.left > 0 {
      let o = self.delay_old_params;
      let (l, r) = (&mut self.l[..n], &mut self.r[..n]);
      let s = &self.silence[..n];
      self.delay_old.process_block(s, s, l, r, n, o.seconds, o.feedback, o.pingpong, o.lofi);
      self.delay_tail.mix([l, r], out_l, out_r);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  const SR: u32 = 48_000;
  const N: usize = 512;
  const OLD: DelayParams = DelayParams { seconds: 0.25, feedback: 0.6, pingpong: 1.0, lofi: 0.0 };
  const NEW: DelayParams = DelayParams { seconds: 0.4, feedback: 0.4, pingpong: 0.0, lofi: 0.5 };

  // A burst, then silence. At `change` the settings move to the new song's, with
  // or without a handover first. Returns reverb + delay, left.
  fn run(change: Option<usize>, hand_over: bool, blocks: usize) -> Vec<f32> {
    let mut fx = FxPair::new(SR, N);
    let mut out = Vec::new();
    let (mut size, mut d) = (0.5, OLD);
    for b in 0..blocks {
      if change == Some(b) {
        if hand_over {
          fx.hand_over();
        }
        (size, d) = (0.92, NEW);
      }
      fx.set_reverb(size, 0.7, 0.4);
      let input: Vec<f32> = (0..N)
        .map(|i| if b < 20 { 0.5 * ((b * N + i) as f32 * 0.05).sin() } else { 0.0 })
        .collect();
      let (mut rl, mut rr, mut dl, mut dr) = ([0.0; N], [0.0; N], [0.0; N], [0.0; N]);
      fx.reverb_block(&input, &input, &mut rl, &mut rr);
      fx.delay_block(&input, &input, &mut dl, &mut dr, d);
      out.extend(rl.iter().zip(&dl).map(|(a, b)| a + b));
    }
    out
  }

  // The reverb struct is large, and an unoptimised build builds it on the stack.
  fn on_big_stack(f: fn()) {
    std::thread::Builder::new().stack_size(16 << 20).spawn(f).unwrap().join().unwrap();
  }

  #[test]
  fn a_song_change_leaves_the_ringing_tail_exactly_as_it_was() {
    on_big_stack(tail_unchanged);
  }

  #[test]
  fn a_runaway_delay_ends_after_the_song_changes() {
    on_big_stack(runaway_ends);
  }

  fn tail_unchanged() {
    let still = run(None, false, 200);
    let handed = run(Some(40), true, 200);
    let moved = run(Some(40), false, 200);
    let off = |a: &[f32]| a.iter().zip(&still).map(|(x, y)| (x - y).abs()).fold(0f32, f32::max);
    assert!(still[40 * N..].iter().any(|v| v.abs() > 0.05), "a tail is ringing at the change");
    assert!(off(&handed) < 1e-6, "handover changed the tail by {}", off(&handed));
    assert!(off(&moved) > 0.01, "without it the tail does change, by {}", off(&moved));
  }

  fn runaway_ends() {
    let mut fx = FxPair::new(SR, N);
    let loud = DelayParams { feedback: 1.1, ..OLD };
    let (mut l, mut r) = ([0.0; N], [0.0; N]);
    for _ in 0..400 {
      fx.delay_block(&[0.5; N], &[0.5; N], &mut l, &mut r, loud);
    }
    fx.hand_over();
    for _ in 0..(((HOLD_SECS + FADE_SECS) * SR as f32) as usize / N + 2) {
      fx.delay_block(&[0.0; N], &[0.0; N], &mut l, &mut r, NEW);
    }
    assert!(l.iter().chain(&r).all(|v| v.abs() < 1e-6));
  }
}
