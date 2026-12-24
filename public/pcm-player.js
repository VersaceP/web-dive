// 顺序播放服务端送来的 24kHz 单声道 PCM16，攒够约 100ms 再开始，避免断续。

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.queued = 0;
    this.offset = 0;
    this.started = false;
    this.port.onmessage = (event) => {
      if (event.data === 'clear') {
        this.queue = [];
        this.queued = 0;
        this.offset = 0;
        this.started = false;
        return;
      }
      const samples = new Int16Array(event.data);
      if (samples.length) {
        this.queue.push(samples);
        this.queued += samples.length;
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0][0];
    if (!output) return true;
    if (!this.started) {
      if (this.queued < 2400) {
        output.fill(0);
        return true;
      }
      this.started = true;
    }
    let written = 0;
    while (written < output.length && this.queue.length) {
      const frame = this.queue[0];
      const count = Math.min(output.length - written, frame.length - this.offset);
      for (let i = 0; i < count; i += 1) output[written + i] = frame[this.offset + i] / 32768;
      written += count;
      this.offset += count;
      if (this.offset >= frame.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    if (written < output.length) output.fill(0, written);
    this.queued -= written;
    if (!this.queue.length) this.started = false;
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);
