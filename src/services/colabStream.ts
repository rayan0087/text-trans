import { type DeepgramStreamCallbacks } from './deepgramStream';

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 4000; // ~250ms at 16kHz

function downsampleToInt16(input: Float32Array, sourceRate: number): Int16Array {
  if (sourceRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const interpolated = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, interpolated));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }

  return out;
}

function toWebSocketBase(baseUrl: string): string {
  const clean = (baseUrl || window.location.origin).trim().replace(/\/+$/, '');
  if (clean.startsWith('https://')) {
    return `wss://${clean.slice('https://'.length)}`;
  }
  if (clean.startsWith('http://')) {
    return `ws://${clean.slice('http://'.length)}`;
  }
  if (clean.startsWith('wss://') || clean.startsWith('ws://')) {
    return clean;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
  return `${protocol}${clean}`;
}

/**
 * Real-Time WebSocket Streaming Service for Google Colab faster-whisper GPU Server
 * Captures browser mic via Web Audio API, downsamples to 16kHz Mono Int16 PCM,
 * and streams frames to `/ws/transcribe`.
 */
export class ColabStreamingService {
  private ws: WebSocket | null = null;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private muteGainNode: GainNode | null = null;
  private pendingSamples: number[] = [];
  private keepAliveInterval: ReturnType<typeof setInterval> | null = null;
  private flushResolve: (() => void) | null = null;
  private isPaused: boolean = false;
  private isActive: boolean = false;
  private callbacks: DeepgramStreamCallbacks;

  constructor(callbacks: DeepgramStreamCallbacks) {
    this.callbacks = callbacks;
  }

  private teardownAudioNodes(): void {
    this.pendingSamples = [];

    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {}
      this.processorNode = null;
    }

    if (this.muteGainNode) {
      try {
        this.muteGainNode.disconnect();
      } catch {}
      this.muteGainNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }

    if (this.audioContext && this.audioContext.state !== 'closed') {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }

  private setupAudioCapture(stream: MediaStream): void {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Browser tidak mendukung Web Audio API.');
    }

    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    const source = audioCtx.createMediaStreamSource(stream);
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);

    // Zero-gain sink keeps onaudioprocess active without playing mic back to speakers
    const muteGain = audioCtx.createGain();
    muteGain.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (!this.isActive || this.isPaused || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }

      const channelData = event.inputBuffer.getChannelData(0);
      const pcm16 = downsampleToInt16(channelData, audioCtx.sampleRate);

      for (let i = 0; i < pcm16.length; i++) {
        this.pendingSamples.push(pcm16[i]);
      }

      while (this.pendingSamples.length >= CHUNK_SAMPLES) {
        const frameSlice = this.pendingSamples.splice(0, CHUNK_SAMPLES);
        const frameBuffer = new Int16Array(frameSlice);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(frameBuffer.buffer);
        }
      }
    };

    source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(audioCtx.destination);

    this.audioContext = audioCtx;
    this.sourceNode = source;
    this.processorNode = processor;
    this.muteGainNode = muteGain;
  }

  public async start(
    baseUrl: string,
    stream: MediaStream,
    language: string = 'id-ID',
    model: string = 'large-v3-turbo'
  ): Promise<boolean> {
    await this.stop();

    const wsBase = toWebSocketBase(baseUrl);
    const langCode = language.startsWith('id') ? 'id' : 'en';
    const params = new URLSearchParams({
      language: langCode,
      model: model || 'large-v3-turbo',
    });
    const wsUrl = `${wsBase}/ws/transcribe?${params.toString()}`;

    return new Promise<boolean>((resolve) => {
      let resolved = false;

      try {
        const ws = new WebSocket(wsUrl);
        this.ws = ws;

        const connectTimeout = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            this.cleanupImmediate();
            this.callbacks.onError('Koneksi WebSocket Colab GPU timeout.');
            resolve(false);
          }
        }, 12000);

        ws.onopen = () => {
          clearTimeout(connectTimeout);
          this.isActive = true;
          this.isPaused = false;

          try {
            this.setupAudioCapture(stream);
          } catch (err: any) {
            this.callbacks.onError(`Gagal memulai audio capture Colab: ${err.message}`);
            this.cleanupImmediate();
            if (!resolved) {
              resolved = true;
              resolve(false);
            }
            return;
          }

          this.keepAliveInterval = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isPaused) {
              this.ws.send(JSON.stringify({ type: 'keepalive' }));
            }
          }, 15000);

          this.callbacks.onStateChange('recording');
          if (!resolved) {
            resolved = true;
            resolve(true);
          }
        };

        ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'interim') {
              const text = (data.text || '').trim();
              if (text) {
                this.callbacks.onInterimTranscript(text);
              }
            } else if (data.type === 'final') {
              const text = (data.text || '').trim();
              if (text) {
                const startSec = typeof data.start === 'number' ? Number(data.start.toFixed(1)) : 0;
                const endSec =
                  typeof data.end === 'number'
                    ? Number(data.end.toFixed(1))
                    : Number((startSec + 1.5).toFixed(1));
                this.callbacks.onInterimTranscript('');
                this.callbacks.onFinalTranscript(text, startSec, endSec);
              }
            } else if (data.type === 'flushed') {
              if (this.flushResolve) {
                const done = this.flushResolve;
                this.flushResolve = null;
                done();
              }
            } else if (data.type === 'error') {
              this.callbacks.onError(data.message || 'Colab Whisper error.');
            }
          } catch {
            // ignore malformed JSON frames
          }
        };

        ws.onerror = () => {
          clearTimeout(connectTimeout);
          if (!resolved) {
            resolved = true;
            this.cleanupImmediate();
            this.callbacks.onError('Gagal terhubung ke WebSocket Colab GPU.');
            resolve(false);
          }
        };

        ws.onclose = () => {
          clearTimeout(connectTimeout);
          if (this.flushResolve) {
            const done = this.flushResolve;
            this.flushResolve = null;
            done();
          }
          if (!resolved) {
            resolved = true;
            this.cleanupImmediate();
            this.callbacks.onError('Koneksi WebSocket Colab GPU terputus.');
            resolve(false);
          } else if (this.isActive) {
            this.cleanupImmediate();
          }
        };
      } catch (err: any) {
        this.callbacks.onError(`Colab WebSocket error: ${err.message}`);
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      }
    });
  }

  public pause(): void {
    if (!this.isActive || this.isPaused) return;
    this.isPaused = true;
    this.pendingSamples = [];

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'pause' }));
      } catch {}
    }

    this.callbacks.onInterimTranscript('');
    this.callbacks.onStateChange('paused');
  }

  public resume(): void {
    if (!this.isActive || !this.isPaused) return;
    this.isPaused = false;
    this.pendingSamples = [];

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'resume' }));
      } catch {}
    }

    this.callbacks.onStateChange('recording');
  }

  private cleanupImmediate(): void {
    this.isActive = false;
    this.isPaused = false;

    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }

    this.teardownAudioNodes();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.callbacks.onInterimTranscript('');
    this.callbacks.onStateChange('idle');
  }

  public async stop(): Promise<void> {
    if (!this.ws && !this.audioContext && !this.isActive) {
      return;
    }

    // Flush any remaining short PCM samples before stopping capture
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.pendingSamples.length > 0) {
      try {
        const frameBuffer = new Int16Array(this.pendingSamples);
        this.pendingSamples = [];
        this.ws.send(frameBuffer.buffer);
      } catch {}
    }

    this.teardownAudioNodes();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.flushResolve = null;
          resolve();
        }, 3000);

        this.flushResolve = () => {
          clearTimeout(timer);
          resolve();
        };

        try {
          this.ws?.send(JSON.stringify({ type: 'flush' }));
        } catch {
          clearTimeout(timer);
          this.flushResolve = null;
          resolve();
        }
      });
    }

    this.cleanupImmediate();
  }
}
