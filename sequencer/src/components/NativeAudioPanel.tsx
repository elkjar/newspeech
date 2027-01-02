// Native audio settings — device picker + per-channel test tones.
// The cpal device auto-opens on app launch from persisted settings
// (see initNativeAudio in nativeEngine.ts), so this panel is purely
// for "change device", "tweak buffer/SR", or "verify channel routing".
// Every selector change immediately re-applies the device config and
// persists it.

import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  listOutputDevices,
  outputChannelNames,
  applyOutputDeviceConfig,
  setTestTone,
  readPersistedNativeAudioSettings,
  getReportedChannelCount,
  subscribeReportedChannelCount,
  getAudioStatus,
  type NativeDeviceInfo,
} from '../audio/nativeEngine';
import { useSequencerStore, type TrackOutput } from '../state/store';
import { switchClass } from './FullScreenDialog';
import { channelLabel, pairLabel } from './channelLabel';

const COMMON_BUFFER_SIZES = [64, 128, 256, 512, 1024];

// Renders two columns of the settings page: the device and its test tones
// with `deviceExtra` under them, then mix routing with `routingExtra` under it.
export function NativeAudioPanel({
  columnClass,
  deviceExtra,
  routingExtra,
}: {
  columnClass: string;
  deviceExtra?: React.ReactNode;
  routingExtra?: React.ReactNode;
}) {
  const [devices, setDevices] = useState<NativeDeviceInfo[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [selectedDevice, setSelectedDevice] = useState<string>('');
  const [channels, setChannels] = useState<number>(2);
  // 0 until the engine reports its actual running rate (audio_status)
  // or a device is selected — never a hardcoded fallback rate.
  const [sampleRate, setSampleRate] = useState<number>(0);
  const [bufferSize, setBufferSize] = useState<number>(0);
  const [activeToneChannel, setActiveToneChannel] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reportedChannels = useSyncExternalStore(
    subscribeReportedChannelCount,
    getReportedChannelCount,
  );

  const refreshDevices = async () => {
    setLoadingDevices(true);
    setError(null);
    try {
      const list = await listOutputDevices();
      setDevices(list);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoadingDevices(false);
    }
  };

  // On mount, fetch device list + read whatever the auto-open chose
  // (or fallback to persisted / system default) so the controls show
  // the live state instead of stale UI defaults. Sample rate comes
  // from the running engine (audio_status), not persistence — the
  // device's native rate is the source of truth.
  useEffect(() => {
    void refreshDevices();
    const persisted = readPersistedNativeAudioSettings();
    if (persisted.deviceName) setSelectedDevice(persisted.deviceName);
    if (persisted.channels) setChannels(persisted.channels);
    if (persisted.bufferSize !== undefined) setBufferSize(persisted.bufferSize);
    void getAudioStatus()
      .then((s) => {
        if (s.sampleRate > 0) setSampleRate(s.sampleRate);
      })
      .catch(() => {
        /* engine not open yet — picker will fill in when device loads */
      });
  }, []);

  const current = devices.find((d) => d.name === selectedDevice);

  const [channelNames, setChannelNames] = useState<string[]>([]);
  const currentName = current?.name;
  const currentMax = current?.maxOutputChannels ?? 0;
  useEffect(() => {
    setChannelNames([]);
    if (!currentName) return;
    let stale = false;
    void outputChannelNames(currentName, currentMax)
      .then((names) => !stale && setChannelNames(names))
      .catch((err) => console.warn('[channel names]', err));
    return () => {
      stale = true;
    };
  }, [currentName, currentMax]);

  // If audio_status didn't fill in a running rate (engine not open at
  // mount), backfill from the selected device's native default once
  // devices have loaded. Still no hardcoded 44.1/48 fallback — only
  // the device's own reported rate.
  useEffect(() => {
    if (sampleRate > 0) return;
    if (current?.defaultSampleRate) setSampleRate(current.defaultSampleRate);
  }, [sampleRate, current?.defaultSampleRate]);

  // Apply + persist whenever the user changes a selector. Wrapped so
  // every onChange handler can fire-and-forget.
  const apply = (overrides: {
    deviceName?: string;
    channels?: number;
    sampleRate?: number;
    bufferSize?: number;
  }) => {
    const config = {
      deviceName: overrides.deviceName ?? selectedDevice,
      channels: overrides.channels ?? channels,
      sampleRate: overrides.sampleRate ?? sampleRate,
      bufferSize: overrides.bufferSize ?? bufferSize,
    };
    if (!config.deviceName) return;
    // sampleRate=0 means we haven't learned the device's native rate
    // yet (audio_status race window before devices load). Skip the
    // open — the engine's already running and the panel will sync on
    // the next render once defaultSampleRate is known.
    if (!config.sampleRate) return;
    setError(null);
    void applyOutputDeviceConfig({
      deviceName: config.deviceName,
      channels: config.channels,
      sampleRate: config.sampleRate,
      bufferSize: config.bufferSize > 0 ? config.bufferSize : undefined,
    }).catch((err) => {
      setError(String(err));
    });
  };

  const onPickDevice = (name: string) => {
    setSelectedDevice(name);
    // When switching device, always adopt the new device's native
    // sample rate — that's what "detected from the device" means.
    // Channels stay sticky unless the new device can't carry the
    // current count.
    const dev = devices.find((d) => d.name === name);
    let newChannels = channels;
    let newSampleRate = sampleRate;
    if (dev) {
      if (channels > dev.maxOutputChannels) {
        newChannels = dev.maxOutputChannels;
        setChannels(newChannels);
      }
      newSampleRate =
        dev.defaultSampleRate || dev.supportedSampleRates[0] || sampleRate;
      if (newSampleRate !== sampleRate) setSampleRate(newSampleRate);
    }
    apply({ deviceName: name, channels: newChannels, sampleRate: newSampleRate });
  };

  const onChannels = (n: number) => {
    const clamped = Math.max(1, Math.min(current?.maxOutputChannels ?? 32, n));
    setChannels(clamped);
    apply({ channels: clamped });
  };
  const onSampleRate = (sr: number) => {
    setSampleRate(sr);
    apply({ sampleRate: sr });
  };
  const onBufferSize = (bs: number) => {
    setBufferSize(bs);
    apply({ bufferSize: bs });
  };

  const handleToneToggle = async (ch: number) => {
    try {
      if (activeToneChannel === ch) {
        await setTestTone(null);
        setActiveToneChannel(null);
      } else {
        await setTestTone(ch, 440);
        setActiveToneChannel(ch);
      }
    } catch (err) {
      setError(String(err));
    }
  };

  const isOpen = reportedChannels > 0;
  const activeChannels = isOpen ? reportedChannels : channels;

  return (
    <>
    <div className={columnClass}>
      <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[11px] uppercase tracking-widest text-white/55">audio device</span>
        <button
          type="button"
          onClick={() => void refreshDevices()}
          disabled={loadingDevices}
          className={
            loadingDevices
              ? 'px-2 py-0.5 text-[10px] uppercase tracking-widest border border-white/10 text-white/20'
              : 'px-2 py-0.5 text-[10px] uppercase tracking-widest border border-white/15 text-white/60 hover:text-white hover:border-white transition-colors'
          }
        >
          {loadingDevices ? 'loading…' : 'rescan'}
        </button>
      </div>
      <select
        value={selectedDevice}
        onChange={(e) => onPickDevice(e.target.value)}
        className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px]"
      >
        {devices.length === 0 && <option value="">— no devices —</option>}
        {devices.map((d) => (
          <option key={d.name} value={d.name}>
            {d.isDefault ? `★ ${d.name}` : d.name} — {d.maxOutputChannels}ch
            {d.defaultSampleRate ? ` · ${d.defaultSampleRate} Hz` : ''}
          </option>
        ))}
      </select>

      <div className="grid grid-cols-3 gap-3 mt-2">
        <Field label="channels">
          <input
            type="number"
            min={1}
            max={current?.maxOutputChannels ?? 32}
            value={channels}
            onChange={(e) => onChannels(parseInt(e.target.value, 10) || 1)}
            className="w-full bg-transparent border border-white/15 text-white/90 text-[12px] px-2 h-[28px]"
          />
          {current && (
            <div className="text-[10px] text-white/40">max {current.maxOutputChannels}</div>
          )}
        </Field>
        <Field label="sample rate">
          <select
            value={sampleRate}
            onChange={(e) => onSampleRate(parseInt(e.target.value, 10))}
            className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px]"
          >
            {(current?.supportedSampleRates ?? [44100, 48000, 96000]).map((sr) => (
              <option key={sr} value={sr}>
                {sr} Hz
              </option>
            ))}
          </select>
        </Field>
        <Field label="buffer">
          <select
            value={bufferSize}
            onChange={(e) => onBufferSize(parseInt(e.target.value, 10))}
            className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px]"
          >
            <option value={0}>default</option>
            {COMMON_BUFFER_SIZES.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
          {current?.minBufferSize !== null && current?.maxBufferSize !== null && current && (
            <div className="text-[10px] text-white/40">
              dev range {current.minBufferSize}–{current.maxBufferSize}
            </div>
          )}
        </Field>
      </div>

      <div className="text-[11px] text-white/60 font-mono mt-1">
        {isOpen
          ? `running · ${reportedChannels}ch`
          : 'device not open'}
      </div>

      {error && <div className="text-[11px] text-white font-mono">{error}</div>}
      </div>

      <div className="flex flex-col gap-1">
        <div className="text-[11px] uppercase tracking-widest text-white/55">test tone (440 hz)</div>
        <div className="flex flex-wrap gap-1 mt-1">
          {Array.from({ length: activeChannels }).map((_, i) => {
            const active = activeToneChannel === i;
            return (
              <button
                key={i}
                type="button"
                disabled={!isOpen}
                onClick={() => handleToneToggle(i)}
                className={
                  !isOpen
                    ? 'min-w-[36px] px-2 py-1 text-[11px] uppercase tracking-widest border border-white/10 text-white/20'
                    : active
                      ? 'min-w-[36px] px-2 py-1 text-[11px] uppercase tracking-widest border border-white text-white bg-white/10'
                      : 'min-w-[36px] px-2 py-1 text-[11px] uppercase tracking-widest border border-white/15 text-white/60 hover:text-white hover:border-white transition-colors'
                }
                title={`play a sine on channel ${channelLabel(channelNames, i)}, to check the routing`}
              >
                {i + 1}
              </button>
            );
          })}
        </div>
      </div>
      {deviceExtra}
    </div>
    <div className={columnClass}>
      <MixRoutingSection
        nativeChannels={activeChannels}
        maxChannels={Math.max(activeChannels, current?.maxOutputChannels ?? 0)}
        onNeedChannels={onChannels}
        names={channelNames}
        isOpen={isOpen}
      />
      {routingExtra}
    </div>
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[10px] uppercase tracking-widest text-white/55">{label}</span>
      {children}
    </div>
  );
}

// Mix routing — main output + multi-out + FX bus output + FX bypass.
// Multi-out OFF is the default mode where everything (per-track outputs +
// FX bus) folds to one pair, the main output. Multi-out ON honors per-
// track output assignments and routes the FX wet bus to a dedicated
// channel pair (or mono channel) for stem capture / FOH split.
function MixRoutingSection({
  nativeChannels,
  maxChannels,
  onNeedChannels,
  names,
  isOpen,
}: {
  nativeChannels: number;
  maxChannels: number;
  onNeedChannels: (n: number) => void;
  names: string[];
  isOpen: boolean;
}) {
  const mix = useSequencerStore((s) => s.nativeMix);
  const setNativeMix = useSequencerStore((s) => s.setNativeMix);
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[11px] uppercase tracking-widest text-white/55">mix routing</div>
      <div className="flex items-center gap-3 mt-1">
        <button
          type="button"
          onClick={() => setNativeMix({ multiOut: !mix.multiOut })}
          title="off: everything goes to the main output. on: each track's own output (row settings) and the fx output below"
          className={switchClass(mix.multiOut)}
        >
          {mix.multiOut ? '●' : '○'} multi-out
        </button>
        <button
          type="button"
          onClick={() => setNativeMix({ fxBypass: !mix.fxBypass })}
          className={switchClass(mix.fxBypass)}
          title="bypass the FX chain (pre-master drive + reverb). When bypassed, voices' wet contributions drop to zero, the saturator is skipped, and dry passes through at full level."
        >
          {mix.fxBypass ? '●' : '○'} bypass fx
        </button>
      </div>
      <div className="flex items-center gap-3 mt-2">
        <button
          type="button"
          onClick={() => setNativeMix({ limiter: !mix.limiter })}
          className={switchClass(mix.limiter)}
          title="a brick-wall limiter on every output pair, the last thing before the interface. nothing goes out above the ceiling. adds about 2 ms."
        >
          {mix.limiter ? '●' : '○'} output limiter
        </button>
        <input
          type="number"
          min={-30}
          max={0}
          step={1}
          value={mix.limiterCeilingDb}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) setNativeMix({ limiterCeilingDb: Math.max(-30, Math.min(0, n)) });
          }}
          className="w-16 bg-transparent border border-white/15 px-2 h-[28px] text-[11px] text-white tabular-nums focus:outline-none focus:border-white"
          title="ceiling in dBFS: the loudest level any output can reach"
        />
        <span className="text-[10px] text-white/40">ceiling, dBFS</span>
      </div>
      <div className="flex flex-col gap-1 mt-2">
        <span className="text-[10px] uppercase tracking-widest text-white/55">main output</span>
        <select
          value={String(mix.mainOutput)}
          onChange={(e) => {
            const first = parseInt(e.target.value, 10);
            if (!Number.isFinite(first)) return;
            setNativeMix({ mainOutput: first });
            // The device may be open with fewer channels than it has.
            if (first + 2 > nativeChannels) onNeedChannels(first + 2);
          }}
          disabled={!isOpen || mix.multiOut}
          className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px] disabled:text-white/30"
          title={
            mix.multiOut
              ? 'multi-out is ON — each track has its own output (row settings).'
              : 'which pair of the interface the finished mix plays on.'
          }
        >
          {mainOutputOptions(names, maxChannels, nativeChannels, mix.mainOutput).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1 mt-2">
        <span className="text-[10px] uppercase tracking-widest text-white/55">fx output</span>
        <select
          value={`${mix.fxOutput.stereo ? 's' : 'm'}${mix.fxOutput.firstChannel}`}
          onChange={(e) => {
            const v = e.target.value;
            const stereo = v.startsWith('s');
            const firstChannel = parseInt(v.slice(1), 10);
            if (!Number.isFinite(firstChannel)) return;
            setNativeMix({ fxOutput: { firstChannel, stereo } });
          }}
          disabled={!isOpen || !mix.multiOut}
          className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px] disabled:text-white/30"
          title={
            !mix.multiOut
              ? 'multi-out is OFF — FX bus folds to the main output regardless of this setting.'
              : 'where the reverb wet bus lands when multi-out is ON.'
          }
        >
          {outputOptions(names, nativeChannels, mix.fxOutput).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1 mt-2">
        <span className="text-[10px] uppercase tracking-widest text-white/55">metronome output</span>
        <select
          value={String(mix.metronomeOutput.firstChannel)}
          onChange={(e) => {
            const firstChannel = parseInt(e.target.value, 10);
            if (!Number.isFinite(firstChannel)) return;
            // Metronome is always a single cue channel — mono only.
            setNativeMix({ metronomeOutput: { firstChannel, stereo: false } });
          }}
          disabled={!isOpen || !mix.multiOut}
          className="select-chevron w-full bg-transparent border border-white/15 text-white/90 text-[12px] pl-2 h-[28px] disabled:text-white/30"
          title={
            !mix.multiOut
              ? 'multi-out is OFF — the metronome folds to the main output regardless of this setting.'
              : 'which channel the metronome click lands on when multi-out is ON — pick a dedicated cue channel to keep it out of the main mix.'
          }
        >
          {monoOutputOptions(names, nativeChannels, mix.metronomeOutput.firstChannel).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

// Mirrors the helper in RowPanel.tsx — stereo pairs first, mono
// channels after, with the saved value pinned at the top if it falls
// outside the active device's channel count.
function outputOptions(
  names: string[],
  channels: number,
  current: TrackOutput,
): Array<{ value: string; label: string }> {
  const opts: Array<{ value: string; label: string }> = [];
  for (let i = 0; i + 1 < channels; i += 2) {
    opts.push({ value: `s${i}`, label: pairLabel(names, i) });
  }
  for (let i = 0; i < channels; i++) {
    opts.push({ value: `m${i}`, label: channelLabel(names, i) });
  }
  const currentValue = `${current.stereo ? 's' : 'm'}${current.firstChannel}`;
  if (!opts.some((o) => o.value === currentValue)) {
    opts.unshift({
      value: currentValue,
      label: current.stereo
        ? `${current.firstChannel + 1}-${current.firstChannel + 2}`
        : `${current.firstChannel + 1}`,
    });
  }
  return opts;
}

// Pairs for the main output, up to what the device has. A saved pair it can't
// play right now stays listed, and says where the mix is playing instead.
function mainOutputOptions(
  names: string[],
  maxChannels: number,
  openChannels: number,
  current: number,
): Array<{ value: string; label: string }> {
  const firsts = [0];
  for (let i = 2; i + 1 < maxChannels; i += 2) firsts.push(i);
  if (!firsts.includes(current)) firsts.unshift(current);
  return firsts.map((i) => ({
    value: String(i),
    label:
      i === current && i > 0 && i + 2 > openChannels
        ? `${i + 1}-${i + 2} · not open, playing on 1-2`
        : pairLabel(names, i),
  }));
}

// Mono-only channel list for the metronome cue (always a single channel, so no
// stereo pairs). Value is the bare channel index. Pins the saved channel at the
// top if it falls outside the active device's channel count.
function monoOutputOptions(
  names: string[],
  channels: number,
  current: number,
): Array<{ value: string; label: string }> {
  const opts: Array<{ value: string; label: string }> = [];
  for (let i = 0; i < channels; i++) {
    opts.push({ value: String(i), label: channelLabel(names, i) });
  }
  if (!opts.some((o) => o.value === String(current))) {
    opts.unshift({ value: String(current), label: `${current + 1}` });
  }
  return opts;
}
