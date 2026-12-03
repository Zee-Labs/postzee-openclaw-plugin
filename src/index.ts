import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type } from "@sinclair/typebox";
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";

const PLUGIN_ID = "postzee";
const PLUGIN_VERSION = "1.1.0";
const API_BASE = "https://api.postzee.app/public/v1";
// Identifies this client to Postzee on every request (alongside the User-Agent).
const CLIENT_ID = `openclaw-postzee/${PLUGIN_VERSION}`;
const APP_URL = "https://postzee.app";

const LINKS = {
  apiKey: `${APP_URL}/settings/account/api`,
  credits: `${APP_URL}/credits`,
  billing: `${APP_URL}/billing`,
  channels: `${APP_URL}/channels`,
  settings: `${APP_URL}/settings`,
};

// Timeouts (ms). Generation endpoints only enqueue a job, so they answer fast;
// prompt enhancement may chain several language models before it answers.
const TIMEOUT_READ = 30_000;
const TIMEOUT_WRITE = 60_000;
const TIMEOUT_ENHANCE = 90_000;
const TIMEOUT_UPLOAD = 10 * 60_000;

// Reads are retried on transient failures. Writes are NEVER retried: several of
// them charge credits or publish to a social network.
const READ_RETRIES = 2;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

// Media accepted by the upload endpoint (the server re-checks the real bytes).
const UPLOAD_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};
const UPLOAD_MAX_BYTES = 600 * 1024 * 1024;

// Media file endings accepted as attachments when creating a post.
const POST_MEDIA_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".mp4"];

const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "4:5", "5:4", "21:9", "3:2", "2:3", "9:21"];
const VIDEO_RESOLUTIONS = ["360p", "480p", "540p", "720p", "768p", "1080p", "4k"];

// ── Small helpers ────────────────────────────────────────────────────────────

function literalUnion(values: string[], options: Record<string, unknown> = {}) {
  return Type.Union(
    values.map((v) => Type.Literal(v)),
    options
  );
}

function textResult(payload: unknown) {
  return {
    details: null,
    content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
  };
}

function errorResult(error: string, message: string, extra: Record<string, unknown> = {}) {
  return textResult({ success: false, error, message, ...extra });
}

/** Remove undefined / null / empty-string fields from a request body. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

function makeId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

// ── Schedule dates ───────────────────────────────────────────────────────────
//
// Postzee reads a schedule date as the wall clock of the team's time zone, so
// the plugin sends the date and time exactly as the user said it
// ("2027-01-15T09:00"). It never converts zones and never compares against
// this machine's clock: the server decides what is past, using the team clock.

const DATE_RE = "\\d{4}-\\d{2}-\\d{2}";
const TIME_RE = "\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?";
const DATE_ONLY = new RegExp(`^${DATE_RE}$`);
const WALL_CLOCK = new RegExp(`^${DATE_RE}[Tt ]${TIME_RE}$`);
const WITH_Z = new RegExp(`^${DATE_RE}[Tt ]${TIME_RE}[Zz]$`);
const WITH_OFFSET = new RegExp(`^${DATE_RE}[Tt ]${TIME_RE} ?[+-]\\d{2}(?::?\\d{2})?$`);

const DATE_EXAMPLE = '"2027-01-15T09:00"';

/** Check the shape of a schedule date and return the same wall clock (only trimmed, space → "T"). No zone math. */
function normalizeScheduleDate(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) {
    throw new PostzeeApiError(400, "date_required", `type "schedule" needs a date and time, e.g. ${DATE_EXAMPLE}. To publish right away use type "now".`, {
      hint: "Ask the user for the day and time.",
    });
  }
  if (DATE_ONLY.test(s)) {
    throw new PostzeeApiError(400, "date_only_not_allowed", `"${s}" has a day but no time.`, {
      hint: `Ask the user for the time and send the day and time together, e.g. ${DATE_EXAMPLE}.`,
    });
  }
  if (WITH_Z.test(s)) {
    throw new PostzeeApiError(400, "invalid_date", `"${s}" ends with "Z".`, {
      hint: `Send the date and time exactly as the user said it, in the team's time zone, without "Z" and without converting, e.g. ${DATE_EXAMPLE}.`,
    });
  }
  if (WALL_CLOCK.test(s)) return s.replace(" ", "T");
  // An explicit numeric offset is an exact moment; Postzee keeps it as such.
  if (WITH_OFFSET.test(s)) return s.replace(/^(\S{10})[Tt ]/, "$1T").replace(/ (?=[+-]\d{2}(?::?\d{2})?$)/, "");
  throw new PostzeeApiError(400, "invalid_date", `Invalid date "${s}".`, {
    hint: `Use YYYY-MM-DDTHH:mm in the team's time zone, e.g. ${DATE_EXAMPLE}.`,
  });
}

/**
 * The create-post endpoint requires a date field even when it is not used
 * ("now" publishes at the server's current time; an undated draft has none).
 * Postzee ignores the value in both cases. It carries an explicit offset so it
 * is never taken for a team wall clock, and it is never used for any check here.
 */
function placeholderDate(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00+00:00`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ── API key ──────────────────────────────────────────────────────────────────

type KeyResolution = { key: string } | { error: ReturnType<typeof textResult> };

/**
 * Plugin config arrives through `api.pluginConfig` (startup snapshot). The live
 * config is re-read on every call when the runtime exposes it, so a key added
 * or rotated in the settings works without restarting the gateway.
 */
function readPluginConfig(api: any): Record<string, unknown> | undefined {
  try {
    const live = api?.runtime?.config?.loadConfig?.();
    const entry = live?.plugins?.entries?.[PLUGIN_ID]?.config;
    if (entry && typeof entry === "object") return entry as Record<string, unknown>;
  } catch {
    // fall back to the startup snapshot
  }
  const startup = api?.pluginConfig;
  return startup && typeof startup === "object" ? startup : undefined;
}

function resolveApiKey(api: any): KeyResolution {
  const raw = readPluginConfig(api)?.apiKey;
  let key = typeof raw === "string" ? raw.trim() : "";
  key = key.replace(/^Bearer\s+/i, "").trim();

  if (!key) {
    return {
      error: errorResult(
        "api_key_missing",
        `The Postzee API key is not configured. Copy it from ${LINKS.apiKey} and set it in the plugin config (plugins.entries.postzee.config.apiKey), then restart the gateway.`
      ),
    };
  }
  if (/^https?:\/\//i.test(key)) {
    return {
      error: errorResult(
        "api_key_invalid",
        `The configured value looks like a URL (probably the MCP address), not the API key. Copy the "API Key" field from ${LINKS.apiKey}.`
      ),
    };
  }
  if (/^pz[or]_/i.test(key)) {
    return {
      error: errorResult(
        "api_key_invalid",
        `The configured value is a connector sign-in token, not an API key. Copy the "API Key" field from ${LINKS.apiKey}.`
      ),
    };
  }
  return { key };
}

// ── HTTP client ──────────────────────────────────────────────────────────────

class PostzeeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  form?: FormData;
  timeoutMs?: number;
  signal?: AbortSignal;
};

function redact(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[redacted]") : text;
}

function extractMessage(body: any): string {
  if (!body) return "";
  if (typeof body === "string") return body;
  const m = body.message ?? body.msg ?? body.error ?? body.detail;
  if (Array.isArray(m)) return m.join("; ");
  if (typeof m === "string") return m;
  if (m && typeof m === "object") return extractMessage(m);
  return "";
}

function retryAfterMs(res: Response, attempt: number): number {
  const header = res.headers.get("retry-after");
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
  return 1000 * 2 ** attempt;
}

// Schedule-date errors from Postzee, with what the agent should do next.
const DATE_ERROR_HINTS: Record<string, string> = {
  date_in_past:
    "That time has already passed in the team's time zone. Tell the user the current team time (nowLocal) and ask for a new time, or use type \"now\". Never move the date on your own.",
  z_ambiguous:
    "Show the user the two options (asTeamLocal.dateLabel and asUtc.dateLabel), let them pick, then resend the chosen option's local value without \"Z\". Never pick for them.",
  invalid_date: "Ask the user for the day and time and send YYYY-MM-DDTHH:mm in the team's time zone.",
  date_only_not_allowed: "Ask the user for the time and send the day and time together (YYYY-MM-DDTHH:mm).",
  date_too_far: "The date is too far in the future. Ask the user for a closer date and time.",
  team_timezone_changing: "The team's time zone is being changed right now. Wait a few seconds and try once more.",
  team_timezone_invalid: "The team's time zone needs attention: an admin can fix it in Settings → Preferences on postzee.app.",
};
const DATE_ERROR_FIELDS = ["nowLocal", "today", "weekday", "timezone", "received", "asTeamLocal", "asUtc", "retryAfterSec"];

function toApiError(status: number, body: any, apiKey: string): PostzeeApiError {
  const raw = redact(extractMessage(body) || `HTTP ${status}`, apiKey).slice(0, 2000);
  const code = typeof body?.code === "string" ? body.code : typeof body?.error === "string" ? body.error : "";

  if (code in DATE_ERROR_HINTS) {
    const extra: Record<string, unknown> = { hint: DATE_ERROR_HINTS[code] };
    for (const f of DATE_ERROR_FIELDS) if (body?.[f] !== undefined) extra[f] = body[f];
    return new PostzeeApiError(status, code, raw, extra);
  }

  if (code === "INSUFFICIENT_CREDITS" || /insufficient credits/i.test(raw)) {
    return new PostzeeApiError(status, "insufficient_credits", "Not enough credits for this generation.", {
      hint: `Check the balance with postzee_get_credits, pick a cheaper model, or buy credits at ${LINKS.credits}.`,
      buyCreditsUrl: LINKS.credits,
    });
  }
  switch (status) {
    case 401:
      if (/subscription/i.test(raw)) {
        return new PostzeeApiError(status, "subscription_required", "This Postzee account has no active plan.", {
          hint: `Choose a plan at ${LINKS.billing}.`,
          upgradeUrl: LINKS.billing,
        });
      }
      return new PostzeeApiError(status, "unauthorized", "The Postzee API key was rejected.", {
        hint: `Copy the current API key from ${LINKS.apiKey} and update the plugin config.`,
      });
    case 402:
      return new PostzeeApiError(status, "plan_limit", raw || "Your current plan does not allow this action.", {
        hint: `Upgrade at ${LINKS.billing}.`,
        upgradeUrl: LINKS.billing,
      });
    case 403:
      return new PostzeeApiError(status, "forbidden", raw || "This action is not allowed for this account.");
    case 404:
      return new PostzeeApiError(status, "not_found", raw || "Not found.");
    case 413:
      return new PostzeeApiError(status, "too_large", raw || "The file or request is too large.");
    case 415:
      return new PostzeeApiError(status, "unsupported_media_type", raw, {
        hint: "Accepted files: JPG, PNG, WEBP, GIF, MP4, MOV, WEBM.",
      });
    case 429:
      return new PostzeeApiError(status, "rate_limited", "Too many requests to Postzee right now.", {
        hint: "Wait about a minute before trying again. Do not repeat generations in a loop.",
      });
    default:
      if (status >= 500) {
        return new PostzeeApiError(status, "server_error", "Postzee is temporarily unavailable.", {
          hint: "Try again in a few minutes.",
          detail: raw,
        });
      }
      return new PostzeeApiError(status, "bad_request", raw || `Request failed (HTTP ${status}).`);
  }
}

async function callPostzee(apiKey: string, path: string, opts: RequestOptions = {}): Promise<any> {
  const method = opts.method ?? "GET";
  const isRead = method === "GET";
  const timeoutMs = opts.timeoutMs ?? (isRead ? TIMEOUT_READ : TIMEOUT_WRITE);
  const maxAttempts = isRead ? READ_RETRIES + 1 : 1;

  const headers: Record<string, string> = {
    Authorization: apiKey,
    Accept: "application/json",
    "User-Agent": CLIENT_ID,
    "x-postzee-client": CLIENT_ID,
  };
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form; // fetch sets the multipart boundary
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    const signal = AbortSignal.any(signals);

    let res: Response;
    try {
      res = await fetch(`${API_BASE}${path}`, { method, headers, body, signal });
    } catch (err: any) {
      if (opts.signal?.aborted) throw new PostzeeApiError(0, "aborted", "The request was cancelled.");
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      if (attempt + 1 < maxAttempts) {
        await sleep(1000 * 2 ** attempt, opts.signal);
        continue;
      }
      if (timedOut) {
        throw new PostzeeApiError(0, "timeout", `Postzee did not answer within ${Math.round(timeoutMs / 1000)}s.`, {
          hint: isRead
            ? "Try again in a moment."
            : "The request may still have been processed. Check before repeating it, so nothing is charged or published twice.",
        });
      }
      throw new PostzeeApiError(0, "network_error", "Could not reach Postzee.", {
        hint: isRead
          ? "Check the internet connection and try again."
          : "The request may still have been processed. Check before repeating it.",
      });
    }

    const text = await res.text().catch(() => "");
    let parsed: any = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (res.ok) return parsed ?? {};

    if (RETRYABLE_STATUS.has(res.status) && attempt + 1 < maxAttempts) {
      await sleep(retryAfterMs(res, attempt), opts.signal);
      continue;
    }
    throw toApiError(res.status, parsed, apiKey);
  }
  // Unreachable: the loop either returns or throws.
  throw new PostzeeApiError(0, "unknown", "Unexpected client state.");
}

/** Wrap a tool body: resolve the key, run, and turn API errors into a structured result. */
function makeExecute(api: any, run: (key: string, params: any, signal?: AbortSignal, toolCallId?: string) => Promise<unknown>) {
  return async (toolCallId: string, params: unknown, signal?: AbortSignal) => {
    const auth = resolveApiKey(api);
    if ("error" in auth) return auth.error;
    try {
      const out = await run(auth.key, (params ?? {}) as any, signal, toolCallId);
      return textResult(out);
    } catch (err: any) {
      if (err instanceof PostzeeApiError) {
        return errorResult(err.code, err.message, { status: err.status || undefined, ...err.extra });
      }
      const message = redact(err instanceof Error ? err.message : String(err), auth.key);
      return errorResult("plugin_error", message.slice(0, 500));
    }
  };
}

const enc = encodeURIComponent;

// ── Job / media helpers ──────────────────────────────────────────────────────

function normalizeJob(data: any) {
  const medias: any[] = Array.isArray(data?.medias) ? data.medias : [];
  const mediaUrls = medias.map((m) => m?.path).filter((p) => typeof p === "string" && p);
  const status = data?.status;
  const done = status === "success" || status === "complete";
  return {
    ...data,
    done,
    failed: status === "failed",
    ...(mediaUrls.length ? { mediaUrl: mediaUrls[0], mediaUrls } : {}),
  };
}

function invalidPostMedia(urls: string[]): string[] {
  return urls.filter((u) => {
    if (!/^https:\/\//i.test(u)) return true;
    return !POST_MEDIA_EXTENSIONS.some((ext) => u.endsWith(ext));
  });
}

// ── Plugin ───────────────────────────────────────────────────────────────────

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Postzee — AI Social Media Studio",
  description: "Generate AI images/videos and post to 25+ social media platforms",

  register(api) {
    const tool = (def: {
      name: string;
      label: string;
      description: string;
      parameters: any;
      run: (key: string, params: any, signal?: AbortSignal, toolCallId?: string) => Promise<unknown>;
    }) => {
      api.registerTool({
        name: def.name,
        label: def.label,
        description: def.description,
        parameters: def.parameters,
        execute: makeExecute(api, def.run),
      } as any);
    };

    // ── Account ──

    tool({
      name: "postzee_get_credits",
      label: "Get Credits",
      description:
        "Check the AI credit balance. availableCredits is what can be spent now (monthly plan credits + purchased credits - used).",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/credits", { signal }),
    });

    // ── Channels ──

    tool({
      name: "postzee_list_channels",
      label: "List Channels",
      description:
        "List the social media channels connected to the Postzee account. Each has id, name, platform and disabled. Use the id as channelId when posting; skip disabled channels.",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/channels", { signal }),
    });

    // ── Models ──

    tool({
      name: "postzee_list_image_models",
      label: "List Image Models",
      description: "List the AI image models available right now. Use the model id with postzee_generate_image.",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/image-models", { signal }),
    });

    tool({
      name: "postzee_list_video_models",
      label: "List Video Models",
      description: "List the AI video models available right now. Use the identifier with postzee_generate_video.",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/video-models", { signal }),
    });

    // ── Prompt ──

    tool({
      name: "postzee_enhance_prompt",
      label: "Enhance Prompt",
      description:
        "Rewrite a simple idea into a detailed prompt for much better AI image/video results. Free. If success is false, the original prompt is returned unchanged.",
      parameters: Type.Object({
        prompt: Type.String({ description: "The user's idea to optimize", minLength: 1, maxLength: 2000 }),
        mediaType: literalUnion(["image", "video"], { description: "Type of media the prompt is for" }),
        model: Type.Optional(Type.String({ description: "Target model id, for model-specific optimization", maxLength: 100 })),
        stylePreferences: Type.Optional(
          Type.String({ description: 'Optional style hints, e.g. "cinematic, photorealistic"', maxLength: 500 })
        ),
      }),
      run: (key, p, signal) =>
        callPostzee(key, "/enhance-prompt", {
          method: "POST",
          timeoutMs: TIMEOUT_ENHANCE,
          signal,
          body: compact({
            prompt: p.prompt,
            mediaType: p.mediaType,
            model: p.model,
            stylePreferences: p.stylePreferences,
          }),
        }),
    });

    // ── Generation ──

    tool({
      name: "postzee_generate_image",
      label: "Generate Image",
      description:
        "Generate an AI image. Costs credits. Returns a jobId: poll postzee_check_job until done. Call it once per image the user wants; never repeat a call just because it is still processing.",
      parameters: Type.Object({
        prompt: Type.String({ description: "Detailed description of the image", minLength: 5 }),
        model: Type.Optional(
          Type.String({ description: "Model id from postzee_list_image_models. Required unless loraId is set." })
        ),
        aspectRatio: Type.Optional(literalUnion(ASPECT_RATIOS, { description: 'Aspect ratio. Default "1:1".' })),
        imageUrls: Type.Optional(
          Type.Array(Type.String(), {
            description: "Reference image URLs (https) for image-to-image edits. Max 16 for GPT Image models, 3 for others.",
            maxItems: 16,
          })
        ),
        avatarId: Type.Optional(
          Type.String({
            description: "Avatar id from postzee_list_avatars to keep the same character across images (needs a model that accepts reference images)",
          })
        ),
        avatarReferenceKinds: Type.Optional(
          Type.Array(Type.String(), {
            description: "Optional avatar angles to use as reference, e.g. ['front','profile-left']. Omit to pick automatically.",
            maxItems: 10,
          })
        ),
        loraId: Type.Optional(
          Type.String({
            description: "Influencer id (from the Postzee app) to generate with that influencer's identity. Overrides model and imageUrls; cannot be combined with avatarId.",
          })
        ),
        loraScale: Type.Optional(
          Type.Number({ description: "Influencer identity strength 0-2 (default 0.8)", minimum: 0, maximum: 2 })
        ),
        modelParams: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description: 'Model-specific options, e.g. { "quality": "high" } or { "rendering_speed": "QUALITY" }',
          })
        ),
      }),
      run: async (key, p, signal, toolCallId) => {
        if (!p.model && !p.loraId) {
          throw new PostzeeApiError(400, "model_required", "Pass a model id from postzee_list_image_models (or a loraId).");
        }
        const data = await callPostzee(key, "/generate-image", {
          method: "POST",
          signal,
          body: compact({
            // With an influencer the server swaps in its own model; any valid id satisfies validation.
            model: p.model || "flux-2-pro",
            prompt: p.prompt,
            aspectRatio: p.aspectRatio,
            imageUrls: p.imageUrls,
            avatarId: p.avatarId,
            avatarReferenceKinds: p.avatarReferenceKinds,
            loraId: p.loraId,
            loraScale: p.loraScale,
            modelParams: p.modelParams && Object.keys(p.modelParams).length ? p.modelParams : undefined,
            // Same tool call executed twice -> same job, charged once.
            idempotencyKey: toolCallId ? `openclaw-${toolCallId}`.slice(0, 120) : undefined,
          }),
        });
        return { success: true, ...data, next: "Poll postzee_check_job with this jobId every ~5s until done is true." };
      },
    });

    tool({
      name: "postzee_generate_video",
      label: "Generate Video",
      description:
        "Generate an AI video. Costs credits (more than images). Returns a jobId: poll postzee_check_job until done (can take several minutes). Call it once; never repeat a call just because it is still processing.",
      parameters: Type.Object({
        prompt: Type.String({ description: "Detailed description of the video", minLength: 5, maxLength: 10000 }),
        model: Type.String({ description: "Video model identifier from postzee_list_video_models" }),
        duration: Type.Optional(
          Type.Union([Type.Number({ minimum: 1, maximum: 25 }), Type.String({ pattern: "^[0-9]+(\\.[0-9]+)?$" })], {
            description: "Duration in seconds, 1-25 (allowed values depend on the model)",
          })
        ),
        aspectRatio: Type.Optional(literalUnion(ASPECT_RATIOS, { description: 'Aspect ratio. Default "16:9".' })),
        resolution: Type.Optional(literalUnion(VIDEO_RESOLUTIONS, { description: "Output resolution (model-dependent)" })),
        generateAudio: Type.Optional(Type.Boolean({ description: "Generate audio with the video (supported models only; affects cost)" })),
        negativePrompt: Type.Optional(Type.String({ description: "Things to avoid", maxLength: 2000 })),
        imageUrl: Type.Optional(Type.String({ description: "Start image URL (https) for image-to-video models" })),
        endImageUrl: Type.Optional(
          Type.String({ description: "End frame URL for models with start/end frame support (requires imageUrl)" })
        ),
        seed: Type.Optional(Type.Integer({ description: "Seed for reproducible results", minimum: 0, maximum: 2147483647 })),
      }),
      run: async (key, p, signal) => {
        const data = await callPostzee(key, "/generate-video-ai", {
          method: "POST",
          signal,
          body: compact({
            model: p.model,
            prompt: p.prompt,
            duration: p.duration === undefined || p.duration === "" ? undefined : Number(p.duration),
            aspectRatio: p.aspectRatio,
            resolution: p.resolution,
            generateAudio: typeof p.generateAudio === "boolean" ? p.generateAudio : undefined,
            negativePrompt: p.negativePrompt,
            imageUrl: p.imageUrl,
            endImageUrl: p.endImageUrl,
            seed: typeof p.seed === "number" ? p.seed : undefined,
          }),
        });
        return { success: true, ...data, next: "Poll postzee_check_job with this jobId every ~10s until done is true." };
      },
    });

    tool({
      name: "postzee_check_job",
      label: "Check Job Status",
      description:
        "Check a generation job (image, video, talking-avatar video). Poll until done is true (then use mediaUrl / mediaUrls) or failed is true. Polling is free.",
      parameters: Type.Object({
        jobId: Type.String({ description: "jobId returned by a postzee_generate_* tool", minLength: 1, maxLength: 128 }),
      }),
      run: async (key, p, signal) => normalizeJob(await callPostzee(key, `/jobs/${enc(p.jobId)}/status`, { signal })),
    });

    // ── Talking-avatar videos (HeyGen) ──

    tool({
      name: "postzee_list_heygen_avatars",
      label: "List Talking Avatars",
      description:
        "List the talking avatars available for talking-head videos. Requires the HeyGen connection in Postzee settings.",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/heygen-avatars", { signal }),
    });

    tool({
      name: "postzee_list_heygen_voices",
      label: "List Talking Avatar Voices",
      description: "List the voices available for talking-head videos. Requires the HeyGen connection in Postzee settings.",
      parameters: Type.Object({}),
      run: (key, _p, signal) => callPostzee(key, "/heygen-voices", { signal }),
    });

    tool({
      name: "postzee_generate_heygen_video",
      label: "Generate Talking Avatar Video",
      description:
        "Create a talking-head video where an avatar speaks a script. Billed by the user's HeyGen account, not Postzee credits. Returns a jobId: poll postzee_check_job until done.",
      parameters: Type.Object({
        script: Type.String({ description: "What the avatar says (20-1500 characters)", minLength: 20, maxLength: 1500 }),
        avatarId: Type.String({ description: "Avatar id from postzee_list_heygen_avatars", maxLength: 200 }),
        avatarType: Type.Optional(
          literalUnion(["avatar", "talking_photo"], {
            description: 'Avatar type as returned by the avatar list. Default "avatar".',
          })
        ),
        voiceId: Type.String({ description: "Voice id from postzee_list_heygen_voices", maxLength: 200 }),
        aspectRatio: Type.Optional(literalUnion(["16:9", "9:16"], { description: 'Default "16:9"' })),
        captions: Type.Optional(Type.Boolean({ description: "Burn captions into the video" })),
        voiceSpeed: Type.Optional(Type.Number({ description: "Voice speed 0.5-1.5", minimum: 0.5, maximum: 1.5 })),
        voicePitch: Type.Optional(Type.Number({ description: "Voice pitch -50 to 50", minimum: -50, maximum: 50 })),
        background: Type.Optional(
          Type.String({ description: "Background hex color like #FFFFFF; omit for the avatar's own background", maxLength: 500 })
        ),
      }),
      run: async (key, p, signal) => {
        const data = await callPostzee(key, "/generate-heygen-video", {
          method: "POST",
          signal,
          body: compact({
            script: p.script,
            avatarId: p.avatarId,
            avatarType: p.avatarType || "avatar",
            voiceId: p.voiceId,
            aspectRatio: p.aspectRatio,
            captions: typeof p.captions === "boolean" ? p.captions : undefined,
            voiceSpeed: p.voiceSpeed,
            voicePitch: p.voicePitch,
            background: p.background,
          }),
        });
        return { success: true, ...data, next: "Poll postzee_check_job with this jobId every ~15s until done is true." };
      },
    });

    // ── Avatars (consistent AI characters) ──

    tool({
      name: "postzee_list_avatars",
      label: "List Avatars",
      description:
        "List AI avatars (consistent characters). scope 'mine' (default) = the account's avatars; 'public' = community catalog. Use an avatar id with postzee_generate_image to keep the same character.",
      parameters: Type.Object({
        scope: Type.Optional(literalUnion(["mine", "public"], { description: 'Default "mine"' })),
        cursor: Type.Optional(Type.String({ description: "nextCursor from a previous call" })),
        q: Type.Optional(Type.String({ description: "Search by name" })),
        gender: Type.Optional(Type.String()),
        ageRange: Type.Optional(Type.String()),
        ethnicity: Type.Optional(Type.String()),
        hairColor: Type.Optional(Type.String()),
        hairLength: Type.Optional(Type.String()),
        renderStyle: Type.Optional(Type.String({ description: "'realistic' | 'illustration'" })),
      }),
      run: (key, p, signal) => {
        const qs = new URLSearchParams(
          compact({
            scope: p.scope,
            cursor: p.cursor,
            q: p.q,
            gender: p.gender,
            ageRange: p.ageRange,
            ethnicity: p.ethnicity,
            hairColor: p.hairColor,
            hairLength: p.hairLength,
            renderStyle: p.renderStyle,
          }) as Record<string, string>
        ).toString();
        return callPostzee(key, `/avatars${qs ? `?${qs}` : ""}`, { signal });
      },
    });

    tool({
      name: "postzee_get_avatar",
      label: "Get Avatar",
      description:
        "Get one avatar with its images. After postzee_create_avatar, poll this until status is ready, partial or failed.",
      parameters: Type.Object({ avatarId: Type.String({ minLength: 1 }) }),
      run: (key, p, signal) => callPostzee(key, `/avatars/${enc(p.avatarId)}`, { signal }),
    });

    tool({
      name: "postzee_estimate_avatar_cost",
      label: "Estimate Avatar Cost",
      description: "Estimate the credits needed to create an avatar (6 images, 7 with a tattoo). Free; call before postzee_create_avatar.",
      parameters: Type.Object({
        renderStyle: literalUnion(["realistic", "illustration"]),
        illustrationDimension: Type.Optional(literalUnion(["d2", "d3"], { description: "For illustration only" })),
        aspectRatio: Type.Optional(Type.String({ description: "'1:1' | '4:5' | '3:4' | '9:16' (default 4:5)" })),
        model: Type.Optional(Type.String()),
        tattooStyle: Type.Optional(Type.String()),
        tattooPlacement: Type.Optional(Type.Array(Type.String())),
      }),
      run: (key, p, signal) =>
        callPostzee(key, "/avatars/estimate", {
          method: "POST",
          signal,
          body: compact({
            renderStyle: p.renderStyle,
            illustrationDimension: p.illustrationDimension,
            aspectRatio: p.aspectRatio,
            model: p.model,
            tattooStyle: p.tattooStyle,
            tattooPlacement: p.tattooPlacement,
          }),
        }),
    });

    tool({
      name: "postzee_create_avatar",
      label: "Create Avatar",
      description:
        "Create a reusable AI character (generates several angles). Costs credits: run postzee_estimate_avatar_cost and confirm with the user first. Poll postzee_get_avatar until ready.",
      parameters: Type.Object({
        name: Type.String({ minLength: 1, maxLength: 80 }),
        renderStyle: literalUnion(["realistic", "illustration"]),
        illustrationDimension: Type.Optional(literalUnion(["d2", "d3"])),
        model: Type.Optional(Type.String()),
        gender: Type.Optional(Type.String()),
        ageRange: Type.Optional(Type.String()),
        ethnicity: Type.Optional(Type.String()),
        skinTone: Type.Optional(Type.String()),
        bodyType: Type.Optional(Type.String()),
        hairColor: Type.Optional(Type.String()),
        hairStyle: Type.Optional(Type.String()),
        hairLength: Type.Optional(Type.String()),
        eyeColor: Type.Optional(Type.String()),
        facialHair: Type.Optional(Type.String()),
        accessories: Type.Optional(Type.Array(Type.String())),
        outfitStyle: Type.Optional(Type.String()),
        defaultExpression: Type.Optional(Type.String()),
        tattooStyle: Type.Optional(Type.String()),
        tattooPlacement: Type.Optional(Type.Array(Type.String())),
        userPrompt: Type.Optional(Type.String({ description: "Free-text refinement", maxLength: 500 })),
        referenceUrls: Type.Optional(
          Type.Array(Type.String(), { description: "Reference photo URLs (only of people who agreed to it)" })
        ),
        referenceMode: Type.Optional(
          literalUnion(["person", "style"], {
            description: "'person' keeps the face from the photos; 'style' creates a new persona inspired by them",
          })
        ),
        aspectRatio: Type.Optional(Type.String()),
      }),
      run: async (key, p, signal) => {
        const data = await callPostzee(key, "/avatars", { method: "POST", signal, body: compact(p) });
        return { success: true, avatar: data, next: "Poll postzee_get_avatar every ~10s until status is ready, partial or failed." };
      },
    });

    tool({
      name: "postzee_rename_avatar",
      label: "Rename Avatar",
      description: "Rename one of the account's avatars.",
      parameters: Type.Object({
        avatarId: Type.String({ minLength: 1 }),
        name: Type.String({ minLength: 1, maxLength: 80 }),
      }),
      run: (key, p, signal) =>
        callPostzee(key, `/avatars/${enc(p.avatarId)}`, { method: "PATCH", signal, body: { name: p.name } }),
    });

    tool({
      name: "postzee_delete_avatar",
      label: "Delete Avatar",
      description: "Delete one of the account's avatars. Only when the user explicitly asks for it.",
      parameters: Type.Object({ avatarId: Type.String({ minLength: 1 }) }),
      run: (key, p, signal) => callPostzee(key, `/avatars/${enc(p.avatarId)}`, { method: "DELETE", signal }),
    });

    // ── Media upload ──

    tool({
      name: "postzee_upload_media",
      label: "Upload Media",
      description:
        "Upload an image or video to the Postzee media library and get a hosted URL to attach to posts or use as a reference. Pass exactly one of filePath (a file on this machine the user shared) or url. Accepted: JPG, PNG, WEBP, GIF, MP4, MOV, WEBM.",
      parameters: Type.Object({
        filePath: Type.Optional(Type.String({ description: "Absolute path of a local image/video file" })),
        url: Type.Optional(Type.String({ description: "Public https URL of an image/video to import" })),
      }),
      run: async (key, p, signal) => {
        if (!!p.filePath === !!p.url) {
          throw new PostzeeApiError(400, "invalid_input", "Pass exactly one of filePath or url.");
        }

        let blob: Blob;
        let fileName: string;

        if (p.filePath) {
          const ext = extname(p.filePath).toLowerCase();
          const mime = UPLOAD_TYPES[ext];
          if (!mime) {
            throw new PostzeeApiError(415, "unsupported_media_type", `"${ext || "no extension"}" is not supported.`, {
              hint: "Accepted files: JPG, PNG, WEBP, GIF, MP4, MOV, WEBM.",
            });
          }
          const info = await stat(p.filePath).catch(() => null);
          if (!info?.isFile()) throw new PostzeeApiError(404, "file_not_found", "File not found.");
          if (info.size > UPLOAD_MAX_BYTES) throw new PostzeeApiError(413, "too_large", "The file is too large.");
          blob = await openAsBlob(p.filePath, { type: mime });
          fileName = basename(p.filePath);
        } else {
          if (!/^https:\/\//i.test(p.url)) {
            throw new PostzeeApiError(400, "invalid_url", "Only https URLs can be imported.");
          }
          const signals = [AbortSignal.timeout(TIMEOUT_UPLOAD)];
          if (signal) signals.push(signal);
          const res = await fetch(p.url, { signal: AbortSignal.any(signals), redirect: "follow" }).catch(() => null);
          if (!res || !res.ok) {
            throw new PostzeeApiError(res?.status ?? 0, "download_failed", "Could not download the media from that URL.");
          }
          const declared = Number(res.headers.get("content-length") || 0);
          if (declared > UPLOAD_MAX_BYTES) throw new PostzeeApiError(413, "too_large", "The file is too large.");
          const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          const urlExt = extname(new URL(p.url).pathname).toLowerCase();
          const byType = Object.entries(UPLOAD_TYPES).find(([, m]) => m === contentType);
          const ext = UPLOAD_TYPES[urlExt] ? urlExt : byType?.[0];
          if (!ext) {
            throw new PostzeeApiError(415, "unsupported_media_type", "That URL is not an image or video file.", {
              hint: "Accepted files: JPG, PNG, WEBP, GIF, MP4, MOV, WEBM. Web pages cannot be uploaded.",
            });
          }
          const buf = await res.arrayBuffer();
          if (buf.byteLength > UPLOAD_MAX_BYTES) throw new PostzeeApiError(413, "too_large", "The file is too large.");
          blob = new Blob([buf], { type: UPLOAD_TYPES[ext] });
          const base = basename(new URL(p.url).pathname) || "media";
          fileName = extname(base).toLowerCase() === ext ? base : `${base.replace(/\.[^.]*$/, "")}${ext}`;
        }

        const form = new FormData();
        form.append("file", blob, fileName);
        const media = await callPostzee(key, "/upload", { method: "POST", form, signal, timeoutMs: TIMEOUT_UPLOAD });
        const url = media?.path;
        return {
          success: true,
          id: media?.id,
          url,
          type: media?.type,
          name: media?.name,
          ...(typeof url === "string" && !POST_MEDIA_EXTENSIONS.some((e) => url.endsWith(e))
            ? { note: "This format can be used as a reference, but post attachments must be JPG, PNG, GIF or MP4." }
            : {}),
        };
      },
    });

    // ── Posts ──

    tool({
      name: "postzee_get_team_time",
      label: "Get Team Time",
      description:
        "The team's time zone and calendar: timezone, nowLocal (current team date and time), today, weekday, and days (the next 14 days with date, weekday and relative \"today\"/\"tomorrow\"). " +
        'Use it before scheduling to turn "today", "tomorrow", "Friday" or "next Monday" into a date. Never use your own clock or work out weekdays yourself. ' +
        "The team's time zone is set in Settings → Preferences on postzee.app (admins only).",
      parameters: Type.Object({}),
      run: async (key, _p, signal) => {
        try {
          return await callPostzee(key, "/team", { signal });
        } catch (err) {
          if (err instanceof PostzeeApiError && err.status === 404) {
            throw new PostzeeApiError(404, "team_time_unavailable", "The team calendar is not available on this Postzee server yet.", {
              hint: "Before scheduling, tell the user the exact date and time you are about to use (e.g. \"Friday 15/01/2027 at 09:00\") and wait for their confirmation.",
            });
          }
          throw err;
        }
      },
    });

    tool({
      name: "postzee_create_post",
      label: "Create Post",
      description:
        "Publish, schedule or save a draft post on ONE connected channel (call once per channel). " +
        'type "now" publishes immediately (no date): use it whenever the user says "post now" or "publish it". ' +
        '"schedule" needs date = the date and time exactly as the user said it, in the team\'s time zone, format YYYY-MM-DDTHH:mm (e.g. "2027-01-15T09:00"): no "Z", no offset, never convert time zones, never use your own clock. ' +
        'For "today", "tomorrow", "Friday", "next Monday" take the date from postzee_get_team_time (days, today, nowLocal) and never work out weekdays yourself; if that tool is unavailable, confirm the exact date with the user before scheduling. ' +
        '"draft" saves without publishing (date optional). ' +
        "After scheduling, tell the user scheduledFor.dateLabel from the answer. " +
        'Errors: date_in_past → tell the user the current team time (nowLocal) and ask for a new time; z_ambiguous → show the user both dateLabel options (asTeamLocal, asUtc), let the user choose (never pick for them), and resend the chosen local time without "Z"; invalid_date, date_only_not_allowed, date_too_far → ask the user for the date and time. ' +
        "Publishing is asynchronous: check postzee_get_post afterwards.",
      parameters: Type.Object({
        type: literalUnion(["now", "schedule", "draft"], {
          description: '"now" = publish immediately, "schedule" = publish at date, "draft" = save only',
        }),
        date: Type.Optional(
          Type.String({
            description:
              'Date and time exactly as the user said it, in the team\'s time zone: YYYY-MM-DDTHH:mm, e.g. "2027-01-15T09:00". No "Z", no conversion. Required for "schedule", optional for "draft", not used for "now".',
          })
        ),
        channelId: Type.String({ description: "Channel id from postzee_list_channels", minLength: 1 }),
        text: Type.String({ description: "Post text. May be empty only when media is attached.", maxLength: 64000 }),
        mediaUrls: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "Hosted media URLs to attach (mediaUrl from postzee_check_job or url from postzee_upload_media). JPG, PNG, GIF or MP4.",
            maxItems: 35,
          })
        ),
        settings: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description:
              'Platform options. Instagram: { post_type: "post" | "story" } (default "post"). TikTok: { privacy_level } is REQUIRED and must be chosen by the user (PUBLIC_TO_EVERYONE | MUTUAL_FOLLOW_FRIENDS | FOLLOWER_OF_CREATOR | SELF_ONLY); optional duet, stitch, comment (booleans, default false), title, brand_content_toggle, brand_organic_toggle. YouTube: { title, type: "public" | "private" | "unlisted" } required. Pinterest: { board } required. Discord/Slack: { channel } required. Reddit: { subreddit: [...] }. LinkedIn: { post_as_images_carousel }.',
          })
        ),
      }),
      run: async (key, p, signal) => {
        const text: string = typeof p.text === "string" ? p.text : "";
        const mediaUrls: string[] = Array.isArray(p.mediaUrls) ? p.mediaUrls.filter((u: unknown) => typeof u === "string" && u) : [];

        if (!text.trim() && mediaUrls.length === 0) {
          throw new PostzeeApiError(400, "empty_post", "A post needs text, media, or both.");
        }

        // Date rules: the team's wall clock is sent as the user said it; Postzee
        // validates it (past, too far, ambiguous) against the team's clock.
        let date: string;
        let undated = false;
        if (p.type === "schedule") {
          date = normalizeScheduleDate(p.date);
        } else if (p.type === "draft" && typeof p.date === "string" && p.date.trim()) {
          date = normalizeScheduleDate(p.date);
        } else {
          date = placeholderDate();
          undated = p.type === "draft";
        }

        const badMedia = invalidPostMedia(mediaUrls);
        if (badMedia.length) {
          throw new PostzeeApiError(400, "unsupported_media", "Some media URLs cannot be attached to a post.", {
            urls: badMedia,
            hint: "Attachments must be hosted https URLs ending in .jpg, .jpeg, .png, .gif or .mp4. Upload local files or other links with postzee_upload_media first.",
          });
        }

        // Resolve the channel: confirms it exists/is enabled and gives the platform for settings defaults.
        const channel = await callPostzee(key, `/channels/${enc(p.channelId)}`, { signal });
        if (channel?.disabled) {
          throw new PostzeeApiError(400, "channel_disabled", `Channel "${channel?.name ?? p.channelId}" is disabled.`, {
            hint: `Reconnect or enable it at ${LINKS.channels}, or choose another channel.`,
          });
        }
        const platform: string = channel?.platform ?? "";

        const settings: Record<string, unknown> = { ...(p.settings && typeof p.settings === "object" ? p.settings : {}) };
        delete settings.__type; // the server derives it from the channel

        if (platform === "instagram" || platform === "instagram-standalone") {
          if (!settings.post_type) settings.post_type = "post";
        }
        if (platform === "tiktok") {
          if (!settings.privacy_level) {
            throw new PostzeeApiError(400, "tiktok_privacy_required", "TikTok needs the post visibility chosen by the user.", {
              hint: "Ask the user who can see the post: PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR or SELF_ONLY, then pass it as settings.privacy_level. Do not choose it for them.",
            });
          }
          for (const flag of ["duet", "stitch", "comment", "brand_content_toggle", "brand_organic_toggle"]) {
            if (typeof settings[flag] !== "boolean") settings[flag] = false;
          }
          if (!settings.autoAddMusic) settings.autoAddMusic = "no";
          if (!settings.content_posting_method) settings.content_posting_method = "DIRECT_POST";
        }

        const created = await callPostzee(key, "/posts", {
          method: "POST",
          signal,
          body: {
            type: p.type,
            date,
            ...(undated ? { undated: true } : {}),
            shortLink: false,
            tags: [],
            posts: [
              {
                channel: { id: p.channelId },
                group: makeId(),
                value: [
                  {
                    id: makeId(),
                    content: text,
                    image: mediaUrls.map((path) => ({ id: makeId(), path })),
                  },
                ],
                settings,
              },
            ],
          },
        });

        const first = Array.isArray(created) ? created[0] : created;
        const scheduledFor = first?.scheduledFor && typeof first.scheduledFor === "object" ? first.scheduledFor : undefined;
        const label: string | undefined = typeof scheduledFor?.dateLabel === "string" ? scheduledFor.dateLabel : undefined;
        const immediate = p.type === "now" || scheduledFor?.interpretation === "immediate";
        return {
          success: true,
          postId: first?.postId,
          channel: { id: p.channelId, name: channel?.name, platform },
          type: p.type,
          ...(p.type === "now" || undated ? {} : { date }),
          ...(scheduledFor ? { scheduledFor } : {}),
          message:
            p.type === "draft"
              ? label
                ? `Saved as draft for ${label}.`
                : "Saved as draft."
              : immediate
                ? "Queued for immediate publishing. Check postzee_get_post with postId until state is PUBLISHED (releaseURL = live link) or ERROR."
                : label
                  ? `Scheduled for ${label}. Tell the user this day and time.`
                  : `Scheduled for ${date} in the team's time zone. Tell the user this day and time.`,
        };
      },
    });

    tool({
      name: "postzee_get_post",
      label: "Get Post Status",
      description:
        "Get a post's publishing status. state: QUEUE (waiting/publishing), PUBLISHED (releaseURL = live link), ERROR (error.message explains why). scheduledFor.dateLabel = the scheduled day and time in the team's time zone. Poll every ~10s after publishing.",
      parameters: Type.Object({ postId: Type.String({ description: "postId from postzee_create_post", minLength: 1 }) }),
      run: (key, p, signal) => callPostzee(key, `/posts/${enc(p.postId)}`, { signal }),
    });
  },
});
