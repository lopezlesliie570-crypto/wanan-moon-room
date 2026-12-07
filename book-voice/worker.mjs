import * as ort from "./ort.wasm.min.mjs";
import { SentencePieceProcessor } from "./sentencepiece.mjs";

// Prompt and tensor layout adapted from OpenMOSS/MOSS-TTS-Nano, Apache-2.0.
const root = new URL("./", import.meta.url);
const graphs = [
  ["prefill", "moss_tts_prefill.onnx", "moss_tts_global_shared_int8.data"],
  ["decode", "moss_tts_decode_step.onnx", "moss_tts_global_shared_int8.data"],
  ["predict", "moss_tts_local_fixed_sampled_frame.onnx", "moss_tts_local_fixed_sampled_frame_int8.data"],
  ["wave", "moss_audio_tokenizer_decode_full.onnx", "moss_audio_tokenizer_decode_shared.data"],
];
const books = new Map();
let loading;

function send(id, type, extra = {}, transfer = []) {
  postMessage({ id, type, ...extra }, transfer);
}

async function fetchFile(url) {
  const response = await fetch(url, { credentials: "omit", cache: "force-cache", signal: AbortSignal.timeout?.(120000) });
  if (!response.ok) throw new Error("语音文件读取失败。");
  return new Uint8Array(await response.arrayBuffer());
}

function getWeight(name) {
  return fetchFile(new URL("weights/" + name, root).href);
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadModel(manifest, name) {
  const { length, chunkSize, chunks, layout } = manifest[name];
  const result = new Uint8Array(length);
  const copy = async (file, index) => {
    const bytes = await gunzip(await getWeight(file));
    const offset = index * chunkSize;
    if (bytes.length !== Math.min(chunkSize, length - offset)) throw new Error("语音文件不完整。");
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
  };
  for (let start = 0; start < chunks.length; start += 3) {
    await Promise.all(chunks.slice(start, start + 3).map((file, index) => copy(file, start + index)));
  }
  return result;
}

async function initialize() {
  ort.env.wasm.wasmPaths = root.href;
  ort.env.wasm.wasmBinary = await gunzip(await fetchFile(new URL("ort-wasm-simd-threaded.wasm.bin", root).href));
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
  const sessions = {};
  const sidecars = new Map();
  try {
    const [voiceResponse, tokenizerBytes, modelManifest] = await Promise.all([
      fetch(new URL("voices.json", root)),
      fetchFile(new URL("tokenizer.model", root).href),
      getWeight("manifest.json").then(bytes => JSON.parse(new TextDecoder().decode(bytes))),
    ]);
    if (!voiceResponse.ok) throw new Error("找不到书架音色文件。");
    const prompts = await voiceResponse.json();
    let base64Input = "";
    for (let start = 0; start < tokenizerBytes.length; start += 8192) {
      base64Input += String.fromCharCode(...tokenizerBytes.subarray(start, start + 8192));
    }
    const tokenizer = new SentencePieceProcessor();
    await tokenizer.loadFromB64StringModel(btoa(base64Input));
    for (const [key, model, weights] of graphs) {
      if (!sidecars.has(weights)) sidecars.set(weights, loadModel(modelManifest, weights));
      const [graph, data] = await Promise.all([loadModel(modelManifest, model), sidecars.get(weights)]);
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
    let encoding = await sessions.prefill.run(inputs);
    const frameTokenCount = config.n_vq;
    const codebook = 1024;
    const seen = intTensor(new Int32Array(frameTokenCount * codebook), [1, frameTokenCount, codebook]);
    const frames = [];
    for (let frame = 0; frame < 375; frame++) {
      if (frame % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      if (cancelled()) return null;
      const prior = await sessions.predict.run({
        global_hidden: hidden(encoding),
        repetition_seen_mask: seen,
        assistant_random_u: floatTensor([Math.random()], [1]),
        audio_random_u: floatTensor(Array.from({ length: frameTokenCount }, () => Math.random()), [1, frameTokenCount]),
      });
      if (!Number(prior.should_continue.data[0])) break;
      const codes = Array.from(prior.frame_token_ids.data, Number);
      frames.push(...codes);
      codes.forEach((code, channel) => { if (code >= 0 && code < codebook) seen.data[channel * codebook + code] = 1; });
      const feeds = {
        input_ids: intTensor([config.audio_assistant_slot_token_id, ...codes], [1, 1, frameTokenCount + 1]),
        past_valid_lengths: intTensor([count + frame], [1]),
      };
      feedPast(feeds, encoding);
      encoding = await sessions.decode.run(feeds);
    }
    const frameCount = frames.length / frameTokenCount;
    if (frameCount < 2) throw new Error("这段文字暂时没有生成语音，请重试。");
    const decoded = await sessions.wave.run({
      audio_codes: intTensor(frames, [1, frameCount, frameTokenCount]),
      audio_code_lengths: intTensor([frameCount], [1]),
    });
    const [ , channels, stride ] = decoded.audio.dims;
    const length = Math.min(stride, Number(decoded.audio_lengths.data[0]));
    if (!Number.isInteger(length) || length <= 0) throw new Error("这段音频未能打开，请重试。");
    const mono = new Float32Array(length);
    const raw = decoded.audio.data;
    for (let channel = 0; channel < channels; channel++) {
      for (let index = 0; index < length; index++) mono[index] += raw[channel * stride + index] / channels;
    }
    output.push(mono);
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
        loading = initialize().catch(error => { loading = null; throw error; });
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
        const message = "书架音色暂时无法启动。可返回本章选择「用设备朗读」。";
        console.error("Book voice runtime", error);
        send(id, "error", { message });
      }
    } finally {
      books.delete(id);
    }
  });
};
