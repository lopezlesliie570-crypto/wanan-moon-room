(() => {
  "use strict";
  const modes = {normal: [0, 0], slow: [.11, .23], slower: [.23, .43]};

  function findGaps(buffer, mode) {
    const additions = modes[mode] || modes.slow;
    if (!additions[0]) return [];
    const frame = Math.round(buffer.sampleRate / 100);
    const channels = Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i));
    const energy = [];
    for (let start = 0; start + frame <= buffer.length; start += frame) {
      let sum = 0;
      for (const data of channels) {
        for (let j = start; j < start + frame; j += 4) sum += data[j] ** 2;
      }
      energy.push(Math.sqrt(sum / (Math.ceil(frame / 4) * channels.length)));
    }
    if (!energy.length) return [];
    const sorted = energy.slice().sort((a, b) => a - b);
    const threshold = Math.min(.0032, Math.max(.00035, sorted[Math.floor(sorted.length * .88)] * .037));
    const gaps = [];
    let start = -1;
    for (let i = 0; i <= energy.length; i++) {
      if (i < energy.length && energy[i] < threshold) {
        if (start < 0) start = i;
        continue;
      }
      if (start >= 0 && i - start >= 15 && start > 16 && i < energy.length - 16) {
        const center = Math.round((start + i) / 2) * frame;
        let point = center, smallest = Infinity;
        for (let j = center - frame; j <= center + frame; j++) {
          const score = channels.reduce((total, data) => total + Math.abs(data[j - 1]) + Math.abs(data[j]), 0);
          if (score < smallest) { smallest = score; point = j; }
        }
        const seconds = i - start >= 34 ? additions[1] : additions[0];
        gaps.push({point, count: Math.round(seconds * buffer.sampleRate)});
      }
      start = -1;
    }
    return gaps;
  }

  function extendPauses(ctx, buffer, mode) {
    const gaps = findGaps(buffer, mode);
    if (!gaps.length) return buffer;
    const added = gaps.reduce((n, gap) => n + gap.count, 0);
    const output = ctx.createBuffer(buffer.numberOfChannels, buffer.length + added, buffer.sampleRate);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const source = buffer.getChannelData(c);
      const destination = output.getChannelData(c);
      let cursor = 0, offset = 0;
      for (const gap of gaps) {
        destination.set(source.subarray(cursor, gap.point), cursor + offset);
        cursor = gap.point;
        offset += gap.count;
      }
      destination.set(source.subarray(cursor), cursor + offset);
    }
    return output;
  }

  class Player {
    constructor() {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) throw new Error("当前浏览器无法处理原声停顿，请用 Safari 或 Chrome 打开。");
      this.ctx = new AudioContext();
      this.abort = new AbortController();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 0;
      this.high = this.ctx.createBiquadFilter();
      this.high.type = "highshelf";
      this.high.frequency.value = 3750;
      this.presence = this.ctx.createBiquadFilter();
      this.presence.type = "peaking";
      this.presence.frequency.value = 2750;
      this.presence.Q.value = .95;
      this.high.connect(this.presence);
      this.presence.connect(this.gain);
      this.gain.connect(this.ctx.destination);
    }
    async start(url, mode, soft, ended) {
      await this.ctx.resume();
      const response = await fetch(url, {signal: this.abort.signal});
      if (!response.ok) throw new Error("声音还没加载好，请再试一次。");
      const buffer = await this.ctx.decodeAudioData(await response.arrayBuffer());
      if (this.abort.signal.aborted) return;
      this.source = this.ctx.createBufferSource();
      this.source.buffer = extendPauses(this.ctx, buffer, mode);
      this.source.connect(this.high);
      this.soften(soft, true);
      this.source.onended = ended;
      this.source.start();
    }
    soften(enabled, immediate = false) {
      const now = this.ctx.currentTime;
      for (const [filter, db] of [[this.high, -3.8], [this.presence, -1.4]]) {
        filter.gain.cancelScheduledValues(now);
        if (immediate) filter.gain.setValueAtTime(enabled ? db : 0, now);
        else filter.gain.setTargetAtTime(enabled ? db : 0, now, .06);
      }
    }
    volume(value) {
      this.gain.gain.setTargetAtTime(value, this.ctx.currentTime, .035);
    }
    pause() { return this.ctx.suspend(); }
    resume() { return this.ctx.resume(); }
    close() {
      this.abort.abort();
      if (this.source) { this.source.onended = null; try { this.source.stop(); } catch {} }
      this.ctx.close().catch(() => {});
    }
  }
  window.NIGHT_PACING = {findGaps, extendPauses, Player};
})();
