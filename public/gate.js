// 声音门：只有像是有人对着麦克风说话时，才把声音送给模型；其余时间送静音。
// 底噪、碰一下桌子、扬声器漏回来的声音都进不去，模型也就不会对着噪音自说自话。
//
// 每 40 毫秒判断一次，输入是这一帧的音量（dBFS，0 最响，-96 接近无声）。
// 平时跟环境底噪比；模型说话时跟扬声器的回声比，用户的声音明显更响才算插话。

class SpeechGate {
  constructor() {
    this.margin = 0; // 灵敏度：负数更容易打开
    this.reset();
  }

  reset() {
    this.open = false;
    this.wasPlaying = false;
    this.quietFrames = 0;
    this.recent = []; // 最近几帧是否超过门槛
    this.ambient = []; // 最近 5 秒的音量，用来估计底噪
    this.echo = []; // 模型说话时最近 1.6 秒的音量，用来估计回声
  }

  static percentile(values, ratio) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
  }

  threshold(playing) {
    const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
    const floor = SpeechGate.percentile(this.ambient, 0.2) ?? -70;
    const normal = clamp(floor + 12, -50, -28) + this.margin;
    if (!playing) return normal;
    // 去掉最近几帧：那可能就是用户刚开始说的话，不能算成回声。
    const echo = SpeechGate.percentile(this.echo.slice(0, -7), 0.9);
    return Math.max(normal, clamp(echo === null ? -24 : echo + 8, -42, -18));
  }

  // 返回这一帧之后门是否开着。
  push(level, playing) {
    // 模型开口时用户已经说完了：先关门，否则没关上的门会把回声一直放进去。用户接着说会重新打开。
    if (playing && !this.wasPlaying) {
      this.open = false;
      this.recent = [];
    }
    this.wasPlaying = playing;
    const limit = this.threshold(playing);
    if (playing) {
      if (!this.open) this.echo.push(level);
      if (this.echo.length > 40) this.echo.shift();
    } else {
      this.echo = [];
    }
    this.ambient.push(level);
    if (this.ambient.length > 125) this.ambient.shift();

    if (this.open) {
      this.quietFrames = level < limit - 6 ? this.quietFrames + 1 : 0;
      if (this.quietFrames >= SpeechGate.HOLD) {
        this.open = false;
        this.recent = [];
      }
      return this.open;
    }
    this.recent.push(level > limit);
    if (this.recent.length > 7) this.recent.shift();
    const loud = this.recent.filter(Boolean).length;
    if (loud >= (playing ? 5 : 4)) {
      this.open = true;
      this.quietFrames = 0;
    }
    return this.open;
  }
}

// 说话中间的停顿短于这么多帧（0.6 秒）时不关门。
SpeechGate.HOLD = 15;
// 开门时补发之前的几帧（0.4 秒），第一个字才不会被切掉。
SpeechGate.PREROLL = 10;

if (typeof module !== 'undefined') module.exports = { SpeechGate };
