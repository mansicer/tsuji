// AudioWorklet 模块(Vite 按 ?worker&url 单独打包):重采样、AGC、切 100 ms 块都在音频线程做,每块发一条消息并转移 buffer
import { CaptureCore, type GainCfg } from "./audio";

declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor { readonly port: MessagePort; constructor(opts?: unknown) }

class Capture extends AudioWorkletProcessor {
  core: CaptureCore;
  constructor(opts: { processorOptions: { cfg: GainCfg; agc?: { gain: number; level: number } } }) {
    super(opts);
    const o = opts.processorOptions;
    this.core = new CaptureCore(sampleRate, o.cfg, o.agc);
    this.port.onmessage = (e) => { this.core.cfg = e.data as GainCfg; }; // 设置面板改了增益
  }
  process(inputs: Float32Array[][]): boolean {
    const c = inputs[0] && inputs[0][0];
    if (c) for (const b of this.core.push(c)) this.port.postMessage(b, [b.pcm.buffer]);
    return true;
  }
}
registerProcessor("capture", Capture);
