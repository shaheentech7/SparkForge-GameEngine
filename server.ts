import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, Type } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MODEL_NAME = "gemini-4-hydrogen";

function getApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === "MY_GEMINI_API_KEY" || key === "YOUR_API_KEY") {
    return null;
  }
  return key;
}

function createAiClient(): GoogleGenAI | null {
  const apiKey = getApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// Per-IP sliding window rate limiter: max 30 requests per minute on AI routes
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const ipHits = new Map<string, number[]>();

function checkRateLimit(req: express.Request): { allowed: boolean; retryAfterSec: number } {
  const ip = req.ip || req.socket.remoteAddress || "local";
  const now = Date.now();
  const recent = (ipHits.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
    ipHits.set(ip, recent);
    return { allowed: false, retryAfterSec };
  }
  recent.push(now);
  ipHits.set(ip, recent);
  // Prevent unbounded IP map growth
  if (ipHits.size > 500) {
    const firstKey = ipHits.keys().next().value;
    if (firstKey) ipHits.delete(firstKey);
  }
  return { allowed: true, retryAfterSec: 0 };
}

// Bounded LRU cache (max 40 entries, 10m TTL) for identical AI requests
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 40;
const responseCache = new Map<string, { value: unknown; expiresAt: number }>();

function getCached(key: string): unknown | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  // Refresh LRU order
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value;
}

function setCached(key: string, value: unknown): void {
  if (responseCache.has(key)) responseCache.delete(key);
  responseCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (responseCache.size > CACHE_MAX) {
    const oldest = responseCache.keys().next().value;
    if (!oldest) break;
    responseCache.delete(oldest);
  }
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = /429|500|502|503|504|timeout|network|ECONNRESET|ETIMEDOUT/i.test(msg);
      if (!isTransient || attempt === maxAttempts - 1) throw err;
      const backoffMs = 450 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/api/ai/status", (_req, res) => {
    const available = Boolean(getApiKey());
    res.json({ available });
  });

  app.use("/api/ai", (req, res, next) => {
    if (req.method === "GET") return next();
    const limit = checkRateLimit(req);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      return res.status(429).json({
        error: `Too many AI requests. Please wait ${limit.retryAfterSec}s and try again.`,
      });
    }
    return next();
  });

  app.post("/api/ai/make-game", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const idea = String(req.body?.idea ?? "").trim().slice(0, 400);
    const dimension = req.body?.dimension === "3d" ? "3d" : "2d";
    if (!idea) {
      return res.status(400).json({ error: "Please describe your game idea first." });
    }

    const cacheKey = `make-game:${dimension}:${idea.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Create a beginner-friendly ${dimension.toUpperCase()} game design in JSON for this idea: "${idea}".
For 2D, world coordinates are x in [40..760], y in [40..460], ground floor around y=420, player starts around x=100, y=360.
For 3D, world coordinates are x in [-16..16], y >= 0 (y is vertical height, 0 is floor), z in [-16..16], player starts at x=0, y=0, z=8.
Include 1 player, 2-4 platforms/obstacles, 3-5 coins, 1-2 enemies, and 1 goal, plus 1-2 short story dialogues.`,
          config: {
            systemInstruction:
              "You are SparkForge Game Designer. Output clean JSON strictly matching the schema so beginners can play immediately.",
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                mode2d: { type: Type.STRING },
                backgroundColor: { type: Type.STRING },
                skyColor: { type: Type.STRING },
                objects: {
                  type: Type.ARRAY,
                  items: SCENE_OBJECT_SCHEMA,
                },
                dialogues: {
                  type: Type.ARRAY,
                  items: DIALOGUE_SCHEMA,
                },
              },
              required: ["title", "mode2d", "backgroundColor", "skyColor", "objects", "dialogues"],
            },
          },
        }),
      );
      const parsed = JSON.parse(response.text ?? "{}");
      setCached(cacheKey, parsed);
      return res.json(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to generate game";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/plan-game", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const idea = String(req.body?.idea ?? "").trim().slice(0, 500);
    const dimension = req.body?.dimension === "3d" ? "3d" : "2d";
    const size = req.body?.size === "large" ? "large" : req.body?.size === "medium" ? "medium" : "small";
    const levelCount = size === "large" ? 6 : size === "medium" ? 4 : 2;
    if (!idea) {
      return res.status(400).json({ error: "Please describe your full game idea first." });
    }

    const cacheKey = `plan-game:${dimension}:${size}:${idea.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Plan a cohesive ${levelCount}-level ${dimension.toUpperCase()} original game from this idea: "${idea}".
Produce an original title, best 2D submode ("platformer", "topdown", or "runner"), a 2-sentence story summary, and EXACTLY ${levelCount} escalating levels.
Each level must include index (1..${levelCount}), a vivid original name, theme, gameplay mechanics focus, and valid 6-digit hex colors for skyColor and backgroundColor.`,
          config: {
            systemInstruction:
              "You are a senior SparkForge Game Architect designing a complete, original, beginner-friendly multi-level indie game. Return clean JSON matching the schema.",
            responseMimeType: "application/json",
            responseSchema: {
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
          },
        }),
      );
      const parsed = JSON.parse(response.text ?? "{}") as {
        title?: string;
        mode2d?: string;
        storySummary?: string;
        levels?: unknown[];
      };
      if (Array.isArray(parsed.levels)) {
        parsed.levels = parsed.levels.slice(0, levelCount);
      }
      setCached(cacheKey, parsed);
      return res.json(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to plan multi-level game";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/build-level", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const dimension = req.body?.dimension === "3d" ? "3d" : "2d";
    const planTitle = String(req.body?.plan?.title ?? "SparkForge Adventure").slice(0, 80);
    const levelSpec = req.body?.levelSpec ?? {};
    const levelName = String(levelSpec.name ?? "Level").slice(0, 60);
    const theme = String(levelSpec.theme ?? "Adventure").slice(0, 140);
    const mechanics = String(levelSpec.mechanics ?? "Jump and collect coins").slice(0, 180);
    const levelIndex = Number(levelSpec.index) || 1;

    const cacheKey = `build-level:${dimension}:${planTitle}:${levelIndex}:${levelName}:${mechanics}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    try {
      const coordGuide =
        dimension === "2d"
          ? `2D coordinates: x in [60..1400], y in [80..450]. Ground floor at y=430 (height=36). Player starts at x=100, y=360. Place reachable platforms (max gap 160px), coins, 1-${Math.min(5, levelIndex + 1)} enemies, and a Goal Flag near the far right (x >= 1100, y=360).`
          : `3D coordinates: x in [-16..16], y >= 0 (floor at y=0, step heights <= 1.8), z in [-16..16]. Player starts at x=0, y=0.6, z=10. Place platforms/ramps, trees/rocks/crystals, coins, 1-${Math.min(5, levelIndex + 1)} enemies, and 1 Goal crystal at z <= -10.`;

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Build Level ${levelIndex} ("${levelName}") for the ${dimension.toUpperCase()} game "${planTitle}".
Theme: ${theme}. Mechanics focus: ${mechanics}.
${coordGuide}
Return 10-18 objects using kinds ("player", "platform", "coin", "enemy", "obstacle", "goal", "mover", "prop") and shapes ("box", "sphere", "cylinder", "tree", "rock", "crystal", "coin_disc", "star", "spring", "spikes", "sprite_hero", "sprite_slime", "sprite_gem", "sprite_flag"), plus 1-2 short dialogues.`,
          config: {
            systemInstruction:
              "You are a senior SparkForge Level Designer. Guarantee 1 player, solid ground/platforms, collectible coins, fair enemies, and 1 reachable goal. Output strict JSON matching the schema.",
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                sceneName: { type: Type.STRING },
                objects: {
                  type: Type.ARRAY,
                  items: SCENE_OBJECT_SCHEMA,
                },
                dialogues: {
                  type: Type.ARRAY,
                  items: DIALOGUE_SCHEMA,
                },
              },
              required: ["sceneName", "objects", "dialogues"],
            },
          },
        }),
      );
      const parsed = JSON.parse(response.text ?? "{}");
      setCached(cacheKey, parsed);
      return res.json(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to build level";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/assist", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const mode = String(req.body?.mode ?? "improve_level");
    const dimension = req.body?.dimension === "3d" ? "3d" : "2d";
    const sceneSummary = String(req.body?.sceneSummary ?? "").slice(0, 800);
    const errorText = String(req.body?.errorText ?? "").slice(0, 400);

    const modePrompts: Record<string, string> = {
      explain_error: `Explain this SparkForge console/script error in simple, friendly terms and give the exact fix: "${errorText || "No explicit error logged — check common physics, rule, or missing player/goal issues."}". Return 0 suggestedObjects unless fixing a missing player or goal.`,
      improve_level: `Review this ${dimension.toUpperCase()} scene and suggest 2-3 high-impact layout or pacing improvements plus 2-4 helpful objects (like a spring, checkpoint, coins, or decorative prop) placed cleanly in bounds.`,
      add_enemies: `Design 2-3 balanced enemies or hazards suited to this ${dimension.toUpperCase()} scene so gameplay feels exciting without blocking the start spawn.`,
      suggest_assets: `Suggest 3-4 thematic SparkForge props/collectibles/effects to enrich the atmosphere of this ${dimension.toUpperCase()} scene.`,
    };

    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Scene context (${dimension.toUpperCase()}): ${sceneSummary}\nTask: ${modePrompts[mode] ?? modePrompts.improve_level}`,
          config: {
            systemInstruction:
              "You are the SparkForge Editor Assistant. Keep advice crisp, actionable, and beginner-friendly (under 110 words). Always output JSON matching the schema.",
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                advice: { type: Type.STRING },
                suggestedObjects: {
                  type: Type.ARRAY,
                  items: SCENE_OBJECT_SCHEMA,
                },
              },
              required: ["advice", "suggestedObjects"],
            },
          },
        }),
      );
      return res.json(JSON.parse(response.text ?? "{}"));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "AI Assistant failed";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/level", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const prompt = String(req.body?.prompt ?? "").trim().slice(0, 400);
    const dimension = req.body?.dimension === "3d" ? "3d" : "2d";
    if (!prompt) {
      return res.status(400).json({ error: "Please describe the level you want to make." });
    }

    const cacheKey = `level:${dimension}:${prompt.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Generate a ${dimension.toUpperCase()} game level layout for: "${prompt}".
For 2D: x in [40..760], y in [60..440]. For 3D: x in [-16..16], y >= 0, z in [-16..16].
Return a scene name and 6-12 objects (player, platforms, obstacles, coins, enemies, goal).`,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                sceneName: { type: Type.STRING },
                objects: {
                  type: Type.ARRAY,
                  items: SCENE_OBJECT_SCHEMA,
                },
              },
              required: ["sceneName", "objects"],
            },
          },
        }),
      );
      const parsed = JSON.parse(response.text ?? "{}");
      setCached(cacheKey, parsed);
      return res.json(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to generate level";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/story", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const theme = String(req.body?.theme ?? "").trim().slice(0, 400);
    if (!theme) {
      return res.status(400).json({ error: "Please describe your story theme." });
    }

    const cacheKey = `story:${theme.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    try {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: `Write a friendly short game story, quest description, and 3 dialogue lines for: "${theme}".`,
          config: {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                description: { type: Type.STRING },
                questText: { type: Type.STRING },
                dialogues: {
                  type: Type.ARRAY,
                  items: DIALOGUE_SCHEMA,
                },
              },
              required: ["description", "questText", "dialogues"],
            },
          },
        }),
      );
      const parsed = JSON.parse(response.text ?? "{}");
      setCached(cacheKey, parsed);
      return res.json(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to write story";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/ai/chat", async (req, res) => {
    const ai = createAiClient();
    if (!ai) {
      return res.status(503).json({
        error: "AI is off because no Gemini API key is configured on the server.",
      });
    }
    const question = String(req.body?.question ?? "").trim().slice(0, 600);
    const projectSummary = String(req.body?.projectSummary ?? "").slice(0, 600);
    if (!question) {
      return res.status(400).json({ error: "Please enter a question." });
    }

    try {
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
      return res.json({ reply: response.text ?? "Try adding a Player and a Goal, then press Play!" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "AI Helper error";
      return res.status(500).json({ error: msg });
    }
  });

  if (process.env.NODE_ENV === "production") {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`SparkForge running at http://localhost:${PORT}`);
  });
}

startServer();
