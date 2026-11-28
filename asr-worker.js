// Speech-to-text inside the browser (also on Meta Quest), with OpenAI's Whisper model run by
// transformers.js. Runs in a worker so the AR view keeps running smoothly while it thinks.
// The model is downloaded once and then kept in the browser's cache.
//
// Speed: the small "tiny.en" model is the default (about twice as fast as "base.en", a little
// less accurate; ?model=base switches). The graphics chip (WebGPU) is used when the browser has
// it, otherwise the processor (WASM). After loading, one short warm-up run makes the first real
// sentence as quick as the rest.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/transformers.min.js';

env.allowLocalModels = false;

const MODELS = { tiny: 'Xenova/whisper-tiny.en', base: 'Xenova/whisper-base.en' };
let recognizer = null;
let loading = null;

async function hasWebGPU() {
    try {
        return Boolean(self.navigator?.gpu && (await self.navigator.gpu.requestAdapter()));
    } catch {
        return false;
    }
}

async function load(size = 'tiny') {
    if (recognizer) return recognizer;
    if (loading) return loading;
    loading = (async () => {
        const model = MODELS[size] ?? MODELS.tiny;
        const progress_callback = (p) => {
            if (p.status === 'progress' && p.total) {
                self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
            }
        };
        const attempts = [];
        if (await hasWebGPU()) attempts.push({ device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } });
        attempts.push({ device: 'wasm', dtype: 'q8' });
        for (const options of attempts) {
            try {
                recognizer = await pipeline('automatic-speech-recognition', model, { ...options, progress_callback });
                // Warm-up: the first run is the slowest, so do it now on half a second of silence.
                await recognizer(new Float32Array(8000), { max_new_tokens: 4 });
                self.postMessage({ type: 'ready', model, device: options.device });
                return recognizer;
            } catch (error) {
                recognizer = null;
                self.postMessage({ type: 'warn', message: `${model} on ${options.device}: ${error?.message ?? error}` });
            }
        }
        throw new Error('No speech model could be loaded.');
    })();
    return loading;
}

self.onmessage = async (event) => {
    const { type, id, audio, model } = event.data;
    try {
        if (type === 'load') {
            await load(model);
            return;
        }
        if (type === 'transcribe') {
            const asr = await load(model);
            const started = performance.now();
            // Impressions are short sentences; a token limit keeps a misheard noise from running long.
            const output = await asr(audio, { max_new_tokens: 64 });
            // Whisper writes notes like "[BLANK_AUDIO]" or "(wind blowing)" for non-speech.
            const text = String(output?.text ?? '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
            self.postMessage({ type: 'text', id, text, ms: Math.round(performance.now() - started) });
        }
    } catch (error) {
        self.postMessage({ type: 'error', id, message: String(error?.message ?? error) });
    }
};
