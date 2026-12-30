const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { GoogleGenAI } = require("@google/genai");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// ============================================================================
// INSTELLINGEN (worden automatisch via Cloud Run omgevingsvariabelen geladen)
// ============================================================================
const PORT = Number(process.env.PORT) || 8080;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
const VERTEX_LOCATION = (process.env.VERTEX_LOCATION || "global").trim();
const VERTEX_MODEL = (process.env.VERTEX_MODEL || "gemini-3.5-flash-lite").trim();
const DEBUG_AI_TOKENS = process.env.DEBUG_AI_TOKENS !== "false";

const ONLINE_MINUTEN = 3;
const LIVE_SESSIE_MAX_UUR = 3;
const MAX_AI_AANROEPEN_PER_UUR = 500;
const MENU_CACHE_MS = 120 * 1000;
const SESSION_TTL_MS = 3 * 3600 * 1000;
const SYNONIEM_CACHE_MS = 10 * 60 * 1000;
const MAX_SYNONIEM_CACHE = 5000;
const STATE_PREFIX = "__LEERCHAT_TOKEN__:";
const STATE_SECRET = crypto
  .createHash("sha256")
  .update(SUPABASE_SERVICE_KEY || "leerchat-dev-secret")
  .digest();

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false }
});

const menuCache = new Map();
const authCache = new Map();
const rateLimitMap = new Map();
const ipFoutMap = new Map();
const sessionMap = new Map();
const synoniemCache = new Map();

let cachedProjectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "").trim();
let vertexAIClient = null;

async function getVertexClient() {
  if (vertexAIClient) return vertexAIClient;
  if (!cachedProjectId) {
    try {
      const res = await fetch("http://metadata.google.internal/computeMetadata/v1/project/project-id", {
        headers: { "Metadata-Flavor": "Google" }
      });
      if (res.ok) cachedProjectId = (await res.text()).trim();
    } catch (e) {}
  }
  vertexAIClient = new GoogleGenAI({
    vertexai: true,
    project: cachedProjectId,
    location: VERTEX_LOCATION
  });
  return vertexAIClient;
}

// ============================================================================
// SERVER-SIDE GEVARIEERDE REACTIES (0 OUTPUT-TOKENS!)
// ============================================================================
const REACTIES_GOED = ["Goed zo!", "Klopt helemaal!", "Netjes!", "Helemaal goed!"];
const REACTIES_FOUT_MC = [
  "Nog niet helemaal! Probeer het met deze opties:",
  "Helaas, die klopt nog niet. Welke van deze is goed?",
  "Net niet goed — kies hieronder de juiste optie:"
];
const REACTIES_FOUT_GRAM = [
  "Dat klopt nog niet helemaal — we doen hem samen stap voor stap!",
  "Net niet! Geen probleem, we pakken hem stap voor stap aan.",
  "Nog niet goed, laten we samen even naar de stappen kijken!"
];
const REACTIES_FOUT_STAP = ["Net niet!", "Nog niet helemaal!", "Kijk nog even goed:"];
const REACTIES_KWARTJE = [
  "Mooi, het kwartje is gevallen!",
  "Yes, je ziet het helemaal!",
  "Super, je hebt hem al door!"
];

function kiesReactie(lijst) {
  return lijst[Math.floor(Math.random() * lijst.length)];
}

async function vertraagBijVeelFouten(bucket, req, maxZonderWachten) {
  const nu = Date.now();
  if (ipFoutMap.size > 2000) {
    for (const [k, v] of ipFoutMap.entries()) {
      if (nu > v.resetAt) ipFoutMap.delete(k);
    }
  }

  const rawIp =
    req.ip ||
    String(req.headers["x-forwarded-for"] || "").split(",")[0] ||
    (req.socket && req.socket.remoteAddress) ||
    "onbekend";
  const ip = String(rawIp).trim().replace(/^::ffff:/, "") || "onbekend";
  const key = `${bucket}:${ip}`;

  let entry = ipFoutMap.get(key);
  if (!entry || nu > entry.resetAt) {
    entry = { count: 0, resetAt: nu + 60 * 1000 };
  }
  entry.count += 1;
  ipFoutMap.set(key, entry);

  if (entry.count > maxZonderWachten) {
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ============================================================================
// HULPFUNCTIES
// ============================================================================
function normalizeSchool(raw) {
  return String(raw || "dns").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "") || "dns";
}

function splitPeriodes(rawPeriode) {
  return String(rawPeriode || "")
    .split(/[,;]/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function isActief(val) {
  const s = String(val ?? "ja").trim().toLowerCase();
  return s !== "nee" && s !== "false" && s !== "0";
}

function formatAmsterdam(dateInput, withSeconds = true) {
  if (!dateInput) return "";
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
    hour12: false
  }).formatToParts(d);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "00";
  const datePart = `${get("day")}-${get("month")}-${get("year")}`;
  return withSeconds
    ? `${datePart} ${get("hour")}:${get("minute")}:${get("second")}`
    : `${datePart} ${get("hour")}:${get("minute")}`;
}

function formatDuur(startTijdMs, fallbackSeconden) {
  const secVanafStart = startTijdMs ? Math.max(0, Math.round((Date.now() - startTijdMs) / 1000)) : 0;
  const totaalSec = Math.max(secVanafStart, Number(fallbackSeconden) || 0);
  const min = Math.floor(totaalSec / 60);
  const sec = totaalSec % 60;
  return min > 0 ? `${min} min ${sec} sec` : `${sec} sec`;
}

function buildLiveBezigTekst(state) {
  const label = state.mode === "grammatica" ? "Grammatica" : "Woordjes";
  if (state.inHerhaalronde) {
    return `${label}: ${state.onderwerpenStr} (Herhaalronde ${state.herhaalIndex + 1}/${state.fouteItems.length} · goed: ${state.eersteKeerGoed})`;
  }
  const nr = Math.min(state.huidigIndex + 1, state.items.length);
  return `${label}: ${state.onderwerpenStr} (${nr}/${state.items.length} · goed: ${state.eersteKeerGoed})`;
}

async function fetchAllRows(table, school, orderCol = "id", ascending = true) {
  const pageSize = 1000;
  let from = 0;
  let all = [];
  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select("*")
      .eq("school", school)
      .order(orderCol, { ascending })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

async function markStudentActive(school, code, bezigMet) {
  if (!code) return;
  try {
    const nowIso = new Date().toISOString();
    const payload = { laatst_actief: nowIso };
    if (bezigMet) payload.bezig_met = bezigMet;

    const { error } = await supabase
      .from("leerlingen")
      .update(payload)
      .eq("school", school)
      .eq("code", String(code).trim());

    if (error) console.error("Fout bij markStudentActive:", error.message);
  } catch (e) {
    console.error("Fout bij markStudentActive:", e.message);
  }
}

async function controleerEnTelAiLimiet(school, rawCode, telMeeVoorLimiet = true) {
  const code = String(rawCode || "").trim();
  if (!code) {
    return { toegestaan: false, error: "Geen geldige inlogcode meegestuurd." };
  }

  const authKey = `${school}:${code}`;
  const cachedAuth = authCache.get(authKey);
  let isBekend = cachedAuth && Date.now() < cachedAuth.expiresAt;

  if (!isBekend) {
    const { data, error } = await supabase
      .from("leerlingen")
      .select("id")
      .eq("school", school)
      .eq("code", code)
      .maybeSingle();

    if (!error && data) {
      isBekend = true;
      authCache.set(authKey, { expiresAt: Date.now() + 6 * 3600 * 1000 });
    }
  }

  if (!isBekend) {
    return { toegestaan: false, error: "Geen toegang: deze code staat niet in de leerlingenlijst." };
  }

  if (!telMeeVoorLimiet) return { toegestaan: true };

  const uurVak = Math.floor(Date.now() / 3600000);
  if (rateLimitMap.size > 5000) {
    for (const key of rateLimitMap.keys()) {
      if (!key.endsWith(`:${uurVak}`)) rateLimitMap.delete(key);
    }
  }

  const rateKey = `${school}:${code}:${uurVak}`;
  const huidig = rateLimitMap.get(rateKey) || 0;
  if (huidig >= MAX_AI_AANROEPEN_PER_UUR) {
    return {
      toegestaan: false,
      error: "Je hebt heel veel vragen achter elkaar gemaakt! Neem even kort pauze en probeer het over een uurtje opnieuw."
    };
  }
  rateLimitMap.set(rateKey, huidig + 1);
  return { toegestaan: true };
}

// ============================================================================
// GRATIS SLIMME ANTWOORD-CHECK & BLIJVENDE SUPABASE SYNONIEMEN-CACHE
// ============================================================================
function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[.,!?;:¿¡"'`’‘“”()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripAccents(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function buildSynoniemCacheKey(school, vak, jaar, richting, vraag, goedAntwoord, leerlingAntwoord) {
  return [
    school,
    String(vak || "").toLowerCase(),
    String(jaar || "").toLowerCase(),
    richting || "",
    normalizeText(vraag),
    normalizeText(goedAntwoord),
    normalizeText(leerlingAntwoord)
  ].join("|");
}

function setSynoniemInRam(cacheKey, goed) {
  const nu = Date.now();
  if (synoniemCache.size >= MAX_SYNONIEM_CACHE) {
    for (const [k, v] of synoniemCache.entries()) {
      if (nu > v.expiresAt) synoniemCache.delete(k);
    }
    while (synoniemCache.size >= MAX_SYNONIEM_CACHE) {
      const oldestKey = synoniemCache.keys().next().value;
      if (!oldestKey) break;
      synoniemCache.delete(oldestKey);
    }
  }
  synoniemCache.delete(cacheKey);
  synoniemCache.set(cacheKey, {
    goed: Boolean(goed),
    expiresAt: nu + SYNONIEM_CACHE_MS
  });
}

async function getCachedJudgment(school, key) {
  const nu = Date.now();
  const cached = synoniemCache.get(key);
  if (cached && nu < cached.expiresAt) {
    return { goed: cached.goed };
  }
  if (cached) synoniemCache.delete(key);

  try {
    const { data, error } = await supabase
      .from("synoniemen")
      .select("goed")
      .eq("school", school)
      .eq("cache_key", key)
      .maybeSingle();

    if (error) {
      console.error("Fout bij ophalen synoniem uit Supabase:", error.message);
      return null;
    }
    if (!data) return null;

    setSynoniemInRam(key, data.goed);
    return { goed: Boolean(data.goed) };
  } catch (e) {
    console.error("Fout bij ophalen synoniem uit Supabase:", e.message);
    return null;
  }
}

async function slaSynoniemOp(school, info) {
  setSynoniemInRam(info.cacheKey, info.goed);

  try {
    const { error } = await supabase.from("synoniemen").upsert(
      {
        school,
        onderdeel: info.onderdeel,
        vak: info.vak,
        leerjaar: info.jaar,
        richting: info.richting || "",
        vraag: info.vraag,
        verwacht_antwoord: info.verwachtAntwoord,
        leerling_antwoord: info.leerlingAntwoord,
        goed: Boolean(info.goed),
        cache_key: info.cacheKey
      },
      { onConflict: "cache_key" }
    );
    if (error) console.error("Fout bij opslaan synoniem in Supabase:", error.message);
  } catch (e) {
    console.error("Fout bij opslaan synoniem in Supabase:", e.message);
  }
}

function bouwKandidaten(goedAntwoordRaw, opties = {}) {
  const basis = String(goedAntwoordRaw || "")
    .split(/[\/;]/)
    .map((k) => k.trim())
    .filter(Boolean);

  const kandidaten = [];
  for (const k of basis) {
    kandidaten.push(k);
    if (/\([^)]*\)/.test(k)) {
      const zonderHaakTekst = k.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
      const zonderHaakTekens = k.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
      if (zonderHaakTekst) kandidaten.push(zonderHaakTekst);
      if (zonderHaakTekens) kandidaten.push(zonderHaakTekens);
    }
  }

  const extraZinnen = [];
  if (opties.isGrammatica && opties.vraagTekst) {
    const qRaw = String(opties.vraagTekst);
    for (const k of basis) {
      if (/_+|\.{3,}/.test(qRaw)) {
        const zin1 = qRaw.replace(/_+|\.{3,}/g, k);
        const zin2 = zin1.replace(/\([^)]*\)/g, "");
        extraZinnen.push(zin1, zin2);
      }
    }
  }

  return { primaireNaam: basis[0] || goedAntwoordRaw, alle: [...kandidaten, ...extraZinnen] };
}

function checkAntwoordSlim(leerlingAntwoord, goedAntwoordRaw, opties = {}) {
  const userNorm = normalizeText(leerlingAntwoord);
  if (!userNorm || userNorm === "?" || userNorm === "weet ik niet" || userNorm === "geen idee" || userNorm === "idk") {
    return { status: "FOUT_DIRECT" };
  }

  const { primaireNaam, alle } = bouwKandidaten(goedAntwoordRaw, opties);

  for (const kand of alle) {
    const kandNorm = normalizeText(kand);
    if (kandNorm && userNorm === kandNorm) {
      return { status: "EXACT", goedAntwoord: primaireNaam };
    }
  }

  if (!opties.isGrammatica) {
    const userPlain = stripAccents(userNorm);
    for (const kand of alle) {
      const kandNorm = normalizeText(kand);
      const kandPlain = stripAccents(kandNorm);
      if (!kandPlain) continue;

      if (userPlain === kandPlain) {
        return { status: "BIJNA", goedAntwoord: primaireNaam, reden: "accent" };
      }

      if (kandPlain.length >= 5 && levenshtein(userPlain, kandPlain) === 1) {
        return { status: "BIJNA", goedAntwoord: primaireNaam, reden: "spelling" };
      }
    }
  }

  return { status: "AI_NODIG" };
}

// ============================================================================
// AUTOMATISCHE MEERKEUZE-GENERATOR UIT EIGEN WOORDENLIJST (0 TOKENS)
// ============================================================================
function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function kiesAfleidersUitDatabase(woordItem, richting, voorkeurPool, heleJaarPool) {
  const goedTekst = richting === "NL-DOEL" ? woordItem.doeltaal : woordItem.nederlands;
  const goedNorm = normalizeText(goedTekst);
  const gekozen = [];
  const gebruiktNorm = new Set([goedNorm]);

  function vulAanUitPool(pool) {
    const geschud = shuffleArray(pool);
    for (const r of geschud) {
      if (gekozen.length >= 3) break;
      const kand = String(richting === "NL-DOEL" ? r.doeltaal : r.nederlands || "").trim();
      const kandNorm = normalizeText(kand);
      if (!kand || !kandNorm || gebruiktNorm.has(kandNorm)) continue;
      gebruiktNorm.add(kandNorm);
      gekozen.push(kand);
    }
  }

  vulAanUitPool(voorkeurPool);
  if (gekozen.length < 3) {
    vulAanUitPool(heleJaarPool);
  }
  return gekozen;
}

function maakMeerkeuzeVanItem(goedAntwoord, afleiders) {
  const opties = shuffleArray([
    { text: goedAntwoord, isCorrect: true },
    ...(afleiders || []).slice(0, 3).map((f) => ({ text: f, isCorrect: false }))
  ]);

  const letters = ["A", "B", "C", "D"];
  let juisteLetter = "A";
  const regels = opties.map((opt, idx) => {
    const letter = letters[idx];
    if (opt.isCorrect) juisteLetter = letter;
    return `${letter}) ${opt.text}`;
  });
  return { juisteLetter, tekst: regels.join("\n") };
}

// ============================================================================
// SESSIE-ENCRYPTIE, SESSIE-BEHEER & LOGBOEK
// ============================================================================
function encryptState(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", STATE_SECRET, iv);
  const json = JSON.stringify(obj);
  const enc = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}.${tag.toString("hex")}.${enc.toString("hex")}`;
}

function decryptState(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const iv = Buffer.from(parts[0], "hex");
    const tag = Buffer.from(parts[1], "hex");
    const enc = Buffer.from(parts[2], "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", STATE_SECRET, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
    return JSON.parse(dec.toString("utf8"));
  } catch (e) {
    return null;
  }
}

function opschonenSessies() {
  if (sessionMap.size < 200) return;
  const nu = Date.now();
  for (const [id, s] of sessionMap.entries()) {
    if (nu > s.expiresAt) sessionMap.delete(id);
  }
}

function saveSession(state) {
  opschonenSessies();
  state.expiresAt = Date.now() + SESSION_TTL_MS;
  sessionMap.set(state.sessionId, state);
}

function buildHistoryForClient(state, replyText) {
  const compact = {
    sessionId: state.sessionId,
    logId: state.logId,
    school: state.school,
    code: state.code,
    naam: state.naam,
    vak: state.vak,
    jaar: state.jaar,
    periode: state.periode,
    onderwerpenStr: state.onderwerpenStr,
    mode: state.mode,
    richting: state.richting,
    items: state.items,
    stepPlans: state.stepPlans,
    huidigIndex: state.huidigIndex,
    herhaalIndex: state.herhaalIndex,
    poging: state.poging,
    meerkeuzeJuisteLetter: state.meerkeuzeJuisteLetter || "",
    huidigeStap: state.huidigeStap,
    huidigeStapTekst: state.huidigeStapTekst || "",
    stapPoging: state.stapPoging,
    stapAntwoorden: state.stapAntwoorden || [],
    stapWaarden: state.stapWaarden || {},
    eersteKeerGoed: state.eersteKeerGoed,
    fouteItems: state.fouteItems,
    stappenFout: state.stappenFout,
    inHerhaalronde: state.inHerhaalronde,
    afgerond: state.afgerond,
    startTijd: state.startTijd,
    weggeklikt: state.weggeklikt
  };

  return [
    { role: "user", parts: [{ text: STATE_PREFIX + encryptState(compact) }] },
    { role: "model", parts: [{ text: replyText }] }
  ];
}

function loadSession(data) {
  if (data.sessionId && sessionMap.has(data.sessionId)) {
    return sessionMap.get(data.sessionId);
  }

  const history = Array.isArray(data.history) ? data.history : [];
  for (const msg of history) {
    const txt = msg && msg.parts && msg.parts[0] && msg.parts[0].text;
    if (typeof txt === "string" && txt.startsWith(STATE_PREFIX)) {
      const parsed = decryptState(txt.slice(STATE_PREFIX.length));
      if (parsed) {
        if (parsed.sessionId && sessionMap.has(parsed.sessionId)) {
          return sessionMap.get(parsed.sessionId);
        }
        return parsed;
      }
    }
  }
  return null;
}

function formatStappenFout(stappenFoutObj) {
  const entries = Object.entries(stappenFoutObj || {}).filter(([, count]) => count > 0);
  if (entries.length === 0) return "";
  return entries.map(([label, count]) => `${label}: ${count}x`).join("; ");
}

function formatVragenFout(fouteItems, mode) {
  if (!fouteItems || fouteItems.length === 0) return "";
  return fouteItems
    .map((f) => {
      if (mode === "woordjes") {
        if (f.vraagRichting === "NL-DOEL") {
          return `${f.nederlands} (${f.doeltaal}) -> fout: "${f.eersteFout}"`;
        }
        return `${f.doeltaal} (${f.nederlands}) -> fout: "${f.eersteFout}"`;
      }
      return `${f.vraag} -> fout: "${f.eersteFout}"`;
    })
    .join("; ");
}

async function schrijfNaarLogboek(entry) {
  try {
    const { data, error } = await supabase
      .from("logboek")
      .insert({
        school: entry.school || "dns",
        code: entry.code || "",
        naam: entry.naam || "",
        actie: entry.actie || "",
        vak: entry.vak || "-",
        leerjaar: entry.jaar || "-",
        periode: entry.periode || "-",
        onderwerpen: entry.onderwerpen || "-",
        score: entry.score || "",
        vastgelopen_bij_stappen: entry.stappenFout || "",
        lastige_vragen: entry.vragenFout || "",
        tijdsduur: entry.tijdsduur || "",
        keer_weggeklikt: Number(entry.weggeklikt) || 0
      })
      .select("id")
      .single();

    if (error) {
      console.error("Fout bij schrijven logboek:", error.message);
      return null;
    }
    return data ? data.id : null;
  } catch (e) {
    console.error("Fout bij schrijven logboek:", e.message);
    return null;
  }
}

async function updateLogboekSessie(state, fallbackSeconden, afgerond = false) {
  const totaal = state.items.length;
  const scoreTekst = `${state.eersteKeerGoed}/${totaal}`;
  const stappenTekst = formatStappenFout(state.stappenFout) || (afgerond ? "Geen fouten" : "");
  const vragenTekst = formatVragenFout(state.fouteItems, state.mode) || (afgerond ? "Geen" : "");
  const duurTekst = formatDuur(state.startTijd, fallbackSeconden);
  const richtingTag = state.mode === "woordjes" && state.richting ? ` (${state.richting})` : "";
  const actieTekst = afgerond
    ? state.mode === "grammatica"
      ? "Grammatica afgerond"
      : `Woordjes afgerond${richtingTag}`
    : state.mode === "grammatica"
    ? "Grammatica bezig"
    : `Woordjes bezig${richtingTag}`;

  const payload = {
    actie: actieTekst,
    score: scoreTekst,
    vastgelopen_bij_stappen: stappenTekst,
    lastige_vragen: vragenTekst,
    tijdsduur: duurTekst,
    keer_weggeklikt: Number(state.weggeklikt) || 0
  };
  if (afgerond) {
    payload.created_at = new Date().toISOString();
  }

  if (state.logId) {
    try {
      const { error } = await supabase.from("logboek").update(payload).eq("id", state.logId);
      if (error) console.error("Fout bij updaten logboek:", error.message);
    } catch (e) {
      console.error("Fout bij updaten logboek:", e.message);
    }
  } else if (afgerond) {
    await schrijfNaarLogboek({
      school: state.school,
      code: state.code,
      naam: state.naam,
      actie: actieTekst,
      vak: state.vak,
      jaar: state.jaar,
      periode: state.periode,
      onderwerpen: state.onderwerpenStr,
      score: scoreTekst,
      stappenFout: stappenTekst,
      vragenFout: vragenTekst,
      tijdsduur: duurTekst,
      weggeklikt: state.weggeklikt
    });
  }
}

// ============================================================================
// MENU CACHE
// ============================================================================
async function getMenuData(school, forceRefresh = false) {
  const cached = menuCache.get(school);
  if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  const [woordRows, gramRows] = await Promise.all([
    fetchAllRows("woordjes", school, "id", true),
    fetchAllRows("grammatica", school, "id", true)
  ]);

  const vakkenMap = {};
  const vakkenOrder = [];

  function ensurePath(vakNaam, jaarNaam, periodeNaam) {
    const vakKey = vakNaam.toLowerCase();
    if (!vakkenMap[vakKey]) {
      vakkenMap[vakKey] = { naam: vakNaam, jarenMap: {}, jarenOrder: [] };
      vakkenOrder.push(vakKey);
    }
    const vakObj = vakkenMap[vakKey];

    const jaarKey = jaarNaam.toLowerCase();
    if (!vakObj.jarenMap[jaarKey]) {
      vakObj.jarenMap[jaarKey] = { naam: jaarNaam, periodesMap: {}, periodesOrder: [] };
      vakObj.jarenOrder.push(jaarKey);
    }
    const jaarObj = vakObj.jarenMap[jaarKey];

    const periodeKey = periodeNaam.toLowerCase();
    if (!jaarObj.periodesMap[periodeKey]) {
      jaarObj.periodesMap[periodeKey] = {
        naam: periodeNaam,
        woordjes: null,
        grammatica: null
      };
      jaarObj.periodesOrder.push(periodeKey);
    }
    return jaarObj.periodesMap[periodeKey];
  }

  woordRows.forEach((r) => {
    if (!isActief(r.actief)) return;
    const vakNaam = String(r.vak || "Spaans").trim();
    const jaar = String(r.leerjaar || "").trim();
    const periodesLijst = splitPeriodes(r.periode);
    const hoofdstuk = String(r.hoofdstuk || "").trim();
    if (!vakNaam || !jaar || periodesLijst.length === 0 || !hoofdstuk || !r.doeltaal || !r.nederlands) return;

    periodesLijst.forEach((periode) => {
      const pObj = ensurePath(vakNaam, jaar, periode);
      if (!pObj.woordjes) pObj.woordjes = { map: {}, order: [] };
      const hKey = hoofdstuk.toLowerCase();
      if (!pObj.woordjes.map[hKey]) {
        pObj.woordjes.map[hKey] = { naam: hoofdstuk, aantal: 0 };
        pObj.woordjes.order.push(hKey);
      }
      pObj.woordjes.map[hKey].aantal += 1;
    });
  });

  gramRows.forEach((r) => {
    if (!isActief(r.actief)) return;
    const vakNaam = String(r.vak || "Spaans").trim();
    const jaar = String(r.leerjaar || "").trim();
    const periodesLijst = splitPeriodes(r.periode);
    const onderwerp = String(r.onderwerp || "").trim();
    if (!vakNaam || !jaar || periodesLijst.length === 0 || !onderwerp || !r.vraag || !r.antwoord) return;

    periodesLijst.forEach((periode) => {
      const pObj = ensurePath(vakNaam, jaar, periode);
      if (!pObj.grammatica) pObj.grammatica = { map: {}, order: [] };
      const oKey = onderwerp.toLowerCase();
      if (!pObj.grammatica.map[oKey]) {
        pObj.grammatica.map[oKey] = { naam: onderwerp, aantal: 0 };
        pObj.grammatica.order.push(oKey);
      }
      pObj.grammatica.map[oKey].aantal += 1;
    });
  });

  const vakken = vakkenOrder.map((vk) => {
    const v = vakkenMap[vk];
    const sortedJarenKeys = [...v.jarenOrder].sort((a, b) =>
      v.jarenMap[a].naam.localeCompare(v.jarenMap[b].naam, "nl", { numeric: true })
    );
    return {
      naam: v.naam,
      jaren: sortedJarenKeys.map((jk) => {
        const j = v.jarenMap[jk];
        const sortedPeriodeKeys = [...j.periodesOrder].sort((a, b) =>
          j.periodesMap[a].naam.localeCompare(j.periodesMap[b].naam, "nl", { numeric: true })
        );
        return {
          naam: j.naam,
          periodes: sortedPeriodeKeys.map((pk) => {
            const p = j.periodesMap[pk];
            return {
              naam: p.naam,
              woordjes: p.woordjes
                ? { hoofdstukken: p.woordjes.order.map((hk) => p.woordjes.map[hk]) }
                : null,
              grammatica: p.grammatica
                ? { onderwerpen: p.grammatica.order.map((ok) => p.grammatica.map[ok]) }
                : null
            };
          })
        };
      })
    };
  });

  const result = { vakken };
  menuCache.set(school, { data: result, expiresAt: Date.now() + MENU_CACHE_MS });
  return result;
}

// ============================================================================
// TEKSTBOUWERS VOOR VRAGEN & OVERGANGEN (0 TOKENS)
// ============================================================================
function formatWoordVraag(state) {
  const lijst = state.inHerhaalronde ? state.fouteItems : state.items;
  const idx = state.inHerhaalronde ? state.herhaalIndex : state.huidigIndex;
  const item = lijst[idx];
  const prefix = state.inHerhaalronde
    ? `**Herhaalronde — Woord ${idx + 1} van ${lijst.length}:**`
    : `**Woord ${idx + 1} van ${lijst.length}:**`;

  if (item.vraagRichting === "NL-DOEL") {
    return `${prefix}\nVertaal naar het ${state.vak}: **${item.nederlands}**`;
  }
  return `${prefix}\nVertaal naar het Nederlands: **${item.doeltaal}**`;
}

function formatGrammaticaVraag(state) {
  const lijst = state.inHerhaalronde ? state.fouteItems : state.items;
  const idx = state.inHerhaalronde ? state.herhaalIndex : state.huidigIndex;
  const item = lijst[idx];
  const prefix = state.inHerhaalronde
    ? `**Herhaalronde — Vraag ${idx + 1} van ${lijst.length}:**`
    : `**Vraag ${idx + 1} van ${lijst.length}:**`;
  return `${prefix}\n${item.vraag}`;
}

function getHuidigItem(state) {
  return state.inHerhaalronde
    ? state.fouteItems[state.herhaalIndex]
    : state.items[state.huidigIndex];
}

function getStepPlanForOnderwerp(state, onderwerp) {
  const target = String(onderwerp || "").trim().toLowerCase();
  const plan = (state.stepPlans || []).find((p) => String(p.onderwerp || "").trim().toLowerCase() === target);
  if (plan && plan.stappen && plan.stappen.length > 0) return plan;
  return {
    onderwerp,
    lesmethode: plan ? plan.lesmethode : "",
    stappen: [
      {
        nummer: 1,
        label: "Regel herkennen",
        vraag: "Welke vorm of grammaticaregel hoort bij deze zin?",
        feedback: "Kijk goed naar het onderwerp en de tijd van de zin."
      }
    ]
  };
}

function cleanFallbackStepText(vraagTekst, laatsteAntwoord) {
  let tekst = String(vraagTekst || "").trim();
  const vraagAlleenMatch = tekst.match(/vraag\s+alleen:\s*(.+)$/i);
  if (vraagAlleenMatch) {
    tekst = vraagAlleenMatch[1].trim();
  }
  if (laatsteAntwoord) {
    tekst = tekst.replace(/\[[^\]]+\]/g, String(laatsteAntwoord).trim());
  }
  return tekst;
}

// ============================================================================
// LET OP VOOR DE TOEKOMST: ANTWOORDEN DIE "NIET" OF "GEEN" ZIJN!
// ============================================================================
// Sommige stappen (zoals bij Latijn "lijdend voorwerp herkennen") hebben als
// goed antwoord dat iets er NIET is ("geen", "niet", "is er niet", enz.).
//
// Belangrijke afspraken hiervoor:
// 1. isGeenOfNietAntwoord() herkent zowel exact "geen"/"niet" als zinnen zoals
//    "is er niet" of "er is geen lijdend voorwerp" (nadat AI/cache ze heeft
//    goedgekeurd of uitgelegd).
// 2. De volgende stap wordt ALLEEN overgeslagen als die volgende stap zelf in
//    zijn vraagtekst naar [stap X] van de huidige stap verwijst (zoals Stap 6:
//    "Wat is de vertaling van het lijdend voorwerp ([stap 5])?").
//    -> WAAROM? Zodat in ANDERE vakken/onderwerpen (bijv. Spaans Bijvoeglijke
//       naamwoorden Stap 4 "niet" -> Stap 5) NOOIT per ongeluk een stap wordt
//       overgeslagen die niet over het vorige stap-antwoord gaat!
// 3. De overgeslagen stap krijgt "-" in state.stapWaarden[stapNummer], en
//    vulPlaceholdersIn() ruimt "geen (-)" / "niet (-)" automatisch op naar
//    alleen "geen" / "niet" (voor nette teksten zoals in feedback_7).
// ============================================================================
function isGeenOfNietAntwoord(tekst) {
  const t = normalizeText(tekst);
  if (!t) return false;
  return (
    /^(geen|niet|niks|niets|nvt|n v t|geen lijdend voorwerp|het is er niet|is er niet|staat er niet|komt er niet in|hoeft niet|niet aanwezig|ontbreekt)$/.test(t) ||
    /^(er is|het is|staat er|zit er)\s+(geen|niet)\b/.test(t)
  );
}

function normaliseerGeenOfNiet(tekst) {
  const t = normalizeText(tekst);
  return t === "niet" ? "niet" : "geen";
}

function stapVerwijstNaarStapNummer(vraagTekst, stapNummer) {
  const re = new RegExp(`\\[(?:antwoord[\\s_]+)?stap[\\s_]*${stapNummer}\\]`, "i");
  return re.test(String(vraagTekst || ""));
}

function vulPlaceholdersIn(tekst, state) {
  const waarden = (state && state.stapWaarden) || {};
  let heeftOnopgelost = false;
  let resultaat = String(tekst || "").replace(/\[([^\]]+)\]/g, (full, inner) => {
    const keyRaw = inner.trim();
    if (/^PLAATJE:/i.test(keyRaw)) return full;
    const keyLow = keyRaw.toLowerCase();

    const stapMatch = keyLow.match(/^(?:antwoord[\s_]+)?stap[\s_]*(\d+)$/);
    if (stapMatch && waarden[stapMatch[1]]) {
      return waarden[stapMatch[1]];
    }
    if (waarden[keyLow]) {
      return waarden[keyLow];
    }

    heeftOnopgelost = true;
    return full;
  });

  // Ruim overbodige notaties door overgeslagen stappen ("geen (-)" / "niet (-)") op
  resultaat = resultaat.replace(/\b(geen|niet)\s*\(\s*-\s*\)/gi, "$1");

  return { tekst: resultaat.trim(), heeftOnopgelost };
}

function registreerFoutInRonde1(state, item, leerlingAntwoord) {
  if (state.inHerhaalronde) return;
  const bestaatAl = state.fouteItems.some((f) => f._uid === item._uid);
  if (!bestaatAl) {
    state.fouteItems.push({ ...item, eersteFout: String(leerlingAntwoord || "").trim() });
  }
}

async function gaNaarVolgendItemOfEinde(state, reactieVooraf, fallbackSeconden) {
  state.meerkeuzeJuisteLetter = "";
  state.stapAntwoorden = [];
  state.stapWaarden = {};
  state.huidigeStapTekst = "";

  if (!state.inHerhaalronde) {
    state.huidigIndex += 1;
    state.poging = 1;
    state.huidigeStap = 0;
    state.stapPoging = 1;

    if (state.huidigIndex < state.items.length) {
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
      await updateLogboekSessie(state, fallbackSeconden, false);
      const volgendeVraag =
        state.mode === "woordjes" ? formatWoordVraag(state) : formatGrammaticaVraag(state);
      return {
        reply: reactieVooraf ? `${reactieVooraf}\n\n${volgendeVraag}` : volgendeVraag,
        rondeAfgerond: false
      };
    }

    if (state.fouteItems.length > 0) {
      state.inHerhaalronde = true;
      state.herhaalIndex = 0;
      state.poging = 1;
      state.huidigeStap = 0;
      state.stapPoging = 1;

      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
      await updateLogboekSessie(state, fallbackSeconden, false);
      const z = state.fouteItems.length;
      const naamMeervoud =
        state.mode === "woordjes"
          ? z === 1
            ? "woordje dat"
            : "woordjes die"
          : z === 1
          ? "vraag die"
          : "vragen die";
      const intro = `Je hebt alle ${state.mode === "woordjes" ? "woordjes" : "vragen"} gehad! We herhalen nu nog even ${z === 1 ? "het" : "de"} ${z} ${naamMeervoud} net lastig ${z === 1 ? "was" : "waren"}.`;
      const eersteHerhaal =
        state.mode === "woordjes" ? formatWoordVraag(state) : formatGrammaticaVraag(state);
      const delen = [reactieVooraf, intro, eersteHerhaal].filter(Boolean);
      return { reply: delen.join("\n\n"), rondeAfgerond: false };
    }
  } else {
    state.herhaalIndex += 1;
    state.poging = 1;
    state.huidigeStap = 0;
    state.stapPoging = 1;

    if (state.herhaalIndex < state.fouteItems.length) {
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
      await updateLogboekSessie(state, fallbackSeconden, false);
      const volgendeHerhaal =
        state.mode === "woordjes" ? formatWoordVraag(state) : formatGrammaticaVraag(state);
      return {
        reply: reactieVooraf ? `${reactieVooraf}\n\n${volgendeHerhaal}` : volgendeHerhaal,
        rondeAfgerond: false
      };
    }
  }

  state.afgerond = true;
  await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
  await updateLogboekSessie(state, fallbackSeconden, true);

  const totaal = state.items.length;
  const soort = state.mode === "woordjes" ? "woordjes" : "vragen";
  const eindScore = `**Je had ${state.eersteKeerGoed} van de ${totaal} ${soort} in één keer goed!**`;
  const compliment =
    state.eersteKeerGoed === totaal
      ? `Super gedaan, ${state.naam}! Alles in één keer foutloos!`
      : state.eersteKeerGoed >= Math.ceil(totaal * 0.7)
      ? `Goed gewerkt, ${state.naam}! Je bent er lekker doorheen gegaan.`
      : `Knap doorgezet, ${state.naam}! Fijn dat je ook de lastige ${soort} nog extra hebt geoefend.`;

  const delen = [reactieVooraf, `${eindScore}\n${compliment}`].filter(Boolean);
  return { reply: delen.join("\n\n"), rondeAfgerond: true };
}

function slaStapAntwoordOp(state, huidigeStapObj, rawAntwoord, volgendeStapObj) {
  const stapNr = state.huidigeStap;
  const stapLabelVoorAi = huidigeStapObj.label || `Stap ${stapNr}`;

  // LET OP: als het antwoord "geen" / "niet" / "is er niet" betekent én de volgende
  // stap naar [stap X] van deze stap verwijst, slaan we het op als "geen" of "niet".
  const moetVolgendeOverslaan =
    Boolean(volgendeStapObj) &&
    isGeenOfNietAntwoord(rawAntwoord) &&
    stapVerwijstNaarStapNummer(volgendeStapObj.vraag, stapNr);

  const waarde = moetVolgendeOverslaan ? normaliseerGeenOfNiet(rawAntwoord) : rawAntwoord;

  state.stapAntwoorden.push(`${stapLabelVoorAi}: ${waarde}`);
  state.stapWaarden[String(stapNr)] = waarde;
  if (huidigeStapObj.label) {
    state.stapWaarden[huidigeStapObj.label.toLowerCase()] = waarde;
  }

  return moetVolgendeOverslaan;
}

async function bouwVervolgNaStap(
  state,
  huidigItem,
  reactieVooraf,
  plan,
  stapIndex,
  moetVolgendeOverslaan,
  fallbackSeconden
) {
  let doelStapObj = stapIndex + 1 < plan.stappen.length ? plan.stappen[stapIndex + 1] : null;
  let nieuweStapNr = state.huidigeStap + 1;

  // LET OP: stap overslaan als antwoord "geen" / "niet" was en die stap naar [stap X] verwees
  if (moetVolgendeOverslaan && doelStapObj) {
    const overgeslagenLabel = doelStapObj.label || `Stap ${nieuweStapNr}`;
    state.stapWaarden[String(nieuweStapNr)] = "-";
    state.stapAntwoorden.push(`${overgeslagenLabel}: - (overgeslagen)`);

    doelStapObj = stapIndex + 2 < plan.stappen.length ? plan.stappen[stapIndex + 2] : null;
    nieuweStapNr += 1;
  }

  if (doelStapObj) {
    state.huidigeStap = nieuweStapNr;
    state.stapPoging = 1;
    const nextOpgelost = vulPlaceholdersIn(doelStapObj.vraag, state);
    state.huidigeStapTekst = !nextOpgelost.heeftOnopgelost
      ? nextOpgelost.tekst
      : cleanFallbackStepText(doelStapObj.vraag, state.stapWaarden[String(nieuweStapNr - 1)] || "");
    saveSession(state);

    const reply = `${reactieVooraf}\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${state.huidigeStapTekst}`;
    return { reply, rondeAfgerond: false };
  }

  const vervolg = await gaNaarVolgendItemOfEinde(state, reactieVooraf, fallbackSeconden);
  saveSession(state);
  return vervolg;
}

// ============================================================================
// KLEINE GERICHTE VERTEX AI AANROEPEN + TOKEN DEBUGGER
// ============================================================================
function parseJsonSafe(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch (e2) {}
    }
    return null;
  }
}

function logLokaalGeenTokens(contextLabel, checkStatus) {
  if (!DEBUG_AI_TOKENS) return { aiGebruikt: false, reden: `${contextLabel} (${checkStatus})`, totaalTokens: 0 };
  console.log(`⚡ [0 TOKENS - LOKAAL] ${contextLabel} | resultaat=${checkStatus}`);
  return {
    aiGebruikt: false,
    reden: `${contextLabel} (${checkStatus})`,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totaalTokens: 0
  };
}

async function callVertexGeminiJSON(label, systemPrompt, userMessage, thinkingLevel = "MINIMAL") {
  const ai = await getVertexClient();
  const pogingen = [
    { model: VERTEX_MODEL, waitMs: 600 },
    { model: "gemini-3.1-flash-lite", waitMs: 800 },
    { model: "gemini-3-flash-preview", waitMs: 0 }
  ];

  const contents = [{ role: "user", parts: [{ text: userMessage }] }];

  for (let i = 0; i < pogingen.length; i++) {
    const stap = pogingen[i];
    try {
      const started = Date.now();
      const response = await ai.models.generateContent({
        model: stap.model,
        contents,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.7,
          maxOutputTokens: 1000,
          responseMimeType: "application/json",
          thinkingConfig: { thinkingLevel }
        }
      });
      const durationMs = Date.now() - started;

      const candidate = response.candidates && response.candidates[0];
      const parts = (candidate && candidate.content && candidate.content.parts) || [];
      const text =
        parts
          .filter((p) => !p.thought && p.text)
          .map((p) => p.text)
          .join("") ||
        response.text ||
        "";

      const usage = response.usageMetadata || {};
      const debugInfo = {
        aiGebruikt: true,
        label,
        model: stap.model,
        thinkingLevel,
        duurMs: durationMs,
        inputTokens: usage.promptTokenCount ?? null,
        outputTokens: usage.candidatesTokenCount ?? null,
        thoughtTokens: usage.thoughtsTokenCount ?? 0,
        totaalTokens: usage.totalTokenCount ?? null,
        systemPrompt,
        userMessage,
        aiRawAntwoord: text
      };

      if (DEBUG_AI_TOKENS) {
        console.log(
          JSON.stringify({
            tag: "GEMINI_DEBUG",
            label,
            model: stap.model,
            thinkingLevel,
            duurMs: durationMs,
            in: debugInfo.inputTokens,
            out: debugInfo.outputTokens,
            think: debugInfo.thoughtTokens,
            total: debugInfo.totaalTokens,
            user: userMessage,
            output: text
          })
        );
      }

      if (text) {
        const parsed = parseJsonSafe(text);
        if (parsed && typeof parsed === "object") {
          return { ok: true, data: parsed, debug: debugInfo };
        }
        return { ok: true, data: { goed: false, offTopic: false, uitleg: text }, debug: debugInfo };
      }
    } catch (err) {
      console.error(`Vertex AI poging ${i + 1} (${stap.model}) mislukt:`, err.message);
      if (i === pogingen.length - 1) {
        return {
          ok: false,
          error: "De AI-server is heel even druk. Probeer je bericht over een paar seconden nog eens!"
        };
      }
      if (stap.waitMs > 0) await new Promise((r) => setTimeout(r, stap.waitMs));
    }
  }
  return { ok: false, error: "Geen antwoord ontvangen van Vertex AI." };
}

async function vraagAiWoordjesSynoniem(state, item, leerlingAntwoord) {
  const richtingTekst =
    item.vraagRichting === "NL-DOEL"
      ? `NL "${item.nederlands}" -> ${state.vak} "${item.doeltaal}"`
      : `${state.vak} "${item.doeltaal}" -> NL "${item.nederlands}"`;
  const heeftServerAfleiders = Array.isArray(item.afleiders) && item.afleiders.length >= 3;
  const goedAntwoord = item.vraagRichting === "NL-DOEL" ? item.doeltaal : item.nederlands;

  if (state.poging === 1 && !heeftServerAfleiders) {
    const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Geldig synoniem/vertaling (negeer hoofdletters/lidwoord/haakjes)?
JSON: {"goed":bool,"offTopic":bool,"juisteLetter":"A"|"B"|"C"|"D"|"","reactie":str}.
offTopic=ALLEEN kletsen/schelden/vraag buiten oefening (NOOIT bij foute vertaling).
Bij fout: zet in reactie dat het nog niet klopt + 4 opties A-D onder elkaar, en juisteLetter van "${goedAntwoord}".`;

    return callVertexGeminiJSON(
      "Woordjes-synoniem+MC-backup",
      systemPrompt,
      `${richtingTekst}\nAntwoord: "${leerlingAntwoord}"`,
      "MINIMAL"
    );
  }

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Geldig synoniem/vertaling (negeer hoofdletters/lidwoord/haakjes)?
JSON: {"goed":bool,"offTopic":bool} (offTopic=ALLEEN kletsen/schelden/vraag buiten oefening, NOOIT bij foute vertaling).`;

  return callVertexGeminiJSON(
    `Woordjes-synoniem-poging-${state.poging}`,
    systemPrompt,
    `${richtingTekst}\nAntwoord: "${leerlingAntwoord}"`,
    "MINIMAL"
  );
}

async function vraagAiGrammaticaHoofdvraag(state, hoofdvraag, leerlingAntwoord) {
  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Beoordeel antwoord op hoofdvraag (negeer hoofdletters, spaties en leestekens; wees STRENG op spelling en accenten; los woord, hele zin of weggelaten onderwerp zoals nosotros mag).
JSON: {"goed":bool,"offTopic":bool}.
offTopic=ALLEEN kletsen/ander vak (NOOIT bij fout antwoord).`;

  const userMsg = `Vraag: "${hoofdvraag.vraag}"\nGoed: "${hoofdvraag.antwoord}"\nLeerling: "${leerlingAntwoord}"`;
  return callVertexGeminiJSON("Grammatica-hoofdvraag", systemPrompt, userMsg, "MINIMAL");
}

async function vraagAiGrammaticaStapPoging1(state, hoofdvraag, stap, plan, leerlingAntwoord, isLaatsteStap) {
  const huidigeStapTekst = state.huidigeStapTekst || stap.vraag;
  const eerdereAntwoorden = (state.stapAntwoorden || []).length > 0
    ? state.stapAntwoorden.join(" | ")
    : "geen";

  const strengRegel = isLaatsteStap
    ? `Beoordeel het antwoord op deze laatste stap (= eindantwoord "${hoofdvraag.antwoord}"). Negeer hoofdletters, spaties en leestekens, maar wees STRENG op spelling en accenten (los woord, hele zin of weggelaten onderwerp mag).`
    : `Beoordeel alleen deze tussenstap (negeer hoofdletters, streepjes, leestekens, kleine typfoutjes en missende accenten; "E","e","-e" of "com-","com" allemaal goed).`;

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). ${strengRegel}
JSON: {"goed":bool,"offTopic":bool}.
offTopic=ALLEEN kletsen/ander vak (NOOIT bij fout antwoord).
${plan.lesmethode ? `Termen: ${plan.lesmethode}` : ""}`;

  const userMsg = `Hoofdvraag: "${hoofdvraag.vraag}" (eindantwoord: "${hoofdvraag.antwoord}")
Eerdere stappen: ${eerdereAntwoorden}
Stap ${stap.nummer}: "${huidigeStapTekst}"
Antwoord: "${leerlingAntwoord}"`;

  return callVertexGeminiJSON(`Grammatica-stap-${stap.nummer}-poging-1`, systemPrompt, userMsg, "MINIMAL");
}

async function vraagAiGrammaticaHoofdvraag(state, hoofdvraag, leerlingAntwoord) {
  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Beoordeel antwoord op hoofdvraag.
- Negeer hoofdletters, spaties en leestekens, maar wees STRENG op spelling en accenten.
- Geldige vertaling/synoniem van de opgave (zoals gelijkwaardig woord of de/het/een), hele zin of weggelaten onderwerp (zoals nosotros) is goed, mits persoon, getal, tijd en grammatica exact kloppen.
JSON: {"goed":bool,"offTopic":bool}.
offTopic=ALLEEN kletsen/ander vak (NOOIT bij fout antwoord).`;

  const userMsg = `Vraag: "${hoofdvraag.vraag}"\nGoed: "${hoofdvraag.antwoord}"\nLeerling: "${leerlingAntwoord}"`;
  return callVertexGeminiJSON("Grammatica-hoofdvraag", systemPrompt, userMsg, "MINIMAL");
}

async function vraagAiGrammaticaStapPoging1(state, hoofdvraag, stap, plan, leerlingAntwoord, isLaatsteStap) {
  const huidigeStapTekst = state.huidigeStapTekst || stap.vraag;
  const eerdereAntwoorden = (state.stapAntwoorden || []).length > 0
    ? state.stapAntwoorden.join(" | ")
    : "geen";

  const strengRegel = isLaatsteStap
    ? `Beoordeel het antwoord op deze laatste stap (= eindantwoord "${hoofdvraag.antwoord}"). Negeer hoofdletters, spaties en leestekens; wees STRENG op spelling en accenten. Geldige vertaling/synoniem van de opgave (gelijkwaardig woord of de/het/een), hele zin of weggelaten onderwerp mag, mits persoon, getal, tijd en grammatica exact kloppen.`
    : `Beoordeel alleen deze tussenstap (negeer hoofdletters, streepjes, leestekens, kleine typfoutjes en missende accenten; geldig synoniem/vertaling mag; "E","e","-e" of "com-","com" allemaal goed).`;

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). ${strengRegel}
JSON: {"goed":bool,"offTopic":bool}.
offTopic=ALLEEN kletsen/ander vak (NOOIT bij fout antwoord).
${plan.lesmethode ? `Termen: ${plan.lesmethode}` : ""}`;

  const userMsg = `Hoofdvraag: "${hoofdvraag.vraag}" (eindantwoord: "${hoofdvraag.antwoord}")
Eerdere stappen: ${eerdereAntwoorden}
Stap ${stap.nummer}: "${huidigeStapTekst}"
Antwoord: "${leerlingAntwoord}"`;

  return callVertexGeminiJSON(`Grammatica-stap-${stap.nummer}-poging-1`, systemPrompt, userMsg, "MINIMAL");
}

async function vraagAiGrammaticaStapPoging2(state, hoofdvraag, stap, plan, leerlingAntwoord, isLaatsteStap) {
  const huidigeStapTekst = state.huidigeStapTekst || stap.vraag;
  const eerdereAntwoorden = (state.stapAntwoorden || []).length > 0
    ? state.stapAntwoorden.join(" | ")
    : "geen";

  const komendeStappen = !isLaatsteStap
    ? (plan.stappen || [])
        .filter((s) => s.nummer > stap.nummer)
        .map((s) => `${s.nummer}. ${s.vraag}`)
        .join(" | ")
    : "";

  const strengRegel = isLaatsteStap
    ? `Beoordeel deze laatste stap (= eindantwoord "${hoofdvraag.antwoord}"). Negeer hoofdletters, spaties en leestekens; STRENG op spelling en accenten. Geldige vertaling/synoniem van de opgave (gelijkwaardig woord of de/het/een), hele zin of weggelaten onderwerp mag, mits persoon, getal, tijd en grammatica exact kloppen.`
    : `Beoordeel alleen deze tussenstap (negeer hoofdletters, streepjes, leestekens, kleine typfoutjes en missende accenten; geldig synoniem/vertaling mag; "E","e","-e" of "com-","com" goed).`;

  const foutInstructie = isLaatsteStap
    ? `Bij goed=false: zet "${hoofdvraag.antwoord}" in "stapAntwoord", en geef in "uitleg" het goede eindantwoord (**${hoofdvraag.antwoord}**) + max 1-2 korte zinnen uitleg.`
    : `Bij goed=false: zet ALLEEN het korte goede antwoord op Stap ${stap.nummer} in "stapAntwoord". Geef in "uitleg" dat goede stap-antwoord en leg in max 1 korte zin ALLEEN uit hoe je dit in het woord of de zin ziet. VERBOD: noem NOOIT het eindantwoord ("${hoofdvraag.antwoord}") en noem NOOIT antwoorden of begrippen die bij "Komende stappen" horen!`;

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). ${strengRegel}
JSON: {"goed":bool,"offTopic":bool,"stapAntwoord":str,"uitleg":str}.
offTopic=ALLEEN kletsen/ander vak (bij goed=true of offTopic=true: zet "stapAntwoord":"" en "uitleg":"").
${foutInstructie}
${plan.lesmethode ? `Termen: ${plan.lesmethode}` : ""}`;

  const userMsg = `Hoofdvraag: "${hoofdvraag.vraag}" (eindantwoord: "${hoofdvraag.antwoord}")
Eerdere stappen: ${eerdereAntwoorden}
Stap ${stap.nummer}: "${huidigeStapTekst}"${komendeStappen ? `\nKomende stappen (VERBODEN te verklappen!): ${komendeStappen}` : ""}
Antwoord: "${leerlingAntwoord}"`;

  return callVertexGeminiJSON(`Grammatica-stap-${stap.nummer}-poging-2`, systemPrompt, userMsg, "LOW");
}

// ============================================================================
// API ROUTES
// ============================================================================
app.get("/api/school-info", async (req, res) => {
  try {
    const school = normalizeSchool(req.query.school);
    const { data, error } = await supabase
      .from("scholen")
      .select("slug, naam, actief")
      .eq("slug", school)
      .maybeSingle();

    if (error || !data || !isActief(data.actief)) {
      return res.json({ ok: false, error: "School niet gevonden." });
    }

    return res.json({
      ok: true,
      slug: data.slug,
      naam: data.naam,
      storageBaseUrl: `${SUPABASE_URL}/storage/v1/object/public/plaatjes`
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const school = normalizeSchool(req.body.school);
    const code = String(req.body.code || "").trim();
    if (!code) return res.json({ geldig: false });

    const { data: user, error } = await supabase
      .from("leerlingen")
      .select("*")
      .eq("school", school)
      .eq("code", code)
      .maybeSingle();

    if (error) throw error;
    if (!user) {
      await vertraagBijVeelFouten("login", req, 10);
      return res.json({ geldig: false });
    }

    const rol = String(user.rol || "").trim().toLowerCase() === "docent" ? "Docent" : "Leerling";
    const nieuwAantal = (Number(user.aantal_logins) || 0) + 1;
    const nowIso = new Date().toISOString();

    const { error: updateErr } = await supabase
      .from("leerlingen")
      .update({
        aantal_logins: nieuwAantal,
        laatst_ingelogd: nowIso,
        laatst_actief: nowIso,
        bezig_met: "In keuzemenu"
      })
      .eq("id", user.id);

    if (updateErr) console.error("Login update fout:", updateErr.message);

    authCache.set(`${school}:${code}`, { expiresAt: Date.now() + 6 * 3600 * 1000 });

    await schrijfNaarLogboek({
      school,
      code,
      naam: user.naam,
      actie: rol === "Docent" ? "Docent ingelogd" : "Ingelogd"
    });

    const menu = await getMenuData(school);
    return res.json({
      geldig: true,
      naam: user.naam,
      rol,
      klas: user.klas || "",
      vak: user.vak || "",
      menu
    });
  } catch (err) {
    console.error("Login fout:", err);
    return res.status(500).json({ geldig: false, error: "Fout bij inloggen." });
  }
});

app.get("/api/menu", async (req, res) => {
  try {
    const school = normalizeSchool(req.query.school);
    const force = req.query.refresh === "1";
    const menu = await getMenuData(school, force);
    return res.json({ ok: true, menu });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/dashboard", async (req, res) => {
  try {
    const school = normalizeSchool(req.body.school);
    const code = String(req.body.code || "").trim();

    const { data: docent, error: docErr } = await supabase
      .from("leerlingen")
      .select("rol, vak")
      .eq("school", school)
      .eq("code", code)
      .maybeSingle();

    if (docErr) throw docErr;
    if (!docent || String(docent.rol || "").trim().toLowerCase() !== "docent") {
      await vertraagBijVeelFouten("dashboard", req, 5);
      return res.status(403).json({ ok: false, error: "Geen toegang: alleen bevoegd voor docenten." });
    }

    const docentVakRaw = String(docent.vak || "").trim();
    const allowedVakken = docentVakRaw
      .split(/[,;]/)
      .map((v) => v.trim().toLowerCase())
      .filter((v) => v && v !== "alle");

    const isVakAllowed = (vakNaam) => {
      if (allowedVakken.length === 0) return true;
      return allowedVakken.includes(String(vakNaam || "").trim().toLowerCase());
    };

    const [allUsers, logRows, fullMenu] = await Promise.all([
      fetchAllRows("leerlingen", school, "naam", true),
      fetchAllRows("logboek", school, "created_at", true),
      getMenuData(school)
    ]);

    const nuMs = Date.now();
    const vandaagStr = formatAmsterdam(nuMs, false).slice(0, 10);
    const liveGrensMs = nuMs - LIVE_SESSIE_MAX_UUR * 3600 * 1000;

    const students = allUsers
      .filter((u) => String(u.rol || "").trim().toLowerCase() !== "docent")
      .map((u) => {
        const msIngelogd = u.laatst_ingelogd ? new Date(u.laatst_ingelogd).getTime() : 0;
        const msActief = u.laatst_actief ? new Date(u.laatst_actief).getTime() : 0;
        const lastActiveMs = Math.max(msIngelogd || 0, msActief || 0);

        let status = "offline";
        let laatstActiefTekst = "Nog nooit";
        if (lastActiveMs > 0) {
          const diffMin = (nuMs - lastActiveMs) / 60000;
          const dagStr = formatAmsterdam(lastActiveMs, false).slice(0, 10);
          laatstActiefTekst = formatAmsterdam(lastActiveMs, false);
          if (diffMin <= ONLINE_MINUTEN) {
            status = "online";
          } else if (dagStr === vandaagStr) {
            status = "today";
          }
        }

        return {
          code: u.code,
          naam: u.naam,
          klas: String(u.klas || "").trim() || "Algemeen",
          aantalLogins: Number(u.aantal_logins) || 0,
          laatstActief: laatstActiefTekst,
          lastActiveMs,
          status,
          bezigMet: status === "online" ? String(u.bezig_met || "") : ""
        };
      });

    const sessions = [];
    const liveSessions = [];

    logRows.forEach((r) => {
      const actieLow = String(r.actie || "").toLowerCase();
      const isAfgerond = actieLow.includes("afgerond");
      const isBezig = actieLow.includes("bezig");
      if (!isAfgerond && !isBezig) return;
      if (!isVakAllowed(r.vak)) return;

      const tsMs = new Date(r.created_at).getTime();
      const isWoordjes = actieLow.includes("woordjes");
      let richting = "";
      if (isWoordjes) {
        if (actieLow.includes("doel-nl")) richting = "DOEL-NL";
        else if (actieLow.includes("nl-doel")) richting = "NL-DOEL";
      }

      const item = {
        id: r.id,
        status: isBezig ? "bezig" : "afgerond",
        datum: formatAmsterdam(r.created_at, true),
        timestampMs: tsMs,
        code: r.code,
        naam: r.naam,
        onderdeel: isWoordjes ? "Woordjes" : "Grammatica",
        richting,
        vak: r.vak || "-",
        jaar: r.leerjaar || "-",
        periode: r.periode || "-",
        onderwerpen: r.onderwerpen || "-",
        score: r.score || "",
        stappenFout: r.vastgelopen_bij_stappen || "",
        vragenFout: r.lastige_vragen || "",
        tijdsduur: r.tijdsduur || "",
        weggeklikt: String(r.keer_weggeklikt ?? 0)
      };

      sessions.push(item);
      if (isBezig && tsMs >= liveGrensMs) liveSessions.push(item);
    });

    return res.json({
      ok: true,
      docentVak: docentVakRaw || "Alle vakken",
      students,
      sessions,
      liveSessions,
      menu: { vakken: (fullMenu.vakken || []).filter((v) => isVakAllowed(v.naam)) },
      gegenereerdOp: formatAmsterdam(nuMs, true).slice(11)
    });
  } catch (err) {
    console.error("Dashboard fout:", err);
    return res.status(500).json({ ok: false, error: "Fout bij ophalen dashboard: " + err.message });
  }
});

// ============================================================================
// START WOORDJES (0 AI-TOKENS!)
// ============================================================================
app.post("/api/start-woordjes", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code, false);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    const onderwerpenStr = (data.hoofdstukken || []).join(", ");

    const { data: rows, error } = await supabase
      .from("woordjes")
      .select("*")
      .eq("school", school)
      .ilike("vak", String(data.vak || "").trim())
      .ilike("leerjaar", String(data.jaar || "").trim());

    if (error) throw error;

    const targetPeriode = String(data.periode || "").trim().toLowerCase();
    const targetHst = (data.hoofdstukken || []).map((h) => String(h).trim().toLowerCase());

    const alleActieveInJaar = (rows || [])
      .filter((r) => isActief(r.actief) && r.doeltaal && r.nederlands)
      .map((r) => ({
        hoofdstuk: r.hoofdstuk,
        doeltaal: r.doeltaal,
        nederlands: r.nederlands,
        periode: r.periode
      }));

    const alleWoorden = alleActieveInJaar.filter((r) => {
      const pList = splitPeriodes(r.periode).map((p) => p.toLowerCase());
      return pList.includes(targetPeriode) && targetHst.includes(String(r.hoofdstuk || "").trim().toLowerCase());
    });

    if (alleWoorden.length === 0) {
      return res.json({ ok: false, error: "Geen actieve woordjes gevonden." });
    }

    const hstAantallen = {};
    alleWoorden.forEach((w) => {
      const k = String(w.hoofdstuk || "").toLowerCase();
      hstAantallen[k] = (hstAantallen[k] || 0) + 1;
    });
    const magAantalKiezen = Object.entries(hstAantallen).some(([naam, aantal]) =>
      /(nummer|getal|cijfer|telwoord|tellen|n[uú]mero|number|zahl|nombre)/.test(naam) || aantal > 25
    );

    const geschud = shuffleArray(alleWoorden);
    const maxAantal = magAantalKiezen ? Number(data.aantalWoorden) || 0 : 0;
    const gekozen = maxAantal > 0 ? geschud.slice(0, maxAantal) : geschud;

    const vakLow = String(data.vak || "").trim().toLowerCase();
    const alleenDoelNl = vakLow.includes("latijn") || vakLow.includes("grieks");
    const gekozenRichting = alleenDoelNl
      ? "DOEL-NL"
      : data.richting === "DOEL-NL"
      ? "DOEL-NL"
      : "NL-DOEL";

    const geselecteerd = gekozen.map((w, idx) => {
      const afleiders = kiesAfleidersUitDatabase(w, gekozenRichting, alleWoorden, alleActieveInJaar);
      return {
        hoofdstuk: w.hoofdstuk,
        doeltaal: w.doeltaal,
        nederlands: w.nederlands,
        _uid: idx,
        vraagRichting: gekozenRichting,
        afleiders
      };
    });

    const logId = await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: `Woordjes bezig (${gekozenRichting})`,
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode,
      onderwerpen: onderwerpenStr || "-",
      score: `0/${geselecteerd.length}`,
      tijdsduur: "0 sec",
      weggeklikt: 0
    });

    const state = {
      sessionId: crypto.randomUUID(),
      logId,
      school,
      code: String(data.code || "").trim(),
      naam: data.naam || "Leerling",
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode || "-",
      onderwerpenStr: onderwerpenStr || "-",
      mode: "woordjes",
      richting: gekozenRichting,
      items: geselecteerd,
      stepPlans: [],
      huidigIndex: 0,
      herhaalIndex: 0,
      poging: 1,
      meerkeuzeJuisteLetter: "",
      huidigeStap: 0,
      huidigeStapTekst: "",
      stapPoging: 1,
      stapAntwoorden: [],
      stapWaarden: {},
      eersteKeerGoed: 0,
      fouteItems: [],
      stappenFout: {},
      inHerhaalronde: false,
      afgerond: false,
      startTijd: Date.now(),
      weggeklikt: 0
    };
    saveSession(state);
    markStudentActive(school, data.code, buildLiveBezigTekst(state));

    const tokenDebug = logLokaalGeenTokens("Start-woordjes", "INIT");
    const reply = `Hoi ${state.naam}! We gaan ${geselecteerd.length} woordjes oefenen.\n\n${formatWoordVraag(state)}`;

    return res.json({
      ok: true,
      sessionId: state.sessionId,
      words: geselecteerd,
      reply,
      history: buildHistoryForClient(state, reply),
      ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
    });
  } catch (err) {
    console.error("Start woordjes fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// START GRAMMATICA (0 AI-TOKENS!)
// ============================================================================
app.post("/api/start-grammatica", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code, false);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    const onderwerpenStr = (data.onderwerpen || []).join(", ");

    const [vragenRes, stappenRes] = await Promise.all([
      supabase
        .from("grammatica")
        .select("*")
        .eq("school", school)
        .ilike("vak", String(data.vak || "").trim())
        .ilike("leerjaar", String(data.jaar || "").trim()),
      supabase
        .from("grammatica_stappen")
        .select("*")
        .eq("school", school)
        .ilike("vak", String(data.vak || "").trim())
    ]);

    if (vragenRes.error) throw vragenRes.error;
    if (stappenRes.error) throw stappenRes.error;

    const targetPeriode = String(data.periode || "").trim().toLowerCase();
    const targetOnd = (data.onderwerpen || []).map((o) => String(o).trim().toLowerCase());

    const alleVragen = (vragenRes.data || [])
      .filter((r) => {
        if (!isActief(r.actief)) return false;
        const pList = splitPeriodes(r.periode).map((p) => p.toLowerCase());
        return pList.includes(targetPeriode) && targetOnd.includes(String(r.onderwerp || "").trim().toLowerCase());
      })
      .map((r) => ({
        onderwerp: r.onderwerp,
        vraag: r.vraag,
        antwoord: r.antwoord
      }));

    if (alleVragen.length === 0) {
      return res.json({ ok: false, error: "Geen actieve vragen gevonden voor deze selectie." });
    }

    const geschud = shuffleArray(alleVragen);
    const maxAantal = Number(data.aantalVragen) || 0;
    const geselecteerd = (maxAantal > 0 ? geschud.slice(0, maxAantal) : geschud).map((q, idx) => ({
      ...q,
      _uid: idx
    }));

    const stepPlans = (stappenRes.data || [])
      .filter((r) => targetOnd.includes(String(r.onderwerp || "").trim().toLowerCase()))
      .map((r) => {
        const stappen = [];
        for (let nr = 1; nr <= 8; nr++) {
          const rawVraag = String(r[`stap_${nr}`] || "").replace(/\\n/g, "\n").trim();
          const fb = String(r[`feedback_${nr}`] || "").replace(/\\n/g, "\n").trim();
          if (!rawVraag) continue;

          const labelMatch = rawVraag.match(/^\[([^\]]+)\]\s*(.+)$/s);
          if (labelMatch) {
            stappen.push({ nummer: nr, label: labelMatch[1].trim(), vraag: labelMatch[2].trim(), feedback: fb });
          } else {
            stappen.push({ nummer: nr, label: "", vraag: rawVraag, feedback: fb });
          }
        }
        return {
          onderwerp: r.onderwerp,
          stappen,
          lesmethode: String(r.lesmethode || "").trim()
        };
      });

    const logId = await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: "Grammatica bezig",
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode,
      onderwerpen: onderwerpenStr || "-",
      score: `0/${geselecteerd.length}`,
      tijdsduur: "0 sec",
      weggeklikt: 0
    });

    const state = {
      sessionId: crypto.randomUUID(),
      logId,
      school,
      code: String(data.code || "").trim(),
      naam: data.naam || "Leerling",
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode || "-",
      onderwerpenStr: onderwerpenStr || "-",
      mode: "grammatica",
      richting: "",
      items: geselecteerd,
      stepPlans,
      huidigIndex: 0,
      herhaalIndex: 0,
      poging: 1,
      meerkeuzeJuisteLetter: "",
      huidigeStap: 0,
      huidigeStapTekst: "",
      stapPoging: 1,
      stapAntwoorden: [],
      stapWaarden: {},
      eersteKeerGoed: 0,
      fouteItems: [],
      stappenFout: {},
      inHerhaalronde: false,
      afgerond: false,
      startTijd: Date.now(),
      weggeklikt: 0
    };
    saveSession(state);
    markStudentActive(school, data.code, buildLiveBezigTekst(state));

    const tokenDebug = logLokaalGeenTokens("Start-grammatica", "INIT");
    const reply = `Hoi ${state.naam}! We gaan ${geselecteerd.length} vragen oefenen.\n\n${formatGrammaticaVraag(state)}`;

    return res.json({
      ok: true,
      sessionId: state.sessionId,
      questions: geselecteerd,
      stepPlans,
      reply,
      history: buildHistoryForClient(state, reply),
      ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
    });
  } catch (err) {
    console.error("Start grammatica fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// CHAT ROUTE (SERVER ALS REGISSEUR, AI ALLEEN ALS HULPLIJN)
// ============================================================================
app.post("/api/chat", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state) {
      return res.json({
        ok: false,
        error: "Je oefensessie is verlopen. Klik op 'Kies een nieuwe oefening' om opnieuw te starten."
      });
    }

    if (typeof data.weggeklikt === "number") {
      state.weggeklikt = Math.max(state.weggeklikt || 0, data.weggeklikt);
    }

    if (state.afgerond) {
      const reply = "Deze oefening is afgerond. Klik op 'Kies een nieuwe oefening' om verder te gaan.";
      const tokenDebug = logLokaalGeenTokens("Chat-na-afronding", "AFGEROND");
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply,
        history: buildHistoryForClient(state, reply),
        rondeAfgerond: true,
        ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
      });
    }

    const authCheck = await controleerEnTelAiLimiet(school, data.code || state.code, false);
    if (!authCheck.toegestaan) return res.status(403).json({ ok: false, error: authCheck.error });

    markStudentActive(school, state.code, buildLiveBezigTekst(state));

    const userMsg = String(data.userMessage || "").trim();
    const huidigItem = getHuidigItem(state);

    // ------------------------------------------------------------------------
    // MODUS 1: WOORDJES
    // ------------------------------------------------------------------------
    if (state.mode === "woordjes") {
      const verwachtAntwoord =
        huidigItem.vraagRichting === "NL-DOEL" ? huidigItem.doeltaal : huidigItem.nederlands;
      const vraagWoord =
        huidigItem.vraagRichting === "NL-DOEL" ? huidigItem.nederlands : huidigItem.doeltaal;

      if (state.poging === 2 && state.meerkeuzeJuisteLetter) {
        const letterMatch = userMsg.toUpperCase().match(/^(?:OPTIE\s*)?([ABCD])[).:\s]*$/);
        if (letterMatch) {
          const gekozen = letterMatch[1];
          const isGoed = gekozen === state.meerkeuzeJuisteLetter;
          const tokenDebug = logLokaalGeenTokens("Woordjes-meerkeuze-letter", isGoed ? "GOED" : "FOUT");

          if (isGoed) {
            if (!state.inHerhaalronde) {
              state.stappenFout["Na meerkeuze goed"] = (state.stappenFout["Na meerkeuze goed"] || 0) + 1;
            }
            const vervolg = await gaNaarVolgendItemOfEinde(state, kiesReactie(REACTIES_GOED), data.duurSeconden);
            saveSession(state);
            return res.json({
              ok: true,
              sessionId: state.sessionId,
              reply: vervolg.reply,
              history: buildHistoryForClient(state, vervolg.reply),
              rondeAfgerond: vervolg.rondeAfgerond,
              ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
            });
          } else {
            if (!state.inHerhaalronde) {
              state.stappenFout["2x fout"] = (state.stappenFout["2x fout"] || 0) + 1;
            }
            const vervolg = await gaNaarVolgendItemOfEinde(
              state,
              `Helaas, dat klopte niet. Het goede antwoord is: **${verwachtAntwoord}**.`,
              data.duurSeconden
            );
            saveSession(state);
            return res.json({
              ok: true,
              sessionId: state.sessionId,
              reply: vervolg.reply,
              history: buildHistoryForClient(state, vervolg.reply),
              rondeAfgerond: vervolg.rondeAfgerond,
              ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
            });
          }
        }
      }

      const check = checkAntwoordSlim(userMsg, verwachtAntwoord, { isGrammatica: false });

      if (check.status === "EXACT" || check.status === "BIJNA") {
        const tokenDebug = logLokaalGeenTokens("Woordjes-check", check.status);

        if (!state.inHerhaalronde && state.poging === 1) {
          state.eersteKeerGoed += 1;
        } else if (!state.inHerhaalronde && state.poging === 2) {
          state.stappenFout["Na meerkeuze goed"] = (state.stappenFout["Na meerkeuze goed"] || 0) + 1;
        }

        const reactie =
          check.status === "EXACT"
            ? kiesReactie(REACTIES_GOED)
            : `Goed gerekend! Let even op de spelling: **${check.goedAntwoord}**.`;

        const vervolg = await gaNaarVolgendItemOfEinde(state, reactie, data.duurSeconden);
        saveSession(state);
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      const heeftServerAfleiders = Array.isArray(huidigItem.afleiders) && huidigItem.afleiders.length >= 3;

      if (check.status === "FOUT_DIRECT" && (state.poging === 2 || heeftServerAfleiders)) {
        const tokenDebug = logLokaalGeenTokens("Woordjes-direct-fout", check.status);

        if (state.poging === 1) {
          registreerFoutInRonde1(state, huidigItem, userMsg);
          state.poging = 2;
          const mc = maakMeerkeuzeVanItem(verwachtAntwoord, huidigItem.afleiders);
          state.meerkeuzeJuisteLetter = mc.juisteLetter;
          await updateLogboekSessie(state, data.duurSeconden, false);
          saveSession(state);

          const reply = `Geen probleem! Kies de juiste optie:\n\n${mc.tekst}\n\n${formatWoordVraag(state)}`;
          return res.json({
            ok: true,
            sessionId: state.sessionId,
            reply,
            history: buildHistoryForClient(state, reply),
            rondeAfgerond: false,
            ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
          });
        }

        if (!state.inHerhaalronde) {
          state.stappenFout["2x fout"] = (state.stappenFout["2x fout"] || 0) + 1;
        }
        const vervolg = await gaNaarVolgendItemOfEinde(
          state,
          `Het goede antwoord is: **${verwachtAntwoord}**.`,
          data.duurSeconden
        );
        saveSession(state);
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      const cacheKey = buildSynoniemCacheKey(
        school,
        state.vak,
        state.jaar,
        huidigItem.vraagRichting,
        vraagWoord,
        verwachtAntwoord,
        userMsg
      );
      const cached = heeftServerAfleiders ? await getCachedJudgment(school, cacheKey) : null;

      let isGoed = false;
      let isOffTopic = false;
      let aiBackupReactie = "";
      let aiBackupLetter = "";
      let tokenDebug = null;

      if (cached !== null) {
        isGoed = cached.goed;
        tokenDebug = logLokaalGeenTokens("Woordjes-synoniem-db-cache", isGoed ? "CACHE_GOED" : "CACHE_FOUT");
      } else {
        const aiLimiet = await controleerEnTelAiLimiet(school, state.code, true);
        if (!aiLimiet.toegestaan) return res.status(403).json({ ok: false, error: aiLimiet.error });

        const aiRes = await vraagAiWoordjesSynoniem(state, huidigItem, userMsg);
        if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

        tokenDebug = aiRes.debug;
        isOffTopic = Boolean(aiRes.data.offTopic ?? aiRes.data.o);
        isGoed = Boolean(aiRes.data.goed ?? aiRes.data.g);
        aiBackupReactie = String(aiRes.data.reactie || "");
        aiBackupLetter = String(aiRes.data.juisteLetter || "");

        if (!isOffTopic && heeftServerAfleiders) {
          await slaSynoniemOp(school, {
            cacheKey,
            onderdeel: "woordjes",
            vak: state.vak,
            jaar: state.jaar,
            richting: huidigItem.vraagRichting,
            vraag: vraagWoord,
            verwachtAntwoord,
            leerlingAntwoord: userMsg,
            goed: isGoed
          });
        }
      }

      if (isOffTopic) {
        saveSession(state);
        const reply = `Ik kan je alleen helpen met deze oefening. Laten we doorgaan!\n\n${formatWoordVraag(state)}`;
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply,
          history: buildHistoryForClient(state, reply),
          rondeAfgerond: false,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      if (isGoed) {
        if (!state.inHerhaalronde && state.poging === 1) {
          state.eersteKeerGoed += 1;
        } else if (!state.inHerhaalronde && state.poging === 2) {
          state.stappenFout["Na meerkeuze goed"] = (state.stappenFout["Na meerkeuze goed"] || 0) + 1;
        }

        const reactie =
          cached !== null
            ? `Goed gerekend! Het antwoord uit de woordenlijst is: **${verwachtAntwoord}**.`
            : kiesReactie(REACTIES_GOED);

        const vervolg = await gaNaarVolgendItemOfEinde(state, reactie, data.duurSeconden);
        saveSession(state);
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      if (state.poging === 1) {
        registreerFoutInRonde1(state, huidigItem, userMsg);
        state.poging = 2;

        let reactieTekst = aiBackupReactie || kiesReactie(REACTIES_FOUT_MC);
        if (heeftServerAfleiders) {
          const mc = maakMeerkeuzeVanItem(verwachtAntwoord, huidigItem.afleiders);
          state.meerkeuzeJuisteLetter = mc.juisteLetter;
          reactieTekst = `${kiesReactie(REACTIES_FOUT_MC)}\n\n${mc.tekst}`;
        } else {
          state.meerkeuzeJuisteLetter = aiBackupLetter.trim().toUpperCase().replace(/[^ABCD]/g, "");
        }

        await updateLogboekSessie(state, data.duurSeconden, false);
        saveSession(state);

        const reply = `${reactieTekst}\n\n${formatWoordVraag(state)}`;
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply,
          history: buildHistoryForClient(state, reply),
          rondeAfgerond: false,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      if (!state.inHerhaalronde) {
        state.stappenFout["2x fout"] = (state.stappenFout["2x fout"] || 0) + 1;
      }
      const vervolg = await gaNaarVolgendItemOfEinde(
        state,
        `Helaas, het goede antwoord is: **${verwachtAntwoord}**.`,
        data.duurSeconden
      );
      saveSession(state);
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply: vervolg.reply,
        history: buildHistoryForClient(state, vervolg.reply),
        rondeAfgerond: vervolg.rondeAfgerond,
        ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
      });
    }

    // ------------------------------------------------------------------------
    // MODUS 2: GRAMMATICA
    // ------------------------------------------------------------------------
    const plan = getStepPlanForOnderwerp(state, huidigItem.onderwerp);
    if (!Array.isArray(state.stapAntwoorden)) state.stapAntwoorden = [];
    if (!state.stapWaarden || typeof state.stapWaarden !== "object") state.stapWaarden = {};

    const gramCacheKey = buildSynoniemCacheKey(
      school,
      state.vak,
      state.jaar,
      "GRAM",
      huidigItem.vraag,
      huidigItem.antwoord,
      userMsg
    );

    // ------------------------------------------------------------------------
    // STAP 0: HOOFDVRAAG
    // ------------------------------------------------------------------------
    if (state.huidigeStap === 0) {
      const check = checkAntwoordSlim(userMsg, huidigItem.antwoord, {
        isGrammatica: true,
        vraagTekst: huidigItem.vraag
      });

      let isStap0Goed = check.status === "EXACT";
      let isStap0OffTopic = false;
      let tokenDebug = null;

      if (isStap0Goed) {
        tokenDebug = logLokaalGeenTokens("Grammatica-hoofdvraag", "EXACT");
      } else if (check.status === "FOUT_DIRECT") {
        tokenDebug = logLokaalGeenTokens("Grammatica-hoofdvraag", "FOUT_DIRECT");
      } else {
        const cached0 = await getCachedJudgment(school, gramCacheKey);
        if (cached0 !== null) {
          isStap0Goed = cached0.goed;
          tokenDebug = logLokaalGeenTokens("Grammatica-hoofdvraag-db-cache", isStap0Goed ? "CACHE_GOED" : "CACHE_FOUT");
        } else {
          const aiLimiet = await controleerEnTelAiLimiet(school, state.code, true);
          if (!aiLimiet.toegestaan) return res.status(403).json({ ok: false, error: aiLimiet.error });

          const aiRes = await vraagAiGrammaticaHoofdvraag(state, huidigItem, userMsg);
          if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

          tokenDebug = aiRes.debug;
          isStap0OffTopic = Boolean(aiRes.data.offTopic);
          isStap0Goed = !isStap0OffTopic && Boolean(aiRes.data.goed);

          if (!isStap0OffTopic) {
            await slaSynoniemOp(school, {
              cacheKey: gramCacheKey,
              onderdeel: "grammatica",
              vak: state.vak,
              jaar: state.jaar,
              richting: "GRAM",
              vraag: huidigItem.vraag,
              verwachtAntwoord: huidigItem.antwoord,
              leerlingAntwoord: userMsg,
              goed: isStap0Goed
            });
          }
        }
      }

      if (isStap0OffTopic) {
        saveSession(state);
        const reply = `Ik kan je alleen helpen met deze oefening. Laten we doorgaan!\n\n${formatGrammaticaVraag(state)}`;
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply,
          history: buildHistoryForClient(state, reply),
          rondeAfgerond: false,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      if (isStap0Goed) {
        if (!state.inHerhaalronde) state.eersteKeerGoed += 1;
        const vervolg = await gaNaarVolgendItemOfEinde(state, kiesReactie(REACTIES_GOED), data.duurSeconden);
        saveSession(state);
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      const foutOpmerking =
        check.status === "FOUT_DIRECT"
          ? "Geen probleem, we pakken hem stap voor stap aan!"
          : kiesReactie(REACTIES_FOUT_GRAM);

      registreerFoutInRonde1(state, huidigItem, userMsg);
      state.huidigeStap = 1;
      state.stapPoging = 1;
      state.stapAntwoorden = [];
      state.stapWaarden = {};
      const stap1 = plan.stappen[0];
      state.huidigeStapTekst = cleanFallbackStepText(stap1.vraag, "");
      await updateLogboekSessie(state, data.duurSeconden, false);
      saveSession(state);

      const reply = `${foutOpmerking}\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap 1:** ${state.huidigeStapTekst}`;
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply,
        history: buildHistoryForClient(state, reply),
        rondeAfgerond: false,
        ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
      });
    }

    // ------------------------------------------------------------------------
    // TUSSENSTAPPEN (STAP 1 T/M LAATSTE STAP)
    // ------------------------------------------------------------------------
    const stapIndex = Math.min(state.huidigeStap - 1, plan.stappen.length - 1);
    const huidigeStapObj = plan.stappen[stapIndex] || plan.stappen[plan.stappen.length - 1];
    const huidigeStapTekst = state.huidigeStapTekst || huidigeStapObj.vraag;
    const volgendeStapObj = stapIndex + 1 < plan.stappen.length ? plan.stappen[stapIndex + 1] : null;
    const isLaatsteStap = !volgendeStapObj;
    const dashLabel = huidigeStapObj.label || huidigeStapObj.vraag;

    // 1. Check eerst of het antwoord al het goede eindantwoord is (lokaal + GRAM-cache, 0 tokens!)
    const stapEindCheck = checkAntwoordSlim(userMsg, huidigItem.antwoord, {
      isGrammatica: true,
      vraagTekst: huidigItem.vraag
    });

    let isAlGoedEindantwoord = stapEindCheck.status === "EXACT";
    let eindCheckStatus = stapEindCheck.status;

    if (!isAlGoedEindantwoord && stapEindCheck.status === "AI_NODIG") {
      const cachedGram = await getCachedJudgment(school, gramCacheKey);
      if (cachedGram && cachedGram.goed) {
        isAlGoedEindantwoord = true;
        eindCheckStatus = "CACHE_GRAM_GOED";
      }
    }

    if (isAlGoedEindantwoord) {
      const tokenDebug = logLokaalGeenTokens("Grammatica-stap-eindantwoord", eindCheckStatus);
      const kwartjeReactie = !isLaatsteStap
        ? `${kiesReactie(REACTIES_KWARTJE)} Je geeft nu al het antwoord op de hoofdvraag (niet op de tussenstap) — en **${huidigItem.antwoord}** is helemaal goed!`
        : `${kiesReactie(REACTIES_GOED)} **${huidigItem.antwoord}** is helemaal goed!`;
      const vervolg = await gaNaarVolgendItemOfEinde(state, kwartjeReactie, data.duurSeconden);
      saveSession(state);
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply: vervolg.reply,
        history: buildHistoryForClient(state, vervolg.reply),
        rondeAfgerond: vervolg.rondeAfgerond,
        ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
      });
    }

    // Vaste feedback voorbereiden (als feedback_X in Supabase is ingevuld)
    const feedbackTekstRaw = String(huidigeStapObj.feedback || "").trim();
    const heeftVasteFeedback = Boolean(feedbackTekstRaw);
    const feedbackOpgelost = vulPlaceholdersIn(feedbackTekstRaw, state);
    const vasteFeedbackTekst =
      heeftVasteFeedback && !feedbackOpgelost.heeftOnopgelost
        ? feedbackOpgelost.tekst
        : "Kijk nog even goed naar de vraag (of typ ? als je het echt niet weet).";

    // 2. Poging 1 + FOUT_DIRECT (? / "weet ik niet")
    //    - Met vaste feedback: direct hint tonen (0 tokens!)
    //    - Zonder vaste feedback (lege feedback_X): overslaan en direct door naar uitleg-call (stap 5)
    if (state.stapPoging === 1 && stapEindCheck.status === "FOUT_DIRECT" && heeftVasteFeedback) {
      const tokenDebug = logLokaalGeenTokens("Grammatica-stap-direct-fout", stapEindCheck.status);
      if (!state.inHerhaalronde) {
        state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      }
      state.stapPoging = 2;
      await updateLogboekSessie(state, data.duurSeconden, false);
      saveSession(state);

      const reply = `Geen probleem! Hier is een hint:\n\n${vasteFeedbackTekst}\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${huidigeStapTekst}`;
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply,
        history: buildHistoryForClient(state, reply),
        rondeAfgerond: false,
        ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
      });
    }

    // Cache-sleutel (laatste stap deelt GRAM-cache met Stap 0; tussenstappen eigen STAP_X-cache)
    const stapCacheRichting = isLaatsteStap ? "GRAM" : `STAP_${state.huidigeStap}`;
    const stapCacheVraag = isLaatsteStap ? huidigItem.vraag : `${huidigItem.vraag} :: ${huidigeStapTekst}`;
    const stapCacheKey = isLaatsteStap
      ? gramCacheKey
      : buildSynoniemCacheKey(
          school,
          state.vak,
          state.jaar,
          stapCacheRichting,
          stapCacheVraag,
          huidigItem.antwoord,
          userMsg
        );

    const cachedStap =
      stapEindCheck.status !== "FOUT_DIRECT" ? await getCachedJudgment(school, stapCacheKey) : null;

    // 3. Cache geraakt: goed (op poging 1 én 2 gratis!) of fout op poging 1 (alleen hint tonen als er vaste feedback is!)
    if (cachedStap !== null) {
      if (cachedStap.goed) {
        const tokenDebug = logLokaalGeenTokens(
          `Grammatica-stap-${state.huidigeStap}-db-cache`,
          "CACHE_GOED"
        );
        const moetOverslaan = slaStapAntwoordOp(state, huidigeStapObj, userMsg, volgendeStapObj);

        const vervolg = await bouwVervolgNaStap(
          state,
          huidigItem,
          kiesReactie(REACTIES_GOED),
          plan,
          stapIndex,
          moetOverslaan,
          data.duurSeconden
        );
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }

      if (state.stapPoging === 1 && heeftVasteFeedback) {
        const tokenDebug = logLokaalGeenTokens(
          `Grammatica-stap-${state.huidigeStap}-db-cache`,
          "CACHE_FOUT"
        );
        if (!state.inHerhaalronde) {
          state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
        }
        state.stapPoging = 2;
        await updateLogboekSessie(state, data.duurSeconden, false);
        saveSession(state);

        const reply = `${kiesReactie(REACTIES_FOUT_STAP)}\n\n${vasteFeedbackTekst}\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${huidigeStapTekst}`;
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply,
          history: buildHistoryForClient(state, reply),
          rondeAfgerond: false,
          ...(DEBUG_AI_TOKENS ? { tokenDebug } : {})
        });
      }
    }

    // 4. POGING 1 (alleen als feedback_X is ingevuld!) -> AI geeft alleen {"goed":bool, "offTopic":bool}
    //    LET OP: als feedback_X leeg is (!heeftVasteFeedback), slaan we deze stap over en gaan we
    //    direct naar punt 5 zodat we maar 1 AI-call doen i.p.v. 2!
    if (state.stapPoging === 1 && heeftVasteFeedback) {
      const aiLimiet = await controleerEnTelAiLimiet(school, state.code, true);
      if (!aiLimiet.toegestaan) return res.status(403).json({ ok: false, error: aiLimiet.error });

      const aiRes = await vraagAiGrammaticaStapPoging1(
        state,
        huidigItem,
        huidigeStapObj,
        plan,
        userMsg,
        isLaatsteStap
      );
      if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

      const isOffTopic = Boolean(aiRes.data.offTopic);
      const isGoed = !isOffTopic && Boolean(aiRes.data.goed);

      if (!isOffTopic) {
        await slaSynoniemOp(school, {
          cacheKey: stapCacheKey,
          onderdeel: "grammatica",
          vak: state.vak,
          jaar: state.jaar,
          richting: stapCacheRichting,
          vraag: stapCacheVraag,
          verwachtAntwoord: huidigItem.antwoord,
          leerlingAntwoord: userMsg,
          goed: isGoed
        });
      }

      if (isOffTopic) {
        saveSession(state);
        const reply = `Ik kan je alleen helpen met deze oefening. Laten we doorgaan!\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${huidigeStapTekst}`;
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply,
          history: buildHistoryForClient(state, reply),
          rondeAfgerond: false,
          ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
        });
      }

      if (isGoed) {
        const moetOverslaan = slaStapAntwoordOp(state, huidigeStapObj, userMsg, volgendeStapObj);

        const vervolg = await bouwVervolgNaStap(
          state,
          huidigItem,
          kiesReactie(REACTIES_GOED),
          plan,
          stapIndex,
          moetOverslaan,
          data.duurSeconden
        );
        return res.json({
          ok: true,
          sessionId: state.sessionId,
          reply: vervolg.reply,
          history: buildHistoryForClient(state, vervolg.reply),
          rondeAfgerond: vervolg.rondeAfgerond,
          ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
        });
      }

      // Fout op poging 1 -> vaste feedback_X sturen + naar poging 2
      if (!state.inHerhaalronde) {
        state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      }
      state.stapPoging = 2;
      await updateLogboekSessie(state, data.duurSeconden, false);
      saveSession(state);

      const reply = `${kiesReactie(REACTIES_FOUT_STAP)}\n\n${vasteFeedbackTekst}\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${huidigeStapTekst}`;
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply,
        history: buildHistoryForClient(state, reply),
        rondeAfgerond: false,
        ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
      });
    }

    // 5. POGING 2 (of direct bij lege feedback_X!) -> AI geeft {"goed":bool, "offTopic":bool, "stapAntwoord":str, "uitleg":str}
    const aiLimiet = await controleerEnTelAiLimiet(school, state.code, true);
    if (!aiLimiet.toegestaan) return res.status(403).json({ ok: false, error: aiLimiet.error });

    const aiRes = await vraagAiGrammaticaStapPoging2(
      state,
      huidigItem,
      huidigeStapObj,
      plan,
      userMsg,
      isLaatsteStap
    );
    if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

    const isOffTopic = Boolean(aiRes.data.offTopic);
    const isGoed = !isOffTopic && Boolean(aiRes.data.goed);

    if (!isOffTopic && stapEindCheck.status !== "FOUT_DIRECT" && cachedStap === null) {
      await slaSynoniemOp(school, {
        cacheKey: stapCacheKey,
        onderdeel: "grammatica",
        vak: state.vak,
        jaar: state.jaar,
        richting: stapCacheRichting,
        vraag: stapCacheVraag,
        verwachtAntwoord: huidigItem.antwoord,
        leerlingAntwoord: userMsg,
        goed: isGoed
      });
    }

    if (isOffTopic) {
      saveSession(state);
      const reply = `Ik kan je alleen helpen met deze oefening. Laten we doorgaan!\n\n**Vraag:** ${huidigItem.vraag}\n\n**Stap ${state.huidigeStap}:** ${huidigeStapTekst}`;
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply,
        history: buildHistoryForClient(state, reply),
        rondeAfgerond: false,
        ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
      });
    }

    if (isGoed) {
      const moetOverslaan = slaStapAntwoordOp(state, huidigeStapObj, userMsg, volgendeStapObj);

      const vervolg = await bouwVervolgNaStap(
        state,
        huidigItem,
        kiesReactie(REACTIES_GOED),
        plan,
        stapIndex,
        moetOverslaan,
        data.duurSeconden
      );
      return res.json({
        ok: true,
        sessionId: state.sessionId,
        reply: vervolg.reply,
        history: buildHistoryForClient(state, vervolg.reply),
        rondeAfgerond: vervolg.rondeAfgerond,
        ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
      });
    }

    // Fout zonder feedback_X (stapPoging === 1) óf fout op poging 2 -> fout loggen als hij nog niet gelogd was
    if (!state.inHerhaalronde && state.stapPoging === 1) {
      state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      await updateLogboekSessie(state, data.duurSeconden, false);
    }

    // stapAntwoord opslaan voor latere [stap X]-tags + kijken of volgende stap ("geen"/"niet") overgeslagen moet worden
    const stapAntwoord = String(aiRes.data.stapAntwoord || "").trim();
    let moetOverslaan = false;
    if (stapAntwoord) {
      moetOverslaan = slaStapAntwoordOp(state, huidigeStapObj, stapAntwoord, volgendeStapObj);
      // Markeer in stapAntwoorden voor AI-context dat deze stap is uitgelegd
      if (state.stapAntwoorden.length > 0) {
        state.stapAntwoorden[state.stapAntwoorden.length - 1] += " (uitgelegd)";
      }
    } else {
      const stapLabelVoorAi = huidigeStapObj.label || `Stap ${state.huidigeStap}`;
      state.stapAntwoorden.push(`${stapLabelVoorAi}: (uitgelegd)`);
    }

    const uitlegTekst =
      String(aiRes.data.uitleg || "").trim() ||
      (isLaatsteStap
        ? `Het goede antwoord is: **${huidigItem.antwoord}**.`
        : "Laten we doorgaan naar de volgende stap.");

    const vervolg = await bouwVervolgNaStap(
      state,
      huidigItem,
      uitlegTekst,
      plan,
      stapIndex,
      moetOverslaan,
      data.duurSeconden
    );
    return res.json({
      ok: true,
      sessionId: state.sessionId,
      reply: vervolg.reply,
      history: buildHistoryForClient(state, vervolg.reply),
      rondeAfgerond: vervolg.rondeAfgerond,
      ...(DEBUG_AI_TOKENS ? { tokenDebug: aiRes.debug } : {})
    });
  } catch (err) {
    console.error("Chat fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// WEBSITE PAGINA'S SERVEREN (HOMEPAGE, /test & MULTI-SCHOOL ROUTES ZOALS /dns)
// ============================================================================
app.get("/", async (req, res) => {
  try {
    const { data: scholen } = await supabase
      .from("scholen")
      .select("slug, naam, actief")
      .order("id", { ascending: true });

    const actieve = (scholen || []).filter((s) => isActief(s.actief));
    const knoppen = actieve
      .map(
        (s) =>
          `<a href="/${s.slug}" style="display:inline-block;margin:8px;padding:14px 24px;background:#0f766e;color:white;text-decoration:none;border-radius:10px;font-weight:700;">Ga naar ${s.naam} &rarr;</a>`
      )
      .join("");

    res.send(`<!DOCTYPE html>
<html lang="nl">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Leerchat</title></head>
<body style="font-family:-apple-system,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="background:white;padding:40px 32px;border-radius:16px;box-shadow:0 10px 25px rgba(15,23,42,0.08);text-align:center;max-width:480px;width:100%;">
    <h1 style="margin:0 0 10px;color:#0f766e;">Welkom bij Leerchat</h1>
    <p style="color:#64748b;margin:0 0 24px;">Kies jouw schoolomgeving om in te loggen en te oefenen.</p>
    ${knoppen || '<p style="color:#64748b;">Binnenkort beschikbaar.</p>'}
  </div>
</body>
</html>`);
  } catch (e) {
    res.sendFile(path.join(__dirname, "public", "index.html"));
  }
});

app.get("/favicon.ico", (req, res) => res.status(204).end());

app.get(["/test", "/test.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "test.html"));
});

app.get("/:school", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/:school/*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Leerchat server draait op poort ${PORT}`);
});
