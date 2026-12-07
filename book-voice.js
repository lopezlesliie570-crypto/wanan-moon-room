(() => {
  "use strict";
  const base = new URL("book-voice/", document.currentScript.src);
  const voices = [
    { id: "moss-male", name: "MOSS Nano · 自然男声" },
    { id: "moss-female", name: "MOSS Nano · 深夜女声" },
    { id: "qwen-female", name: "Qwen · 温柔女声（实时版）" },
    { id: "cosy-story", name: "CosyVoice · 自然讲述（实时版）" },
  ];
  const requests = new Map();
  const LOOKAHEAD = 4;
  const START_BUFFER = 2;
  let worker, nextId = 0;

  function getWorker() {
    if (worker) return worker;
    worker = new Worker(new URL("worker.mjs?v=site-weights-2", base), { type: "module" });
    worker.onmessage = ({ data }) => {
      const request = requests.get(data.id);
      if (!request) return;
      if (data.type === "loading" || data.type === "synthesizing") {
        request.status(data.type);
        return;
      }
      requests.delete(data.id);
      if (data.type === "audio") request.resolve(data);
      else request.reject(new Error(data.message || "书架语音暂不可用。"));
    };
    worker.onerror = () => {
      for (const request of requests.values()) request.reject(new Error("设备无法启动书架语音，请换一个浏览器。"));
      requests.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  }

  function synthesize(text, voice, status) {
    const id = ++nextId;
    const engine = getWorker();
    const audio = new Promise((resolve, reject) => requests.set(id, { status, resolve, reject }));
    engine.postMessage({ type: "speak", id, text, voice });
    return {
      audio,
      close() {
        const request = requests.get(id);
        if (!request) return;
        requests.delete(id);
        engine.postMessage({ type: "cancel", id });
        request.resolve(null);
      },
    };
  }

  function chaptersToBatches(parts, start) {
    const batches = [];
    for (let index = start; index < parts.length;) {
      let text = parts[index++];
      while (index < parts.length && text.length + parts[index].length <= 74) {
        const next = parts[index++];
        text += /[a-z0-9]$/i.test(text) && /^[a-z0-9]/i.test(next) ? " " + next : next;
      }
      if (/[\p{L}\p{N}]/u.test(text)) batches.push({ text, next: index });
    }
    return batches;
  }

  class Player {
    constructor() {
      const AudioContextType = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextType || typeof Worker !== "function") throw new Error("这个浏览器无法运行书架新音色。");
      this.context = new AudioContextType();
      this.gain = this.context.createGain();
      this.gain.connect(this.context.destination);
      this.pending = new Set();
      this.source = null;
      this.closed = false;
    }

    pause() { return this.context.suspend(); }
    resume() { return this.context.resume(); }

    volume(value) {
      if (!this.closed) this.gain.gain.setValueAtTime(value, this.context.currentTime);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.pending.forEach(request=>request.close());
      this.pending.clear();
      this.source?.stop();
      this.context.close().catch(() => {});
    }

    async start({ parts, index = 0, voice, pace, progress, status }) {
      await this.resume();
      if(this.closed)return;
      const batches = chaptersToBatches(parts, index);
      const hold = pace === "slower" ? 560 : pace === "slow" ? 340 : 100;
      if (!batches.length) return;
      const queue = [];
      let queued = 0;
      const fill = () => {
        while (!this.closed && queue.length < LOOKAHEAD && queued < batches.length) {
          const batch = batches[queued++];
          const request = this.request(batch.text, voice, queued === 1
            ? phase => status(phase === "loading" ? "loading" : "buffering")
            : () => {});
          queue.push({ batch, request });
        }
      };

      status("buffering");
      fill();
      await Promise.all(queue.slice(0, START_BUFFER).map(item => item.request.audio));
      while (queue.length && !this.closed) {
        const { batch, request } = queue.shift();
        if (!request.ready) status("buffering");
        const audio = await request.audio;
        this.pending.delete(request);
        if (this.closed || !audio) return;
        fill();
        status("playing");
        await this.playBuffer(audio.buffers, audio.rate, hold);
        if (!this.closed) progress?.(batch.next);
      }
    }

    request(text, voice, status) {
      const request = synthesize(text, voice, status);
      this.pending.add(request);
      request.audio.then(() => { request.ready = true; }, () => {});
      return request;
    }

    playBuffer(buffers, rate, hold) {
      return new Promise(resolve => {
        const pauseSamples = Math.round(hold * rate / 1000);
        const samples = buffers.map(data => new Float32Array(data));
        const length = samples.reduce((total, part) => total + part.length + pauseSamples, 0);
        const signal = this.context.createBuffer(1, length, rate);
        const channel = signal.getChannelData(0);
        let position = 0;
        for (const part of samples) {
          channel.set(part, position);
          position += part.length + pauseSamples;
        }
        const source = this.context.createBufferSource();
        this.source = source;
        source.buffer = signal;
        source.connect(this.gain);
        source.onended = () => {
          this.source = null;
          source.disconnect();
          resolve();
        };
        source.start();
      });
    }
  }

  window.NIGHT_BOOK_VOICE = { voices, Player, sample: voice => new URL(`${voice}.mp3`, base).href };
})();
