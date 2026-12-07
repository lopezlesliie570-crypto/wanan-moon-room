import * as ort from "./ort.wasm.min.mjs";
import { SentencePieceProcessor } from "./sentencepiece.mjs";

// Prompt and tensor layout adapted from OpenMOSS/MOSS-TTS-Nano, Apache-2.0.
const root = new URL("./", import.meta.url);
const modelMirror = root.origin === "https://lopezlesliie570-crypto.github.io"
  ? new URL("https://cdn.jsdelivr.net/gh/lopezlesliie570-crypto/wanan-moon-room@c95bde122c112dcd4381f4c99d9d85acb2b194e7/book-voice/")
  : null;
const graphs = [
  ["prefill", "moss_tts_prefill.onnx", "moss_tts_global_shared_int8.data"],
  ["decode", "moss_tts_decode_step.onnx", "moss_tts_global_shared_int8.data"],
  ["predict", "moss_tts_local_fixed_sampled_frame.onnx", "moss_tts_local_fixed_sampled_frame_int8.data"],
  ["wave", "moss_audio_tokenizer_decode_full.onnx", "moss_audio_tokenizer_decode_shared.data"],
];
const books = new Map();
let loading;
let assetCache;
let gzipReader;
let mirrorDigests;

function send(id, type, extra = {}, transfer = []) {
  postMessage({ id, type, ...extra }, transfer);
}

async function fetchFile(url, { compressed = false, size } = {}) {
  assetCache ||= globalThis.caches?.open("moon-room-book-model-v2").catch(() => null) || Promise.resolve(null);
  const cache = compressed ? await assetCache : null;
  const relativePath = url.pathname.slice(root.pathname.length);
  const digests = compressed && modelMirror && globalThis.crypto?.subtle ? await (mirrorDigests ||= fetchFile(
    new URL("model-mirror-sha256.json?v=1", root),
  ).then(bytes => JSON.parse(new TextDecoder().decode(bytes))).catch(() => null)) : null;
  const digest = digests?.[relativePath];
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 65000);
    try {
      const saved = attempt === 0 ? await cache?.match(url).catch(() => null) : null;
      const fromMirror = !saved && digest && attempt !== 1;
      const source = fromMirror ? new URL(relativePath, modelMirror) : url;
      const response = saved || await fetch(source, {
        credentials: "omit", cache: attempt === 0 ? "force-cache" : "reload", signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const copy = !saved && cache ? response.clone() : null;
      let wire = response;
      if (fromMirror) {
        const binary = await response.arrayBuffer();
        const hash = await crypto.subtle.digest("SHA-256", binary);
        const hex = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
        if (hex !== digest) throw new Error("镜像分卷校验失败");
        wire = new Response(binary);
      }
      let bytes;
      if (compressed && globalThis.DecompressionStream && wire.body) {
        const stream = wire.body.pipeThrough(new DecompressionStream("gzip"));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      } else {
        bytes = new Uint8Array(await wire.arrayBuffer());
        if (compressed) {
          gzipReader ||= import("./pako.esm.mjs");
          bytes = (await gzipReader).ungzip(bytes);
        }
      }
      if (size !== undefined && bytes.length !== size) throw new Error("语音文件大小不符");
      if (copy) void cache.put(url, copy).catch(() => {});
      return bytes;
    } catch (error) {
      await cache?.delete(url).catch(() => {});
      if (attempt === 2) throw new Error(`语音包文件未能读取（${url.pathname.split("/").at(-1)}）。请返回后重试，已缓存的分卷可以继续使用。`, { cause: error });
      await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 350));
    } finally {
      clearTimeout(timeout);
    }
  }
}

function getWeight(name, options) {
  return fetchFile(new URL("weights/" + name, root), options);
}

async function loadModel(manifest, name, report) {
  const { length, chunkSize, chunks, layout } = manifest[name];
  const result = new Uint8Array(length);
  const copy = async (file, index) => {
    const offset = index * chunkSize;
    const bytes = await getWeight(file, { compressed: true, size: Math.min(chunkSize, length - offset) });
    if (layout === "byte-plane-4") {
      const lane = bytes.length / 4;
      for (let row = 0; row < lane; row++) {
        const position = offset + row * 4;
        result[position] = bytes[row];
        result[position + 1] = bytes[lane + row];
        result[position + 2] = bytes[2 * lane + row];
        result[position + 3] = bytes[3 * lane + row];
      }
    } else result.set(bytes, offset);
    report();
  };
  let next = 0;
  await Promise.all(Array.from({length: Math.min(3, chunks.length)}, async () => {
    while (next < chunks.length) {
      const index = next++;
      await copy(chunks[index], index);
    }
  }));
  return result;
}

async function initialize(status) {
  ort.env.wasm.wasmPaths = root.href;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
  const sessions = {};
  const sidecars = new Map();
  try {
    const [voiceBytes, tokenizerBytes, modelManifest, wasm] = await Promise.all([
      fetchFile(new URL("voices.json?v=six-voices-1", root)),
      fetchFile(new URL("tokenizer.model", root)),
      getWeight("manifest.json").then(bytes => JSON.parse(new TextDecoder().decode(bytes))),
      fetchFile(new URL("ort-wasm-simd-threaded.wasm.bin", root), { compressed: true }),
    ]);
    ort.env.wasm.wasmBinary = wasm;
    const prompts = JSON.parse(new TextDecoder().decode(voiceBytes));
    const total = 1 + Object.values(modelManifest).reduce((count, asset) => count + asset.chunks.length, 0);
    let completed = 0;
    const report = () => status(++completed, total);
    report();
    let base64Input = "";
    for (let start = 0; start < tokenizerBytes.length; start += 8192) {
      base64Input += String.fromCharCode(...tokenizerBytes.subarray(start, start + 8192));
    }
    const tokenizer = new SentencePieceProcessor();
    await tokenizer.loadFromB64StringModel(btoa(base64Input));
    for (const [key, model, weights] of graphs) {
      if (!sidecars.has(weights)) sidecars.set(weights, loadModel(modelManifest, weights, report));
      const [graph, data] = await Promise.all([loadModel(modelManifest, model, report), sidecars.get(weights)]);
      sessions[key] = await ort.InferenceSession.create(graph, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "basic",
        externalData: [{ path: weights, data }],
      });
      if (key !== "prefill") sidecars.delete(weights);
    }
    return { sessions, prompts, tokenizer };
  } catch (error) {
    await Promise.allSettled(Object.values(sessions).map(session => session.release()));
    throw error;
  }
}

const intTensor = (values, dims) => new ort.Tensor("int32", Int32Array.from(values), dims);
const floatTensor = (values, dims) => new ort.Tensor("float32", Float32Array.from(values), dims);

function hidden(encoding) {
  const values = encoding.global_hidden;
  if (values.dims.length === 2) return values;
  const size = values.dims.at(-1);
  return new ort.Tensor("float32", values.data.subarray(values.data.length - size), [1, size]);
}

function feedPast(feeds, encoding) {
  for (const name of Object.keys(encoding)) {
    if (name.startsWith("present_")) feeds[name.replace("present_", "past_")] = encoding[name];
  }
}

function disposeTensors(tensors) {
  for (const tensor of Object.values(tensors || {})) tensor.dispose();
}

function inputRows(tokens, reference, config, templates) {
  const width = config.n_vq + 1;
  const rows = [];
  function text(ids) {
    for (const token of ids) rows.push(token, ...Array(config.n_vq).fill(config.audio_pad_token_id));
  }
  text([...templates.user_prompt_prefix_token_ids, config.audio_start_token_id]);
  for (const codes of reference) rows.push(config.audio_user_slot_token_id, ...codes);
  text([
    config.audio_end_token_id, ...templates.user_prompt_after_reference_token_ids, ...tokens,
    ...templates.assistant_prompt_prefix_token_ids, config.audio_start_token_id,
  ]);
  const count = rows.length / width;
  return {
    count,
    inputs: { input_ids: intTensor(rows, [1, count, width]), attention_mask: intTensor(Array(count).fill(1), [1, count]) },
  };
}

function splitTokens(tokenizer, text) {
  const normalized = text.trim().replace(/\s+/gu, " ");
  if (!normalized) return [];
  const sections = normalized.match(/[^。！？；，、]+[。！？；，、]*|[。！？；，、]+/gu) || [];
  const result = [];
  let chunk = "";
  for (let section of sections) {
    if (chunk && tokenizer.encodeIds(chunk + section).length > 64) {
      result.push(tokenizer.encodeIds(chunk));
      chunk = "";
    }
    if (tokenizer.encodeIds(section).length > 64) {
      const characters = Array.from(section);
      while (characters.length > 20) result.push(tokenizer.encodeIds(characters.splice(0, 20).join("")));
      section = characters.join("");
    }
    chunk += section;
  }
  if (chunk) result.push(tokenizer.encodeIds(chunk));
  return result;
}

async function speak(engine, text, voice, cancelled) {
  const { sessions, tokenizer, prompts } = engine;
  const { config, templates, voices } = prompts;
  const reference = voices[voice];
  if (!reference) throw new Error("这个音色暂不可用。");
  const output = [];
  const normalized = /[。！？….!?]$/u.test(text.trim()) ? text : text + "。";
  for (const tokens of splitTokens(tokenizer, normalized)) {
    if (cancelled()) return null;
    const { count, inputs } = inputRows(tokens, reference, config, templates);
    let encoding;
    const frameTokenCount = config.n_vq;
    const codebook = 1024;
    const seen = intTensor(new Int32Array(frameTokenCount * codebook), [1, frameTokenCount, codebook]);
    const frames = [];
    try {
      encoding = await sessions.prefill.run(inputs).finally(() => disposeTensors(inputs));
      for (let frame = 0; frame < 375; frame++) {
        if (frame % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        if (cancelled()) return null;
        const promptHidden = hidden(encoding);
        const random = {
          assistant_random_u: floatTensor([Math.random()], [1]),
          audio_random_u: floatTensor(Array.from({ length: frameTokenCount }, () => Math.random()), [1, frameTokenCount]),
        };
        const prior = await sessions.predict.run({
          global_hidden: promptHidden,
          repetition_seen_mask: seen,
          ...random,
        }).finally(() => {
          if (promptHidden !== encoding.global_hidden) promptHidden.dispose();
          disposeTensors(random);
        });
        let codes;
        try {
          if (!Number(prior.should_continue.data[0])) break;
          codes = Array.from(prior.frame_token_ids.data, Number);
        } finally {
          disposeTensors(prior);
        }
        frames.push(...codes);
        codes.forEach((code, channel) => { if (code >= 0 && code < codebook) seen.data[channel * codebook + code] = 1; });
        const feeds = {
          input_ids: intTensor([config.audio_assistant_slot_token_id, ...codes], [1, 1, frameTokenCount + 1]),
          past_valid_lengths: intTensor([count + frame], [1]),
        };
        try {
          feedPast(feeds, encoding);
          const updated = await sessions.decode.run(feeds);
          disposeTensors(encoding);
          encoding = updated;
        } finally {
          feeds.input_ids.dispose();
          feeds.past_valid_lengths.dispose();
        }
      }
    } finally {
      disposeTensors(encoding);
      seen.dispose();
    }
    const frameCount = frames.length / frameTokenCount;
    if (frameCount < 2) throw new Error("这段文字暂时没有生成语音，请重试。");
    const waveFeeds = {
      audio_codes: intTensor(frames, [1, frameCount, frameTokenCount]),
      audio_code_lengths: intTensor([frameCount], [1]),
    };
    const decoded = await sessions.wave.run(waveFeeds).finally(() => disposeTensors(waveFeeds));
    try {
      const [ , channels, stride ] = decoded.audio.dims;
      const length = Math.min(stride, Number(decoded.audio_lengths.data[0]));
      if (!Number.isInteger(length) || length <= 0) throw new Error("这段音频未能打开，请重试。");
      const mono = new Float32Array(length);
      const raw = decoded.audio.data;
      for (let channel = 0; channel < channels; channel++) {
        for (let index = 0; index < length; index++) mono[index] += raw[channel * stride + index] / channels;
      }
      output.push(mono);
    } finally {
      disposeTensors(decoded);
    }
  }
  return output;
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === "cancel") {
    books.delete(data.id);
    return;
  }
  if (data.type !== "speak" || typeof data.text !== "string" || data.text.length > 160) return;
  const { id, text, voice } = data;
  books.set(id, true);
  queue = queue.then(async () => {
    if (!books.has(id)) return;
    try {
      if (!loading) {
        send(id, "loading");
        loading = initialize((completed, total) => send(id, "loading", { completed, total })).catch(error => { loading = null; throw error; });
      }
      const engine = await loading;
      if (!books.has(id)) return;
      send(id, "synthesizing");
      const parts = await speak(engine, text, voice, () => !books.has(id));
      if (parts && books.has(id)) {
        const data = parts.map(part => part.buffer);
        send(id, "audio", { rate: 48000, buffers: data }, data);
      }
    } catch (error) {
      if (books.has(id)) {
        const message = /语音包|无法解压/.test(error.message)
          ? error.message : "这台设备暂时无法运行书架模型。请保持页面在前台，或用新版系统浏览器打开后重试。";
        console.error("Book voice runtime", error);
        send(id, "error", { message });
      }
    } finally {
      books.delete(id);
    }
  });
};
