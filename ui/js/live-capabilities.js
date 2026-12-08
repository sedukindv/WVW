import { request } from "./api.js";

const waiting = [];
let active = 0;
const concurrency = 3;
// Short-lived positive H.264 results only. HEVC permission and decoder
// selection are checked on every open. Never reuse a failed probe.
const knownProfiles = new Map();
const profileTtlMs = 120000;

export function forgetLiveCapabilities(channel, profile) {
  knownProfiles.delete(JSON.stringify([channel, profile]));
}

function drain() {
  while (active < concurrency && waiting.length) {
    const job = waiting.shift();
    job.signal.removeEventListener("abort", job.cancel);
    if (job.signal.aborted) {
      job.reject(job.signal.reason);
      continue;
    }
    active++;
    job.run().then(job.resolve, job.reject).finally(() => {
      active--;
      drain();
    });
  }
}

function probe(url, signal) {
  return new Promise((resolve, reject) => {
    const job = { run: () => request(url, { signal }), signal, resolve, reject };
    job.cancel = () => {
      const index = waiting.indexOf(job);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", job.cancel, { once: true });
    waiting.push(job);
    drain();
  });
}

function pause(delay, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, delay);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function liveCapabilities(channel, profile, signal) {
  signal.throwIfAborted();
  const key = JSON.stringify([channel, profile]);
  const cached = knownProfiles.get(key);
  if (cached?.expires > Date.now()) return cached.value;
  knownProfiles.delete(key);
  const url = "/api/live/capabilities?" + new URLSearchParams({ cam_id: channel, stream: profile });
  let timeouts = 0;
  for (const delay of [0, 600, 1200, 2400]) {
    if (delay) await pause(delay, signal);
    const result = await probe(url, signal);
    signal.throwIfAborted();
    const code = result.live_video?.reason_code;
    if (!code && result.live_video?.codec === "h264") {
      knownProfiles.set(key, { value: result, expires: Date.now() + profileTtlMs });
      if (knownProfiles.size > 128) knownProfiles.delete(knownProfiles.keys().next().value);
    }
    if (!["ffprobe_busy", "ffprobe_timeout"].includes(code)) return result;
    if (code === "ffprobe_timeout") timeouts++;
    if (delay === 2400 || timeouts >= 2) {
      const error = new Error(result.live_video.reason || "Проверка потока не завершилась");
      error.code = code;
      throw error;
    }
  }
}
