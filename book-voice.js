(() => {
  "use strict";
  const base = new URL("book-voice/", document.currentScript.src);
  const voices = [
    { id: "moss-male", name: "MOSS Nano · 自然男声" },
    { id: "moss-female", name: "MOSS Nano · 深夜女声" },
    { id: "qwen-female", name: "Qwen · 温柔女声（实时版）" },
    { id: "cosy-story", name: "CosyVoice · 自然讲述（实时版）" },
    { id: "mine-gentle", name: "他的声音 AI · 温柔版", preview: "mine_gentle" },
    { id: "xiaozhan-gentle", name: "肖战 AI · 温柔版", preview: "xiaozhan_gentle" },
  ];
  const requests = new Map();
  const LOOKAHEAD = 4;
  const START_BUFFER = 2;
  let worker, nextId = 0;

  function getWorker() {
    if (worker) return worker;
    worker = new Worker(new URL("worker.mjs?v=mobile-memory-1", base), { type: "module" });
    worker.onmessage = ({ data }) => {
      const request = requests.get(data.id);
      if (!request) return;
      if (data.type === "loading" || data.type === "synthesizing") {
        request.status(data);
        return;
      }
      requests.delete(data.id);
      request.clear();
      if (data.type === "audio") request.resolve(data);
      else request.reject(new Error(data.message || "书架语音暂不可用。"));
    };
    worker.onerror = () => {
      for (const request of requests.values()) {
        request.clear();
        request.reject(new Error("设备没能启动语音模型，请使用新版系统浏览器打开后重试。"));
      }
      requests.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  }

  function releaseWorker() {
    if (!requests.size && worker) { worker.terminate(); worker = null; }
  }

  function synthesize(text, voice, status, mobile) {
    const id = ++nextId;
    const engine = getWorker();
    let timer;
    let watching = false;
    const clear = () => clearTimeout(timer);
    const watch = () => {
      watching = true;
      clear();
      if (!requests.has(id)) return;
      timer = setTimeout(() => {
        const request = requests.get(id);
        if (!request) return;
        requests.delete(id);
        engine.postMessage({ type: "cancel", id });
        request.reject(new Error("这段生成时间较长。请保持网页在前台，再点一次试听或朗读。"));
      }, 210000);
    };
    const audio = new Promise((resolve, reject) => requests.set(id, {
      clear, resolve, reject,
      status(data) { if (watching) watch(); status(data); },
    }));
    engine.postMessage({ type: "speak", id, text, voice, mobile });
    return {
      audio,
      watch,
      close() {
        const request = requests.get(id);
        if (!request) return;
        requests.delete(id);
        clear();
        engine.postMessage({ type: "cancel", id });
        request.resolve(null);
      },
    };
  }

  function wav(samples, rate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const header = new DataView(buffer);
    for (const [offset, text] of [[0,"RIFF"],[8,"WAVE"],[12,"fmt "],[36,"data"]]) {
      for (let i = 0; i < text.length; i++) header.setUint8(offset + i, text.charCodeAt(i));
    }
    for (const [offset, value] of [[4,buffer.byteLength-8],[16,16],[24,rate],[28,rate*2],[40,samples.length*2]]) header.setUint32(offset, value, true);
    for (const [offset, value] of [[20,1],[22,1],[32,2],[34,16]]) header.setUint16(offset, value, true);
    for (let i = 0; i < samples.length; i++) header.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
    return new Blob([buffer], { type: "audio/wav" });
  }

  function chaptersToBatches(parts, start, mobile) {
    const batches = [];
    for (let index = start; index < parts.length;) {
      let text = parts[index++];
      const limit = mobile && !batches.length ? 42 : 74;
      while (index < parts.length && text.length + parts[index].length <= limit) {
        const next = parts[index++];
        text += /[a-z0-9]$/i.test(text) && /^[a-z0-9]/i.test(next) ? " " + next : next;
      }
      if (/[\p{L}\p{N}]/u.test(text)) batches.push({ text, next: index });
    }
    return batches;
  }

  const chapterCachePrefix = "moon-room-rendered-chapter-v1-";

  async function chapterCache(parts, voice, pace) {
    if (!globalThis.caches || !globalThis.crypto?.subtle) throw new Error("当前浏览器无法保存整章语音。请用系统浏览器打开，或选「边合成边听」。");
    const input = new TextEncoder().encode(JSON.stringify([voice, pace, parts]));
    const hash = await crypto.subtle.digest("SHA-256", input);
    const key = chapterCachePrefix + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2,"0")).join("");
    const old = (await caches.keys()).filter(name => name.startsWith(chapterCachePrefix) && name !== key);
    const cache = await caches.open(key);
    // Keep interrupted or recent chapters while limiting audio storage on phones.
    await Promise.all(old.slice(0, Math.max(0, old.length - 2)).map(name => caches.delete(name)));
    return cache;
  }

  function compactAudio(audio, hold) {
    const rate = audio.rate / 2;
    const padding = Math.round(hold * rate / 1000);
    const parts = audio.buffers.map(buffer => new Float32Array(buffer));
    const length = parts.reduce((n, part) => n + Math.ceil(part.length / 2) + padding, 0);
    const pcm = new ArrayBuffer(length * 2);
    const data = new DataView(pcm);
    let offset = 0;
    for (const part of parts) {
      for (let index = 0; index < part.length; index += 2) {
        const value = (part[index] + (part[index+1] ?? part[index])) / 2;
        data.setInt16(2 * offset++, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true);
      }
      offset += padding;
    }
    return pcm;
  }

  function expandAudio(pcm) {
    const source = new DataView(pcm);
    const audio = new Float32Array(pcm.byteLength / 2);
    for (let i=0; i<audio.length; i++) audio[i] = source.getInt16(i * 2, true) / 32768;
    return audio.buffer;
  }

  class Player {
    constructor() {
      const AudioContextType = window.AudioContext || window.webkitAudioContext;
      if (typeof Worker !== "function") throw new Error("这个浏览器无法启动本机语音合成，请使用新版系统浏览器。");
      if (AudioContextType) {
        this.context = new AudioContextType();
        this.gain = this.context.createGain();
        this.gain.connect(this.context.destination);
      } else {
        this.media = new Audio();
      }
      this.pending = new Set();
      this.source = null;
      this.closed = false;
    }

    async pause() {
      this.paused = true;
      if (this.context) await this.context.suspend();
      else this.media.pause();
    }

    async resume() {
      this.paused = false;
      this.unpause?.();
      if (this.context) await this.context.resume();
      else if (this.media.src) await this.media.play();
    }

    volume(value) {
      if (this.closed) return;
      if (this.context) this.gain.gain.setValueAtTime(value, this.context.currentTime);
      else this.media.volume = value;
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.pending.forEach(request=>request.close());
      this.pending.clear();
      this.unpause?.();
      if (this.wholeChapter) releaseWorker();
      this.source?.stop();
      this.context?.close().catch(() => {});
      if (this.finishMedia) this.finishMedia();
      else if (this.media?.src) {
        this.media.pause();
        URL.revokeObjectURL(this.media.src);
        this.media.removeAttribute("src");
      }
    }

    async start({ parts, index = 0, voice, pace, progress, status, mobile, wholeChapter = false }) {
      this.mobile = mobile;
      this.wholeChapter = wholeChapter;
      if (this.media) this.media.src = URL.createObjectURL(wav(new Float32Array(1600), 16000));
      this.resume().catch(() => {});
      if(this.closed)return;
      const batches = chaptersToBatches(parts, index, mobile);
      const hold = pace === "slower" ? 560 : pace === "slow" ? 340 : 100;
      if (!batches.length) return;
      if (wholeChapter) {
        await this.prepareChapter({ parts, index, voice, pace, progress, status, mobile, hold });
        return;
      }
      const queue = [];
      let queued = 0;
      let completed = 0;
      const fill = () => {
        while (!this.closed && queue.length < (mobile ? 2 : LOOKAHEAD) && queued < batches.length) {
          const batch = batches[queued++];
          const request = this.request(batch.text, voice, phase => {
            if (phase.type === "loading") status("loading", phase);
          });
          request.audio.then(audio => {
            if (audio) status("renderProgress", {completed:++completed,total:batches.length});
          }, () => {});
          queue.push({ batch, request });
        }
      };

      status("buffering");
      fill();
      await Promise.all(queue.slice(0, mobile ? 1 : START_BUFFER).map(({request}) => {
        request.watch();
        return request.audio;
      }));
      while (queue.length && !this.closed) {
        const { batch, request } = queue.shift();
        if (!request.ready) status("buffering");
        request.watch();
        const audio = await request.audio;
        this.pending.delete(request);
        if (this.closed || !audio) return;
        fill();
        await this.playBuffer(audio.buffers, audio.rate, hold, status);
        if (!this.closed) progress?.(batch.next);
      }
    }

    async prepareChapter({parts,index,voice,pace,progress,status,mobile,hold}) {
      // Always key and render the complete chapter. A bookmark only affects playback.
      const batches = chaptersToBatches(parts, 0, true);
      const total = batches.length;
      status("caching", {completed:0,total});
      const cache = await chapterCache(parts, voice, pace);
      const address = part => new URL(`chapter-segments/${part}`, base);
      for (let i=0; i<total && !this.closed; i++) {
        await this.waitUntilResumed();
        if (this.closed) return;
        const key = address(i);
        if (!(await cache.match(key))) {
          const request = this.request(batches[i].text, voice, phase => {
            if (phase.type === "loading") status("loading", phase);
            else status("caching", {completed:i,total});
          });
          request.watch();
          const audio = await request.audio;
          this.pending.delete(request);
          if (this.closed || !audio) return;
          try { await cache.put(key, new Response(compactAudio(audio, hold))); }
          catch { throw new Error("手机存储空间不足，整章音频未能保存。可以切换「边合成边听」。"); }
        }
        status("caching", {completed:i+1,total});
      }
      if (this.closed) return;
      if (mobile) releaseWorker();
      const start = batches.findIndex(batch => batch.next > index);
      for (let i=Math.max(0,start); i<total && !this.closed; i++) {
        await this.waitUntilResumed();
        if (this.closed) return;
        const found = await cache.match(address(i));
        if (!found) throw new Error("本章音频缓存被浏览器清理了。请再点一次整章生成。");
        await this.playBuffer([expandAudio(await found.arrayBuffer())], 24000, 0, status);
        if (!this.closed) progress?.(batches[i].next);
      }
    }

    async waitUntilResumed() {
      if (this.paused && !this.closed) await new Promise(resolve => { this.unpause = resolve; });
      this.unpause = null;
    }

    request(text, voice, status) {
      const request = synthesize(text, voice, status, this.mobile);
      this.pending.add(request);
      request.audio.then(() => { request.ready = true; }, () => {});
      return request;
    }

    playBuffer(buffers, rate, hold, status) {
      return new Promise(resolve => {
        const pauseSamples = Math.round(hold * rate / 1000);
        const samples = buffers.map(data => new Float32Array(data));
        const length = samples.reduce((total, part) => total + part.length + pauseSamples, 0);
        const signal = this.context?.createBuffer(1, length, rate);
        const channel = signal ? signal.getChannelData(0) : new Float32Array(length);
        let position = 0;
        for (const part of samples) {
          channel.set(part, position);
          position += part.length + pauseSamples;
        }
        if (!signal) { resolve(this.playMedia(channel, rate, status)); return; }
        const source = this.context.createBufferSource();
        this.source = source;
        source.buffer = signal;
        source.connect(this.gain);
        source.onended = () => {
          this.source = null;
          source.disconnect();
          resolve();
        };
        if (this.context.state !== "running" && !this.paused) status("manual");
        else status("playing");
        source.start();
      });
    }

    playMedia(channel, rate, status) {
      return new Promise((resolve, reject) => {
        const media = this.media;
        if (media.src) URL.revokeObjectURL(media.src);
        const url = URL.createObjectURL(wav(channel, rate));
        this.finishMedia = error => {
          this.finishMedia = null;
          media.onended = media.onerror = media.onplaying = null;
          media.pause();
          media.removeAttribute("src");
          URL.revokeObjectURL(url);
          if (error) reject(error);
          else resolve();
        };
        media.onended = () => this.finishMedia();
        media.onerror = () => this.finishMedia(new Error("浏览器没能播放生成的声音，请用新版系统浏览器打开。"));
        media.onplaying = () => status("playing");
        media.src = url;
        if (!this.paused) media.play().catch(error => {
          if (!this.finishMedia || this.closed) return;
          if (error.name === "NotAllowedError") status("manual");
          else if (error.name !== "AbortError") this.finishMedia(error);
        });
      });
    }
  }

  window.NIGHT_BOOK_VOICE = { voices, Player, sample: voice => {
    const preset = voices.find(item => item.id === voice)?.preview;
    return new URL(preset ? `../audio/${preset}/preview.mp3` : `${voice}.mp3`, base).href;
  } };
})();
