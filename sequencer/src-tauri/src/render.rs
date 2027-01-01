// Song export — renders a song to WAVs without a sound card, as fast as the
// machine allows.
//
// The engine's state is process-wide, so the export runs in a second copy of
// this program (`<app> --render-song <job file>`), which opens no window. The
// front end plays the song on a pretend clock (src/export/exportWorker.ts) and
// records every command it would have sent to the engine; the job file is that
// recording. Here the commands are run at the frames they were sent at.
//
// Job file: one JSON object per line. The first is the header (JobHeader),
// the rest are {"f": frame, "cmd": name, "args": {...}} in frame order.

use crate::audio;
use ringbuf::traits::{Consumer, Observer};
use ringbuf::HeapCons;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

pub const RENDER_ARG: &str = "--render-song";
const BLOCK: usize = 512;
// After the last bar, keep going until the output has been quiet for a moment,
// as a live take does (nativeRecorder.ts), so reverb and delay ring out.
const TAIL_SILENCE_PEAK: f32 = 0.001;
const TAIL_SILENCE_SECS: f32 = 0.5;
const TAIL_MAX_SECS: f32 = 15.0;
// A stem that never gets above this never played; its file is not kept.
const SILENT_PEAK: f32 = 1e-5;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobHeader {
  dir: PathBuf,
  sample_rate: u32,
  // Frame of the first downbeat, which is where every file starts.
  start_frame: u64,
  // Frame of the end of the last bar.
  stop_frame: u64,
  tracks: Vec<JobTrack>,
}

#[derive(Deserialize)]
struct JobTrack {
  id: String,
  base: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RenderResult {
  files: u32,
  secs: f32,
  peak_db: f32,
}

fn run_command(cmd: &str, args: &Value) -> Result<(), String> {
  macro_rules! call {
    ($f:ident $(, $k:literal)*) => {
      audio::$f($(serde_json::from_value(args.get($k).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("{cmd}.{}: {e}", $k))?),*)
        .map(|_| ())
    };
  }
  match cmd {
    "audio_load_sample" => call!(audio_load_sample, "path"),
    "audio_trigger_sample" => call!(audio_trigger_sample, "spec"),
    "audio_trigger_batch" => call!(audio_trigger_batch, "triggers"),
    "audio_release_note" => call!(audio_release_note, "noteId", "fadeSecs"),
    "audio_repitch_note" => call!(audio_repitch_note, "noteId", "ratio"),
    "audio_set_channel_strips_bulk" => call!(audio_set_channel_strips_bulk, "updates"),
    "audio_set_track_filters_bulk" => call!(audio_set_track_filters_bulk, "updates"),
    "audio_set_reverb_params" => {
      call!(audio_set_reverb_params, "size", "wetGain", "diffusion", "damping")
    }
    "audio_set_delay_params" => {
      call!(audio_set_delay_params, "delaySeconds", "feedback", "pingpong", "lofi")
    }
    "audio_set_mix_routing" => {
      call!(audio_set_mix_routing, "multiOut", "fxOutFirst", "fxOutStereo", "fxBypass")
    }
    "audio_set_saturation_params" => call!(audio_set_saturation_params, "preDrive"),
    "audio_set_glitch_params" => call!(audio_set_glitch_params, "mix"),
    "audio_glitch_fire" => call!(audio_glitch_fire, "targetFrame"),
    "audio_set_master_filters" => {
      call!(audio_set_master_filters, "input", "loCut", "hiCut", "trim")
    }
    "audio_set_master_comp" => {
      call!(audio_set_master_comp, "amount", "attackIdx", "releaseIdx")
    }
    "audio_set_master_dist" => call!(audio_set_master_dist, "mode", "drive", "bias", "mix"),
    "audio_set_master_gate" => call!(audio_set_master_gate, "enabled", "threshold"),
    "audio_set_master_inflator" => call!(
      audio_set_master_inflator,
      "on", "input", "effect", "curve", "clip", "split", "output"
    ),
    "audio_set_master_bypass" => call!(audio_set_master_bypass, "bypass"),
    "audio_set_safety_limiter" => call!(audio_set_safety_limiter, "enabled"),
    "audio_set_tape_params" => call!(
      audio_set_tape_params,
      "position", "length", "stretch1", "gain1", "stretch2", "gain2", "mix", "reverse", "hold",
      "grainRate", "grainMix"
    ),
    "audio_loop_gain" => call!(audio_loop_gain, "gain"),
    "audio_loop_params" => call!(
      audio_loop_params,
      "speed", "pitch", "loopLock", "loopLevel", "grainLevel", "size", "random", "grains",
      "spawnFrames", "rateSynced", "sizeDev", "pitchDev", "rateDev", "fxSend", "revSend", "delSend"
    ),
    "audio_noise_params" => call!(
      audio_noise_params,
      "source", "speed", "drive", "cutoff", "res", "width", "mode", "noise", "cv", "clockFrames",
      "clockSynced", "clockMode", "clockSrc", "clockDiv", "sens", "level", "fxSend", "revSend",
      "delSend"
    ),
    "audio_set_lfos" => call!(audio_set_lfos, "lfos"),
    "audio_fade_textures" => call!(audio_fade_textures, "fadeSecs"),
    "audio_freeze_voice_params" => call!(audio_freeze_voice_params),
    "audio_fx_handover" => call!(audio_fx_handover),
    "audio_flush_pending" => call!(audio_flush_pending, "minFrame"),
    // A new engine command has to be added here, or an export would quietly
    // leave it out.
    _ => Err(format!("unknown command {cmd}")),
  }
}

struct Stem {
  path: PathBuf,
  cons: HeapCons<f32>,
  out: hound::WavWriter<BufWriter<std::fs::File>>,
  peak: f32,
}

impl Stem {
  fn new(dir: &Path, base: &str, cons: HeapCons<f32>, sample_rate: u32) -> Result<Self, String> {
    let path = dir.join(format!("{base}.wav"));
    let spec = hound::WavSpec {
      channels: 2,
      sample_rate,
      bits_per_sample: 32,
      sample_format: hound::SampleFormat::Float,
    };
    let out = hound::WavWriter::create(&path, spec)
      .map_err(|e| format!("create {}: {e}", path.display()))?;
    Ok(Self { path, cons, out, peak: 0.0 })
  }

  // Write what the last block produced. Returns that block's peak.
  fn drain(&mut self) -> Result<f32, String> {
    if self.cons.is_full() {
      return Err(format!("{} lost audio", self.path.display()));
    }
    let mut block = 0f32;
    while let Some(s) = self.cons.try_pop() {
      if !s.is_finite() {
        return Err(format!("{} has a broken sample", self.path.display()));
      }
      block = block.max(s.abs());
      self.out.write_sample(s).map_err(|e| format!("write {}: {e}", self.path.display()))?;
    }
    self.peak = self.peak.max(block);
    Ok(block)
  }
}

fn render(job: &Path) -> Result<RenderResult, String> {
  let file = std::fs::File::open(job).map_err(|e| format!("open job: {e}"))?;
  let mut lines = BufReader::new(file).lines();
  let header = lines.next().ok_or("empty job")?.map_err(|e| format!("read job: {e}"))?;
  let header: JobHeader = serde_json::from_str(&header).map_err(|e| format!("job header: {e}"))?;
  let mut commands: Vec<(u64, Value)> = Vec::new();
  for line in lines {
    let v: Value = serde_json::from_str(&line.map_err(|e| format!("read job: {e}"))?)
      .map_err(|e| format!("job command: {e}"))?;
    commands.push((v["f"].as_u64().ok_or("a command has no frame")?, v));
  }

  let sr = header.sample_rate;
  let engine = audio::engine();
  engine.open(audio::OFFLINE_DEVICE.into(), 2, sr, Some(BLOCK as u32))?;
  std::fs::create_dir_all(&header.dir)
    .map_err(|e| format!("create {}: {e}", header.dir.display()))?;
  let ids: Vec<String> = header.tracks.iter().map(|t| t.id.clone()).collect();
  let taps = engine.start_offline_stems(&ids, header.start_frame, BLOCK * 8)?;
  let mut master = Stem::new(&header.dir, "01_master", taps.master, sr)?;
  let mut stems = vec![
    Stem::new(&header.dir, "02_fx", taps.fx, sr)?,
    Stem::new(&header.dir, "03_reverb", taps.reverb, sr)?,
    Stem::new(&header.dir, "04_delay", taps.delay, sr)?,
  ];
  for (t, cons) in header.tracks.iter().zip(taps.tracks) {
    stems.push(Stem::new(&header.dir, &t.base, cons, sr)?);
  }

  let mut buf = vec![0f32; BLOCK * 2];
  let (mut at, mut next, mut quiet, mut last_pct) = (0u64, 0usize, 0u64, 0u64);
  let end = header.stop_frame + (TAIL_MAX_SECS * sr as f32) as u64;
  let quiet_enough = (TAIL_SILENCE_SECS * sr as f32) as u64;
  while at < end && quiet < quiet_enough {
    while next < commands.len() && commands[next].0 <= at {
      let c = &commands[next].1;
      run_command(c["cmd"].as_str().unwrap_or(""), &c["args"])?;
      next += 1;
    }
    audio::render_offline(&mut buf)?;
    let peak = master.drain()?;
    for s in stems.iter_mut() {
      s.drain()?;
    }
    at += BLOCK as u64;
    if at > header.stop_frame {
      quiet = if peak < TAIL_SILENCE_PEAK { quiet + BLOCK as u64 } else { 0 };
    }
    let pct = (at * 100 / header.stop_frame.max(1)).min(100);
    if pct != last_pct {
      last_pct = pct;
      println!("progress {pct}");
    }
  }

  let secs = master.out.duration() as f32 / sr as f32;
  let peak_db = 20.0 * master.peak.max(1e-9).log10();
  let mut files = 1;
  master.out.finalize().map_err(|e| format!("finish master: {e}"))?;
  for s in stems {
    s.out.finalize().map_err(|e| format!("finish {}: {e}", s.path.display()))?;
    if s.peak < SILENT_PEAK {
      let _ = std::fs::remove_file(&s.path);
    } else {
      files += 1;
    }
  }
  Ok(RenderResult { files, secs, peak_db })
}

// Called first thing in run(): true if this process was started to render, in
// which case it has done so and must exit without opening the app.
pub fn run_if_render_process() -> bool {
  let mut args = std::env::args().skip(1);
  if args.next().as_deref() != Some(RENDER_ARG) {
    return false;
  }
  let job = PathBuf::from(args.next().unwrap_or_default());
  let code = match render(&job) {
    Ok(r) => {
      println!("done {}", serde_json::to_string(&r).unwrap_or_default());
      0
    }
    Err(e) => {
      println!("error {e}");
      1
    }
  };
  let _ = std::io::stdout().flush();
  std::process::exit(code);
}

static JOB_COUNT: AtomicU32 = AtomicU32::new(0);

// Render a recorded song. Emits `export:progress` (0..100) while it runs.
#[tauri::command(async)]
pub fn render_song(app: tauri::AppHandle, job: String) -> Result<RenderResult, String> {
  use tauri::Emitter;
  let path = std::env::temp_dir().join(format!(
    "sequence-export-{}-{}.jsonl",
    std::process::id(),
    JOB_COUNT.fetch_add(1, Ordering::Relaxed)
  ));
  std::fs::write(&path, job).map_err(|e| format!("write job: {e}"))?;
  let result = (|| {
    let exe = std::env::current_exe().map_err(|e| format!("find the app: {e}"))?;
    let mut child = std::process::Command::new(exe)
      .arg(RENDER_ARG)
      .arg(&path)
      .stdin(std::process::Stdio::null())
      .stdout(std::process::Stdio::piped())
      .stderr(std::process::Stdio::null())
      .spawn()
      .map_err(|e| format!("start the renderer: {e}"))?;
    let out = child.stdout.take().ok_or("no renderer output")?;
    let mut result = Err("the renderer stopped early".to_string());
    for line in BufReader::new(out).lines().map_while(Result::ok) {
      match line.split_once(' ') {
        Some(("progress", p)) => {
          let _ = app.emit("export:progress", p.parse::<u32>().unwrap_or(0));
        }
        Some(("done", j)) => {
          result = serde_json::from_str(j).map_err(|e| format!("renderer reply: {e}"));
        }
        Some(("error", e)) => result = Err(e.to_string()),
        _ => {}
      }
    }
    let _ = child.wait();
    result
  })();
  let _ = std::fs::remove_file(&path);
  result
}
