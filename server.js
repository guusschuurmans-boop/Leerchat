
const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { createClient } = require("@supabase/supabase-js");
const { GoogleGenAI } = require("@google/genai");
const textToSpeech = require("@google-cloud/text-to-speech");
const ffmpegPath = require("ffmpeg-static");

const execFileAsync = promisify(execFile);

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

const AUDIO_BUCKET = "audio";
const STANDAARD_PAUZE_MS = 450;

const ONLINE_MINUTEN = 3;
const LIVE_SESSIE_MAX_UUR = 3;
const LOGBOEK_DAGEN = 90;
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
const luisterAudioLocks = new Map();

let cachedProjectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "").trim();
let vertexAIClient = null;
let ttsClient = null;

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

function getTtsClient() {
  if (!ttsClient) {
    ttsClient = new textToSpeech.TextToSpeechClient();
  }
  return ttsClient;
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

function parseLessonData(raw) {
  let val = raw;
  for (let i = 0; i < 2 && typeof val === "string"; i++) {
    try { val = JSON.parse(val); } catch (e) { break; }
  }
  return val && typeof val === "object" ? val : {};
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
    hourCycle: "h23"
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
  if (state.mode === "luistervaardigheid") {
    const afgerond = state.afgerond ? "Afgerond" : `Ronde ${state.huidigeRonde || 1}`;
    return `Luistervaardigheid: ${state.onderwerpenStr} (${afgerond} · 1x goed: ${state.eersteKeerGoed}/${state.items.length})`;
  }
  if (state.mode === "leesvaardigheid") {
    const afgerond = state.afgerond ? "Afgerond" : `Ronde ${state.huidigeRonde || 1}`;
    return `Leesvaardigheid: ${state.onderwerpenStr} (${afgerond} · 1x goed: ${state.eersteKeerGoed}/${state.items.length})`;
  }
  const label = state.mode === "grammatica" ? "Grammatica" : "Woordjes";
  if (state.inHerhaalronde) {
    return `${label}: ${state.onderwerpenStr} (Herhaalronde ${state.herhaalIndex + 1}/${state.fouteItems.length} · goed: ${state.eersteKeerGoed})`;
  }
  const nr = Math.min(state.huidigIndex + 1, state.items.length);
  return `${label}: ${state.onderwerpenStr} (${nr}/${state.items.length} · goed: ${state.eersteKeerGoed})`;
}

async function fetchAllMatching(buildQuery) {
  const pageSize = 1000;
  let from = 0;
  let all = [];
  while (true) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

async function fetchAllRows(table, school, orderCol = "id", ascending = true) {
  return fetchAllMatching(() =>
    supabase
      .from(table)
      .select("*")
      .eq("school", school)
      .order(orderCol, { ascending })
  );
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
// AUTOMATISCHE AUDIO-GENERATIE VOOR LUISTERVAARDIGHEID (1x PER LES)
// ============================================================================
function maakStilteWav(pad, duurMs, sampleRate = 24000) {
  const aantalSamples = Math.max(1, Math.round((sampleRate * duurMs) / 1000));
  const dataGrootte = aantalSamples * 2;
  const buffer = Buffer.alloc(44 + dataGrootte);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataGrootte, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataGrootte, 40);

  fs.writeFileSync(pad, buffer);
}

async function plakAudioAanElkaar(invoerBestanden, uitvoerBestand) {
  if (invoerBestanden.length === 0) {
    throw new Error("Geen audiobestanden om samen te voegen.");
  }
  if (invoerBestanden.length === 1) {
    fs.copyFileSync(invoerBestanden[0], uitvoerBestand);
    return;
  }

  const inputArgs = [];
  const formatFilters = [];
  const concatInputs = [];

  invoerBestanden.forEach((bestand, idx) => {
    inputArgs.push("-i", bestand);
    formatFilters.push(`[${idx}:a]aformat=sample_rates=24000:channel_layouts=mono[a${idx}]`);
    concatInputs.push(`[a${idx}]`);
  });

  const filterComplex =
    formatFilters.join(";") +
    ";" +
    concatInputs.join("") +
    `concat=n=${invoerBestanden.length}:v=0:a=1[out]`;

  await execFileAsync(ffmpegPath, [
    ...inputArgs,
    "-filter_complex",
    filterComplex,
    "-map",
    "[out]",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "128k",
    "-y",
    uitvoerBestand
  ]);
}

async function spreekZinIn(tekst, voiceName, fallbackTaalCode) {
  const taalMatch = String(voiceName || "").match(/^([a-z]{2,3}-[A-Z]{2})/);
  const languageCode = taalMatch ? taalMatch[1] : fallbackTaalCode || "es-ES";

  const request = {
    input: { text: tekst },
    voice: {
      languageCode,
      ...(voiceName ? { name: voiceName } : {})
    },
    audioConfig: {
      audioEncoding: "MP3"
    }
  };

  const [response] = await getTtsClient().synthesizeSpeech(request);
  return response.audioContent;
}

async function uploadAudioNaarSupabase(lokaalPad, storagePad, versieTag) {
  const buffer = fs.readFileSync(lokaalPad);
  const { error } = await supabase.storage.from(AUDIO_BUCKET).upload(storagePad, buffer, {
    contentType: "audio/mpeg",
    upsert: true
  });
  if (error) throw new Error(`Upload mislukt (${storagePad}): ${error.message}`);

  const { data } = supabase.storage.from(AUDIO_BUCKET).getPublicUrl(storagePad);
  return `${data.publicUrl}?v=${versieTag}`;
}

async function genereerEnSlaLuisterAudioOp(les) {
  console.log(`🎧 Audio aanmaken voor luisterles "${les.titel}" (${les.school}/${les.slug})...`);
  const werkMap = fs.mkdtempSync(path.join(os.tmpdir(), "leerchat-audio-"));
  const versieTag = Date.now();

  try {
    const lessonData = JSON.parse(JSON.stringify(parseLessonData(les.lesson_data)));
    const speakers = Array.isArray(lessonData.speakers) ? lessonData.speakers : [];
    const dialogue = Array.isArray(lessonData.dialogue) ? lessonData.dialogue : [];
    const questions = Array.isArray(lessonData.questions) ? lessonData.questions : [];

    if (dialogue.length === 0) {
      throw new Error("Geen dialoogzinnen gevonden in lesson_data.");
    }

    const speakerMap = new Map(speakers.map((s) => [s.id, s]));
    const stilteCache = new Map();

    const haalStilteBestand = (ms) => {
      const duur = Number(ms) > 0 ? Number(ms) : STANDAARD_PAUZE_MS;
      if (!stilteCache.has(duur)) {
        const pad = path.join(werkMap, `stilte_${duur}.wav`);
        maakStilteWav(pad, duur);
        stilteCache.set(duur, pad);
      }
      return stilteCache.get(duur);
    };

    const lokaleZinBestanden = new Map();

    const BATCH_SIZE = 5;
    for (let start = 0; start < dialogue.length; start += BATCH_SIZE) {
      const batch = dialogue.slice(start, start + BATCH_SIZE);
      await Promise.all(
        batch.map(async (regel) => {
          const spreker = speakerMap.get(regel.speaker_id) || {};
          const audioBytes = await spreekZinIn(regel.text, spreker.voice_name || "", les.language_code);
          const bestandsNaam = `line_${regel.id}.mp3`;
          const lokaalPad = path.join(werkMap, bestandsNaam);
          fs.writeFileSync(lokaalPad, audioBytes);

          const storagePad = `${les.school}/${les.slug}/${bestandsNaam}`;
          regel.audio_url = await uploadAudioNaarSupabase(lokaalPad, storagePad, versieTag);
          lokaleZinBestanden.set(regel.id, lokaalPad);
        })
      );
    }

    const volgordeVoorFull = [];
    for (let i = 0; i < dialogue.length; i++) {
      const regel = dialogue[i];
      const spreker = speakerMap.get(regel.speaker_id) || {};
      volgordeVoorFull.push(lokaleZinBestanden.get(regel.id));
      if (i < dialogue.length - 1) {
        volgordeVoorFull.push(haalStilteBestand(spreker.pause_after_ms));
      }
    }

    const lokaalFullPad = path.join(werkMap, "full.mp3");
    await plakAudioAanElkaar(volgordeVoorFull, lokaalFullPad);
    const fullAudioUrl = await uploadAudioNaarSupabase(
      lokaalFullPad,
      `${les.school}/${les.slug}/full.mp3`,
      versieTag
    );

    for (const q of questions) {
      const hintIds = Array.isArray(q.hint_line_ids) ? q.hint_line_ids : [];
      if (hintIds.length === 0) {
        q.hint_audio_url = null;
        continue;
      }

      if (hintIds.length === 1) {
        const enkelRegel = dialogue.find((d) => d.id === hintIds[0]);
        q.hint_audio_url = enkelRegel ? enkelRegel.audio_url : null;
      } else {
        const hintBestanden = [];
        hintIds.forEach((lineId, idx) => {
          const zinPad = lokaleZinBestanden.get(lineId);
          if (!zinPad) return;
          hintBestanden.push(zinPad);
          if (idx < hintIds.length - 1) {
            const regelObj = dialogue.find((d) => d.id === lineId);
            const spreker = regelObj ? speakerMap.get(regelObj.speaker_id) : null;
            hintBestanden.push(haalStilteBestand(spreker && spreker.pause_after_ms));
          }
        });

        if (hintBestanden.length > 0) {
          const hintBestandsNaam = `q${q.id}_hint.mp3`;
          const lokaalHintPad = path.join(werkMap, hintBestandsNaam);
          await plakAudioAanElkaar(hintBestanden, lokaalHintPad);
          q.hint_audio_url = await uploadAudioNaarSupabase(
            lokaalHintPad,
            `${les.school}/${les.slug}/${hintBestandsNaam}`,
            versieTag
          );
        }
      }
    }

    const { data: updated, error: updateErr } = await supabase
      .from("luistervaardigheid")
      .update({
        full_audio_url: fullAudioUrl,
        lesson_data: lessonData,
        audio_status: "klaar"
      })
      .eq("id", les.id)
      .select("*")
      .single();

    if (updateErr) throw new Error(`Database update mislukt: ${updateErr.message}`);
    console.log(`✅ Audio klaar voor "${les.titel}": ${fullAudioUrl}`);
    return updated;
  } catch (err) {
    console.error(`❌ Fout bij aanmaken luisteraudio (${les.titel}):`, err.message);
    await supabase
      .from("luistervaardigheid")
      .update({ audio_status: "fout" })
      .eq("id", les.id);
    throw err;
  } finally {
    fs.rmSync(werkMap, { recursive: true, force: true });
  }
}

async function ensureLuisterAudio(les) {
  if (les.audio_status === "klaar" && les.full_audio_url) {
    return les;
  }

  if (luisterAudioLocks.has(les.id)) {
    return luisterAudioLocks.get(les.id);
  }

  const belofte = genereerEnSlaLuisterAudioOp(les).finally(() => {
    luisterAudioLocks.delete(les.id);
  });
  luisterAudioLocks.set(les.id, belofte);
  return belofte;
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
  if (
    !userNorm ||
    userNorm === "?" ||
    /^(weet ik niet|ik weet het niet|weet het niet|geen idee|geen flauw idee|idk|snap ik niet|ik snap het niet|laat maar|overslaan)$/.test(userNorm)
  ) {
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

function buildCompactStateToken(state) {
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
    lesId: state.lesId || null,
    dialogue: state.dialogue || [],
    paragraphs: state.paragraphs || [],
    huidigeRonde: state.huidigeRonde || 1,
    ronde1Fouten: state.ronde1Fouten || [],
    ronde2Fouten: state.ronde2Fouten || [],
    goedNaAudioCount: state.goedNaAudioCount || 0,
    goedNaTekstCount: state.goedNaTekstCount || 0,
    goedNaAlineaCount: state.goedNaAlineaCount || 0,
    goedNaZinCount: state.goedNaZinCount || 0,
    foutCount: state.foutCount || 0,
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
  return encryptState(compact);
}

function buildHistoryForClient(state, replyText) {
  return [
    { role: "user", parts: [{ text: STATE_PREFIX + buildCompactStateToken(state) }] },
    { role: "model", parts: [{ text: replyText }] }
  ];
}

function loadSession(data) {
  if (data.sessionId && sessionMap.has(data.sessionId)) {
    return sessionMap.get(data.sessionId);
  }

  if (typeof data.sessionToken === "string" && data.sessionToken) {
    const parsed = decryptState(data.sessionToken);
    if (parsed) {
      if (parsed.sessionId && sessionMap.has(parsed.sessionId)) {
        return sessionMap.get(parsed.sessionId);
      }
      return parsed;
    }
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
  if (typeof stappenFoutObj === "string") return stappenFoutObj;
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
  let stappenTekst = "";

  if (state.mode === "luistervaardigheid") {
    const delen = [];
    if (state.goedNaAudioCount) delen.push(`Goed na het herhalen van het fragment: ${state.goedNaAudioCount}x`);
    if (state.goedNaTekstCount) delen.push(`Goed na het zien van de tekst: ${state.goedNaTekstCount}x`);
    if (state.foutCount) delen.push(`Fout: ${state.foutCount}x`);
    stappenTekst = delen.join("; ") || (afgerond ? "Geen fouten" : "");
  } else if (state.mode === "leesvaardigheid") {
    const delen = [];
    if (state.goedNaAlineaCount) delen.push(`Goed na de alinea: ${state.goedNaAlineaCount}x`);
    if (state.goedNaZinCount) delen.push(`Goed na de kernzin: ${state.goedNaZinCount}x`);
    if (state.foutCount) delen.push(`Fout: ${state.foutCount}x`);
    stappenTekst = delen.join("; ") || (afgerond ? "Geen fouten" : "");
  } else {
    stappenTekst = formatStappenFout(state.stappenFout) || (afgerond ? "Geen fouten" : "");
  }

  const vragenTekst = formatVragenFout(state.fouteItems, state.mode) || (afgerond ? "Geen" : "");
  const duurTekst = formatDuur(state.startTijd, fallbackSeconden);
  const richtingTag = state.mode === "woordjes" && state.richting ? ` (${state.richting})` : "";

  let actieTekst = "";
  if (state.mode === "luistervaardigheid") {
    actieTekst = afgerond ? "Luistervaardigheid afgerond" : "Luistervaardigheid bezig";
  } else if (state.mode === "leesvaardigheid") {
    actieTekst = afgerond ? "Leesvaardigheid afgerond" : "Leesvaardigheid bezig";
  } else if (state.mode === "grammatica") {
    actieTekst = afgerond ? "Grammatica afgerond" : "Grammatica bezig";
  } else {
    actieTekst = afgerond ? `Woordjes afgerond${richtingTag}` : `Woordjes bezig${richtingTag}`;
  }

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

  const [woordRows, gramRows, luisterRows, leesRows] = await Promise.all([
    fetchAllRows("woordjes", school, "id", true).catch(() => []),
    fetchAllRows("grammatica", school, "id", true).catch(() => []),
    fetchAllRows("luistervaardigheid", school, "id", true).catch((e) => {
      console.error("Fout bij ophalen luistervaardigheid:", e.message);
      return [];
    }),
    fetchAllRows("leesvaardigheid", school, "id", true).catch((e) => {
      console.error("Fout bij ophalen leesvaardigheid:", e.message);
      return [];
    })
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
        grammatica: null,
        luistervaardigheid: null,
        leesvaardigheid: null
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

  luisterRows.forEach((r) => {
    if (!isActief(r.actief)) return;
    const vakNaam = String(r.vak || "Spaans").trim();
    const jaar = String(r.leerjaar || "").trim();
    const periodesLijst = splitPeriodes(r.periode);
    const titel = String(r.titel || "").trim();

    const lData = parseLessonData(r.lesson_data);
    const vragen = Array.isArray(lData.questions) ? lData.questions : [];
    if (!vakNaam || !jaar || periodesLijst.length === 0 || !titel || vragen.length === 0) return;

    periodesLijst.forEach((periode) => {
      const pObj = ensurePath(vakNaam, jaar, periode);
      if (!pObj.luistervaardigheid) pObj.luistervaardigheid = { map: {}, order: [] };
      const lKey = String(r.id);
      if (!pObj.luistervaardigheid.map[lKey]) {
        pObj.luistervaardigheid.map[lKey] = {
          id: r.id,
          slug: r.slug,
          naam: titel,
          cefr: String(r.cefr_level || "").trim(),
          aantalVragen: vragen.length,
          audioKlaar: r.audio_status === "klaar" && Boolean(r.full_audio_url)
        };
        pObj.luistervaardigheid.order.push(lKey);
      }
    });
  });

  leesRows.forEach((r) => {
    if (!isActief(r.actief)) return;
    const vakNaam = String(r.vak || "Spaans").trim();
    const jaar = String(r.leerjaar || "").trim();
    const periodesLijst = splitPeriodes(r.periode);
    const titel = String(r.titel || "").trim();

    const lData = parseLessonData(r.lesson_data);
    const vragen = Array.isArray(lData.questions) ? lData.questions : [];
    if (!vakNaam || !jaar || periodesLijst.length === 0 || !titel || vragen.length === 0) return;

    periodesLijst.forEach((periode) => {
      const pObj = ensurePath(vakNaam, jaar, periode);
      if (!pObj.leesvaardigheid) pObj.leesvaardigheid = { map: {}, order: [] };
      const lKey = String(r.id);
      if (!pObj.leesvaardigheid.map[lKey]) {
        pObj.leesvaardigheid.map[lKey] = {
          id: r.id,
          slug: r.slug,
          naam: titel,
          cefr: String(r.cefr_level || "").trim(),
          aantalVragen: vragen.length
        };
        pObj.leesvaardigheid.order.push(lKey);
      }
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
                : null,
              luistervaardigheid: p.luistervaardigheid
                ? { lessen: p.luistervaardigheid.order.map((lk) => p.luistervaardigheid.map[lk]) }
                : null,
              leesvaardigheid: p.leesvaardigheid
                ? { lessen: p.leesvaardigheid.order.map((lk) => p.leesvaardigheid.map[lk]) }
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
    await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
JSON: {"goed":bool,"juisteLetter":"A"|"B"|"C"|"D"|"","reactie":str}.
Bij fout: zet in reactie dat het nog niet klopt + 4 opties A-D onder elkaar, en juisteLetter van "${goedAntwoord}".`;

    return callVertexGeminiJSON(
      "Woordjes-synoniem+MC-backup",
      systemPrompt,
      `${richtingTekst}\nAntwoord: "${leerlingAntwoord}"`,
      "MINIMAL"
    );
  }

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Geldig synoniem/vertaling (negeer hoofdletters/lidwoord/haakjes)?
JSON: {"goed":bool}.`;

  return callVertexGeminiJSON(
    `Woordjes-synoniem-poging-${state.poging}`,
    systemPrompt,
    `${richtingTekst}\nAntwoord: "${leerlingAntwoord}"`,
    "MINIMAL"
  );
}

async function vraagAiGrammaticaHoofdvraag(state, hoofdvraag, leerlingAntwoord) {
  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). Beoordeel antwoord op hoofdvraag.
- Negeer hoofdletters, spaties en leestekens, maar wees STRENG op spelling en accenten.
- Geldige vertaling/synoniem van de opgave (zoals gelijkwaardig woord of de/het/een), hele zin of weggelaten onderwerp (zoals nosotros) is goed, mits persoon, getal, tijd en grammatica exact kloppen.
JSON: {"goed":bool,"offTopic":bool}.
offTopic=true ALLEEN bij begroeten, schelden of niet-schoolse praat (NOOIT bij een poging tot antwoord).`;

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
    : `Beoordeel alleen deze tussenstap (negeer hoofdletters, streepjes, leestekens, kleine typfoutjes en missende accenten; geldig synoniem/vertaling mag; "E","e","-e" of "com-","com" allemaal goed). Bestaat het goede stap-antwoord uit meerdere woorden of delen, dan moeten die er allemaal in staan.`;

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). ${strengRegel}
JSON: {"goed":bool,"offTopic":bool}.
offTopic=true ALLEEN bij begroeten, schelden of niet-schoolse praat (NOOIT bij een poging tot antwoord).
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
    : `Beoordeel alleen deze tussenstap (negeer hoofdletters, streepjes, leestekens, kleine typfoutjes en missende accenten; geldig synoniem/vertaling mag; "E","e","-e" of "com-","com" goed). Bestaat het goede stap-antwoord uit meerdere woorden of delen, dan moeten die er allemaal in staan.`;

  const foutInstructie = isLaatsteStap
    ? `Bij goed=false: zet "${hoofdvraag.antwoord}" in "stapAntwoord", en geef in "uitleg" het goede eindantwoord (**${hoofdvraag.antwoord}**) + max 1-2 korte zinnen uitleg.`
    : `Bij goed=false: zet het volledige goede antwoord op alleen Stap ${stap.nummer} in "stapAntwoord". Geef in "uitleg" dat goede stap-antwoord en leg in max 1 korte zin ALLEEN uit hoe je dit in het woord of de zin ziet. VERBOD: noem NOOIT het eindantwoord ("${hoofdvraag.antwoord}") en noem NOOIT antwoorden of begrippen die bij "Komende stappen" horen!`;

  const systemPrompt = `Taaldocent ${state.vak} (${state.jaar}). ${strengRegel}
JSON: {"goed":bool,"offTopic":bool,"stapAntwoord":str,"uitleg":str}.
offTopic=true ALLEEN bij begroeten, schelden of niet-schoolse praat (NOOIT bij een poging tot antwoord; bij goed=true of offTopic=true: zet "stapAntwoord":"" en "uitleg":"").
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
      .filter((v) => v && v !== "alle" && v !== "alle vakken");

    const isVakAllowed = (vakNaam) => {
      if (allowedVakken.length === 0) return true;
      return allowedVakken.includes(String(vakNaam || "").trim().toLowerCase());
    };

    const logVanafIso = new Date(Date.now() - LOGBOEK_DAGEN * 24 * 3600 * 1000).toISOString();

    const [allUsers, logRows, fullMenu] = await Promise.all([
      fetchAllRows("leerlingen", school, "naam", true),
      fetchAllMatching(() =>
        supabase
          .from("logboek")
          .select("*")
          .eq("school", school)
          .gte("created_at", logVanafIso)
          .order("created_at", { ascending: true })
      ),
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
      const isLuister = actieLow.includes("luister");
      const isLees = actieLow.includes("lees");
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
        onderdeel: isWoordjes
          ? "Woordjes"
          : isLuister
          ? "Luistervaardigheid"
          : isLees
          ? "Leesvaardigheid"
          : "Grammatica",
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

    const rows = await fetchAllMatching(() =>
      supabase
        .from("woordjes")
        .select("*")
        .eq("school", school)
        .ilike("vak", String(data.vak || "").trim())
        .ilike("leerjaar", String(data.jaar || "").trim())
        .order("id", { ascending: true })
    );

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
    await markStudentActive(school, data.code, buildLiveBezigTekst(state));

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

    const [vragenData, stappenData] = await Promise.all([
      fetchAllMatching(() =>
        supabase
          .from("grammatica")
          .select("*")
          .eq("school", school)
          .ilike("vak", String(data.vak || "").trim())
          .ilike("leerjaar", String(data.jaar || "").trim())
          .order("id", { ascending: true })
      ),
      fetchAllMatching(() =>
        supabase
          .from("grammatica_stappen")
          .select("*")
          .eq("school", school)
          .ilike("vak", String(data.vak || "").trim())
          .order("id", { ascending: true })
      )
    ]);

    const targetPeriode = String(data.periode || "").trim().toLowerCase();
    const targetOnd = (data.onderwerpen || []).map((o) => String(o).trim().toLowerCase());

    const alleVragen = (vragenData || [])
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

    const stepPlans = (stappenData || [])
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
    await markStudentActive(school, data.code, buildLiveBezigTekst(state));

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
// BATCHED LUISTERVAARDIGHEID: RONDE 1 (ALLES) -> RONDE 2 (AUDIO) -> RONDE 3 (TEKST) -> UITLEG
// ============================================================================
app.post("/api/start-luistervaardigheid", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code, false);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    const lesId = Number(data.lesId);
    if (!lesId) {
      return res.json({ ok: false, error: "Geen geldige luisterles gekozen." });
    }

    const { data: rawLes, error } = await supabase
      .from("luistervaardigheid")
      .select("*")
      .eq("school", school)
      .eq("id", lesId)
      .maybeSingle();

    if (error) throw error;
    if (!rawLes || !isActief(rawLes.actief)) {
      return res.json({ ok: false, error: "Deze luisterles is niet gevonden of niet actief." });
    }

    const les = await ensureLuisterAudio(rawLes);
    const lessonData = parseLessonData(les.lesson_data);
    const speakers = Array.isArray(lessonData.speakers) ? lessonData.speakers : [];
    const speakerNameById = new Map(speakers.map((s) => [s.id, s.name || s.id]));

    const dialogue = (Array.isArray(lessonData.dialogue) ? lessonData.dialogue : []).map((d) => ({
      id: d.id,
      speaker_id: d.speaker_id,
      speakerName: speakerNameById.get(d.speaker_id) || d.speaker_id,
      text: d.text
    }));

    const questions = Array.isArray(lessonData.questions) ? lessonData.questions : [];
    if (questions.length === 0) {
      return res.json({ ok: false, error: "Er staan nog geen vragen in deze luisterles." });
    }

    const logId = await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: "Luistervaardigheid bezig",
      vak: les.vak || data.vak,
      jaar: les.leerjaar || data.jaar,
      periode: data.periode || les.periode || "-",
      onderwerpen: les.titel,
      score: `0/${questions.length}`,
      tijdsduur: "0 sec",
      weggeklikt: 0
    });

    const state = {
      sessionId: crypto.randomUUID(),
      logId,
      school,
      code: String(data.code || "").trim(),
      naam: data.naam || "Leerling",
      vak: les.vak || data.vak,
      jaar: les.leerjaar || data.jaar,
      periode: data.periode || les.periode || "-",
      onderwerpenStr: les.titel,
      mode: "luistervaardigheid",
      richting: "",
      lesId: les.id,
      dialogue,
      items: questions,
      huidigeRonde: 1,
      ronde1Fouten: [],
      ronde2Fouten: [],
      goedNaAudioCount: 0,
      goedNaTekstCount: 0,
      foutCount: 0,
      eersteKeerGoed: 0,
      fouteItems: [],
      stappenFout: {},
      afgerond: false,
      startTijd: Date.now(),
      weggeklikt: 0
    };

    saveSession(state);
    await markStudentActive(school, data.code, buildLiveBezigTekst(state));

    const veiligeVragen = questions.map((q) => ({
      id: q.id,
      question: q.question,
      options: q.options
    }));

    return res.json({
      ok: true,
      sessionId: state.sessionId,
      sessionToken: buildCompactStateToken(state),
      titel: les.titel,
      cefr: les.cefr_level || "",
      fullAudioUrl: les.full_audio_url,
      questions: veiligeVragen
    });
  } catch (err) {
    console.error("Start luistervaardigheid fout:", err);
    return res.status(500).json({
      ok: false,
      error: "Kon de luisterles of audio niet voorbereiden: " + err.message
    });
  }
});

app.post("/api/luister-ronde1", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "luistervaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    if (typeof data.weggeklikt === "number") {
      state.weggeklikt = Math.max(state.weggeklikt || 0, data.weggeklikt);
    }

    const answers = data.answers || {};
    state.eersteKeerGoed = 0;
    state.ronde1Fouten = [];
    state.fouteItems = [];

    const resultaten = {};
    for (const q of state.items) {
      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = { goed: isGoed };

      if (isGoed) {
        state.eersteKeerGoed += 1;
      } else {
        state.ronde1Fouten.push(q.id);
        const gekozenTekst =
          gekozenIdx >= 0 && Array.isArray(q.options) && q.options[gekozenIdx]
            ? q.options[gekozenIdx]
            : "Geen antwoord";
        state.fouteItems.push({
          id: q.id,
          vraag: `Vraag ${q.id}: ${q.question}`,
          eersteFout: gekozenTekst
        });
      }
    }

    state.huidigeRonde = 2;

    if (state.ronde1Fouten.length === 0) {
      state.afgerond = true;
      await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
      await updateLogboekSessie(state, data.duurSeconden, true);
      saveSession(state);

      return res.json({
        ok: true,
        alleGoed: true,
        eersteKeerGoed: state.eersteKeerGoed,
        totaalVragen: state.items.length,
        resultaten,
        sessionToken: buildCompactStateToken(state)
      });
    }

    await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
    await updateLogboekSessie(state, data.duurSeconden, false);
    saveSession(state);

    const fouteVragenMetAudio = state.ronde1Fouten.map((id) => {
      const q = state.items.find((item) => item.id === id);
      return {
        id: q.id,
        question: q.question,
        options: q.options,
        hintAudioUrl: q.hint_audio_url || null
      };
    });

    return res.json({
      ok: true,
      alleGoed: false,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      fouteVragen: fouteVragenMetAudio,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Ronde 1 fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/luister-ronde2", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "luistervaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    const answers = data.answers || {};
    state.ronde2Fouten = [];
    state.goedNaAudioCount = 0;

    const resultaten = {};
    for (const qId of state.ronde1Fouten) {
      const q = state.items.find((item) => item.id === qId);
      if (!q) continue;

      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = { goed: isGoed };

      if (isGoed) {
        state.goedNaAudioCount += 1;
      } else {
        state.ronde2Fouten.push(q.id);
      }
    }

    state.huidigeRonde = 3;

    if (state.ronde2Fouten.length === 0) {
      state.afgerond = true;
      await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
      await updateLogboekSessie(state, data.duurSeconden, true);
      saveSession(state);

      return res.json({
        ok: true,
        alleGoed: true,
        eersteKeerGoed: state.eersteKeerGoed,
        totaalVragen: state.items.length,
        resultaten,
        sessionToken: buildCompactStateToken(state)
      });
    }

    await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
    await updateLogboekSessie(state, data.duurSeconden, false);
    saveSession(state);

    const fouteVragenMetTekst = state.ronde2Fouten.map((id) => {
      const q = state.items.find((item) => item.id === id);
      const hintLineIds = Array.isArray(q.hint_line_ids) ? q.hint_line_ids : [];
      const hintLines = hintLineIds
        .map((lid) => (state.dialogue || []).find((d) => d.id === lid))
        .filter(Boolean)
        .map((d) => ({
          id: d.id,
          speakerName: d.speakerName || d.speaker_id,
          text: d.text
        }));

      return {
        id: q.id,
        question: q.question,
        options: q.options,
        hintLines,
        highlightSnippets: Array.isArray(q.highlight_snippets) ? q.highlight_snippets : []
      };
    });

    return res.json({
      ok: true,
      alleGoed: false,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      fouteVragen: fouteVragenMetTekst,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Ronde 2 fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/luister-ronde3", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "luistervaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    const answers = data.answers || {};
    state.goedNaTekstCount = 0;
    state.foutCount = 0;

    const resultaten = {};
    for (const qId of state.ronde2Fouten) {
      const q = state.items.find((item) => item.id === qId);
      if (!q) continue;

      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = {
        goed: isGoed,
        correctOptionIndex: q.correct_option_index,
        explanation: q.explanation || ""
      };

      if (isGoed) {
        state.goedNaTekstCount += 1;
      } else {
        state.foutCount += 1;
      }
    }

    state.afgerond = true;
    await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
    await updateLogboekSessie(state, data.duurSeconden, true);
    saveSession(state);

    return res.json({
      ok: true,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Ronde 3 fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// BATCHED LEESVAARDIGHEID: RONDE 1 (HELE TEKST) -> RONDE 2 (ALINEA) -> RONDE 3 (KERNZIN) -> UITLEG
// ============================================================================
app.post("/api/start-leesvaardigheid", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code, false);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    const lesId = Number(data.lesId);
    if (!lesId) {
      return res.json({ ok: false, error: "Geen geldige leesles gekozen." });
    }

    const { data: rawLes, error } = await supabase
      .from("leesvaardigheid")
      .select("*")
      .eq("school", school)
      .eq("id", lesId)
      .maybeSingle();

    if (error) throw error;
    if (!rawLes || !isActief(rawLes.actief)) {
      return res.json({ ok: false, error: "Deze leesles is niet gevonden of niet actief." });
    }

    const lessonData = parseLessonData(rawLes.lesson_data);
    const paragraphs = Array.isArray(lessonData.paragraphs)
      ? lessonData.paragraphs.map((p) => ({
          id: String(p.id || ""),
          text: String(p.text || "")
        }))
      : [];

    const questions = Array.isArray(lessonData.questions) ? lessonData.questions : [];
    if (paragraphs.length === 0 || questions.length === 0) {
      return res.json({ ok: false, error: "Er staan nog geen alinea's of vragen in deze leesles." });
    }

    const logId = await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: "Leesvaardigheid bezig",
      vak: rawLes.vak || data.vak,
      jaar: rawLes.leerjaar || data.jaar,
      periode: data.periode || rawLes.periode || "-",
      onderwerpen: rawLes.titel,
      score: `0/${questions.length}`,
      tijdsduur: "0 sec",
      weggeklikt: 0
    });

    const state = {
      sessionId: crypto.randomUUID(),
      logId,
      school,
      code: String(data.code || "").trim(),
      naam: data.naam || "Leerling",
      vak: rawLes.vak || data.vak,
      jaar: rawLes.leerjaar || data.jaar,
      periode: data.periode || rawLes.periode || "-",
      onderwerpenStr: rawLes.titel,
      mode: "leesvaardigheid",
      richting: "",
      lesId: rawLes.id,
      paragraphs,
      items: questions,
      huidigeRonde: 1,
      ronde1Fouten: [],
      ronde2Fouten: [],
      goedNaAlineaCount: 0,
      goedNaZinCount: 0,
      foutCount: 0,
      eersteKeerGoed: 0,
      fouteItems: [],
      stappenFout: {},
      afgerond: false,
      startTijd: Date.now(),
      weggeklikt: 0
    };

    saveSession(state);
    await markStudentActive(school, data.code, buildLiveBezigTekst(state));

    const veiligeVragen = questions.map((q) => ({
      id: q.id,
      question: q.question,
      options: q.options
    }));

    return res.json({
      ok: true,
      sessionId: state.sessionId,
      sessionToken: buildCompactStateToken(state),
      titel: rawLes.titel,
      cefr: rawLes.cefr_level || "",
      paragraphs,
      questions: veiligeVragen
    });
  } catch (err) {
    console.error("Start leesvaardigheid fout:", err);
    return res.status(500).json({ ok: false, error: "Kon de leesles niet starten: " + err.message });
  }
});

// RONDE 1: Hele tekst -> alle vragen in 1x nakijken -> officiële score
app.post("/api/lees-ronde1", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "leesvaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    if (typeof data.weggeklikt === "number") {
      state.weggeklikt = Math.max(state.weggeklikt || 0, data.weggeklikt);
    }

    const answers = data.answers || {};
    state.eersteKeerGoed = 0;
    state.ronde1Fouten = [];
    state.fouteItems = [];

    const resultaten = {};
    for (const q of state.items) {
      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = { goed: isGoed };

      if (isGoed) {
        state.eersteKeerGoed += 1;
      } else {
        state.ronde1Fouten.push(q.id);
        const gekozenTekst =
          gekozenIdx >= 0 && Array.isArray(q.options) && q.options[gekozenIdx]
            ? q.options[gekozenIdx]
            : "Geen antwoord";
        state.fouteItems.push({
          id: q.id,
          vraag: `Vraag ${q.id}: ${q.question}`,
          eersteFout: gekozenTekst
        });
      }
    }

    state.huidigeRonde = 2;

    if (state.ronde1Fouten.length === 0) {
      state.afgerond = true;
      await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
      await updateLogboekSessie(state, data.duurSeconden, true);
      saveSession(state);

      return res.json({
        ok: true,
        alleGoed: true,
        eersteKeerGoed: state.eersteKeerGoed,
        totaalVragen: state.items.length,
        resultaten,
        sessionToken: buildCompactStateToken(state)
      });
    }

    await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
    await updateLogboekSessie(state, data.duurSeconden, false);
    saveSession(state);

    const fouteVragenMetAlinea = state.ronde1Fouten.map((id) => {
      const q = state.items.find((item) => item.id === id);
      const hintIds = Array.isArray(q.hint_paragraph_ids) ? q.hint_paragraph_ids.map(String) : [];
      const hintParagraphs = hintIds
        .map((pid) => (state.paragraphs || []).find((p) => String(p.id) === pid))
        .filter(Boolean);

      return {
        id: q.id,
        question: q.question,
        options: q.options,
        hintParagraphs
      };
    });

    return res.json({
      ok: true,
      alleGoed: false,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      fouteVragen: fouteVragenMetAlinea,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Lees ronde 1 fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// RONDE 2: Alleen de alinea -> overgebleven foute vragen nakijken
app.post("/api/lees-ronde2", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "leesvaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    if (typeof data.weggeklikt === "number") {
      state.weggeklikt = Math.max(state.weggeklikt || 0, data.weggeklikt);
    }

    const answers = data.answers || {};
    state.ronde2Fouten = [];
    state.goedNaAlineaCount = 0;

    const resultaten = {};
    for (const qId of state.ronde1Fouten) {
      const q = state.items.find((item) => item.id === qId);
      if (!q) continue;

      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = { goed: isGoed };

      if (isGoed) {
        state.goedNaAlineaCount += 1;
      } else {
        state.ronde2Fouten.push(q.id);
      }
    }

    state.huidigeRonde = 3;

    if (state.ronde2Fouten.length === 0) {
      state.afgerond = true;
      await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
      await updateLogboekSessie(state, data.duurSeconden, true);
      saveSession(state);

      return res.json({
        ok: true,
        alleGoed: true,
        eersteKeerGoed: state.eersteKeerGoed,
        totaalVragen: state.items.length,
        resultaten,
        sessionToken: buildCompactStateToken(state)
      });
    }

    await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
    await updateLogboekSessie(state, data.duurSeconden, false);
    saveSession(state);

    const fouteVragenMetZin = state.ronde2Fouten.map((id) => {
      const q = state.items.find((item) => item.id === id);
      let hintSentence = String(
        q.highlight_snippet ||
        (Array.isArray(q.highlight_snippets) ? q.highlight_snippets.join(" ") : "")
      ).trim();

      if (!hintSentence && Array.isArray(q.hint_paragraph_ids) && q.hint_paragraph_ids.length > 0) {
        const p = (state.paragraphs || []).find((pr) => String(pr.id) === String(q.hint_paragraph_ids[0]));
        if (p) hintSentence = p.text;
      }

      return {
        id: q.id,
        question: q.question,
        options: q.options,
        hintSentence
      };
    });

    return res.json({
      ok: true,
      alleGoed: false,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      fouteVragen: fouteVragenMetZin,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Lees ronde 2 fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// RONDE 3: Alleen de kernzin -> afsluiting met goede antwoord + uitleg
app.post("/api/lees-ronde3", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const state = loadSession(data);

    if (!state || state.mode !== "leesvaardigheid" || state.school !== school) {
      return res.json({ ok: false, error: "Sessie verlopen. Kies opnieuw een oefening." });
    }

    if (typeof data.weggeklikt === "number") {
      state.weggeklikt = Math.max(state.weggeklikt || 0, data.weggeklikt);
    }

    const answers = data.answers || {};
    state.goedNaZinCount = 0;
    state.foutCount = 0;

    const resultaten = {};
    for (const qId of state.ronde2Fouten) {
      const q = state.items.find((item) => item.id === qId);
      if (!q) continue;

      const rawKeuze = answers[q.id];
      const heeftGekozen = rawKeuze !== undefined && rawKeuze !== null && rawKeuze !== "";
      const gekozenIdx = heeftGekozen ? Number(rawKeuze) : -1;
      const isGoed = Number.isInteger(gekozenIdx) && gekozenIdx >= 0 && gekozenIdx === Number(q.correct_option_index);
      resultaten[q.id] = {
        goed: isGoed,
        correctOptionIndex: q.correct_option_index,
        explanation: q.explanation || ""
      };

      if (isGoed) {
        state.goedNaZinCount += 1;
      } else {
        state.foutCount += 1;
      }
    }

    state.afgerond = true;
    await markStudentActive(state.school, state.code, "Net afgerond: " + (state.onderwerpenStr || "-"));
    await updateLogboekSessie(state, data.duurSeconden, true);
    saveSession(state);

    return res.json({
      ok: true,
      eersteKeerGoed: state.eersteKeerGoed,
      totaalVragen: state.items.length,
      resultaten,
      sessionToken: buildCompactStateToken(state)
    });
  } catch (err) {
    console.error("Lees ronde 3 fout:", err);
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

    const userMsg = String(data.userMessage || "").trim();
    const huidigItem = getHuidigItem(state);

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
          await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
        isGoed = Boolean(aiRes.data.goed ?? aiRes.data.g);
        aiBackupReactie = String(aiRes.data.reactie || "");
        aiBackupLetter = String(aiRes.data.juisteLetter || "");

        if (heeftServerAfleiders) {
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

        await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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

    // MODUS 2: GRAMMATICA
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
        await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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

    const stapIndex = Math.min(state.huidigeStap - 1, plan.stappen.length - 1);
    const huidigeStapObj = plan.stappen[stapIndex] || plan.stappen[plan.stappen.length - 1];
    const huidigeStapTekst = state.huidigeStapTekst || huidigeStapObj.vraag;
    const volgendeStapObj = stapIndex + 1 < plan.stappen.length ? plan.stappen[stapIndex + 1] : null;
    const isLaatsteStap = !volgendeStapObj;
    const dashLabel = huidigeStapObj.label || huidigeStapObj.vraag;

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

    const feedbackTekstRaw = String(huidigeStapObj.feedback || "").trim();
    const heeftVasteFeedback = Boolean(feedbackTekstRaw);
    const feedbackOpgelost = vulPlaceholdersIn(feedbackTekstRaw, state);
    const vasteFeedbackTekst =
      heeftVasteFeedback && !feedbackOpgelost.heeftOnopgelost
        ? feedbackOpgelost.tekst
        : "Kijk nog even goed naar de vraag (of typ ? als je het echt niet weet).";

    if (state.stapPoging === 1 && stapEindCheck.status === "FOUT_DIRECT" && heeftVasteFeedback) {
      const tokenDebug = logLokaalGeenTokens("Grammatica-stap-direct-fout", stapEindCheck.status);
      if (!state.inHerhaalronde) {
        state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      }
      state.stapPoging = 2;
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
        await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
        await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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

      if (!state.inHerhaalronde) {
        state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      }
      state.stapPoging = 2;
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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
      await markStudentActive(state.school, state.code, buildLiveBezigTekst(state));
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

    if (!state.inHerhaalronde && state.stapPoging === 1) {
      state.stappenFout[dashLabel] = (state.stappenFout[dashLabel] || 0) + 1;
      await updateLogboekSessie(state, data.duurSeconden, false);
    }

    const stapAntwoord = String(aiRes.data.stapAntwoord || "").trim();
    let moetOverslaan = false;
    if (stapAntwoord) {
      moetOverslaan = slaStapAntwoordOp(state, huidigeStapObj, stapAntwoord, volgendeStapObj);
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