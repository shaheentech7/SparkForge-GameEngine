// Netlify Function that replaces the Express /api/ai/* routes from server.ts.
// The Gemini API key stays on the server (Netlify env var) and never reaches the browser.
import { GoogleGenAI, Type } from "@google/genai";

export const config = { path: "/api/ai/*" };

const MODEL_NAME = process.env.GEMINI_MODEL || "gemini-4-hydrogen";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

const NO_KEY = "AI is off because no Gemini API key is configured on the server.";

function getApiKey() {
  const key = (process.env.GEMINI_API_KEY || "").trim();
  if (!key || key === "MY_GEMINI_API_KEY" || key === "YOUR_API_KEY") return null;
  return key;
}

function createAi() {
  const apiKey = getApiKey();
  return apiKey ? new GoogleGenAI({ apiKey }) : null;
}

// Best-effort per-IP rate limit (memory is per warm function instance): 30 requests / minute
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const ipHits = new Map();

function checkRateLimit(ip) {
  const now = Date.now();
  const recent = (ipHits.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    ipHits.set(ip, recent);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - recent[0])) / 1000)) };
  }
  recent.push(now);
  ipHits.set(ip, recent);
  if (ipHits.size > 500) ipHits.delete(ipHits.keys().next().value);
  return { allowed: true, retryAfterSec: 0 };
}

// Best-effort bounded cache for identical requests (max 40 entries, 10 min)
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 40;
const responseCache = new Map();

function getCached(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value;
}

function setCached(key, value) {
  responseCache.delete(key);
  responseCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (responseCache.size > CACHE_MAX) responseCache.delete(responseCache.keys().next().value);
}

async function withRetry(fn, maxAttempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const transient = /429|500|502|503|504|timeout|network|ECONNRESET|ETIMEDOUT/i.test(msg);
      if (!transient || attempt === maxAttempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 450 * 2 ** attempt));
    }
  }
  throw lastError;
}

const SCENE_OBJECT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    kind: { type: Type.STRING },
    shape: { type: Type.STRING },
    x: { type: Type.NUMBER },
    y: { type: Type.NUMBER },
    z: { type: Type.NUMBER },
    width: { type: Type.NUMBER },
    height: { type: Type.NUMBER },
    depth: { type: Type.NUMBER },
    color: { type: Type.STRING },
    behavior: { type: Type.STRING },
  },
  required: ["name", "kind", "shape", "x", "y", "z", "width", "height", "depth", "color", "behavior"],
};

const DIALOGUE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    speaker: { type: Type.STRING },
    text: { type: Type.STRING },
    trigger: { type: Type.STRING },
  },
  required: ["speaker", "text", "trigger"],
};

const text = (value, max) => String(value ?? "").trim().slice(0, max);

async function generateJson(ai, contents, schema, systemInstruction) {
  const response = await withRetry(() =>
    ai.models.generateContent({
      model: MODEL_NAME,
      contents,
      config: {
        ...(systemInstruction ? { systemInstruction } : {}),
        responseMimeType: "application/json",
        responseSchema: schema,
      },
    }),
  );
  return JSON.parse(response.text ?? "{}");
}

// Runs the generator unless an identical request is cached.
async function cached(key, produce) {
  const hit = getCached(key);
  if (hit) return json(hit);
  const value = await produce();
  setCached(key, value);
  return json(value);
}

const routes = {
  async "make-game"(ai, body) {
    const idea = text(body.idea, 400);
    const dimension = body.dimension === "3d" ? "3d" : "2d";
    if (!idea) return json({ error: "Please describe your game idea first." }, 400);
    return cached(`make-game:${dimension}:${idea.toLowerCase()}`, () =>
      generateJson(
        ai,
        `Create a beginner-friendly ${dimension.toUpperCase()} game design in JSON for this idea: "${idea}".
For 2D, world coordinates are x in [40..760], y in [40..460], ground floor around y=420, player starts around x=100, y=360.
For 3D, world coordinates are x in [-16..16], y >= 0 (y is vertical height, 0 is floor), z in [-16..16], player starts at x=0, y=0, z=8.
Include 1 player, 2-4 platforms/obstacles, 3-5 coins, 1-2 enemies, and 1 goal, plus 1-2 short story dialogues.`,
        {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            mode2d: { type: Type.STRING },
            backgroundColor: { type: Type.STRING },
            skyColor: { type: Type.STRING },
            objects: { type: Type.ARRAY, items: SCENE_OBJECT_SCHEMA },
            dialogues: { type: Type.ARRAY, items: DIALOGUE_SCHEMA },
          },
          required: ["title", "mode2d", "backgroundColor", "skyColor", "objects", "dialogues"],
        },
        "You are SparkForge Game Designer. Output clean JSON strictly matching the schema so beginners can play immediately.",
      ),
    );
  },

  async "plan-game"(ai, body) {
    const idea = text(body.idea, 500);
    const dimension = body.dimension === "3d" ? "3d" : "2d";
    const size = body.size === "large" ? "large" : body.size === "medium" ? "medium" : "small";
    const levelCount = size === "large" ? 6 : size === "medium" ? 4 : 2;
    if (!idea) return json({ error: "Please describe your full game idea first." }, 400);
    return cached(`plan-game:${dimension}:${size}:${idea.toLowerCase()}`, async () => {
      const parsed = await generateJson(
        ai,
        `Plan a cohesive ${levelCount}-level ${dimension.toUpperCase()} original game from this idea: "${idea}".
Produce an original title, best 2D submode ("platformer", "topdown", or "runner"), a 2-sentence story summary, and EXACTLY ${levelCount} escalating levels.
Each level must include index (1..${levelCount}), a vivid original name, theme, gameplay mechanics focus, and valid 6-digit hex colors for skyColor and backgroundColor.`,
        {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            mode2d: { type: Type.STRING },
            storySummary: { type: Type.STRING },
            levels: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  index: { type: Type.NUMBER },
                  name: { type: Type.STRING },
                  theme: { type: Type.STRING },
                  mechanics: { type: Type.STRING },
                  skyColor: { type: Type.STRING },
                  backgroundColor: { type: Type.STRING },
                },
                required: ["index", "name", "theme", "mechanics", "skyColor", "backgroundColor"],
              },
            },
          },
          required: ["title", "mode2d", "storySummary", "levels"],
        },
        "You are a senior SparkForge Game Architect designing a complete, original, beginner-friendly multi-level indie game. Return clean JSON matching the schema.",
      );
      if (Array.isArray(parsed.levels)) parsed.levels = parsed.levels.slice(0, levelCount);
      return parsed;
    });
  },

  async "build-level"(ai, body) {
    const dimension = body.dimension === "3d" ? "3d" : "2d";
    const planTitle = String(body.plan?.title ?? "SparkForge Adventure").slice(0, 80);
    const levelSpec = body.levelSpec ?? {};
    const levelName = String(levelSpec.name ?? "Level").slice(0, 60);
    const theme = String(levelSpec.theme ?? "Adventure").slice(0, 140);
    const mechanics = String(levelSpec.mechanics ?? "Jump and collect coins").slice(0, 180);
    const levelIndex = Number(levelSpec.index) || 1;
    const coordGuide =
      dimension === "2d"
        ? `2D coordinates: x in [60..1400], y in [80..450]. Ground floor at y=430 (height=36). Player starts at x=100, y=360. Place reachable platforms (max gap 160px), coins, 1-${Math.min(5, levelIndex + 1)} enemies, and a Goal Flag near the far right (x >= 1100, y=360).`
        : `3D coordinates: x in [-16..16], y >= 0 (floor at y=0, step heights <= 1.8), z in [-16..16]. Player starts at x=0, y=0.6, z=10. Place platforms/ramps, trees/rocks/crystals, coins, 1-${Math.min(5, levelIndex + 1)} enemies, and 1 Goal crystal at z <= -10.`;
    return cached(`build-level:${dimension}:${planTitle}:${levelIndex}:${levelName}:${mechanics}`, () =>
      generateJson(
        ai,
        `Build Level ${levelIndex} ("${levelName}") for the ${dimension.toUpperCase()} game "${planTitle}".
Theme: ${theme}. Mechanics focus: ${mechanics}.
${coordGuide}
Return 10-18 objects using kinds ("player", "platform", "coin", "enemy", "obstacle", "goal", "mover", "prop") and shapes ("box", "sphere", "cylinder", "tree", "rock", "crystal", "coin_disc", "star", "spring", "spikes", "sprite_hero", "sprite_slime", "sprite_gem", "sprite_flag"), plus 1-2 short dialogues.`,
        {
          type: Type.OBJECT,
          properties: {
            sceneName: { type: Type.STRING },
            objects: { type: Type.ARRAY, items: SCENE_OBJECT_SCHEMA },
            dialogues: { type: Type.ARRAY, items: DIALOGUE_SCHEMA },
          },
          required: ["sceneName", "objects", "dialogues"],
        },
        "You are a senior SparkForge Level Designer. Guarantee 1 player, solid ground/platforms, collectible coins, fair enemies, and 1 reachable goal. Output strict JSON matching the schema.",
      ),
    );
  },

  async assist(ai, body) {
    const mode = String(body.mode ?? "improve_level");
    const dimension = body.dimension === "3d" ? "3d" : "2d";
    const sceneSummary = String(body.sceneSummary ?? "").slice(0, 800);
    const errorText = String(body.errorText ?? "").slice(0, 400);
    const modePrompts = {
      explain_error: `Explain this SparkForge console/script error in simple, friendly terms and give the exact fix: "${errorText || "No explicit error logged — check common physics, rule, or missing player/goal issues."}". Return 0 suggestedObjects unless fixing a missing player or goal.`,
      improve_level: `Review this ${dimension.toUpperCase()} scene and suggest 2-3 high-impact layout or pacing improvements plus 2-4 helpful objects (like a spring, checkpoint, coins, or decorative prop) placed cleanly in bounds.`,
      add_enemies: `Design 2-3 balanced enemies or hazards suited to this ${dimension.toUpperCase()} scene so gameplay feels exciting without blocking the start spawn.`,
      suggest_assets: `Suggest 3-4 thematic SparkForge props/collectibles/effects to enrich the atmosphere of this ${dimension.toUpperCase()} scene.`,
    };
    const data = await generateJson(
      ai,
      `Scene context (${dimension.toUpperCase()}): ${sceneSummary}\nTask: ${modePrompts[mode] ?? modePrompts.improve_level}`,
      {
        type: Type.OBJECT,
        properties: {
          advice: { type: Type.STRING },
          suggestedObjects: { type: Type.ARRAY, items: SCENE_OBJECT_SCHEMA },
        },
        required: ["advice", "suggestedObjects"],
      },
      "You are the SparkForge Editor Assistant. Keep advice crisp, actionable, and beginner-friendly (under 110 words). Always output JSON matching the schema.",
    );
    return json(data);
  },

  async level(ai, body) {
    const prompt = text(body.prompt, 400);
    const dimension = body.dimension === "3d" ? "3d" : "2d";
    if (!prompt) return json({ error: "Please describe the level you want to make." }, 400);
    return cached(`level:${dimension}:${prompt.toLowerCase()}`, () =>
      generateJson(
        ai,
        `Generate a ${dimension.toUpperCase()} game level layout for: "${prompt}".
For 2D: x in [40..760], y in [60..440]. For 3D: x in [-16..16], y >= 0, z in [-16..16].
Return a scene name and 6-12 objects (player, platforms, obstacles, coins, enemies, goal).`,
        {
          type: Type.OBJECT,
          properties: {
            sceneName: { type: Type.STRING },
            objects: { type: Type.ARRAY, items: SCENE_OBJECT_SCHEMA },
          },
          required: ["sceneName", "objects"],
        },
      ),
    );
  },

  async story(ai, body) {
    const theme = text(body.theme, 400);
    if (!theme) return json({ error: "Please describe your story theme." }, 400);
    return cached(`story:${theme.toLowerCase()}`, () =>
      generateJson(
        ai,
        `Write a friendly short game story, quest description, and 3 dialogue lines for: "${theme}".`,
        {
          type: Type.OBJECT,
          properties: {
            description: { type: Type.STRING },
            questText: { type: Type.STRING },
            dialogues: { type: Type.ARRAY, items: DIALOGUE_SCHEMA },
          },
          required: ["description", "questText", "dialogues"],
        },
      ),
    );
  },

  async chat(ai, body) {
    const question = text(body.question, 600);
    const projectSummary = String(body.projectSummary ?? "").slice(0, 600);
    if (!question) return json({ error: "Please enter a question." }, 400);
    const response = await withRetry(() =>
      ai.models.generateContent({
        model: MODEL_NAME,
        contents: `User question: "${question}"\nCurrent project summary: ${projectSummary}`,
        config: {
          systemInstruction:
            "You are the SparkForge AI Helper. Explain everything in plain, beginner-friendly language without programming jargon. Give concrete step-by-step instructions using SparkForge's Objects, Behaviors, and When/Then blocks. Keep answers concise (under 140 words).",
        },
      }),
    );
    return json({ reply: response.text ?? "Try adding a Player and a Goal, then press Play!" });
  },
};

export default async (req, context) => {
  const route = new URL(req.url).pathname.replace(/^\/api\/ai\/?/, "").replace(/\/$/, "");

  if (route === "status" && req.method === "GET") {
    return json({ available: Boolean(getApiKey()) });
  }

  const handler = Object.hasOwn(routes, route) ? routes[route] : null;
  if (!handler) return json({ error: "Not found" }, 404);
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || "unknown";
  const limit = checkRateLimit(ip);
  if (!limit.allowed) {
    return json(
      { error: `Too many AI requests. Please wait ${limit.retryAfterSec}s and try again.` },
      429,
      { "Retry-After": String(limit.retryAfterSec) },
    );
  }

  const ai = createAi();
  if (!ai) return json({ error: NO_KEY }, 503);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  try {
    return await handler(ai, body && typeof body === "object" ? body : {});
  } catch (err) {
    console.error("AI function error:", err);
    return json({ error: err instanceof Error ? err.message : "AI request failed." }, 500);
  }
};
