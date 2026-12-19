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
app.get("/api/providers/status", (_req, res) => {
  const values = [process.env.POLLINATIONS_API_KEY, process.env.POLLINATIONS_SECRET_KEY, process.env.POLLINATIONS_ID]
    .map(value => String(value || "").trim()).filter(Boolean);
  const secret = getPollinationsSecret();
  res.json({
    gemini: Boolean(process.env.GEMINI_API_KEY),
    groq: Boolean(process.env.GROQ_API_KEY),
    openrouter: Boolean(process.env.OPENROUTER_API_KEY),
    pollinations: { configured: Boolean(secret), keyType: secret ? "secret" : (values.some(value => value.startsWith("pk_")) ? "app_key_requires_oauth" : "not_configured"), fallbackAvailable: true }
  });
});

const clean = (value, max = 4000) => String(value ?? "").slice(0, max);
// Pollinations aceita nomes alternativos de variável, mas geração autenticada exige chave secreta sk_.
function getPollinationsSecret() {
  const candidates = [process.env.POLLINATIONS_API_KEY, process.env.POLLINATIONS_SECRET_KEY, process.env.POLLINATIONS_ID]
    .map(value => String(value || "").trim()).filter(Boolean);
  return candidates.find(value => value.startsWith("sk_")) || "";
}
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
  const styleLabels = { anime: "2D Japanese anime/manga illustration", photorealistic: "photorealistic live-action photography", realistic: "realistic digital portrait illustration", "semi-realistic": "semi-realistic digital character illustration", "3d": "stylized 3D animated character render", cartoon: "2D cartoon illustration", illustration: "2D digital illustration", painting: "traditional fine-art painting", comic: "Western comic-book illustration", pixel: "pixel art", watercolor: "watercolor painting", fantasy: "painted fantasy concept art" };
  const requestedStyle = styleLabels[clean(req.body?.style, 40)] || styleLabels.anime;
  const framingLabels = { full: "full-body, head-to-toe character illustration", half: "waist-up character illustration", portrait: "close-up head-and-shoulders portrait" };
  const requestedFraming = framingLabels[clean(req.body?.framing, 20)] || framingLabels.full;
  const system = kind === "image"
    ? "You are an expert art director and image-prompt engineer. Rewrite the user's idea into a detailed English image-generation prompt. REQUIRED dominant visual style: " + requestedStyle + ". REQUIRED composition: " + requestedFraming + ". This framing is mandatory and must be stated at the beginning and end of the prompt. For full-body, require a distant full-figure view with the entire character visible from head to both shoes, legs and feet fully inside frame, no close-up, no portrait, no crop; describe the complete outfit and body pose. Preserve character traits, clothing, action and setting, but resolve conflicting shot wording in favor of the required framing. Never change the requested medium or style. For anime/manga, specify unmistakable hand-drawn 2D Japanese anime art, clean ink lineart, stylized anime facial proportions, expressive illustrated eyes, cel shading and drawn backgrounds. Avoid photography vocabulary. Do not invent details. Return only the final prompt in English."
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
  const styleMap = {
    anime: {
      label: "2D JAPANESE ANIME / MANGA",
      directive: "STRICT STYLE REQUIREMENT: Draw this as a hand-drawn 2D Japanese manga/anime illustration, unmistakably anime. Clean expressive ink lineart, stylized anime facial proportions, large illustrated eyes, cel shading, controlled highlights, detailed manga-style hair, drawn shapes and illustrated color palette. It must look like an anime character sheet or a colored manga cover, NOT like a photograph, NOT a real human, NOT 3D, NOT CGI, NOT a live-action portrait.",
      avoid: "photorealism, realistic skin pores, live action, DSLR photography, 3D render, CGI, realistic human face, photographic lighting"
    },
    photorealistic: {
      label: "PHOTOREALISTIC",
      directive: "Create a genuinely photorealistic live-action portrait of a real human, natural skin texture, realistic anatomy, photographic lens and lighting.",
      avoid: "anime, manga, cartoon, illustration, lineart, cel shading, 3D character"
    },
    realistic: {
      label: "REALISTIC DIGITAL PORTRAIT",
      directive: "Create a realistic digital portrait with natural human anatomy and believable materials, but clearly a digital artwork rather than a camera photograph.",
      avoid: "anime eyes, manga lineart, cartoon, exaggerated stylization, live-action photography"
    },
    "semi-realistic": {
      label: "SEMI-REALISTIC DIGITAL CHARACTER ART",
      directive: "Semi-realistic character illustration: painterly digital art, stylized but believable anatomy, expressive designed features, visibly illustrated brushwork. Not a photograph.",
      avoid: "photorealistic photography, anime manga lineart, flat cartoon, 3D CGI"
    },
    "3d": {
      label: "3D ANIMATED CHARACTER",
      directive: "Polished 3D animated character render, appealing stylized 3D shapes, dimensional materials, studio-quality 3D lighting. Clearly computer-generated 3D animation, not a photograph.",
      avoid: "2D manga, hand-drawn lineart, live-action photography"
    },
    cartoon: {
      label: "2D CARTOON",
      directive: "Bold 2D cartoon illustration, simplified expressive shapes, clean outlines, graphic colors, playful drawn character design. Clearly hand-drawn cartoon art, not realistic.",
      avoid: "photorealism, realistic skin, photography, 3D CGI, manga screentones"
    },
    illustration: {
      label: "DIGITAL ILLUSTRATION",
      directive: "High-quality 2D digital character illustration, visible artistic linework, designed shapes, intentional color palette and painterly digital rendering. Not a photograph.",
      avoid: "photorealism, live action, camera photography"
    },
    painting: {
      label: "TRADITIONAL FINE-ART PAINTING",
      directive: "Traditional fine-art painting with visible brush strokes, painterly edges, layered pigments and an expressive hand-painted surface. Not a photograph.",
      avoid: "photorealism, digital camera, 3D render, anime lineart"
    },
    comic: {
      label: "WESTERN COMIC BOOK",
      directive: "Western comic-book illustration, bold ink contours, dynamic graphic shapes, dramatic comic-book coloring and halftone textures. Clearly drawn sequential art, not a photograph.",
      avoid: "photorealism, live-action photography, 3D CGI"
    },
    pixel: {
      label: "PIXEL ART",
      directive: "Authentic pixel art portrait built from visible deliberate square pixels, limited retro color palette, crisp pixel clusters and no smooth gradients. Not a photograph.",
      avoid: "photorealism, smooth vector art, 3D render, anti-aliased photography"
    },
    watercolor: {
      label: "WATERCOLOR",
      directive: "Traditional watercolor character portrait, translucent pigment washes, soft bleeding edges, paper texture and delicate hand-painted details. Not a photograph.",
      avoid: "photorealism, camera photography, 3D CGI, hard vector outlines"
    },
    fantasy: {
      label: "FANTASY CONCEPT ILLUSTRATION",
      directive: "Epic hand-painted fantasy character concept art, designed costume details, atmospheric illustrated lighting, painterly digital brushwork. Clearly an illustration, not a photograph.",
      avoid: "photorealistic photography, live action, 3D render"
    }
  };
  const selectedStyle = styleMap[clean(req.body?.style, 40)] || styleMap.anime;
  const framingMap = {
    full: "FULL-BODY COMPOSITION: show the entire character from the top of the head to the soles of both feet. Both feet must be fully visible. Keep the whole figure inside the frame with comfortable space above the head and below the feet. Show the complete outfit, legs, arms, hands and footwear. The character should occupy most of the vertical frame. Do NOT crop at the face, shoulders, chest, waist, knees or ankles. This is NOT a portrait, NOT a headshot and NOT a medium shot.",
    half: "WAIST-UP COMPOSITION: show the character from the waist up, including head, torso, arms and hands where possible. Do not use a face-only close-up.",
    portrait: "PORTRAIT COMPOSITION: show a close-up head-and-shoulders portrait."
  };
  const framing = framingMap[clean(req.body?.framing, 20)] || framingMap.full;
  const style = selectedStyle.label;
  if (!prompt) return res.status(400).json({ error: "Escreva uma descrição para a imagem." });

  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const usage = imageUsageFor(ip);
  if (usage.count >= DAILY_IMAGE_LIMIT) {
    return res.status(429).json({ error: "Você atingiu o limite diário de " + DAILY_IMAGE_LIMIT + " imagens. Tente novamente amanhã.", quota: { used: usage.count, limit: DAILY_IMAGE_LIMIT, remaining: 0 } });
  }

  const fullBodyLock = clean(req.body?.framing, 20) === "full" ? "DISTANT FULL-LENGTH SHOT, NOT A CLOSE-UP. Show the complete character at a distance, with head, torso, hips, both legs and both shoes visible simultaneously. Fit the full silhouette inside the image with clear space above the head and beneath the shoes. Never fill the frame with only the face or upper body." : "";
  const fullPrompt = "MANDATORY COMPOSITION: " + framing + "\\n" + fullBodyLock + "\\nMANDATORY ART STYLE: " + selectedStyle.directive + "\\nCharacter description: " + prompt + "\\nFINAL COMPOSITION CHECK: " + framing + " " + fullBodyLock + "\\nSTYLE LOCK: " + selectedStyle.label + ". AVOID: " + selectedStyle.avoid + ". Do not blend styles.";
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
            response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: (clean(req.body?.framing, 20) === "full" ? "2:3" : "3:4"), image_size: "1K" }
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
      const pollinationsSecret = getPollinationsSecret();
      const hasPollinationsKey = Boolean(pollinationsSecret);
      const seed = Math.floor(Math.random() * 2147483647);
      const imageWidth = 576;
      const imageHeight = clean(req.body?.framing, 20) === "full" ? 1024 : 768;
      const imageUrl = hasPollinationsKey
        ? `https://gen.pollinations.ai/image/${encodeURIComponent(fullPrompt)}?model=${encodeURIComponent(process.env.POLLINATIONS_IMAGE_MODEL || "tongyi-mai/z-image-turbo")}&width=${imageWidth}&height=${imageHeight}&seed=${seed}`
        : `https://image.pollinations.ai/prompt/${encodeURIComponent(fullPrompt)}?width=${imageWidth}&height=${imageHeight}&nologo=true&seed=${seed}`;
      const response = await fetch(imageUrl, {
        headers: hasPollinationsKey ? { "Authorization": `Bearer ${pollinationsSecret}` } : {},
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
