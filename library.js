(() => {
  "use strict";
  const $ = selector => document.querySelector(selector);
  const $all = selector => Array.from(document.querySelectorAll(selector));
  const MAX_TEXT_MB = 20;
  const MAX_TEXT = MAX_TEXT_MB * 1024 * 1024;
  const CHAPTER_LAYOUT = 2;
  const headings = /^[\t \u3000]*(?:第[〇零一二三四五六七八九十百千万兩两0-9]+[章回节卷集篇]|chapter[\t ]+[\divxlc]+)[^\n]{0,80}$/gim;

  function splitSpeech(text) {
    const sections = text.match(/[^。！？；…\n]+[。！？；…]*|[。！？；…]+/gu) || [];
    return sections.flatMap(section => {
      const line = section.trim();
      if (line.length <= 90) return line ? [line] : [];
      const groups = line.match(/[^，、：,]+[，、：,]*|[，、：,]+/gu) || [line];
      return groups.flatMap(group => group.length <= 90 ? [group] : (group.match(/.{1,90}/gu) || []));
    });
  }
  function splitChapters(text) {
    text = text.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n").trim();
    const marks = Array.from(text.matchAll(headings));
    const blocks = marks.length
      ? [...(marks[0].index > 0 ? [{title:"序言", text:text.slice(0,marks[0].index).trim()}] : []),
        ...marks.map((m,i)=>({title:m[0].trim(),text:text.slice(m.index+m[0].length, marks[i+1]?.index ?? text.length).trim()}))]
      : [{title:"正文",text}];
    return blocks.filter(chapter=>chapter.text);
  }

  function restoreChapterLayout(book, bookmark) {
    if(book.chapterLayout===CHAPTER_LAYOUT || !book.chapters?.length)return {book,bookmark};
    const chapters=[];
    const legacyPart=title=>title.match(/^(.+) · ([1-9]\d*)$/u);
    const mapBookmark=bookmark && bookmark.chapterLayout!==CHAPTER_LAYOUT;
    let run=null;
    let updatedBookmark=bookmark;
    book.chapters.forEach((chapter,index)=>{
      const part=legacyPart(chapter.title);
      if(run && part?.[1]===run.title && Number(part[2])===run.next) {
        if(mapBookmark && bookmark.index===index)updatedBookmark={
          index:chapters.length-1,part:run.spokenParts+(Number(bookmark.part)||0),chapterLayout:CHAPTER_LAYOUT,
        };
        const previous=chapters.at(-1);
        previous.text+="\n"+chapter.text;
        run.spokenParts+=splitSpeech(chapter.text).length;
        run.next++;
        return;
      }
      const following=legacyPart(book.chapters[index+1]?.title || "");
      const startsRun=part?.[2]==="1" && following?.[1]===part[1] && following[2]==="2";
      chapters.push(startsRun?{...chapter,title:part[1]}:{...chapter});
      run=startsRun?{title:part[1],next:2,spokenParts:splitSpeech(chapter.text).length}:null;
      if(mapBookmark && bookmark.index===index)updatedBookmark={
        index:chapters.length-1,part:Number(bookmark.part)||0,chapterLayout:CHAPTER_LAYOUT,
      };
    });
    return {book:{...book,chapterLayout:CHAPTER_LAYOUT,chapters},bookmark:updatedBookmark};
  }
  function formatLocalText(text, rules) {
    if(rules?.simplify)text=text.replace(/\p{Script=Han}/gu,ch=>rules.simplify[ch] || ch);
    if(!rules?.numberedStories)return text;
    const paragraphs=[];
    let current="";
    function flush() {
      if(current)paragraphs.push(current);
      current="";
    }
    for(const line of text.split(/\r\n?|\n/u)) {
      const trimmed=line.trim();
      const match=trimmed.match(/^(\d{1,3})、([^。！？；，]{1,40})$/u);
      if(!trimmed || match || /^[\t 　]{2,}/u.test(line))flush();
      if(match)paragraphs.push(`第${match[1]}篇 ${match[2]}`);
      else current+=trimmed;
    }
    flush();
    return paragraphs.join("\n\n");
  }
  function firstStory(book) {
    return book.chapters?.length>1 && book.chapters[0].title==="序言"?1:0;
  }
  function openStorage() {
    return new Promise((resolve,reject)=>{
      if(!window.indexedDB){reject(new Error("当前浏览器无法保存本机书架。"));return;}
      const request=window.indexedDB.open("moon-room-books",1);
      request.onupgradeneeded=()=>request.result.createObjectStore("books",{keyPath:"id"});
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(new Error("本机书架无法打开。"));
      request.onblocked=()=>reject(new Error("本机书架被另一个页面占用，请关闭其他小屋页面后重试。"));
    });
  }
  async function storeBooks(mode, operate) {
    const db=await openStorage();
    try {
      return await new Promise((resolve,reject)=>{
        let tx;
        try { tx=db.transaction("books",mode,{durability:"strict"}); }
        catch { tx=db.transaction("books",mode); }
        const request=operate(tx.objectStore("books"));
        tx.oncomplete=()=>resolve(request?.result);
        tx.onabort=tx.onerror=()=>reject(new Error("本机书架无法保存，请检查浏览器存储空间。"));
      });
    } finally { db.close(); }
  }

  function mount(app) {
    const esc=app.escapeHTML;
    const collections=window.NIGHT_BOOKS || [];
    let own=null, booksLoading, storageError="", category="all", selectedChapter=0;
    let chapterMode="whole";
    try { if(localStorage.getItem("moon-room-chapter-mode")==="live")chapterMode="live"; } catch {}
    let bookmarks={};
    try { bookmarks=JSON.parse(localStorage.getItem("moon-room-bookmarks") || "{}") || {}; } catch {}
    const voiceOptions=window.NIGHT_BOOK_VOICE?.voices || [];
    let bookVoice=voiceOptions[0]?.id;
    try {
      const previous=localStorage.getItem("moon-room-book-voice");
      if (voiceOptions.some(voice=>voice.id===previous)) bookVoice=previous;
    } catch {}
    const categories=[["all","全部"],["serial","小说"],["classic","文学名著"],["study","每日学习"],["mine","我的书"]];
    function save(book,index,part) {
      bookmarks[book.id]={index,part,chapterLayout:CHAPTER_LAYOUT};
      try{localStorage.setItem("moon-room-bookmarks",JSON.stringify(bookmarks));}catch{}
    }
    const source=book=>book.url?`<a class="secondary shelf-link" href="${esc(book.url)}" target="_blank" rel="noopener noreferrer">${book.chapters?.length?"查看来源":"去正版阅读"}</a>`:"";
    const download=book=>book.download && location.protocol!=="file:" && !window.NIGHT_SOURCE?`<a class="secondary shelf-link" href="${esc(book.download)}" download>${esc(book.downloadLabel || "下载原文 TXT")}</a>`:"";
    const date=new Date();
    const days=Math.floor(Date.UTC(date.getFullYear(),date.getMonth(),date.getDate())/86400000);

    function open() {
      app.openSheet("夜读书架","shelf");
      draw();
      if(!booksLoading && !own) {
        storageError="";
        booksLoading=storeBooks("readonly",store=>store.getAll()).then(books=>{
          own=books.map(book=>{
            const restored=restoreChapterLayout(book,bookmarks[book.id]);
            if(restored.bookmark)bookmarks[book.id]=restored.bookmark;
            return restored.book;
          });
        }).catch(error=>{storageError=error.message;}).finally(()=>{booksLoading=null;if($("#shelf-grid"))draw();});
      }
    }

    function availableBooks() {
      if(!own)return [];
      const used=new Set();
      const featured=collections.map(entry=>{
        if(!entry.localFile)return entry;
        const titles=[entry.title,...entry.localFile.aliases].map(normalizeTitle);
        const saved=own.find(book=>book.chapters?.length && (book.entryId===entry.id || titles.includes(normalizeTitle(book.title))));
        if(!saved)return entry;
        used.add(saved.id);
        return {...saved,title:entry.title,author:entry.author,tag:entry.tag,tone:entry.tone,shelfCategory:entry.category};
      });
      return featured.concat(own.filter(book=>!used.has(book.id)));
    }

    function normalizeTitle(title) {
      return title.normalize("NFKC").replace(/[《》\s]/gu,"").replace(/\.txt$/i,"").replace(/\(\d+[-–—]\d+章\)$/u,"").replace(/_qinkan\.net$/i,"");
    }

    function backupShelf() {
      const idSet=new Set(own.map(book=>book.id));
      const positions=Object.fromEntries(Object.entries(bookmarks).filter(([id])=>idSet.has(id)));
      const file=new Blob([JSON.stringify({type:"moon-room-shelf",version:1,books:own,positions})],{type:"application/json"});
      const url=URL.createObjectURL(file);
      const link=document.createElement("a");
      link.href=url;
      link.download="晚安小屋-书架备份.json";
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),10000);
    }

    async function restoreShelf(file) {
      if(!file)return;
      try {
        if(file.size>64*1024*1024)throw new Error("书架备份文件过大。");
        const backup=JSON.parse(await file.text());
        if(backup?.type!=="moon-room-shelf" || backup.version!==1 || !Array.isArray(backup.books))throw new Error("请选择晚安小屋导出的书架备份。");
        const existing=new Set((own || []).map(book=>book.id));
        const recovered=[];
        for(const book of backup.books) {
          if(!/^local-[\w.-]{1,100}$/u.test(book?.id) || typeof book.title!=="string" || !book.title.trim() ||
             !Array.isArray(book.chapters) || !book.chapters.length || book.chapters.some(chapter=>
               typeof chapter?.title!=="string" || typeof chapter.text!=="string"))throw new Error("备份里有无法识别的书籍。");
          if(existing.has(book.id))continue;
          existing.add(book.id);
          recovered.push({id:book.id,entryId:typeof book.entryId==="string"?book.entryId:undefined,title:book.title.slice(0,80),
            author:"仅本机",tag:"我的书",category:"mine",chapterLayout:CHAPTER_LAYOUT,chapters:book.chapters.map(({title,text})=>({title,text}))});
        }
        if(recovered.length)await storeBooks("readwrite",store=>{for(const book of recovered)store.put(book);});
        own=(own || []).concat(recovered);
        for(const book of recovered) {
          const mark=backup.positions?.[book.id];
          if(Number.isInteger(mark?.index)&&mark.index>=0&&mark.index<book.chapters.length&&Number.isInteger(mark.part)&&mark.part>=0)save(book,mark.index,mark.part);
        }
        draw();
        app.showToast(recovered.length?`已恢复 ${recovered.length} 本书。`:"这些书已经在当前书架中。");
      }catch(error){app.showToast(error instanceof SyntaxError?"读取失败，请选择晚安小屋的 JSON 备份。":error.message);}
    }

    function draw() {
      const visible=availableBooks().filter(book=>category==="all" || book.category===category || book.shelfCategory===category);
      $("#sheet-body").innerHTML=`<div class="shelf-toolbar">
        <button class="secondary" id="add-book">＋ 放进自己的书</button>
        <button class="secondary" id="daily-reading">今天听一小段</button>
        <button class="secondary" id="shelf-backup" ${own?.length?"":"disabled"}>备份书架</button>
        <button class="secondary" id="shelf-restore" ${own?"":"disabled"}>恢复备份</button>
        <input id="shelf-backup-file" type="file" accept=".json,application/json" hidden>
      </div><div class="mood-tabs" aria-label="书架分类">${categories.map(([key,label])=>`<button class="mood-tab ${key===category?"selected":""}" data-category="${key}" aria-pressed="${key===category}">${label}</button>`).join("")}</div>
      <div id="shelf-grid" class="shelf-grid">${storageError?`<p role="status">${esc(storageError)} <button class="secondary" id="retry-shelf">重试打开书架</button></p>`:!own?"<p>正在打开书架…</p>":visible.map(book=>`<button class="book-card book-${esc(book.tone || "moss")}" data-book="${esc(book.id)}"><span>${esc(book.tag)}</span><strong>${esc(book.title)}</strong><small>${esc(book.author)}${bookmarks[book.id]?.part?" · 有听读进度":""}</small></button>`).join("") || "<p>你的本机书架还是空的，可以粘贴文字或放入 TXT。</p>"}</div>`;
      if($("#retry-shelf"))$("#retry-shelf").onclick=open;
      $("#shelf-backup").onclick=backupShelf;
      $("#shelf-restore").onclick=()=>$("#shelf-backup-file").click();
      $("#shelf-backup-file").onchange=event=>restoreShelf(event.target.files[0]);
      $all("[data-category]").forEach(button=>button.onclick=()=>{category=button.dataset.category;draw();});
      $all("[data-book]").forEach(button=>button.onclick=()=>{
        const book=visible.find(item=>item.id===button.dataset.book);
        if(book?.localFile)importForm(book);
        else if(book)reader(book,bookmarks[book.id]?.index ?? (book.shelfCategory?firstStory(book):0));
      });
      $("#add-book").onclick=()=>importForm();
      $("#daily-reading").onclick=()=>{
        const study=collections.filter(book=>book.category==="study" && book.chapters?.length);
        if(!study.length)return;
        const book=study[days%study.length];
        reader(book,Math.floor(days/study.length)%book.chapters.length);
      };
    }
    function reader(book,index) {
      const chapters=book.chapters || [];
      selectedChapter=Math.min(chapters.length-1,Math.max(0,index));
      app.openSheet(book.title,"shelf");
      if(!chapters.length) {
        $("#sheet-body").innerHTML=`<p class="sheet-intro">${esc(book.description)}</p><div class="button-row"><button class="secondary" id="back-shelf">回书架</button>${source(book)}</div>`;
        $("#back-shelf").onclick=open;return;
      }
      const current=chapters[selectedChapter];
      const studyRecording = book.category === "study" && collections.includes(book) &&
        location.protocol !== "file:" && !window.NIGHT_SOURCE;
      const voiceTrack = current.audioId?app.track(current.audioId):studyRecording
        ? {src:`books/${book.id}-${String(selectedChapter+1).padStart(2,"0")}.mp3`} : null;
      const recordingLabel = studyRecording?"MOSS Nano 预置录音":"肖战AI 预置录音";
      const deviceSpeech="speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
      const parts=splitSpeech(current.text);
      const remembered=bookmarks[book.id];
      const offset=remembered?.index===selectedChapter && remembered.part<parts.length ? remembered.part || 0 : 0;
      $("#sheet-body").innerHTML=`<div class="shelf-toolbar"><button class="secondary" id="back-shelf">回书架</button>${source(book)}${download(book)}</div>
      <label class="field">选一章<select id="book-chapter">${chapters.map((chapter,i)=>`<option value="${i}">${esc(chapter.title)}</option>`).join("")}</select></label>
      <div class="story-text chapter-text" tabindex="0">${esc(current.text)}</div>
      <div class="book-reader-controls">
        ${voiceOptions.length?`<label class="field">中文朗读音色<select id="book-voice-select">${voiceTrack?`<option value="chapter-recording">${recordingLabel} · 直接播放 MP3</option>`:""}${voiceOptions.map(voice=>`<option value="${esc(voice.id)}">${esc(voice.name)}</option>`).join("")}</select></label>
        <label class="field" id="chapter-mode-field">章节播放方式<select id="chapter-mode"><option value="whole">整章生成后播放</option><option value="live">边合成边听</option></select></label>
        <p class="small-note">整章模式会先缓存完整章，然后开始播放。首次约需下载 190 MB 的本机语音包，准备时请保持页面在前台。${voiceTrack?"也可以切换到本章 MP3。":"在微信里遇到加载问题，可用右上角菜单在系统浏览器打开。"}</p>`:'<p class="small-note">文字朗读使用设备自带中文音色。有整章录音时也可以直接播放。</p>'}
        ${app.readingSettings(false)}
        <div class="button-row"><button class="primary" id="read-chapter">${offset?"继续听这一章":"听这一章"}</button>
        ${offset?'<button class="secondary" id="restart-chapter">从头听</button>':""}
        ${voiceOptions.length?'<button class="secondary" id="sample-live-voice">实时试听</button><button class="secondary" id="sample-book-voice">听参考音色</button>':""}
        ${voiceOptions.length && deviceSpeech?
          '<button class="secondary" id="read-device">用设备朗读</button>':""}
        ${voiceTrack?`<button class="secondary" id="read-existing-track">播放${recordingLabel}</button>`:""}
        <button class="secondary" id="next-chapter" ${selectedChapter+1>=chapters.length?"disabled":""}>下一章</button></div>
        ${book.category==="mine"?'<details><summary>管理这本书</summary><button class="secondary" id="remove-book">从我的书架移除</button></details>':""}
      </div>`;
      $("#back-shelf").onclick=open;
      app.bindReadingSettings();
      $("#book-chapter").value=String(selectedChapter);
      $("#book-chapter").onchange=e=>reader(book,Number(e.target.value));
      const readIndex=selectedChapter;
      $("#next-chapter").onclick=()=>reader(book,readIndex+1);
      const select=$("#book-voice-select");
      if(voiceOptions.length) {
        const modeField=$("#chapter-mode");
        modeField.value=chapterMode;
        modeField.onchange=()=>{
          chapterMode=modeField.value;
          try {localStorage.setItem("moon-room-chapter-mode",chapterMode);}catch{}
        };
        select.value=bookVoice;
        const updateReadButton=()=>{
          const direct=select.value==="chapter-recording";
          $("#read-chapter").textContent=direct?"播放本章录音":offset?"继续听这一章":"听这一章";
          $("#sample-book-voice").hidden=direct;
          $("#sample-live-voice").hidden=direct;
          $("#chapter-mode-field").hidden=direct;
          if($("#restart-chapter"))$("#restart-chapter").hidden=direct;
          if($("#read-existing-track"))$("#read-existing-track").hidden=direct;
        };
        updateReadButton();
        select.onchange=e=>{
          updateReadButton();
          if(e.target.value==="chapter-recording")return;
          bookVoice=e.target.value;
          try{localStorage.setItem("moon-room-book-voice",bookVoice);}catch{}
        };
        $("#sample-book-voice").onclick=()=>{
          const name=voiceOptions.find(voice=>voice.id===bookVoice)?.name;
          app.playTrack({src:window.NIGHT_BOOK_VOICE.sample(bookVoice)},name || "书架音色试听",undefined,true);
        };
        $("#sample-live-voice").onclick=()=>{
          const name=voiceOptions.find(voice=>voice.id===bookVoice)?.name || "本机音色";
          app.playBook(`${name} · 实时试听`,{parts:["累了就把手机放一放。别急，今晚可以慢慢睡。"],voice:bookVoice});
          app.closeSheet();
        };
      }
      function play(index, useDevice = false) {
        save(book,readIndex,index);
        const title=`${book.title} · ${current.title}`;
        const playBook=voiceOptions.length && !useDevice?app.playBook:app.playOfflineBook;
        playBook(title,{parts,index,voice:bookVoice,wholeChapter:chapterMode==="whole"&&!useDevice,progress:part=>save(book,part>=parts.length?Math.min(readIndex+1,chapters.length-1):readIndex,part>=parts.length?0:part)});
        app.closeSheet();
      }
      function playChapterRecording() {
        app.playTrack(voiceTrack,`${book.title} · ${current.title}`,()=>save(book,Math.min(readIndex+1,chapters.length-1),0),true);
        app.closeSheet();
      }
      $("#read-chapter").onclick=()=>{
        if(voiceTrack && (select?.value==="chapter-recording" || (!select && app.mobileAudio)))playChapterRecording();
        else play(offset);
      };
      if($("#read-device"))$("#read-device").onclick=()=>play(offset,true);
      if($("#restart-chapter"))$("#restart-chapter").onclick=()=>play(0);
      if($("#read-existing-track"))$("#read-existing-track").onclick=playChapterRecording;
      if($("#remove-book"))$("#remove-book").onclick=async()=>{
        try{await storeBooks("readwrite",store=>store.delete(book.id));own=own.filter(item=>item.id!==book.id);delete bookmarks[book.id];open();}
        catch(error){app.showToast(error.message);}
      };
    }
    function importForm(entry) {
      app.openSheet(entry?.title || "放进自己的书","shelf");
      const intro=entry
        ? "TXT 保存在当前浏览器。以后用同一个浏览器打开小屋，从这张书卡继续读。"
        : `可以粘贴文字或选 TXT 文件，每本最多 ${MAX_TEXT_MB} MB。书存放在当前浏览器，目录按原有章节标题显示。`;
      $("#sheet-body").innerHTML=`<p class="sheet-intro">${intro}</p>
        <form id="book-import"><label class="field">书名<input id="book-name" maxlength="80" placeholder="例如：我想慢慢读的那本书" value="${esc(entry?.title || "")}" ${entry?"readonly":""}></label>
        <label class="field">选择 TXT<input id="book-file" type="file" accept=".txt,text/plain"></label>
        ${entry?"":'<label class="field">或者粘贴正文<textarea id="book-text" rows="7" placeholder="第一章 …"></textarea></label>'}
        <p id="import-status" class="small-note" role="status"></p>
        <div class="button-row"><button class="primary" type="submit">存入书架</button>
          ${entry?`<a class="secondary shelf-link" href="${esc(entry.localFile.downloadUrl)}" download target="_blank" rel="noopener noreferrer">下载 TXT</a>`:""}
          <button class="secondary" type="button" id="back-shelf">回书架</button></div></form>`;
      $("#back-shelf").onclick=open;
      $("#book-file").onchange=()=>{
        const file=$("#book-file").files[0];
        if(!file)return;
        if(entry)$("#book-import").requestSubmit();
        else if(!$("#book-name").value)$("#book-name").value=file.name.replace(/\.txt$/i,"").slice(0,80);
      };
      $("#book-import").onsubmit=async event=>{
        event.preventDefault();
        try { navigator.storage?.persist?.().catch(()=>{}); } catch {}
        const form=event.currentTarget;
        const status=$("#import-status"), button=form.querySelector("[type=submit]");
        button.disabled=true;
        try {
          const name=$("#book-name").value.trim(), file=$("#book-file").files[0];
          let text=$("#book-text")?.value || "";
          if(file){
            if(file.size>MAX_TEXT)throw new Error(`TXT 请控制在 ${MAX_TEXT_MB} MB 以内。`);
            const bytes=await file.arrayBuffer(), head=new Uint8Array(bytes,0,Math.min(bytes.byteLength,2));
            const utf16=head[0]===255&&head[1]===254?"utf-16le":head[0]===254&&head[1]===255?"utf-16be":null;
            if(utf16)text=new TextDecoder(utf16,{fatal:true}).decode(bytes);
            else try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{text=new TextDecoder("gb18030",{fatal:true}).decode(bytes);}
          }
          if(!name || !text.trim())throw new Error("请填写书名和正文。");
          if(new TextEncoder().encode(text).length>MAX_TEXT)throw new Error(`正文请控制在 ${MAX_TEXT_MB} MB 以内。`);
          if(text.includes("\0") || /^\s*<(?:!doctype|html)\b/i.test(text))throw new Error("文件需要是纯文本 TXT。");
          const chapters=splitChapters(formatLocalText(text,entry?.localFile));
          if(!chapters.length)throw new Error("没有读到可用的正文。");
          await booksLoading;
          if(!own)own=await storeBooks("readonly",store=>store.getAll());
          const existing=own.find(item=>entry ? item.entryId===entry.id || normalizeTitle(item.title)===normalizeTitle(name)
            : normalizeTitle(item.title)===normalizeTitle(name) && item.chapters.length===chapters.length &&
              item.chapters.every((chapter,i)=>chapter.title===chapters[i].title&&chapter.text===chapters[i].text));
          const book={id:existing?.id || "local-"+(entry?.id || window.crypto?.randomUUID?.() || Date.now()),entryId:entry?.id,title:name,author:"仅本机",tag:"我的书",category:"mine",chapterLayout:CHAPTER_LAYOUT,chapters};
          await storeBooks("readwrite",store=>store.put(book));
          own=own.filter(item=>item.id!==book.id).concat(book);
          app.showToast("已保存到当前浏览器的书架，下次可以直接打开。");
          if(entry && form.isConnected)reader({...book,title:entry.title,author:entry.author,tone:entry.tone},firstStory(book));
          else {category="mine";if(form.isConnected)open();}
        } catch(error){status.textContent=error.message;} finally {button.disabled=false;}
      };
    }
    return {open};
  }
  window.NIGHT_LIBRARY={mount,splitSpeech,splitChapters,formatLocalText,restoreChapterLayout};
})();
