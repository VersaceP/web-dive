// 两个音频处理器：录音端重采样到 16kHz 并输出 PCM16，播放端顺序播放 PCM16。
// 浏览器要求每个处理器放在单独文件里，所以播放处理器在 pcm-player.js。

class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate, frameSamples } = options.processorOptions;
    this.ratio = sampleRate / targetRate;
    this.frame = new Int16Array(frameSamples);
    this.filled = 0;
    this.nextOutput = 0;
    this.consumed = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (input) {
      const length = input.length;
      for (;;) {
        const position = this.nextOutput * this.ratio;
        if (position + 1 >= this.consumed + length) break;
        const index = Math.floor(position) - this.consumed;
        const first = input[Math.max(index, 0)];
        const second = input[Math.min(index + 1, length - 1)];
        const sample = first + (second - first) * (position - Math.floor(position));
        this.frame[this.filled] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
        this.filled += 1;
        this.nextOutput += 1;
        if (this.filled === this.frame.length) {
          const frame = this.frame.slice();
          this.port.postMessage(frame.buffer, [frame.buffer]);
          this.filled = 0;
        }
      }
      this.consumed += length;
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
