// Speech-to-text inside the browser (also on Meta Quest), with OpenAI's Whisper model run by
// transformers.js. Runs in a worker so the AR view keeps running smoothly while it thinks.
// The model is downloaded once (about 75 MB) and then kept in the browser's cache.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6/dist/transformers.min.js';

env.allowLocalModels = false;

const MODELS = ['Xenova/whisper-base.en', 'Xenova/whisper-tiny.en'];
let recognizer = null;
let loading = null;

async function load(preferred) {
    if (recognizer) return recognizer;
    if (loading) return loading;
    const order = preferred ? [preferred, ...MODELS.filter((m) => m !== preferred)] : MODELS;
    loading = (async () => {
        for (const model of order) {
            try {
                recognizer = await pipeline('automatic-speech-recognition', model, {
                    dtype: 'q8',
                    device: 'wasm',
                    progress_callback: (p) => {
                        if (p.status === 'progress' && p.total) {
                            self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
                        }
                    },
                });
                self.postMessage({ type: 'ready', model });
                return recognizer;
            } catch (error) {
                self.postMessage({ type: 'warn', message: `${model}: ${error?.message ?? error}` });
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
            const output = await asr(audio, { language: undefined, return_timestamps: false });
            // Whisper writes notes like "[BLANK_AUDIO]" or "(wind blowing)" for non-speech.
            const text = String(output?.text ?? '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
            self.postMessage({ type: 'text', id, text, ms: Math.round(performance.now() - started) });
        }
    } catch (error) {
        self.postMessage({ type: 'error', id, message: String(error?.message ?? error) });
    }
};
