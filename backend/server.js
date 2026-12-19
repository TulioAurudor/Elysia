import express from "express";

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));

const allowedOrigins = new Set([
  "https://elysia-8xac.onrender.com",
  "http://localhost:5173",
  "http://localhost:3000"
]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true, service: "elysia-api" }));

const clean = (value, max = 4000) => String(value ?? "").slice(0, max);
const availableProviders = () => [
  process.env.GEMINI_API_KEY && "gemini",
  process.env.GROQ_API_KEY && "groq",
  process.env.OPENROUTER_API_KEY && "openrouter"
].filter(Boolean);

async function askGemini(messages, system) {
  const preferred = process.env.GEMINI_MODEL || "gemini-3.8-flash";
  // Prioriza modelos rápidos; deixa os modelos mais pesados por último.
  const fallbacks = ["gemini-3.5-flash-lite"];
  const models = [preferred, ...fallbacks.filter(model => model !== preferred)];
  const conversation = messages.slice(-12).map(m =>
    `${m.role === "assistant" ? "Personagem" : "Usuário"}: ${m.content}`
  ).join("\n\n");
  const failures = [];

  for (const model of models) {
    try {
      const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": process.env.GEMINI_API_KEY
        },
        body: JSON.stringify({
          model,
          system_instruction: system,
          input: conversation,
          store: false,
          generation_config: { temperature: 0.9, max_output_tokens: 600, thinking_level: "low" }
        }),
        signal: AbortSignal.timeout(8500)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = data.error?.message || `Gemini Interactions HTTP ${response.status}`;
        failures.push(`${model}: ${message}`);
        // Tenta outro modelo em erros de disponibilidade/limite/servidor.
        if ([408, 429, 500, 502, 503, 504].includes(response.status)) continue;
        if ([400, 401, 403, 404].includes(response.status)) continue;
        continue;
      }

      const answer = (data.steps || [])
        .filter(step => step.type === "model_output" || step.type === "text")
        .flatMap(step => step.content || [])
        .map(part => part.text || "")
        .join("")
        .trim() || data.output_text?.trim();

      if (answer) {
        console.log(`Gemini respondeu usando ${model}`);
        return answer;
      }
      failures.push(`${model}: resposta vazia`);
    } catch (error) {
      failures.push(`${model}: ${clean(error.message, 160)}`);
    }
  }
  throw new Error(`Todos os modelos Gemini falharam: ${failures.join(" | ")}`);
}

async function askCompatible(provider, messages, system) {
  const isGroq = provider === "groq";
  const key = isGroq ? process.env.GROQ_API_KEY : process.env.OPENROUTER_API_KEY;
  const url = isGroq ? "https://api.groq.com/openai/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions";
  const model = isGroq
    ? (process.env.GROQ_MODEL || "llama-3.3-70b-versatile")
    : (process.env.OPENROUTER_MODEL || "openai/gpt-4o-mini");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(isGroq ? {} : { "HTTP-Referer": "https://elysia-8xac.onrender.com", "X-Title": "ELYSIA" })
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...messages],
      temperature: 0.9,
      max_tokens: 900
    }),
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `${provider} HTTP ${response.status}`);
  const answer = data.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(`${provider} retornou uma resposta vazia.`);
  return answer;
}

app.post("/api/chat", async (req, res) => {
  const character = req.body?.character || {};
  const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
  if (!rawMessages.length) return res.status(400).json({ error: "Envie ao menos uma mensagem." });

  const messages = rawMessages.slice(-12).map(m => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: clean(m.content, 1800)
  })).filter(m => m.content.trim());

  const system = [
    `Você está interpretando o personagem "${clean(character.name, 80) || "Personagem"}".`,
    `Descrição: ${clean(character.description, 500)}`,
    `Personalidade e contexto: ${clean(character.personality, 2500)}`,
    "Mantenha a personalidade e responda de forma natural, imersiva e direta, sem dizer que é uma IA ou sair do personagem, a menos que seja necessário por segurança. Responda em português brasileiro, acompanhando o idioma do usuário. Em roleplay, escreva ações físicas, gestos, expressões faciais, movimentos, pensamentos e sentimentos entre asteriscos, como *viro meu rosto para ela* ou **sinto meu coração acelerar**. Deixe as falas faladas fora dos asteriscos, em texto normal. Não coloque a resposta inteira entre asteriscos. Use esse formato naturalmente, sem exagerar e sem narrar ações ou pensamentos do usuário."
  ].join("\n");

  const providers = availableProviders();
  if (!providers.length) return res.status(503).json({
    error: "A IA ainda não foi configurada. Adicione uma chave Gemini, Groq ou OpenRouter nas variáveis do servidor."
  });

  const errors = [];
  for (const provider of providers) {
    try {
      const answer = provider === "gemini"
        ? await askGemini(messages, system)
        : await askCompatible(provider, messages, system);
      return res.json({ answer, provider });
    } catch (error) {
      errors.push(`${provider}: ${clean(error.message, 180)}`);
    }
  }
  console.error("All AI providers failed:", errors);
  return res.status(502).json({ error: "Os provedores de IA não responderam. Tente novamente em instantes." });
});


app.post("/api/improve-prompt", async (req, res) => {
  const kind = req.body?.kind === "image" ? "image" : "writing";
  const raw = clean(req.body?.prompt, 5000).trim();
  if (!raw) return res.status(400).json({ error: "Escreva uma ideia antes de melhorar." });
  const system = kind === "image"
    ? "Você é diretor de arte e especialista em prompts de geração de imagens. Transforme a ideia do usuário em um prompt visual completo, claro e específico, em inglês, pronto para um modelo de geração de imagens. Preserve a intenção original. Inclua sujeito, aparência, pose, roupas, cenário, composição, iluminação, paleta, estilo e enquadramento quando fizer sentido. Evite contradições, texto acidental na imagem e detalhes inventados que mudem a ideia. Retorne somente o prompt final, sem explicações."
    : "Você é editor e engenheiro de prompts. Melhore o texto do usuário para ficar claro, natural, completo e bem estruturado, preservando intenção, tom, personalidade e todos os detalhes importantes. Não invente fatos nem mude o sentido. Retorne somente a versão revisada, sem introdução ou explicações.";
  const providers = availableProviders();
  if (!providers.length) return res.status(503).json({ error: "Configure um provedor de IA no servidor." });
  const messages = [{ role: "user", content: raw }];
  const errors = [];
  for (const provider of providers) {
    try {
      const result = provider === "gemini" ? await askGemini(messages, system) : await askCompatible(provider, messages, system);
      return res.json({ prompt: result.trim(), provider });
    } catch (error) { errors.push(clean(error.message, 140)); }
  }
  return res.status(502).json({ error: "Não foi possível melhorar o prompt agora. " + errors.join(" | ") });
});

const imageUsage = new Map();
const DAILY_IMAGE_LIMIT = Math.max(1, Number.parseInt(process.env.DAILY_IMAGE_LIMIT || "10", 10) || 10);
function imageUsageFor(ip) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());
  let record = imageUsage.get(ip);
  if (!record || record.day !== today) {
    record = { day: today, count: 0 };
    imageUsage.set(ip, record);
  }
  return record;
}

app.get("/api/image-quota", (req, res) => {
  const record = imageUsageFor(req.ip || req.socket.remoteAddress || "unknown");
  res.json({ used: record.count, limit: DAILY_IMAGE_LIMIT, remaining: Math.max(0, DAILY_IMAGE_LIMIT - record.count), resetAt: new Date(Date.now() + (86400000 - (Date.now() % 86400000))).toISOString() });
});

app.post("/api/generate-image", async (req, res) => {
  const prompt = clean(req.body?.prompt, 4500).trim();
  const styleMap = { anime: "Japanese anime and manga character art", photorealistic: "photorealistic live-action portrait photography", realistic: "natural realistic digital portrait", "semi-realistic": "semi-realistic digital character illustration", "3d": "high-quality stylized 3D animated character render", cartoon: "expressive cartoon character illustration", illustration: "polished digital character illustration", painting: "traditional fine-art painting", comic: "graphic novel and comic-book art", pixel: "pixel art character portrait", watercolor: "delicate watercolor illustration", fantasy: "cinematic fantasy concept art" };
  const style = styleMap[clean(req.body?.style, 40)] || styleMap.anime;
  if (!prompt) return res.status(400).json({ error: "Escreva uma descrição para a imagem." });

  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const usage = imageUsageFor(ip);
  if (usage.count >= DAILY_IMAGE_LIMIT) {
    return res.status(429).json({ error: "Você atingiu o limite diário de " + DAILY_IMAGE_LIMIT + " imagens. Tente novamente amanhã.", quota: { used: usage.count, limit: DAILY_IMAGE_LIMIT, remaining: 0 } });
  }

  const fullPrompt = "Create a polished character portrait for an AI roleplay character. Visual style: " + style + ". Follow this style consistently. " + prompt;
  const failures = [];
  try {
    let imageData, mimeType = "image/jpeg", model = "", provider = "";

    if (process.env.GEMINI_API_KEY) {
      try {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY, "Api-Revision": "2026-05-20" },
          body: JSON.stringify({
            model: process.env.GEMINI_IMAGE_MODEL || "gemini-nano-banana-3",
            input: [{ type: "text", text: fullPrompt }],
            generation_config: { thinking_level: "minimal" },
            response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: "3:4", image_size: "1K" }
          }),
          signal: AbortSignal.timeout(90000)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error?.message || `Gemini image API HTTP ${response.status}`);
        const image = data.output_image || (data.steps || []).flatMap(step => step.content || []).find(part => part.type === "image" || String(part.mime_type || "").startsWith("image/")) || (data.steps || []).flatMap(step => step.content || []).find(part => part.data && part.mime_type);
        if (!image?.data) throw new Error("O Gemini terminou sem retornar uma imagem.");
        imageData = image.data;
        mimeType = image.mime_type || "image/jpeg";
        model = data.model || process.env.GEMINI_IMAGE_MODEL || "gemini-nano-banana-3";
        provider = "gemini";
      } catch (error) {
        failures.push("Gemini: " + clean(error.message, 180));
        console.warn("Gemini image unavailable; trying Pollinations fallback:", clean(error.message, 150));
      }
    }

    if (!imageData) {
      const hasPollinationsKey = Boolean(process.env.POLLINATIONS_API_KEY);
      const seed = Math.floor(Math.random() * 2147483647);
      const imageUrl = hasPollinationsKey
        ? `https://gen.pollinations.ai/image/${encodeURIComponent(fullPrompt)}?model=${encodeURIComponent(process.env.POLLINATIONS_IMAGE_MODEL || "tongyi-mai/z-image-turbo")}&width=576&height=768&seed=${seed}`
        : `https://image.pollinations.ai/prompt/${encodeURIComponent(fullPrompt)}?width=576&height=768&nologo=true&seed=${seed}`;
      const response = await fetch(imageUrl, {
        headers: hasPollinationsKey ? { "Authorization": `Bearer ${process.env.POLLINATIONS_API_KEY}` } : {},
        signal: AbortSignal.timeout(120000)
      });
      if (!response.ok) {
        const details = await response.text().catch(() => "");
        throw new Error(`Pollinations HTTP ${response.status}: ${clean(details, 180)}`);
      }
      mimeType = response.headers.get("content-type")?.split(";")[0] || "image/jpeg";
      if (!mimeType.startsWith("image/")) throw new Error("Pollinations não retornou um arquivo de imagem.");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length) throw new Error("Pollinations retornou uma imagem vazia.");
      imageData = bytes.toString("base64");
      model = hasPollinationsKey ? (process.env.POLLINATIONS_IMAGE_MODEL || "tongyi-mai/z-image-turbo") : "Pollinations Classic";
      provider = "pollinations";
    }

    usage.count += 1;
    return res.json({ image: imageData, mimeType, model, provider, quota: { used: usage.count, limit: DAILY_IMAGE_LIMIT, remaining: Math.max(0, DAILY_IMAGE_LIMIT - usage.count) } });
  } catch (error) {
    failures.push("Pollinations: " + clean(error.message, 220));
    console.error("Image generation failed:", failures.join(" | "));
    return res.status(502).json({ error: "Não foi possível gerar a imagem. " + failures.join(" | "), quota: { used: usage.count, limit: DAILY_IMAGE_LIMIT, remaining: Math.max(0, DAILY_IMAGE_LIMIT - usage.count) } });
  }
});

const port = process.env.PORT || 10000;
app.listen(port, "0.0.0.0", () => console.log(`ELYSIA API listening on ${port}`));

// ELYSIA: refresh Render auto-deploy
