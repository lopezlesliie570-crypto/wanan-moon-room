(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const content = window.NIGHT_CONTENT;
  const narration = window.NIGHT_AUDIO || {voices:[],tracks:{}};
  let embeddedAudio={};try{embeddedAudio=JSON.parse($("#audio-data")?.textContent||"{}");}catch{}
  const defaultNarrator=narration.voices.some(v=>v.id===narration.defaultVoice)?narration.defaultVoice:narration.voices[0]?.id||"mine";
  let narrator=defaultNarrator;try{narrator=localStorage.getItem("moon-room-narrator")||defaultNarrator;}catch{}
  if(!narration.voices.some(v=>v.id===narrator))narrator=defaultNarrator;
  let wordGroup=0;
  const icon = name => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
  const escapeHTML = (s) => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const safeText = (s, max) => typeof s === "string" ? s.trim().slice(0, max) : "";
  let baseConfig = {};
  try { baseConfig = JSON.parse($("#embedded-config").textContent); } catch {}
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("moon-room-profile") || "{}"); } catch {}
  let shared = {};
  try {
    if (location.hash.startsWith("#for=") && location.hash.length < 10000)
      shared = JSON.parse(decodeURIComponent(location.hash.slice(5)));
  } catch {}
  let profile = {
    name: safeText(shared.name ?? baseConfig.name ?? saved.name ?? "", 18),
    from: safeText(shared.from ?? baseConfig.from ?? saved.from ?? "", 18),
    message: safeText(shared.message ?? baseConfig.message ?? saved.message ?? "", 240)
  };
  const validAudioData = (s) => typeof s === "string" && /^data:audio\/[a-z0-9.+;-]+;base64,[a-z0-9+/=\s]+$/i.test(s) && s.length < 18000000;
  let recording = validAudioData(baseConfig.recording) ? baseConfig.recording : "";
  let recordingName = recording ? "给你的真人晚安" : "";
  let recorder = null, micStream = null, recordTimer = 0, recordDeadline = 0, recorderDiscard = false;
  let activeMode = "", selectedStory = 0, quietSound = "silent";
  let wordIndex = Math.floor(Date.now() / 86400000) % content.words.length;
  let ttsVoices = [], preferredVoice = "", utterance = null, speechWatchdog = 0;
  let speechParts = [], speechIndex = 0, speechGeneration = 0;
  let engine = null, fileAudio = null, pacedAudio = null, bookVoice = null, toastTimer = 0, uiClock = 0;
  let pace = "slow", softer = true;
  const mobileAudio = /iPhone|iPad|iPod|Android|MicroMessenger/i.test(navigator.userAgent) ||
    (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  let recordedPlayback = mobileAudio ? "direct" : "processed";
  try {
    const settings = JSON.parse(localStorage.getItem("moon-room-sound-settings") || "{}");
    if (["normal","slow","slower"].includes(settings.pace)) pace = settings.pace;
    if (typeof settings.softer === "boolean") softer = settings.softer;
    if (["direct", "processed"].includes(settings.recordedPlayback)) recordedPlayback = settings.recordedPlayback;
  } catch {}
  function saveSoundSettings() {
    try { localStorage.setItem("moon-room-sound-settings", JSON.stringify({pace, softer, recordedPlayback})); } catch {}
  }
  let mix = {piano: 70};
  try {
    const previous = JSON.parse(localStorage.getItem("moon-room-mix") || "null");
    if (previous && typeof previous === "object") mix = Object.fromEntries(Object.entries(previous)
      .filter(([id, level]) => content.sounds.some(s => s.id === id) && Number.isFinite(level) && level >= 0 && level <= 100).slice(0,3));
  } catch {}
  let session = null, operation = 0, lastFocus = null;
  const state = { playing: false, deadline: 0, volume: .28, minutes: 15 };

  function showToast(message) {
    const toast = $("#toast"); toast.textContent = message; toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
  }
  function updateGreeting() { $("#welcome-name").textContent = profile.name || "你"; }
  updateGreeting();
  function currentWords() {
    return content.words[wordIndex].replaceAll("{name}", profile.name || "你");
  }
  function saveProfile() {
    try { localStorage.setItem("moon-room-profile", JSON.stringify(profile)); } catch {}
    updateGreeting();
  }
  function setStatus(text) { $("#playing-status").textContent = text; }
  const bookProgress = document.createElement("progress");
  bookProgress.hidden = true;
  bookProgress.setAttribute("aria-label", "书架语音加载与缓存进度");
  bookProgress.style.cssText = "display:block;width:100%;height:6px;margin-top:5px;accent-color:var(--warm,#cbbb9e)";
  $("#playing-status").after(bookProgress);
  function showBookProgress(label, detail) {
    bookProgress.hidden = false;
    bookProgress.setAttribute("aria-label", label);
    bookProgress.max = detail?.total || 1;
    if (detail?.total) bookProgress.value = detail.completed;
    else bookProgress.removeAttribute("value");
  }
  function remaining() { return Math.max(0, state.deadline - Date.now()); }
  function remainingLabel() {
    const seconds = Math.ceil(remaining() / 1000);
    return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2, "0")}`;
  }
  function updateControls() {
    $("#toggle-play").innerHTML = icon(state.playing ? "pause" : "play");
    $("#toggle-play").setAttribute("aria-label", state.playing ? "暂停" : "继续播放");
    $("#toggle-play").disabled = !session;
    const orb = $("#breathing-orb");
    if (orb) orb.classList.toggle("active", state.playing && session?.kind === "quiet");
    const button = $("#start-session");
    if (button) button.textContent = state.playing && session?.mode === activeMode ? "暂停陪伴" : "开始陪伴";
    const preview = $("#preview-voice");
    if (preview) preview.textContent = session?.title === "音色试听" ? (state.playing ? "暂停试听" : "继续试听") : "试听";
  }
  function tick() {
    if (!session) return;
    if (session.preparingChapter) {
      setStatus(state.playing ? session.voiceStatus : (session.pausedStatus || "已暂停准备"));
      return;
    }
    if(fileAudio)fileAudio.volume=state.volume*Math.min(1,remaining()/5000);
    pacedAudio?.volume(state.volume*Math.min(1,remaining()/5000));
    bookVoice?.volume(state.volume*Math.min(1,remaining()/5000));
    if (remaining() <= 0) { stopSession("时间到了，今晚就到这里。"); return; }
    setStatus(`${state.playing ? (session.voiceStatus || (session.kind === "speech" ? "轻声读给你听" : session.kind === "quiet" ? "安静陪着你" : "正在轻轻播放")) : (session.pausedStatus || "已暂停")} · ${remainingLabel()} 后停止`);
    const orb = $("#breathing-orb");
    if (orb) {
      if (state.playing && session.kind === "quiet") {
        const elapsed = (Date.now() - session.breathStart) % 10000;
        orb.textContent = elapsed < 4000 ? "轻轻吸气" : "慢慢呼气";
      } else orb.textContent = "慢一点";
    }
  }
  // Procedural soundscapes: no third-party samples or music recordings.
  class AmbientEngine {
    constructor() { this.ctx=null;this.master=null;this.nodes=[];this.schedule=0;this.active=false;this.nextNote=0;this.noteIndex=0;this.layers=new Map();this.closed=false; }
    async start(kind,volume,deadline) {
      const AudioContextClass=window.AudioContext||window.webkitAudioContext;
      if(!AudioContextClass)throw new Error("这个浏览器暂不支持背景声音，可以换 Safari 或 Chrome 打开。");
      this.ctx=new AudioContextClass();await this.ctx.resume();
      if(this.closed)return;
      if(this.ctx.state!=="running")throw new Error("声音没有打开，请再点一次播放。");
      this.active=true;
      this.master=this.ctx.createGain();
      const compressor=this.ctx.createDynamicsCompressor();
      compressor.threshold.value=-16;compressor.knee.value=20;compressor.ratio.value=5;
      this.master.connect(compressor);compressor.connect(this.ctx.destination);this.nodes.push(compressor);
      this.arm(volume,deadline,true);
      this.syncMix(typeof kind==="string"?{[kind]:100}:kind);
    }
    syncMix(levels) {
      const entries=Object.entries(levels).slice(0,3);
      for(const [id, layer] of this.layers) {
        if(!Object.hasOwn(levels,id)){ layer.stop();this.layers.delete(id); }
      }
      for(const [id,level] of entries) {
        let layer=this.layers.get(id);
        if(!layer) {
          layer=new AmbientEngine();
          layer.ctx=this.ctx;layer.master=this.ctx.createGain();layer.master.gain.value=0;
          layer.master.connect(this.master);layer.active=true;layer.kind=id;
          this.layers.set(id,layer);
          if(["piano","strings","guitar","music","musicbox"].includes(id)) {
            layer.nextNote=this.ctx.currentTime+.1;layer.scheduleNotes();
            layer.schedule=setInterval(()=>layer.scheduleNotes(),350);
          } else layer.makeNoise(id);
        }
        const gain=layer.master.gain;
        gain.cancelScheduledValues(this.ctx.currentTime);
        gain.setValueAtTime(gain.value,this.ctx.currentTime);
        gain.linearRampToValueAtTime(level/100/Math.max(1,Math.sqrt(entries.length)),this.ctx.currentTime+.23);
      }
    }
    arm(volume,deadline,fadeIn=false) {
      if(!this.master)return;
      const now=this.ctx.currentTime,end=now+Math.max(0,deadline-Date.now())/1000;
      const gain=this.master.gain;gain.cancelScheduledValues(now);
      const seconds=end-now;
      gain.setValueAtTime(fadeIn?0:gain.value,now);
      if(seconds<=5){gain.linearRampToValueAtTime(0,end);return;}
      gain.linearRampToValueAtTime(volume,now+Math.min(1.8,seconds/3));
      gain.setValueAtTime(volume,end-5);gain.linearRampToValueAtTime(0,end);
    }
    makeNoise(kind) {
      const ctx=this.ctx,rate=Math.min(ctx.sampleRate,24000),length=rate*24,buffer=ctx.createBuffer(2,length,rate);
      for(let c=0;c<2;c++) {
        const a=buffer.getChannelData(c);let brown=0,previous=0,slow=0;
        for(let i=0;i<length;i++) {
          const white=Math.random()*2-1;
          brown=(brown+.025*white)/1.025;
          const t=i/rate, phase=t/24*2*Math.PI;
          slow=.997*slow+.003*white;
          if(kind==="brown")a[i]=brown*3.2;
          else if(kind==="wind")a[i]=brown*(1.3+.35*Math.sin(t*.49+c));
          else if(kind==="stream")a[i]=white*.12*(.75+.15*Math.sin(t*1.7))+brown*.85;
          else if(kind==="fire") {
            previous*=.96;if(Math.random()<.0004)previous=(Math.random()-.5)*.25;
            a[i]=brown*.7+white*.025+previous*white;
          } else if(kind==="thunder") {
            const swell=Math.pow(Math.max(0,Math.sin(t*Math.PI/16)),4);
            a[i]=brown*(.5+2.8*swell)+white*.02;
          } else if(kind==="ocean") {
            const swell=(.5+.5*Math.sin(3*phase-.9+c*.13))**1.7;
            a[i]=brown*(.25+2.25*swell)+white*.08*swell;
          } else if(kind==="tent") {
            previous*=.985;if(Math.random()<.001)previous=.07+Math.random()*.2;
            a[i]=brown*.85+white*(.045+previous);
          } else if(kind==="cat") {
            const pulse=(.5+.5*Math.sin(2*Math.PI*24*t))**2;
            const breath=.63+.36*Math.sin(11*phase+c*.1);
            a[i]=breath*pulse*(brown*1.25+.18*Math.sin(2*Math.PI*48*t));
          } else if(kind==="train") {
            const wheels=(.5+.5*Math.cos(3.4*2*Math.PI*t))**5;
            a[i]=slow*5+brown*(.35+.65*wheels)+.044*wheels*Math.sin(2*Math.PI*66*t);
          } else if(kind==="insects") {
            const chirp=(.5+.5*Math.sin(13*phase+c*.5))**9*(.55+.45*Math.sin(23*phase+c));
            a[i]=brown*.27+chirp*(.055*Math.sin(2*Math.PI*1720*t)+.025*Math.sin(2*Math.PI*2150*t));
          } else a[i]=brown*2.2+white*.055;
          a[i]=Math.tanh(a[i]);
        }
        // Smooth the repeating buffer boundary; no abrupt weather transients.
        const edge=Math.floor(rate*.12);
        for(let i=0;i<edge;i++){a[i]*=i/edge;a[length-1-i]*=i/edge;}
      }
      const source=ctx.createBufferSource();source.buffer=buffer;source.loop=true;
      const filter=ctx.createBiquadFilter();filter.type="lowpass";
      filter.frequency.value=({brown:430,wind:720,stream:2600,fire:1400,thunder:230,rain:1700,ocean:1150,tent:1450,cat:230,train:390,insects:2350})[kind]||1700;
      filter.Q.value=.45;source.connect(filter);filter.connect(this.master);source.start();this.nodes.push(source,filter);
    }
    scheduleNotes() {
      if(!this.active||!this.ctx||this.ctx.state!=="running")return;
      const notes=[130.81,196,261.63,164.81,220,196,146.83,196];
      while(this.nextNote<this.ctx.currentTime+2.5) {
        if(this.nextNote<this.ctx.currentTime)this.nextNote=this.ctx.currentTime+.08;
        const time=this.nextNote,frequency=notes[this.noteIndex++%notes.length];
        const strings=this.kind==="strings",guitar=this.kind==="guitar",box=this.kind==="musicbox";
        const duration=strings?12:guitar?5:8;
        const partials=box?[[2,.095],[4.02,.013],[6.07,.004]]:strings?[[1,.08],[1.003,.035],[2,.012]]:guitar?[[1,.15],[2,.037],[3,.012]]:[[1,.13],[2,.025]];
        for(const [ratio,level] of partials) {
          const osc=this.ctx.createOscillator(),envelope=this.ctx.createGain();
          osc.type="sine";osc.frequency.value=frequency*ratio;
          envelope.gain.setValueAtTime(.0001,time);envelope.gain.exponentialRampToValueAtTime(level,time+(box?.075:strings?2.5:guitar?.055:.65));
          envelope.gain.exponentialRampToValueAtTime(.0001,time+(box?2.2:duration));
          osc.connect(envelope);envelope.connect(this.master);osc.start(time);osc.stop(time+duration+.05);this.nodes.push(osc,envelope);
          osc.onended=()=>{osc.disconnect();envelope.disconnect();this.nodes=this.nodes.filter(n=>n!==osc&&n!==envelope);};
        }
        this.nextNote+=box?2.1:strings?5:guitar?4.6:3.8;
      }
    }
    stop() {
      for(const layer of this.layers.values())layer.stop();
      this.layers.clear();
      this.active=false;clearInterval(this.schedule);
      if(this.master&&this.ctx){this.master.gain.cancelScheduledValues(this.ctx.currentTime);this.master.gain.setValueAtTime(0,this.ctx.currentTime);}
      for(const node of this.nodes){try{node.stop?.();}catch{}try{node.disconnect();}catch{}}
      this.nodes=[];this.master?.disconnect();this.master=null;
    }
    close(){this.closed=true;this.stop();if(this.ctx)this.ctx.close().catch(()=>{});}
  }

  function loadVoices() {
    ttsVoices = ("speechSynthesis" in window ? speechSynthesis.getVoices() : []).filter(v => /^zh|^cmn/i.test(v.lang));
    ttsVoices.sort((a,b) => Number(b.localService)-Number(a.localService) || Number(/zh[-_]CN/i.test(b.lang))-Number(/zh[-_]CN/i.test(a.lang)));
    if (!ttsVoices.some(v => v.voiceURI === preferredVoice)) preferredVoice = ttsVoices[0]?.voiceURI || "";
    const select = $("#voice-select");
    if (select) {
      select.innerHTML = ttsVoices.length ? ttsVoices.map(v=>`<option value="${escapeHTML(v.voiceURI)}">${escapeHTML(v.name)}${v.localService?" · 本机":" · 可能联网"}</option>`).join("") : `<option value="">设备默认中文音色</option>`;
      select.value = preferredVoice;
    }
  }
  if ("speechSynthesis" in window) { speechSynthesis.addEventListener("voiceschanged",loadVoices); loadVoices(); }
  function cancelSpeech() {
    speechGeneration++; clearTimeout(speechWatchdog);
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    utterance = null;
  }
  function releaseSound() {
    cancelSpeech();
    if (engine) { engine.close(); engine = null; }
    if (fileAudio) { fileAudio.pause(); fileAudio = null; }
    if (pacedAudio) { pacedAudio.close(); pacedAudio = null; }
    if (bookVoice) { bookVoice.close(); bookVoice = null; }
  }
  function stopSession(message = "已经关好了。晚安。", show = true) {
    operation++; releaseSound(); session = null; state.playing = false; state.deadline = 0;
    clearInterval(uiClock); bookProgress.hidden = true; $("#player").hidden = true; document.body.classList.remove("has-player");
    updateControls(); if (show) showToast(message);
  }
  function finishSession(message) { stopSession(message); const status = $("#panel-status"); if(status)status.textContent=message; }
  function speechError(text) {
    state.playing = false; cancelSpeech(); updateControls(); setStatus(text); showToast(text);
    const status = $("#panel-status"); if(status)status.textContent=text;
  }
  function speakPart() {
    if (!session || !state.playing || session.kind !== "speech") return;
    if (remaining() <= 0) { stopSession("时间到了，今晚就到这里。"); return; }
    if (speechIndex >= speechParts.length) { finishSession("讲完了。晚安，不用回我。"); return; }
    const generation = ++speechGeneration;
    const u = new SpeechSynthesisUtterance(speechParts[speechIndex]); utterance = u;
    const voice = ttsVoices.find(v => v.voiceURI === preferredVoice);
    if (voice) u.voice=voice;
    u.lang=voice?.lang || "zh-CN"; u.rate=session.book ? 1 : .78; u.pitch=1; u.volume=state.volume;
    let started = false;
    u.onstart = () => {
      if (generation !== speechGeneration) return;
      started = true; clearTimeout(speechWatchdog); tick();
      speechWatchdog = setTimeout(()=>{if(generation===speechGeneration)speechError("朗读暂时中断了，可以点继续，或安静地看文字。");},60000);
    };
    u.onend = () => {
      if (generation !== speechGeneration || !state.playing) return;
      clearTimeout(speechWatchdog); speechIndex++;
      session.progress?.(speechIndex);
      if(session.book) speechWatchdog=setTimeout(speakPart,pace==="slower"?580:pace==="slow"?340:110);
      else speakPart();
    };
    u.onerror = (event) => {
      if (generation !== speechGeneration || ["canceled","interrupted"].includes(event.error)) return;
      speechError("设备朗读暂不可用。可以换中文音色，或导入真人录音。");
    };
    speechSynthesis.speak(u);
    speechWatchdog = setTimeout(() => {
      if (!started && generation === speechGeneration) speechError("设备没有开始朗读。请检查中文语音设置，或使用真人录音。");
    },8000);
  }
  async function startSession(kind, title, options = {}) {
    stopSession("",false);
    $("#record-preview")?.pause();
    if (kind === "speech" && (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window))) {
      showToast("这个浏览器没有设备朗读功能。可以换手机自带浏览器打开。"); return;
    }
    const op = ++operation;
    session = {kind,title,mode:activeMode,...options,breathStart:Date.now(),position:0,preparingChapter: kind === "book-voice" && options.wholeChapter};
    if (kind !== "speech" && (kind !== "quiet" || options.sound !== "silent")) {
      try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
    }
    state.playing=true; state.deadline=Date.now()+state.minutes*60000;
    $("#playing-title").textContent=title; $("#player").hidden=false; document.body.classList.add("has-player");
    updateControls(); setStatus("正在轻轻打开…");
    clearInterval(uiClock);uiClock=setInterval(tick,500);
    try {
      if (kind==="speech") {
        speechParts=options.parts || (options.text.match(/[^。！？；\n]+[。！？；]?/g)||[options.text]).flatMap(s=>s.length>100?(s.match(/.{1,70}/g)||[]):[s]).filter(Boolean);
        speechIndex=Math.min(options.index || 0, Math.max(0,speechParts.length-1)); speakPart();
      } else if (kind === "book-voice") {
        if (!window.NIGHT_BOOK_VOICE) throw new Error("书架新音色需要使用网页版。");
        const player = new window.NIGHT_BOOK_VOICE.Player();
        bookVoice = player;
        player.volume(state.volume);
        const labels = { loading: "正在准备书架音色…", buffering: "正在缓存章节语音…", playing: "轻声读给你听" };
        session.voiceStatus = labels.loading;
        await player.start({
          ...options, pace, mobile: mobileAudio,
          status: (status, detail) => {
            if (op !== operation) return;
            if (status === "loading" || status === "caching" || status === "renderProgress") {
              const label = status === "loading" ? "下载语音包" : status === "caching" ? "整章缓存" : "语音合成";
              showBookProgress(label, detail);
              if (status !== "renderProgress") session.voiceStatus = detail?.total
                ? `${label} ${Math.floor(detail.completed / detail.total * 100)}% · ${detail.completed}/${detail.total}` : "准备语音包…";
              tick();
              return;
            }
            if (session.preparingChapter && ["manual", "playing"].includes(status)) {
              session.preparingChapter = false;
              state.deadline = Date.now() + state.minutes * 60000;
              bookProgress.hidden = true;
            }
            if (status === "manual") {
              session.voiceStatus = "轻声读给你听";
              pauseSession("声音准备好了 · 点继续播放");
            } else {
              session.voiceStatus = labels[status];
              tick();
            }
          },
        });
        if (op === operation) finishSession("这一章讲完了。晚安。");
      } else if(kind==="paced") {
        const player=new window.NIGHT_PACING.Player();pacedAudio=player;
        player.volume(state.volume);
        await player.start(options.src,pace,softer,()=>{if(op===operation){options.progress?.();finishSession("讲完了。晚安。");}});
        if(op!==operation)return;
        if(!state.playing)await player.pause();
      } else if (kind==="recording"||kind==="audio") {
        if (kind==="recording"&&!recording) throw new Error("先在「写给你」里放入一段录音。");
        const audio = new Audio(kind==="audio"?options.src:recording); fileAudio=audio; audio.volume=state.volume;
        session.voiceStatus = "正在打开音频…";
        audio.onplaying = () => { if (op === operation) { session.voiceStatus = "正在轻轻播放"; tick(); } };
        audio.onwaiting = () => { if (op === operation) { session.voiceStatus = "正在缓冲音频…"; tick(); } };
        audio.onended=()=>{if(op===operation){options.progress?.();finishSession(kind==="audio"?"讲完了。晚安，不用回我。":"录音放完了。晚安。");}};
        audio.onerror=()=>{if(op===operation){stopSession("",false);showToast(kind==="audio"?"音频文件没能播放。请在微信右上角选择用系统浏览器打开，再点播放。":"这段录音无法播放，请试试 MP3、M4A 或 WAV。");}};
        await audio.play();
        if(op!==operation||!state.playing){audio.pause();return;}
      } else if (options.sound && options.sound!=="silent") {
        const ownEngine=new AmbientEngine(); engine=ownEngine;
        await ownEngine.start(options.sound,state.volume,state.deadline);
        if(op!==operation||!state.playing){ownEngine.close();return;}
      }
      if(op!==operation)return;
      tick();updateControls();
    } catch(error) {
      if(op!==operation)return;
      stopSession("",false);
      const message = error.name === "NotAllowedError"
        ? "当前浏览器没有放行声音。请用系统浏览器打开网页，再点一次播放。"
        : kind === "paced" ? "停顿和柔化模式没能播放。请选「直接播放 MP3」，再点播放。" : error.message;
      showToast(message || "声音没能打开，请再点一次。");
    }
  }
  function pauseSession(reason = "") {
    if(!session||!state.playing)return;
    state.playing=false;
    session.pausedStatus=reason;
    if(session.kind==="speech")cancelSpeech();
    if(engine){engine.close();engine=null;}
    if(fileAudio)fileAudio.pause();
    pacedAudio?.pause().catch(()=>{});
    bookVoice?.pause().catch(()=>{});
    updateControls();tick();if(reason)setStatus(reason);
  }
  async function resumeSession() {
    if(!session||state.playing)return;
    if(!session.preparingChapter && remaining()<=0){stopSession("定时已经结束。今晚就到这里。");return;}
    const op=operation;state.playing=true;session.pausedStatus="";session.breathStart=Date.now();updateControls();
    try{
      if(session.kind==="speech")speakPart();
      else if(session.kind==="paced")await pacedAudio.resume();
      else if(session.kind==="book-voice")await bookVoice.resume();
      else if(session.kind==="recording"||session.kind==="audio"){if(!fileAudio)throw new Error("请重新选择音频。");const audio=fileAudio;await audio.play();if(op!==operation||!state.playing){audio.pause();return;}}
      else if(session.sound&&session.sound!=="silent"){
        const ownEngine=new AmbientEngine();engine=ownEngine;
        await ownEngine.start(session.sound,state.volume,state.deadline);
        if(op!==operation||!state.playing){ownEngine.close();return;}
      }
      if(op===operation)tick();
    }catch(e){if(op===operation){pauseSession();showToast(e.message||"暂时无法继续，请重新打开。");}}
  }
  $("#toggle-play").addEventListener("click",()=>state.playing?pauseSession():resumeSession());
  $("#stop-play").addEventListener("click",()=>stopSession());
  $("#timer").addEventListener("change",e=>{
    state.minutes=Number(e.target.value);
    if(session){state.deadline=Date.now()+state.minutes*60000;engine?.arm(state.volume,state.deadline);tick();}
  });
  $("#volume").addEventListener("input",e=>{
    state.volume=Number(e.target.value)/100;$("#volume-value").textContent=`${e.target.value}%`;
    if(fileAudio)fileAudio.volume=state.volume;
    pacedAudio?.volume(state.volume);
    bookVoice?.volume(state.volume);
    engine?.arm(state.volume,state.deadline);
    if(utterance)utterance.volume=state.volume; // Speech engines may apply this on the next sentence.
  });
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden){pauseSession("已在后台暂停 · 返回后可继续");if(recorder?.state==="recording")stopRecording();}
    else {if(session&&!session.preparingChapter&&remaining()<=0)stopSession("定时已经结束。晚安。");loadVoices();}
  });
  window.addEventListener("pagehide",()=>{stopSession("",false);stopRecording();});

  function trackInfo(id) { return narration.tracks[narrator]?.[id]; }
  function trackSource(info) { return embeddedAudio[info.src] || info.src; }
  function playTrack(track,title,progress,direct=false) {
    const canProcess=!direct && recordedPlayback === "processed" && window.NIGHT_PACING && (window.AudioContext||window.webkitAudioContext);
    return startSession(canProcess?"paced":"audio",title,{src:trackSource(track),progress});
  }
  function readingSettings(soft=true) {
    return `<div class="listening-settings">${soft?'<label>播放方式 <select id="recorded-playback"><option value="direct">直接播放 MP3</option><option value="processed">停顿与柔化</option></select></label>':""}<label>朗读速度 <select id="reading-pace"><option value="normal">原速</option><option value="slow">慢一点</option><option value="slower">再慢一点</option></select></label>${soft?'<label class="soft-switch"><input id="reading-softness" type="checkbox">柔化声音</label>':""}</div><p id="pacing-note" class="small-note">${soft?"":"速度设置调整句间停顿。"}</p>`;
  }
  function bindReadingSettings() {
    const paceField=$("#reading-pace"), softField=$("#reading-softness");
    const playbackField=$("#recorded-playback");
    if (playbackField) {
      const syncPlayback = () => {
        const direct = recordedPlayback === "direct";
        paceField.disabled = softField.disabled = direct;
        $("#pacing-note").textContent = direct
          ? "直接播放原录音。需要延长停顿或柔化时，可切换播放方式。"
          : "增减句间停顿，字音按原速播放。柔化会轻收尖锐的高频。";
      };
      playbackField.value = recordedPlayback;
      syncPlayback();
      playbackField.onchange = () => {
        recordedPlayback = playbackField.value;
        saveSoundSettings();
        if (["audio", "paced"].includes(session?.kind)) stopSession("", false);
        syncPlayback();
      };
    }
    if(paceField){
      paceField.value=pace;
      paceField.onchange=e=>{pace=e.target.value;saveSoundSettings();if(session?.kind==="paced")$("#pacing-note").textContent="新的停顿速度将在下次打开音频时使用。";};
    }
    if(softField){
      softField.checked=softer;
      softField.onchange=e=>{softer=e.target.checked;saveSoundSettings();pacedAudio?.soften(softer);};
    }
  }
  function narrate(id,title,text) {
    if(narrator==="device"){startSession("speech",title,{text});return;}
    const track=trackInfo(id);
    if(!track){showToast("这段音频暂时无法播放。可以先看文字，或听他的真人录音。");return;}
    playTrack(track,title);
  }
  function voiceMarkup() {
    return `<div class="narrator-box"><div class="voice-field"><span>谁来轻声读</span><select id="narrator-select" aria-label="选择朗读音色" ${narration.voices.length<2?"hidden":""}>${narration.voices.map(v=>`<option value="${escapeHTML(v.id)}">${escapeHTML(v.label)}</option>`).join("")}</select><button class="secondary voice-preview" id="preview-voice" aria-label="试听当前音色">试听</button></div><p id="voice-note" class="small-note"></p>${readingSettings()}</div>`;
  }
  function bindVoice() {
    loadVoices();
    const sync=()=>{
      $("#narrator-select").value=narrator;
      $("#voice-note").textContent=narration.voices.find(v=>v.id===narrator)?.description||"";
    };
    sync();
    $("#narrator-select").onchange=e=>{
      narrator=e.target.value;try{localStorage.setItem("moon-room-narrator",narrator);}catch{}
      if(["speech","audio","paced"].includes(session?.kind))stopSession("",false);
      sync();
    };
    $("#preview-voice").onclick=()=>{
      if(session?.title==="音色试听"){state.playing?pauseSession():resumeSession();return;}
      narrate("preview","音色试听","今天辛苦了。有想说的，我就听着。困了就先睡，明天醒了我们再聊。");
    };
    bindReadingSettings();
  }

  function openSheet(title, mode) {
    if(!$("#sheet").open)lastFocus=document.activeElement;
    activeMode=mode;$("#sheet-title").textContent=title;
    $("#sheet-eyebrow").textContent=mode==="shelf"?"夜读":mode==="settings"?"写给你":"晚安小屋";
    if(!$("#sheet").open)$("#sheet").showModal();
  }
  function closeSheet() { $("#record-preview")?.pause();$("#sheet").close();lastFocus?.focus(); }
  $("#close-sheet").addEventListener("click",closeSheet);
  $("#sheet").addEventListener("click",e=>{if(e.target===$("#sheet")){const r=$("#sheet").getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeSheet();}});
  $("#sheet").addEventListener("close",()=>{$("#record-preview")?.pause();if(recorder?.state==="recording")stopRecording();lastFocus?.focus();});
  function panelEnd() { return `<p id="panel-status" class="inline-status" role="status"></p><p class="small-note">只在你点击后播放。切到后台或锁屏时会暂停；返回后可继续。定时仍按原来的时间结束。</p>`; }
  function openWords() {
    openSheet("有句话，想说给你听。","words");
    const groups=content.wordGroups;
    if(!groups[wordGroup].indices.includes(wordIndex))wordIndex=groups[wordGroup].indices[0];
    const position=groups[wordGroup].indices.indexOf(wordIndex)+1;
    $("#sheet-body").innerHTML=`<p class="sheet-intro">不用找一句最合适的。听一小会儿，困了就睡。</p><div class="mood-tabs" aria-label="今晚的心情">${groups.map((g,i)=>`<button class="mood-tab ${wordGroup===i?"selected":""}" data-word-group="${i}" aria-pressed="${wordGroup===i}">${g.title}</button>`).join("")}</div><blockquote class="quote">${escapeHTML(currentWords())}</blockquote><div class="library-meta"><span>${groups[wordGroup].title}</span><span>${position} / ${groups[wordGroup].indices.length} · 共 ${content.words.length} 段</span></div>${voiceMarkup()}<div class="button-row"><button class="primary" id="speak-words">听这句晚安</button><button class="secondary" id="next-words">换一句</button></div>${profile.message?`<details><summary>看看他专门写给你的留言</summary><p class="custom-message">${escapeHTML(profile.message)}</p>${profile.from?`<p class="small-note">—— ${escapeHTML(profile.from)}</p>`:""}<p class="small-note">这段留言可以静静地看。想听他的声音，可在「写给你」里放入本人朗读的录音。</p></details>`:""}${recording?`<div class="button-row"><button class="secondary" id="hear-recording">听他的真人录音</button></div>`:""}${panelEnd()}`;
    bindVoice();
    $("#speak-words").onclick=()=>{narrate("w"+String(wordIndex).padStart(2,"0"),"一句晚安",currentWords());closeSheet();};
    $("#next-words").onclick=()=>{if(session?.mode==="words")stopSession("",false);const ids=groups[wordGroup].indices;wordIndex=ids[(ids.indexOf(wordIndex)+1)%ids.length];openWords();};
    document.querySelectorAll("[data-word-group]").forEach(b=>b.onclick=()=>{if(session?.mode==="words")stopSession("",false);wordGroup=Number(b.dataset.wordGroup);wordIndex=groups[wordGroup].indices[0];openWords();});
    if($("#hear-recording"))$("#hear-recording").onclick=()=>{startSession("recording","给你的真人晚安");closeSheet();};
  }
  function openStories() {
    openSheet("讲一个，没有悬念的故事。","story");
    $("#sheet-body").innerHTML=`<p class="sheet-intro">一共 ${content.stories.length} 个小故事。听到哪里都可以停，不必坚持听完。</p>${voiceMarkup()}<div class="choice-list scroll-choices" aria-label="选择睡前故事">${content.stories.map((s,i)=>`<button class="list-option ${i===selectedStory?"selected":""}" data-story="${i}" aria-pressed="${i===selectedStory}"><span class="list-icon" aria-hidden="true">${icon(["moon","book-open","leaf"][i%3])}</span><span><strong>${s.title}</strong><small>${s.duration} · ${s.subtitle}</small></span><span class="tick">${i===selectedStory?"✓":""}</span></button>`).join("")}</div><details><summary>想先看看故事里的文字</summary><div class="story-text story-reading">${escapeHTML(content.stories[selectedStory].text)}</div></details><div class="button-row"><button class="primary" id="speak-story">闭上眼，听这个故事</button></div><p class="small-note">每次只播放这一篇，讲完就停。实际时长随音色而略有差别。</p>${panelEnd()}`;
    bindVoice();
    document.querySelectorAll("[data-story]").forEach(b=>b.onclick=()=>{selectedStory=Number(b.dataset.story);openStories();});
    $("#speak-story").onclick=()=>{const s=content.stories[selectedStory];narrate("s-"+s.id,s.title,s.text);closeSheet();};
  }
  function openSounds() {
    openSheet("调一场自己的夜色","sound");
    const picked=Object.keys(mix);
    const label=id=>content.sounds.find(s=>s.id===id).title;
    const bookmark=()=>{try{localStorage.setItem("moon-room-mix",JSON.stringify(mix));}catch{}};
    const updateMix=()=>{
      bookmark();
      if(session?.kind==="ambient"){
        session.sound={...mix};
        if(!Object.keys(mix).length)stopSession("",false);
        else { engine?.syncMix(mix);$("#playing-title").textContent=Object.keys(mix).map(label).join(" · "); }
      }
    };
    const scroll=$(".sound-tiles")?.scrollTop || 0;
    $("#sheet-body").innerHTML=`<p class="sheet-intro">最多叠加三层。每层可以单独调音量。</p>
      <div class="mix-controls">${picked.length?picked.map(id=>`<label><span>${label(id)}</span><input type="range" min="0" max="100" value="${mix[id]}" aria-label="${label(id)}音量" data-level="${id}"></label>`).join(""):"<p>先选一个你喜欢的声音。</p>"}</div>
      <div class="sound-tiles" aria-label="选择背景声音">${content.sounds.map(s=>`<button class="sound-tile ${picked.includes(s.id)?"selected":""}" data-sound="${s.id}" aria-pressed="${picked.includes(s.id)}">${icon(s.icon)}<strong>${s.title}</strong><small>${s.description}</small></button>`).join("")}</div>
      <div class="button-row"><button class="primary" id="start-sound" ${picked.length?"":"disabled"}>播放这组声音</button></div>${panelEnd()}`;
    const tiles=$(".sound-tiles");if(tiles)tiles.scrollTop=scroll;
    document.querySelectorAll("[data-sound]").forEach(b=>b.onclick=()=>{
      const id=b.dataset.sound;
      if(Object.hasOwn(mix,id))delete mix[id];
      else if(Object.keys(mix).length<3)mix[id]=60;
      else {const status=$("#panel-status");if(status)status.textContent="已选三层，先取消一层再添加。";return;}
      updateMix();openSounds();
      $(`[data-sound="${id}"]`)?.focus({preventScroll:true});
    });
    document.querySelectorAll("[data-level]").forEach(slider=>slider.oninput=()=>{mix[slider.dataset.level]=Number(slider.value);updateMix();});
    $("#start-sound").onclick=()=>{if(picked.length){startSession("ambient",picked.map(label).join(" · "),{sound:{...mix}});closeSheet();}};
  }

  function openQuiet() {
    openSheet("不说话，也是在陪你。","quiet");
    $("#sheet-body").innerHTML=`<p class="sheet-intro">不用刻意呼吸。舒服的话，就跟着慢一点。<br>也可以闭上眼睛，什么都不做。</p><div class="breathing-wrap"><div id="breathing-orb" class="breathing-orb">慢一点</div><p class="breath-caption">轻轻吸气约 4 秒 · 慢慢呼气约 6 秒<br>不屏息，不必勉强跟上</p></div><label class="field">想要一点背景声音吗？<select id="quiet-sound"><option value="silent">就这样安静地待着</option><option value="strings">暖弦乐，轻轻垫在背景里</option><option value="brown">均匀低沉的棕噪</option><option value="rain">很轻的雨声</option></select></label><div class="button-row"><button id="start-session" class="primary">开始陪伴</button><button id="quiet-stop" class="secondary">结束陪伴</button></div><p class="small-note">可以收起面板、把手机屏幕调暗；切后台或锁屏时会暂停。若觉得不舒服，按自己的节奏呼吸即可。</p><p id="panel-status" role="status" class="inline-status"></p>`;
    $("#quiet-sound").value=quietSound;
    $("#quiet-sound").onchange=e=>{quietSound=e.target.value;if(session?.kind==="quiet")stopSession("",false);};
    $("#start-session").onclick=()=>{if(session?.kind==="quiet"){state.playing?pauseSession():resumeSession();}else startSession("quiet","静静陪着你",{sound:quietSound});updateControls();};
    $("#quiet-stop").onclick=()=>stopSession();updateControls();
  }
  document.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>({words:openWords,story:openStories,sound:openSounds,quiet:openQuiet,shelf:()=>library.open()}[b.dataset.mode]()));
  const library=window.NIGHT_LIBRARY?.mount({
    openSheet,closeSheet,escapeHTML,showToast,loadVoices,readingSettings,bindReadingSettings,mobileAudio,
    useVoice:value=>{preferredVoice=value;}, voices:()=>ttsVoices,
    playBook:(title, options)=>startSession("book-voice",title,options),
    playOfflineBook:(title,options)=>startSession("speech",title,{...options,book:true}),
    playTrack,track:id=>narration.tracks.xiaozhan_gentle?.[id]
  });
  const light=$("#light-toggle");
  if(light){
    let dimmed=false;try{dimmed=localStorage.getItem("moon-room-dim")==="true";}catch{}
    const paint=()=>{document.body.classList.toggle("lights-low",dimmed);light.setAttribute("aria-pressed",String(dimmed));light.querySelector("span").textContent=dimmed?"调亮灯光":"调暗灯光";};
    paint();
    light.onclick=()=>{dimmed=!dimmed;paint();try{localStorage.setItem("moon-room-dim",String(dimmed));}catch{}};
  }

  async function dataURLFromBlob(blob) {
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error("录音读取失败，请重新选择。"));reader.readAsDataURL(blob);});
  }
  async function acceptRecording(file) {
    if(!file)return;
    if(file.size>12*1024*1024){showToast("请选 12 MB 以内的录音，方便打开和分享。");return;}
    if(!file.type.startsWith("audio/")&&!/\.(mp3|m4a|wav|ogg|webm|aac)$/i.test(file.name||"")){showToast("请选择音频文件，例如 MP3、M4A 或 WAV。");return;}
    try{
      const data=await dataURLFromBlob(file);
      if(!validAudioData(data)){showToast("无法识别这段音频，请转换成 MP3 或 M4A 后重试。");return;}
      recording=data;recordingName=safeText(file.name,80)||"刚刚录下的晚安";updateRecordingUI();
      showToast("录音已放好，只保存在当前页面；离开前请导出专属网页。");
    }catch(e){showToast(e.message);}
  }
  function updateRecordingUI() {
    const preview=$("#record-preview");
    if(preview){preview.hidden=!recording;preview.onplay=()=>stopSession("",false);if(recording)preview.src=recording;else preview.removeAttribute("src");}
    const status=$("#record-status");if(status)status.textContent=recording?`已放入：${recordingName}（当前页面）`:"还没有放入录音";
    const remove=$("#remove-recording");if(remove)remove.disabled=!recording;
  }
  async function startRecording() {
    if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){showToast("当前浏览器不能直接录音。可以用手机录音机录好，再导入文件。");return;}
    stopSession("",false);
    $("#record-preview")?.pause();
    const button=$("#record-button");if(button)button.disabled=true;
    try{
      micStream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(!$("#sheet").open||activeMode!=="settings"){micStream.getTracks().forEach(t=>t.stop());micStream=null;return;}
      const type=["audio/webm;codecs=opus","audio/mp4","audio/ogg;codecs=opus"].find(t=>MediaRecorder.isTypeSupported(t));
      recorder=new MediaRecorder(micStream,type?{mimeType:type}:undefined);
      const chunks=[];recorderDiscard=false;
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      recorder.onstop=async()=>{
        const mime=recorder.mimeType||type||"audio/webm";
        micStream?.getTracks().forEach(t=>t.stop());micStream=null;
        clearInterval(recordTimer);
        if(!recorderDiscard&&chunks.length){
          const blob=new Blob(chunks,{type:mime});
          if(blob.size<=12*1024*1024){recording=await dataURLFromBlob(blob);recordingName="刚刚录下的晚安";updateRecordingUI();}
          else showToast("这段录音较大，请用录音机压缩为 12 MB 以内再导入。");
        }
        if($("#record-button")){$("#record-button").textContent="录一段晚安";$("#record-button").disabled=false;}
        if($("#stop-record"))$("#stop-record").disabled=true;
      };
      recorder.onerror=()=>{stopRecording();showToast("录音中断，请用手机录音机录好后导入。");};
      recorder.start();recordDeadline=Date.now()+5*60000;
      if(button){button.textContent="正在录音…";button.disabled=true;}
      $("#stop-record").disabled=false;
      recordTimer=setInterval(()=>{
        if(Date.now()>=recordDeadline){stopRecording();return;}
        const elapsed=Math.floor((5*60000-(recordDeadline-Date.now()))/1000);
        if($("#record-status"))$("#record-status").textContent=`正在录音 ${Math.floor(elapsed/60)}:${String(elapsed%60).padStart(2,"0")} · 最多 5 分钟`;
      },500);
    }catch(e){
      micStream?.getTracks().forEach(t=>t.stop());micStream=null;
      showToast("没有获得麦克风权限。也可以直接导入手机录音文件。");
      if(button)button.disabled=false;
    }
  }
  function stopRecording() {
    clearInterval(recordTimer);
    if(recorder?.state==="recording")recorder.stop();
    else {micStream?.getTracks().forEach(t=>t.stop());micStream=null;}
  }
  function readProfileForm() {
    profile={name:safeText($("#name-input")?.value,18),from:safeText($("#from-input")?.value,18),message:safeText($("#message-input")?.value,240)};
    saveProfile();
  }
  function openSettings() {
    openSheet("把这份晚安，写成你们的。","settings");
    $("#sheet-body").innerHTML=`<p class="sheet-intro">不用写得漂亮，像平时跟她说话就好。</p><label class="field">你平时怎么叫她？<input id="name-input" maxlength="18" placeholder="留空也可以" autocomplete="off" value="${escapeHTML(profile.name)}"></label><label class="field">你的落款<input id="from-input" maxlength="18" placeholder="比如：我" autocomplete="off" value="${escapeHTML(profile.from)}"></label><label class="field">想亲口说的一句话 <span class="small-note">（选填，240 字以内）</span><textarea id="message-input" maxlength="240" placeholder="今天辛苦了。别想太多，先睡一个好觉。">${escapeHTML(profile.message)}</textarea></label><div class="button-row"><button class="primary" id="save-profile">保存这份晚安</button></div><details id="record-details"><summary>放入他的真人录音</summary><p class="small-note">导入录音，或点击录一段。仅在你点录音并同意后使用麦克风，最长 5 分钟。录音留在当前页面，刷新会丢失；导出专属网页后才能随文件保存。</p><label class="field">导入音频（最多 12 MB）<input id="audio-file" class="file-input" type="file" accept="audio/*,.m4a,.mp3,.wav"></label><div class="recording-actions"><button id="record-button" class="secondary">录一段晚安</button><button id="stop-record" class="secondary" disabled>结束录音</button></div><p id="record-status" class="inline-status" role="status"></p><audio id="record-preview" controls preload="metadata" hidden></audio><button class="text-button" id="remove-recording">移除这段录音</button></details><details><summary>保存或分享专属版本</summary><p class="small-note">分享链接可带上称呼和文字；拿到链接的人也能看到这些内容。录音不会跟随链接发送。若带录音，请导出完整网页，再上传到你自己的静态托管。</p><div class="button-row"><button id="share-custom" class="secondary">生成专属链接</button><button id="export-page" class="secondary">导出专属网页</button></div><p id="export-status" class="inline-status" role="status"></p></details>`;
    $("#save-profile").onclick=()=>{readProfileForm();showToast("已经写好了。");};
    $("#audio-file").onchange=e=>acceptRecording(e.target.files[0]);
    $("#record-button").onclick=startRecording;$("#stop-record").onclick=stopRecording;
    $("#remove-recording").onclick=()=>{if(session?.kind==="recording")stopSession("",false);recording="";recordingName="";updateRecordingUI();};
    $("#record-preview").onplay=()=>stopSession("",false);
    $("#share-custom").onclick=()=>{readProfileForm();openShare();};
    $("#export-page").onclick=()=>{readProfileForm();exportPage();};updateRecordingUI();
  }
  $("#personalize").onclick=openSettings;
  $("#hero-start").onclick=openWords;
  $(".brand").addEventListener("click",event=>{event.preventDefault();window.scrollTo({top:0,behavior:"instant"});});
  function shareURL() {
    if(!/^https?:$/.test(location.protocol)||["127.0.0.1","localhost","[::1]"].includes(location.hostname))return "";
    const url=new URL(location.href);url.hash="";url.search="";
    if(profile.name||profile.from||profile.message)url.hash="for="+encodeURIComponent(JSON.stringify(profile));
    return url.href;
  }
  function openShare() {
    openSheet("把这份晚安，送到她手里。","share");
    const url=shareURL();
    $("#sheet-body").innerHTML=url?`<p class="sheet-intro">复制链接发给她，用手机浏览器打开就好。</p><label class="field">专属晚安链接<input id="share-url" class="share-input" readonly value="${escapeHTML(url)}"></label><div class="button-row"><button class="primary" id="copy-url">复制链接</button>${navigator.share?`<button class="secondary" id="native-share">打开手机分享</button>`:""}</div><p class="small-note">称呼和留言随链接携带，任何拿到链接的人都可以看到。真人录音只在当前页面，普通链接不包含临时导入的录音；已预置的合成朗读随公开网页提供。</p>`:`<p class="notice">这是本地文件或本机预览，目前没有可以让她远程打开的网址。请将完整静态文件上传到托管服务后，再分享网页地址。</p><div class="button-row"><button class="primary" id="export-local">导出完整网页</button></div><p class="small-note">可把导出的 HTML 放到静态托管目录并命名为 index.html。不需要服务器程序或收费 API。手机聊天软件未必允许直接运行 HTML 附件。</p><p id="export-status" class="inline-status" role="status"></p>`;
    if(url){
      $("#copy-url").onclick=async()=>{try{await navigator.clipboard.writeText(url);showToast("链接复制好了，可以发给她了。");}catch{$("#share-url").focus();$("#share-url").select();showToast("请长按链接，选择复制。");}};
      if($("#native-share"))$("#native-share").onclick=async()=>{try{await navigator.share({title:"给你留了一盏小灯",text:"困了就放下手机。不用回我，安心睡就好。",url});}catch(e){if(e.name!=="AbortError")showToast("可以直接复制上面的链接。");}};
    }else $("#export-local").onclick=exportPage;
  }
  $("#share-button").onclick=openShare;
  async function exportPage() {
    if(recorder?.state==="recording"){showToast("先结束录音，再导出完整网页。");return;}
    const output=$("#export-status");if(output)output.textContent="正在把文字、声音和录音收进一个文件…";
    try{
      let html;
      if(window.NIGHT_SOURCE)html=window.NIGHT_SOURCE;
      else{
        const scripts=["audio.js","content.js","books.js","pacing.js","library.js","app.js"];
        const paths=["index.html","style.css?v=night-reading-1",...scripts.map(name=>name+"?v=night-reading-1")];
        const [documentText,css,...sources]=await Promise.all(paths.map(async path=>{const r=await fetch(new URL(path,location.href));if(!r.ok)throw new Error("网页文件读取失败，请联网后再试。");return r.text();}));
        let inlinedCSS=css;
        if(css.includes('url("assets/moon-lake.webp")')){
          const artResponse=await fetch(new URL("assets/moon-lake.webp",location.href));
          if(!artResponse.ok)throw new Error("夜景图片读取失败，请联网后重试。");
          const artData=await dataURLFromBlob(await artResponse.blob());
          inlinedCSS=css.replaceAll('url("assets/moon-lake.webp")',()=>`url("${artData}")`);
        }
        html=documentText.replace('<link rel="stylesheet" href="style.css?v=night-reading-1">',()=>`<style>${inlinedCSS}</style>`);
        html=html.replace(/<script src="book-voice\.js\?[^"]+"><\/script>/,"");
        scripts.forEach((name,i)=>{
          const tag=new RegExp('<script src="' + name.replace(".","\\.") + '\\?v=[^"]+"><\\/script>');
          html=html.replace(tag,()=>"<script>"+sources[i].replace(/<\/script/gi,"<\\/script")+"</script>");
        });
      }
      const audioMap={...embeddedAudio};
      const audioPaths=[...new Set(Object.values(narration.tracks).flatMap(v=>Object.values(v).map(t=>t.src)))];
      let done=0;
      for(let i=0;i<audioPaths.length;i+=4){
        await Promise.all(audioPaths.slice(i,i+4).map(async src=>{
          if(!audioMap[src]){const response=await fetch(new URL(src,location.href));if(!response.ok)throw new Error("音频未能收齐，请联网后再试。");audioMap[src]=await dataURLFromBlob(await response.blob());}
          done++;if(output)output.textContent=`正在收好声音 · ${done} / ${audioPaths.length}`;
        }));
      }
      // Keep the source template small: audio is stored once, outside the template.
      const template=html.replace(/<script id="audio-data" type="application\/json">[\s\S]*?<\/script>/,()=>'<script id="audio-data" type="application/json">{}</script>');
      const encode=s=>JSON.stringify(s).replace(/</g,"\\u003c");
      const config={...profile,recording};
      html=template.replace(/<script id="embedded-config" type="application\/json">[\s\S]*?<\/script>/,()=>`<script id="embedded-config" type="application/json">${encode(config)}</script>`);
      const cleanTemplate=template.replace(/<script id="embedded-config" type="application\/json">[\s\S]*?<\/script>/,()=>'<script id="embedded-config" type="application/json">{}</script>');
      html=html.replace("</head>",()=>`<script id="source-template">window.NIGHT_SOURCE=${encode(cleanTemplate)};</script></head>`);
      html=html.replace(/<script id="audio-data" type="application\/json">[\s\S]*?<\/script>/,()=>`<script id="audio-data" type="application/json">${encode(audioMap)}</script>`);
      const blob=new Blob([html],{type:"text/html;charset=utf-8"}),url=URL.createObjectURL(blob);
      const a=document.createElement("a");a.href=url;a.download="给你的晚安.html";document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
      if(output)output.textContent="完整网页已生成。含当前称呼、留言、预制音频，以及放入的录音。";
      showToast("专属网页已生成，请在浏览器下载列表中保存。");
    }catch(e){if(output)output.textContent=e.message;showToast("导出未成功。请使用随项目交付的单文件版，或在网页托管后重试。");}
  }
  $("#about-button").onclick=()=>{
    openSheet("安心使用这间小屋。","about");
    $("#sheet-body").innerHTML=`<div class="legal"><h3>今晚怎么用</h3><p>选择一种陪伴，点击播放。底部可以暂停、继续、关闭和调音量，也可以选 5、15、30 或 60 分钟定时。故事、书架章节和晚安话读完就停止，不自动接着播。</p><h3>手机上的声音</h3><p>需要点击才能播放，请检查手机媒体音量。建议用 Safari 或 Chrome；聊天软件内置浏览器可能不支持语音或录音。切后台或锁屏时，本页会暂停陪伴；回到页面可以手动继续，定时不会因此延长。网页不能保证手机后台持续播放。</p><p>预制朗读是提前生成的 AI 合成音频，同一音色在不同手机上保持一致。「他的声音」提供原版与温柔版，使用本人提供并授权使用的录音制作；「肖战AI」提供清爽版与温柔版，使用提供的视频人声参考生成。所有预制朗读都是 AI 合成，非肖战本人朗读或背书，与真人说话仍有差别。想听完整的真人表达，可以在「写给你」中加入本人录音。</p><h3>语速和柔化</h3><p>预制音频慢速保留字音，只拉长能识别到的自然停顿。速度在下次播放时生效，柔化可在播放时切换。</p><h3>你的称呼与录音</h3><p>称呼和留言保存在本机浏览器；专属链接把这些文字放进链接片段，获得链接的人可读。录音仅在当前页面内存，刷新会丢失；导出的 HTML 会包含录音。页面的录音、导入功能不上传录音；本人音色的原始参考录音和模型特征未放入公开网页，仅提供经授权的合成结果。不接广告或统计服务。网页托管服务可能保留访问日志。</p><h3>声音和文字从哪里来</h3><p>枕边故事、晚安话和《末班车没有终点》为本项目原创，夜景插画由 AI 生成。公版图书和学习资料来源见书架。页面使用 Lucide 图标（ISC 许可，随项目保留许可文本）。十五种背景声音由浏览器实时合成，不是自然环境实录或乐器实录，未复制商用音乐。朗读使用本地开源语音模型；来源、版本和许可证见随项目交付的说明。交互参考 <a href="https://github.com/remvze/moodist" target="_blank" rel="noopener noreferrer">Moodist</a>、<a href="https://github.com/goldfire/howler.js" target="_blank" rel="noopener noreferrer">Howler.js</a> 与 <a href="https://github.com/sdkcarlos/artyom.js" target="_blank" rel="noopener noreferrer">Artyom.js</a>（代码均为 MIT；Moodist 音频另有许可）。本页没有引入它们的代码或音频。</p><p>“一起听”指各自打开同一页面、约好播放，不是双端实时同步。这是日常睡前陪伴，不承诺助眠效果。</p></div>`;
  };
})();



