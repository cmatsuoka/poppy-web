import wasmUrl from '../../build/poppy.wasm?url';
import workletUrl from './worklet.ts?worker&url';
import {
  INITIAL_PANEL_STATE,
  INSTR_CYMBAL_1,
  INSTR_CYMBAL_2,
  type Bank,
  type EngineCommand,
  type EngineEvent,
  type PanelState,
  type PatternSource,
  type PatternView,
  type UserPattern,
} from './protocol';

const Q16 = 65536;
const FALLBACK_SAMPLE_RATE = 48000;

/**
 * The peak of the constant noise floor added to the output.
 *
 * This is a workaround for certain USB speakers, the JBL Quantum Duo in
 * particular: they keep a noise gate on their input and cut quiet passages,
 * or a soft instrument that plays alone. A constant, inaudible noise floor keeps the
 * gate open. Uniform noise at this peak has an RMS of about 0.001, which is
 * -60 dBFS: far below anything the machine plays, and below the hearing
 * threshold at any sane listening volume. The noise is deliberate; do not
 * remove it without checking the gate bug on those speakers.
 */
const GATE_NOISE_AMPLITUDE = 0.00173;
const GATE_NOISE_SECONDS = 2;
/** How long the floor takes to fade in or out, so it never clicks. */
const GATE_NOISE_FADE = 0.02;
/**
 * How long the context keeps running after the last sound, so a command that
 * was just posted is handled before the render thread is parked, and how
 * often the park check comes back while the machine is idle. The cut does
 * not have to be immediate: what must not happen is an idle context staying
 * awake for good, so the check never gives up — a check that went off while
 * a wake was still on its way, or a context that was woken behind the
 * panel's back, is parked again on the next turn.
 */
const IDLE_SUSPEND_DELAY = 1000;

interface Settings {
  tempo: number;
  volume: number;
  balance: number;
  instrGain: number[];
  /** The gain an accented column is played at, Q16. */
  accentGain: number;
  /** The place of every instrument in the stereo field, Q16. */
  instrPan: number[];
  /** The tuning of an instrument, as a multiplier of its factory pitch, Q16. */
  instrTune: number[];
  /** The decay of an instrument, as a multiplier of its factory decay, Q16. */
  instrDecay: number[];
  /** The center of the band-pass of an instrument, in Hz. */
  instrCutoff: number[];
  /** The corner of the noise high-pass of an instrument, in Hz. */
  instrHighpass: number[];
  /** The reverb send of an instrument, Q16. */
  instrFxSend: number[];
}

/**
 * The Web Audio worklet is only exposed in a secure context, and a few
 * browsers still hide it behind a flag. Check for that before the engine
 * tries to build a node, so the panel can say what is actually wrong
 * instead of failing with a bare "cannot read addModule".
 */
function workletUnavailableReason(): string | null {
  if (typeof AudioWorkletNode === 'undefined') {
    return 'this browser does not support the Web Audio worklet';
  }
  if (!window.isSecureContext) {
    return 'the Web Audio worklet needs a secure context — open the app on http://localhost:5173 or over HTTPS';
  }
  return null;
}

function defaultSettings(): Settings {
  const instrGain = Array.from({ length: 15 }, () => Q16);
  instrGain[12] = Q16 / 2;
  instrGain[13] = Q16 / 2;
  instrGain[14] = Q16 / 2;
  // The cut-offs the engine comes up with: 3626 Hz for the snare 1,
  // 2400 Hz for the snare 2 and 10 kHz for the hi-hat. The voices
  // without a cut-off carry a zero.
  const instrCutoff = Array.from({ length: 15 }, () => 0);
  instrCutoff[1] = 3626;
  instrCutoff[2] = 2400;
  instrCutoff[8] = 10000;
  // The high-passes the engine comes up with: 1800 Hz for cymbal 1 and
  // 1400 Hz for cymbal 2, the factory corners of their noise filter. The
  // voices without a settable high-pass carry a zero.
  const instrHighpass = Array.from({ length: 15 }, () => 0);
  instrHighpass[INSTR_CYMBAL_1] = 1800;
  instrHighpass[INSTR_CYMBAL_2] = 1400;
  return {
    tempo: 120,
    // Mid-position on the volume fader maps to panel value 2.0, which the
    // engine turns into a master gain of 1.0 via its fixed 0.5 factor.
    volume: 2 * Q16,
    balance: Q16 / 2,
    instrGain,
    // The engine's own accent gain: 1.2 times the level of a column that
    // is not accented.
    accentGain: Math.round((6 * Q16) / 5),
    // Every instrument stands in the center of the stereo field.
    instrPan: Array.from({ length: 15 }, () => Q16 / 2),
    // The factory pitch of every instrument.
    instrTune: Array.from({ length: 15 }, () => Q16),
    // The factory decay of every instrument.
    instrDecay: Array.from({ length: 15 }, () => Q16),
    instrCutoff,
    instrHighpass,
    // No instrument sends to the reverb when the machine comes up.
    instrFxSend: Array.from({ length: 15 }, () => 0),
  };
}

export class PoppyEngine {
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private gateNoise: AudioBufferSourceNode | null = null;
  private gateNoiseGain: GainNode | null = null;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the worklet last reported that the machine makes a sound. */
  private sounding = false;
  /**
   * Whether the sequencer is under the external step clock. While it is,
   * the tempo setting is completely ignored: the machine plays at the
   * pace of the clock's pulses, and nothing may leave the sentinel tempo
   * behind the sync's back.
   */
  private externalClockOn = false;
  private starting: Promise<void> | null = null;
  private panelState: PanelState = { ...INITIAL_PANEL_STATE };
  private settings = defaultSettings();
  private panelListeners = new Set<(state: PanelState, audioTime: number) => void>();
  private errorListeners = new Set<(message: string) => void>();
  private pending: EngineCommand[] = [];
  private patternRequests = new Map<
    string,
    { resolve: (view: PatternView) => void; reject: (reason: Error) => void }
  >();
  private patternCache = new Map<string, PatternView>();
  private patternPending = new Map<string, Promise<PatternView>>();
  private userPatternRequests = new Map<
    number,
    { resolve: (pattern: UserPattern) => void; reject: (reason: Error) => void }
  >();
  private userPatternPending = new Map<number, Promise<UserPattern>>();
  // A missing worklet is not something a retry can fix, so the failure is
  // latched and the engine stops trying to build a node.
  private fatal: Error | null = null;

  constructor() {
    const unsupported = workletUnavailableReason();
    if (unsupported !== null) {
      this.fatal = new Error(unsupported);
    }
  }

  /**
   * Why the engine cannot run at all, if that is the case. The panel shows
   * this before anything is pressed, so a browser or an address that can
   * never play is obvious right away.
   */
  get unavailable(): string | null {
    return this.fatal?.message ?? null;
  }

  get panel(): PanelState {
    return this.panelState;
  }

  get running(): boolean {
    return this.panelState.running;
  }

  get tempo(): number {
    return this.settings.tempo;
  }

  /** The rate the engine renders at. */
  get sampleRate(): number {
    return this.context?.sampleRate ?? FALLBACK_SAMPLE_RATE;
  }

  onPanel(listener: (state: PanelState, audioTime: number) => void): () => void {
    this.panelListeners.add(listener);
    return () => {
      this.panelListeners.delete(listener);
    };
  }

  onError(listener: (message: string) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    await this.ensure();
    this.cancelIdleSuspend();
    this.setGateNoise(true);
    this.post({ type: 'start' });
    // The context may still be held back by the autoplay policy; the resume
    // promise then stays pending until a gesture unlocks the context.
    void this.resume();
  }

  /**
   * Build the audio graph while the page is loading.
   *
   * Creating the context, loading the worklet and compiling the engine
   * binary takes a moment, and none of it has to wait for the user: the
   * first press on START then only has to wake the context up. The engine
   * still works without this call, the first command would just build
   * everything first.
   */
  async init(): Promise<void> {
    try {
      await this.ensure();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error : new Error(String(error));
      this.emitError(reason.message);
      this.rejectAllPatternRequests(reason);
    }
  }

  stop(): void {
    this.post({ type: 'stop' });
    // Port messages are only delivered while the context renders, so a
    // stop that arrives while the render thread is parked would sit in the
    // queue unheard. Waking here also gives the idle poll a turn right
    // away; the check now watches the transport state as well.
    this.wake();
  }

  select(bank: Bank, buttons: number): void {
    this.setGateNoise(true);
    this.post({ type: 'select', bank, buttons });
    this.wake();
  }

  trigger(instrument: number, down: boolean): void {
    if (down) {
      this.setGateNoise(true);
    }
    this.post({
      type: 'trigger',
      instrument,
      velocity: down ? 127 : 0,
    });
    this.wake();
  }

  /**
   * The setters of the engine settings: the tempo, the master levels and
   * the sound of every instrument.
   *
   * Each one posts its command alone, without a wake: the settings are
   * taken the next time the engine renders, and a parked context stays
   * parked. Waking on every knob turn lit the tab's playing-audio flag for
   * a second over a machine that was stopped. The settings only matter
   * while something plays, and the next start carries them over in order.
   */
  setTempo(bpm: number): void {
    if (this.externalClockOn) {
      // The sync is on and the machine plays at the pace of the clock's
      // pulses: the tempo setting is completely ignored.
      return;
    }
    this.settings.tempo = Math.min(240, Math.max(1, Math.round(bpm)));
    this.post({ type: 'tempo', bpm: this.settings.tempo });
  }

  /**
   * Point the sequencer at the external step clock, or hand the tempo
   * back to the knob.
   *
   * On: the engine takes the sentinel tempo of (0, 0) — its playhead
   * stands still until a MIDI timing clock pulse arrives, and every step
   * of the pattern is then issued at the pulse the clock sent. The
   * pattern position becomes a count of received pulses, so a follower
   * cannot drift against the clock its tempo is not asked for any more.
   *
   * Off: the given tempo — the value the tempo knob points at — is put
   * back, and the engine advances on its own clock again, from wherever
   * the clock-driven steps left the playhead.
   */
  setExternalClock(on: boolean, bpm: number): void {
    this.externalClockOn = on;
    this.post({ type: 'externalClock', on, bpm: on ? undefined : bpm });
  }

  /**
   * One timing clock pulse of an external MIDI clock: the worklet counts
   * it and issues the engine's next step as it arrives, the moment it
   * arrives.
   *
   * The pulse is posted alone, without a wake: the machine that follows a
   * clock is running, so the worklet takes it on its next message drain,
   * and an armed machine that waits sits parked - its steps begin when
   * the clock's start wakes the machine.
   */
  midiPulse(): void {
    this.post({ type: 'midiPulse' });
  }

  setVolume(value: number): void {
    this.settings.volume = value;
    this.post({ type: 'volume', value });
  }

  setBalance(value: number): void {
    this.settings.balance = value;
    this.post({ type: 'balance', value });
  }

  /**
   * Instrument gains range from 0.0x to 2.0x.
   *
   * 1.0x corresponds to the default levels in classic mode (Q16 65536).
   */
  setInstrumentGain(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrGain.length) {
      return;
    }
    this.settings.instrGain[instrument] = value;
    this.post({ type: 'instrGain', instrument, value });
  }

  /**
   * The place of an instrument in the stereo field, Q16.
   *
   * Zero is hard left, 65536 is hard right and 32768 - the place every
   * instrument comes up in - is the center of the field.
   */
  setInstrumentPan(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrPan.length) {
      return;
    }
    this.settings.instrPan[instrument] = value;
    this.post({ type: 'instrPan', instrument, value });
  }

  /**
   * The tuning of an instrument, as a multiplier of its factory pitch, Q16.
   *
   * 65536 is the factory pitch, 32768 is an octave down and 131072 an
   * octave up. The engine takes the tuning of every instrument, and a note
   * that is sounding retunes from the next sample.
   */
  setInstrumentTune(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrTune.length) {
      return;
    }
    this.settings.instrTune[instrument] = value;
    this.post({ type: 'instrTune', instrument, value });
  }

  /**
   * The decay of an instrument, as a multiplier of its factory decay, Q16.
   *
   * 65536 is the factory decay: the voice rings as long as it does on the
   * machine. The engine takes the multiplier for the snare 1, the snare 2
   * and the hi-hat, and ignores it for every other instrument.
   */
  setInstrumentDecay(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrDecay.length) {
      return;
    }
    this.settings.instrDecay[instrument] = value;
    this.post({ type: 'instrDecay', instrument, value });
  }

  /** The center of the band-pass of an instrument, in Hz. */
  setInstrumentCutoff(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrCutoff.length) {
      return;
    }
    this.settings.instrCutoff[instrument] = value;
    this.post({ type: 'instrCutoff', instrument, value });
  }

  /**
   * The corner of the noise high-pass of an instrument, in Hz.
   *
   * The engine takes the high-pass for the two cymbals, whose band-pass
   * is fixed, and ignores it for every other instrument.
   */
  setInstrumentHighpass(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrHighpass.length) {
      return;
    }
    this.settings.instrHighpass[instrument] = value;
    this.post({ type: 'instrHighpass', instrument, value });
  }

  /** The reverb send of an instrument, Q16. */
  setInstrumentFxSend(instrument: number, value: number): void {
    if (instrument < 0 || instrument >= this.settings.instrFxSend.length) {
      return;
    }
    this.settings.instrFxSend[instrument] = value;
    this.post({ type: 'instrFxSend', instrument, value });
  }

  /**
   * The gain an accented column of a user pattern is played at, Q16.
   * 65536 is 1.0, and the engine starts at 1.2.
   */
  setAccentGain(value: number): void {
    this.settings.accentGain = value;
    this.post({ type: 'accentGain', value });
  }

  /**
   * The view of a selection: the grid of the cycle, every voice of it.
   *
   * The engine composes the selection, so the panel does not have to know
   * that the notes are OR-ed together, that the masks are AND-ed, or that
   * the shared percussion layer plays with every factory rhythm. The same
   * call serves a selection of one rhythm and a selection of several.
   */
  getPattern(bank: Bank, buttons: number): Promise<PatternView> {
    const key = `${bank}:${buttons}`;
    const cached = this.patternCache.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    const inflight = this.patternPending.get(key);
    if (inflight !== undefined) {
      return inflight;
    }

    const request = new Promise<PatternView>((resolve, reject) => {
      this.patternRequests.set(key, { resolve, reject });
      this.post({ type: 'pattern', bank, buttons });
      this.wake();
    })
      .then((view) => {
        this.patternCache.set(key, view);
        this.patternPending.delete(key);
        return view;
      })
      .catch((error: unknown) => {
        this.patternPending.delete(key);
        throw error;
      });

    this.patternPending.set(key, request);
    return request;
  }

  /**
   * Point the sequencer at the factory rhythms or at the user slots.
   *
   * The switch is immediate: the selection keeps its meaning and is read
   * against the other set of patterns.
   */
  setSource(source: PatternSource): void {
    this.post({ type: 'source', source });
    // The patterns the card shows are the ones of the new source.
    this.patternCache.clear();
    this.wake();
  }

  /** Read a user pattern slot back from the engine. */
  getUserPattern(index: number): Promise<UserPattern> {
    const inflight = this.userPatternPending.get(index);
    if (inflight !== undefined) {
      return inflight;
    }

    const request = new Promise<UserPattern>((resolve, reject) => {
      this.userPatternRequests.set(index, { resolve, reject });
      this.post({ type: 'userPatternRequest', index });
      this.wake();
    })
      .then((pattern) => {
        this.userPatternPending.delete(index);
        return pattern;
      })
      .catch((error: unknown) => {
        this.userPatternPending.delete(index);
        throw error;
      });

    this.userPatternPending.set(index, request);
    return request;
  }

  /** Write a user pattern into a slot of the engine. */
  setUserPattern(index: number, pattern: UserPattern): void {
    this.post({ type: 'userPattern', index, pattern });
    // A pattern that changed is not in the cache any more.
    this.patternCache.clear();
    this.wake();
  }

  async dispose(): Promise<void> {
    this.cancelIdleSuspend();
    this.gateNoise?.stop();
    this.gateNoise?.disconnect();
    this.gateNoise = null;
    this.gateNoiseGain?.disconnect();
    this.gateNoiseGain = null;
    this.node?.disconnect();
    this.node = null;
    const context = this.context;
    this.context = null;
    if (context !== null) {
      await context.close();
    }
  }

  private async ensure(): Promise<void> {
    if (this.fatal !== null) {
      throw this.fatal;
    }

    if (this.node !== null) {
      return;
    }

    if (this.starting !== null) {
      return this.starting;
    }

    this.starting = this.createNode();

    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async createNode(): Promise<void> {
    const unsupported = workletUnavailableReason();
    if (unsupported !== null) {
      this.fatal = new Error(unsupported);
      throw this.fatal;
    }

    const context = new AudioContext({ latencyHint: 'interactive' });
    const worklet: AudioWorklet | undefined = context.audioWorklet;
    if (worklet === undefined) {
      await context.close();
      this.fatal = new Error('this browser does not expose the Web Audio worklet');
      throw this.fatal;
    }

    try {
      const [bytes] = await Promise.all([
        fetch(wasmUrl).then(async (response) => {
          if (!response.ok) {
            throw new Error(`wasm request failed (${response.status})`);
          }
          return response.arrayBuffer();
        }),
        worklet.addModule(workletUrl),
      ]);

      // The binary is compiled here, in the main thread. A worklet may not
      // compile a module while its global scope is still initialising, and
      // a compiled module can be handed over to it as it is.
      const wasmModule = await WebAssembly.compile(bytes);

      const node = this.createWorkletNode(context, wasmModule, bytes);

      node.port.onmessage = (event: MessageEvent<EngineEvent>) => {
        this.handleEvent(event.data);
      };
      node.addEventListener('processorerror', () => {
        this.emitError('the audio processor stopped unexpectedly');
      });

      node.connect(context.destination);
      this.gateNoise = this.createGateNoise(context);
      this.gateNoiseGain = context.createGain();
      // The floor is silent until the machine sounds: a running context that
      // only emits zeros still makes the browser mark the tab as playing
      // audio, and the workaround is only needed while something plays.
      this.gateNoiseGain.gain.value = 0;
      this.gateNoise.connect(this.gateNoiseGain);
      this.gateNoiseGain.connect(context.destination);
      this.gateNoise.start();
      this.context = context;
      this.node = node;
      this.applySettings();
      for (const command of this.pending) {
        node.port.postMessage(command);
      }
      this.pending.length = 0;
      // The context starts on its own once the page has been activated. The
      // resume is not awaited: the autoplay policy may hold it back until a
      // gesture happens, and the engine has to stay usable in the meantime.
      void this.resume();
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  /**
   * Build the constant noise floor that keeps a speaker's noise gate open.
   *
   * The samples are generated once, by the browser, into a looping buffer:
   * the hardware plays them from then on, so the worklet and the main thread
   * spend no work per sample on the workaround.
   */
  private createGateNoise(context: AudioContext): AudioBufferSourceNode {
    const frames = Math.ceil(context.sampleRate * GATE_NOISE_SECONDS);
    const buffer = context.createBuffer(1, frames, context.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < frames; index += 1) {
      samples[index] = (Math.random() * 2 - 1) * GATE_NOISE_AMPLITUDE;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    return source;
  }

  /**
   * Open or close the speaker-gate noise floor.
   *
   * The floor is only needed while the machine sounds. An idle machine
   * falls silent and its context is parked (see `scheduleIdleSuspend()`),
   * so nothing reports the tab as playing audio. The fade reaches zero
   * exactly, which a time-constant approach would not.
   */
  private setGateNoise(on: boolean): void {
    const gain = this.gateNoiseGain;
    const context = this.context;
    if (gain === null || context === null) {
      return;
    }
    const now = context.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(on ? 1 : 0, now + GATE_NOISE_FADE);
  }

  /**
   * Build the worklet node.
   *
   * The compiled module is the fast way in: the worklet only has to
   * instantiate it, and the engine is ready right away. Browsers that
   * cannot hand a compiled module over to the worklet get the bytes
   * instead, and the worklet compiles them itself.
   */
  private createWorkletNode(
    context: AudioContext,
    wasmModule: WebAssembly.Module,
    bytes: ArrayBuffer,
  ): AudioWorkletNode {
    const options: AudioWorkletNodeOptions = {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    };

    try {
      return new AudioWorkletNode(context, 'poppy-processor', {
        ...options,
        processorOptions: { wasmModule },
      });
    } catch {
      return new AudioWorkletNode(context, 'poppy-processor', {
        ...options,
        processorOptions: { wasmBinary: bytes.slice(0) },
      });
    }
  }

  private async resume(): Promise<void> {
    const context = this.context;
    if (context === null) {
      return;
    }
    if (context.state !== 'running') {
      try {
        await context.resume();
      } catch {
        // A closed context cannot be resumed; the transport stays silent.
        return;
      }
      // The worklet has spent the idle time without rendering, so the sound
      // state it last reported can be behind what the machine does from
      // here: ask it to re-report after the next render, so the gate and
      // the park follow what actually sounds.
      this.post({ type: 'sync' });
    }
    // A context that runs without producing a sound still makes the browser
    // mark the tab as playing audio, so an idle context is parked again.
    this.scheduleIdleSuspend();
  }

  /**
   * Park the render thread while the machine is idle.
   *
   * A running AudioContext keeps the tab marked as playing audio even when
   * every sample it renders is zero, which is why the gate noise being
   * silent is not enough. Suspending the context stops the rendering
   * altogether: the browser drops the audio indicator and the audio thread
   * spends nothing on an idle machine. A command or a gesture wakes it up
   * again through `resume()`.
   */
  private scheduleIdleSuspend(): void {
    if (this.sounding) {
      return;
    }
    this.cancelIdleSuspend();
    // The delay is what gives a command that was just posted the time to
    // be handled: parking before it was read parks the answer with it.
    this.idleSuspendTimer = setTimeout(this.parkCheck, IDLE_SUSPEND_DELAY);
  }

  /**
   * One turn of the park check.
   *
   * The check never gives up on an idle machine: as long as the context is
   * there, it comes back every period. The park waits for two answers at
   * once — the worklet's report of silence and the engine saying the
   * transport is stopped — because the two can be behind each other while
   * they converge, and a machine that reads as running but sits parked is
   * stranded forever when only one of them is asked. The repeated look
   * parks a context that was woken behind the panel's back as well.
   */
  private readonly parkCheck = (): void => {
    const context = this.context;
    if (context === null || context.state === 'closed') {
      // The end of the machine stops the check.
      return;
    }
    // A woken context keeps getting the look: when the machine sounds or
    // the engine reports a running transport, the timer is left alone and
    // the next turn comes back — so even a sound report that got lost on
    // its way cannot leave the context awake for good.
    this.idleSuspendTimer = setTimeout(this.parkCheck, IDLE_SUSPEND_DELAY);
    if (this.sounding || this.panelState.running) {
      return;
    }
    if (context.state === 'running') {
      void context.suspend().catch(() => {
        // The context may have been closed in the meantime.
      });
    }
  };

  private cancelIdleSuspend(): void {
    if (this.idleSuspendTimer !== null) {
      clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private applySettings(): void {
    this.post({ type: 'tempo', bpm: this.settings.tempo });
    this.post({ type: 'volume', value: this.settings.volume });
    this.post({ type: 'balance', value: this.settings.balance });
    this.settings.instrGain.forEach((value, instrument) => {
      this.post({ type: 'instrGain', instrument, value });
    });
    this.post({ type: 'accentGain', value: this.settings.accentGain });
    this.settings.instrPan.forEach((value, instrument) => {
      this.post({ type: 'instrPan', instrument, value });
    });
    this.settings.instrTune.forEach((value, instrument) => {
      this.post({ type: 'instrTune', instrument, value });
    });
    this.settings.instrDecay.forEach((value, instrument) => {
      this.post({ type: 'instrDecay', instrument, value });
    });
    this.settings.instrCutoff.forEach((value, instrument) => {
      this.post({ type: 'instrCutoff', instrument, value });
    });
    this.settings.instrHighpass.forEach((value, instrument) => {
      this.post({ type: 'instrHighpass', instrument, value });
    });
    this.settings.instrFxSend.forEach((value, instrument) => {
      this.post({ type: 'instrFxSend', instrument, value });
    });
  }

  private post(command: EngineCommand): void {
    if (this.node !== null) {
      this.node.port.postMessage(command);
      return;
    }
    this.pending.push(command);
  }

  /**
   * Bring the engine to life for work whose answer has to come back now.
   *
   * Only the paths that do — the transport, the selections, the reads of
   * patterns and user slots — call this. The setters of settings post
   * alone, so a machine that is stopped and parked stays parked instead of
   * the tab being marked as playing audio for a second on every knob turn.
   *
   * A control that is moved is a user gesture: it may bring a context that
   * the browser suspended back to life.
   */
  private wake(): void {
    void this.ensure().catch((error: unknown) => {
      const reason = error instanceof Error ? error : new Error(String(error));
      this.emitError(reason.message);
      this.rejectAllPatternRequests(reason);
    });
    // A control that is moved is a user gesture: it may bring a context
    // that the browser suspended back to life.
    void this.resume();
  }

  private handleEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'ready':
        break;
      case 'panel':
        this.panelState = event.state;
        for (const listener of this.panelListeners) {
          listener(this.panelState, event.audioTime);
        }
        break;
      case 'pattern': {
        // The answer carries the selection it belongs to, so a request that
        // is overtaken by another one still finds its own answer.
        const key = `${event.bank}:${event.buttons}`;
        const handlers = this.patternRequests.get(key);
        if (handlers !== undefined) {
          this.patternRequests.delete(key);
          handlers.resolve(event.view);
        }
        break;
      }
      case 'userPattern': {
        const handlers = this.userPatternRequests.get(event.index);
        if (handlers !== undefined) {
          this.userPatternRequests.delete(event.index);
          handlers.resolve(event.pattern);
        }
        break;
      }
      case 'sounding':
        this.sounding = event.on;
        this.setGateNoise(event.on);
        if (event.on) {
          // The parking timer may have gone off between a resume and this
          // report: the machine had started, but the timer did not know.
          // Waking the context here unparks it, and the machine follows.
          // The timer itself is left running: the park check keeps its beat
          // and skips the machine that sounds, so a sound report that got
          // lost on its way cannot strand a stopped machine awake.
          void this.resume();
        } else {
          this.scheduleIdleSuspend();
        }
        break;
      case 'error': {
        this.emitError(event.message);
        this.rejectAllPatternRequests(new Error(event.message));
        break;
      }
    }
  }

  private emitError(message: string): void {
    for (const listener of this.errorListeners) {
      listener(message);
    }
  }

  private rejectAllPatternRequests(reason: Error): void {
    for (const handlers of this.patternRequests.values()) {
      handlers.reject(reason);
    }
    this.patternRequests.clear();
    for (const handlers of this.userPatternRequests.values()) {
      handlers.reject(reason);
    }
    this.userPatternRequests.clear();
  }
}
