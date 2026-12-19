import express from "express";

const app = express();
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
  const fallbacks = ["gemini-3.5-flash-lite", "gemini-4-neon", "gemini-4-hydrogen"];
  const models = [preferred, ...fallbacks.filter(model => model !== preferred)];
  const conversation = messages.map(m =>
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
          generation_config: { temperature: 0.9, max_output_tokens: 900, thinking_level: "low" }
        }),
        signal: AbortSignal.timeout(18000)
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

  const messages = rawMessages.slice(-20).map(m => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: clean(m.content, 3000)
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

const port = process.env.PORT || 10000;
app.listen(port, "0.0.0.0", () => console.log(`ELYSIA API listening on ${port}`));
