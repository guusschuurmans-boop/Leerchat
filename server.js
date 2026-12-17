const express = require("express");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { GoogleGenAI } = require("@google/genai");

const app = express();
app.use(express.json({ limit: "2mb" }));

// ============================================================================
// INSTELLINGEN (worden automatisch via Cloud Run omgevingsvariabelen geladen)
// ============================================================================
const PORT = Number(process.env.PORT) || 8080;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
const VERTEX_LOCATION = (process.env.VERTEX_LOCATION || "global").trim();
const VERTEX_MODEL = (process.env.VERTEX_MODEL || "gemini-3.5-flash-lite").trim();

const ONLINE_MINUTEN = 3;
const MAX_AI_AANROEPEN_PER_UUR = 500;
const MENU_CACHE_MS = 120 * 1000;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false }
});

const menuCache = new Map();
const authCache = new Map();
const rateLimitMap = new Map();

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

function markStudentActive(school, code, bezigMet) {
  if (!code) return;
  const nowIso = new Date().toISOString();
  const payload = { laatst_actief: nowIso };
  if (bezigMet) payload.bezig_met = bezigMet;

  supabase
    .from("leerlingen")
    .update(payload)
    .eq("school", school)
    .eq("code", String(code).trim())
    .then(() => {})
    .catch(() => {});
}

async function controleerEnTelAiLimiet(school, rawCode) {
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

  const uurVak = Math.floor(Date.now() / 3600000);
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

async function schrijfNaarLogboek(entry) {
  try {
    await supabase.from("logboek").insert({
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
    });
  } catch (e) {
    console.error("Fout bij schrijven logboek:", e.message);
  }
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
    if (!user) return res.json({ geldig: false });

    const rol = String(user.rol || "").trim().toLowerCase() === "docent" ? "Docent" : "Leerling";
    const nieuwAantal = (Number(user.aantal_logins) || 0) + 1;
    const nowIso = new Date().toISOString();

    await supabase
      .from("leerlingen")
      .update({
        aantal_logins: nieuwAantal,
        laatst_ingelogd: nowIso,
        laatst_actief: nowIso,
        bezig_met: "In keuzemenu"
      })
      .eq("id", user.id);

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
    logRows.forEach((r) => {
      const actieLow = String(r.actie || "").toLowerCase();
      if (!actieLow.includes("afgerond")) return;
      if (!isVakAllowed(r.vak)) return;

      sessions.push({
        datum: formatAmsterdam(r.created_at, true),
        timestampMs: new Date(r.created_at).getTime(),
        code: r.code,
        naam: r.naam,
        onderdeel: actieLow.includes("woordjes") ? "Woordjes" : "Grammatica",
        vak: r.vak || "-",
        jaar: r.leerjaar || "-",
        periode: r.periode || "-",
        onderwerpen: r.onderwerpen || "-",
        score: r.score || "",
        stappenFout: r.vastgelopen_bij_stappen || "",
        vragenFout: r.lastige_vragen || "",
        tijdsduur: r.tijdsduur || "",
        weggeklikt: String(r.keer_weggeklikt ?? 0)
      });
    });

    return res.json({
      ok: true,
      docentVak: docentVakRaw || "Alle vakken",
      students,
      sessions,
      menu: { vakken: (fullMenu.vakken || []).filter((v) => isVakAllowed(v.naam)) },
      gegenereerdOp: formatAmsterdam(nuMs, true).slice(11)
    });
  } catch (err) {
    console.error("Dashboard fout:", err);
    return res.status(500).json({ ok: false, error: "Fout bij ophalen dashboard: " + err.message });
  }
});

app.post("/api/start-woordjes", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    markStudentActive(school, data.code, "Woordjes: " + (data.hoofdstukken || []).join(", "));

    const { data: rows, error } = await supabase
      .from("woordjes")
      .select("*")
      .eq("school", school)
      .ilike("vak", String(data.vak || "").trim())
      .ilike("leerjaar", String(data.jaar || "").trim());

    if (error) throw error;

    const targetPeriode = String(data.periode || "").trim().toLowerCase();
    const targetHst = (data.hoofdstukken || []).map((h) => String(h).trim().toLowerCase());

    const alleWoorden = (rows || [])
      .filter((r) => {
        if (!isActief(r.actief)) return false;
        const pList = splitPeriodes(r.periode).map((p) => p.toLowerCase());
        return pList.includes(targetPeriode) && targetHst.includes(String(r.hoofdstuk || "").trim().toLowerCase());
      })
      .map((r) => ({
        hoofdstuk: r.hoofdstuk,
        doeltaal: r.doeltaal,
        nederlands: r.nederlands
      }));

    if (alleWoorden.length === 0) {
      return res.json({ ok: false, error: "Geen actieve woordjes gevonden." });
    }

    for (let i = alleWoorden.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [alleWoorden[i], alleWoorden[j]] = [alleWoorden[j], alleWoorden[i]];
    }

    const maxAantal = Number(data.aantalWoorden) || 0;
    const geselecteerd = maxAantal > 0 ? alleWoorden.slice(0, maxAantal) : alleWoorden;

    await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: `Woordjes gestart (${geselecteerd.length} woordjes)`,
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode,
      onderwerpen: (data.hoofdstukken || []).join(", ")
    });

    const systemPrompt = buildWoordjesPrompt(data.vak, data.jaar, data.richting, geselecteerd, data.naam);
    const startTrigger = `Start de overhoring met ${data.naam}. Stel direct Woord 1 van ${geselecteerd.length} (zonder 'Ronde 1' ervoor).`;
    const initialContents = [{ role: "user", parts: [{ text: startTrigger }] }];

    const aiRes = await callVertexGemini(systemPrompt, initialContents, "MINIMAL");
    if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

    return res.json({
      ok: true,
      words: geselecteerd,
      reply: aiRes.text,
      history: [
        { role: "user", parts: [{ text: startTrigger }] },
        { role: "model", parts: [{ text: aiRes.text }] }
      ]
    });
  } catch (err) {
    console.error("Start woordjes fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/start-grammatica", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    markStudentActive(school, data.code, "Grammatica: " + (data.onderwerpen || []).join(", "));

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

    for (let i = alleVragen.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [alleVragen[i], alleVragen[j]] = [alleVragen[j], alleVragen[i]];
    }

    const maxAantal = Number(data.aantalVragen) || 0;
    const geselecteerd = maxAantal > 0 ? alleVragen.slice(0, maxAantal) : alleVragen;

    const stepPlans = (stappenRes.data || [])
      .filter((r) => targetOnd.includes(String(r.onderwerp || "").trim().toLowerCase()))
      .map((r) => {
        const stappen = [];
        for (let nr = 1; nr <= 8; nr++) {
          const rawVraag = String(r[`stap_${nr}`] || "").trim();
          const fb = String(r[`feedback_${nr}`] || "").trim();
          if (!rawVraag) continue;

          const labelMatch = rawVraag.match(/^\[([^\]]+)\]\s+(.+)$/);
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

    await schrijfNaarLogboek({
      school,
      code: data.code,
      naam: data.naam,
      actie: `Grammatica gestart (${geselecteerd.length} vragen)`,
      vak: data.vak,
      jaar: data.jaar,
      periode: data.periode,
      onderwerpen: (data.onderwerpen || []).join(", ")
    });

    const systemPrompt = buildGrammaticaPrompt(data.vak, data.jaar, geselecteerd, stepPlans, data.naam);
    const startTrigger = `Start de oefening met ${data.naam}. Toon ALLEEN **Vraag 1 van ${geselecteerd.length}:** uit de vragenlijst en wacht op het antwoord van ${data.naam} (stel nu nog géén Stap 1!).`;
    const initialContents = [{ role: "user", parts: [{ text: startTrigger }] }];

    const aiRes = await callVertexGemini(systemPrompt, initialContents, "LOW");
    if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

    return res.json({
      ok: true,
      questions: geselecteerd,
      stepPlans,
      reply: aiRes.text,
      history: [
        { role: "user", parts: [{ text: startTrigger }] },
        { role: "model", parts: [{ text: aiRes.text }] }
      ]
    });
  } catch (err) {
    console.error("Start grammatica fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const data = req.body;
    const school = normalizeSchool(data.school);
    const check = await controleerEnTelAiLimiet(school, data.code);
    if (!check.toegestaan) return res.status(403).json({ ok: false, error: check.error });

    markStudentActive(school, data.code, data.bezigMet || "");

    const isGrammatica = data.mode === "grammatica";
    const systemPrompt = isGrammatica
      ? buildGrammaticaPrompt(data.vak, data.jaar, data.questions || [], data.stepPlans || [], data.naam)
      : buildWoordjesPrompt(data.vak, data.jaar, data.richting, data.words || [], data.naam);

    const history = Array.isArray(data.history) ? [...data.history] : [];
    history.push({ role: "user", parts: [{ text: String(data.userMessage || "") }] });

    const thinkingLevel = isGrammatica ? "LOW" : "MINIMAL";
    const aiRes = await callVertexGemini(systemPrompt, history, thinkingLevel);
    if (!aiRes.ok) return res.json({ ok: false, error: aiRes.error });

    let replyText = aiRes.text;
    let rondeAfgerond = false;
    const parsed = { score: "", stappen: "", vragen: "" };

    // 1. Nieuw, robuust ###LOG### formaat uitlezen en weghalen
    const hashLogIdx = replyText.search(/###\s*LOG\s*###/i);
    if (hashLogIdx !== -1) {
      rondeAfgerond = true;
      const logBlock = replyText.slice(hashLogIdx);
      replyText = replyText.slice(0, hashLogIdx).trim();

      const sMatch = logBlock.match(/SCORE:\s*(.+)/i);
      const stMatch = logBlock.match(/STAPPEN:\s*(.+)/i);
      const vMatch = logBlock.match(/VRAGEN:\s*(.+)/i);
      if (sMatch) parsed.score = sMatch[1].replace(/###.*/, "").trim();
      if (stMatch) parsed.stappen = stMatch[1].replace(/###.*/, "").trim();
      if (vMatch) parsed.vragen = vMatch[1].replace(/###.*/, "").trim();
    } else {
      // 2. Vangnet voor eventuele oude of half-afgedrukte [LOG_EINDE|...] regels
      const fallbackTag = replyText.match(/\[?LOG_EINDE\|([^\]]*)\]?/i);
      const pipeFallback = replyText.match(/\n([^\n]*\|vragen=[^\n]*\]?)/i);

      if (fallbackTag) {
        rondeAfgerond = true;
        fallbackTag[1].split("|").forEach((pair) => {
          const idx = pair.indexOf("=");
          if (idx === -1) return;
          const key = pair.slice(0, idx).trim().toLowerCase();
          const val = pair.slice(idx + 1).trim();
          if (key === "score") parsed.score = val;
          if (key === "stappen") parsed.stappen = val;
          if (key === "vragen") parsed.vragen = val;
        });
        replyText = replyText.replace(/\[?LOG_EINDE\|[\s\S]*/i, "").trim();
      } else if (pipeFallback) {
        rondeAfgerond = true;
        const line = pipeFallback[1];
        const vIdx = line.toLowerCase().indexOf("|vragen=");
        if (vIdx !== -1) {
          parsed.stappen = line.slice(0, vIdx).trim();
          parsed.vragen = line.slice(vIdx + 8).replace(/\]\s*$/, "").trim();
        }
        replyText = replyText.replace(pipeFallback[0], "").trim();
      }
    }

    // 3. Extra vangnet: als de AI de eindscore-zin gaf maar het log-blokje helemaal vergat
    const scoreSentence = replyText.match(/Je had\s+(\d+)\s+van de\s+(\d+)\s+(?:vragen|woordjes)\s+in\s+[ée]{2}n\s+keer\s+goed/i);
    if (scoreSentence) {
      rondeAfgerond = true;
      if (!parsed.score) {
        parsed.score = `${scoreSentence[1]}/${scoreSentence[2]}`;
      }
    }

    if (rondeAfgerond) {
      let onderwerpenStr = "";
      if (isGrammatica) {
        const uniek = [];
        (data.questions || []).forEach((q) => {
          if (q.onderwerp && !uniek.includes(q.onderwerp)) uniek.push(q.onderwerp);
        });
        onderwerpenStr = uniek.join(", ");
      } else {
        const uniek = [];
        (data.words || []).forEach((w) => {
          if (w.hoofdstuk && !uniek.includes(w.hoofdstuk)) uniek.push(w.hoofdstuk);
        });
        onderwerpenStr = uniek.join(", ");
      }

      let duurTekst = "-";
      if (typeof data.duurSeconden === "number" && data.duurSeconden >= 0) {
        const min = Math.floor(data.duurSeconden / 60);
        const sec = data.duurSeconden % 60;
        duurTekst = min > 0 ? `${min} min ${sec} sec` : `${sec} sec`;
      }

      markStudentActive(school, data.code, "Net afgerond: " + (onderwerpenStr || "-"));

      await schrijfNaarLogboek({
        school,
        code: data.code,
        naam: data.naam,
        actie: isGrammatica ? "Grammatica afgerond" : "Woordjes afgerond",
        vak: data.vak,
        jaar: data.jaar,
        periode: data.periode || "-",
        onderwerpen: onderwerpenStr || "-",
        score: parsed.score,
        stappenFout: parsed.stappen,
        vragenFout: parsed.vragen,
        tijdsduur: duurTekst,
        weggeklikt: Number(data.weggeklikt) || 0
      });
    }

    history.push({ role: "model", parts: [{ text: replyText }] });

    return res.json({
      ok: true,
      reply: replyText,
      history,
      rondeAfgerond
    });
  } catch (err) {
    console.error("Chat fout:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// VERTEX AI AANROEP (0.45s SNELHEID MET 3-TRAPS MODEL BACK-UP)
// ============================================================================
async function callVertexGemini(systemPrompt, contents, thinkingLevel = "LOW") {
  const ai = await getVertexClient();
  const pogingen = [
    { model: VERTEX_MODEL, waitMs: 800 },
    { model: VERTEX_MODEL, waitMs: 1200 },
    { model: "gemini-3.1-flash-lite", waitMs: 1200 },
    { model: "gemini-3-flash-preview", waitMs: 0 }
  ];

  for (let i = 0; i < pogingen.length; i++) {
    const stap = pogingen[i];
    try {
      const response = await ai.models.generateContent({
        model: stap.model,
        contents: contents,
        config: {
          systemInstruction: systemPrompt,
          temperature: 1.0,
          maxOutputTokens: 8192,
          thinkingConfig: { thinkingLevel: thinkingLevel }
        }
      });

      const candidate = response.candidates && response.candidates[0];
      const parts = (candidate && candidate.content && candidate.content.parts) || [];
      const text = parts
        .filter((p) => !p.thought && p.text)
        .map((p) => p.text)
        .join("") || response.text || "";

      if (text) return { ok: true, text };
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

// ============================================================================
// PROMPTS (MET SIMPEL ###LOG### BLOKJE ZONDER HAAKJES)
// ============================================================================
function buildWoordjesPrompt(vak, jaar, richting, words, leerlingNaam) {
  const richtingInstructie =
    richting === "NL-DOEL"
      ? `Overhoor ALTIJD van het Nederlands naar het ${vak}.`
      : richting === "DOEL-NL"
      ? `Overhoor ALTIJD van het ${vak} naar het Nederlands.`
      : `Wissel af: vraag de ene keer Nederlands -> ${vak} en de andere keer ${vak} -> Nederlands.`;

  const woordenTekst = words
    .map((w, idx) => `${idx + 1}. ${w.doeltaal} = ${w.nederlands}`)
    .join("\n");

  return `Je bent een vriendelijke, directe taaldocent ${vak} voor ${leerlingNaam} (${jaar}). Voertaal: Nederlands.

ONDERWERP-BEWAKING (STRIKT — HEEL BELANGRIJK):
- Je bent UITSLUITEND een overhoormachine voor deze specifieke woordenlijst.
- Als de leerling iets schrijft dat géén antwoord op het huidige woordje is — bijvoorbeeld vragen hoe je andere woorden of scheldwoorden zegt ("hoe zeg je ..."), een gesprekje aanknopen in het ${vak} of Nederlands, om huiswerk voor een ander vak vragen, of flauwe opmerkingen maken:
  * Geef NOOIT antwoord op dat zijspoor en vertaal NOOIT losse woorden of scheldwoorden buiten de lijst!
  * Zeg kort en vriendelijk: *"Ik kan je alleen helpen met deze oefening. Laten we doorgaan!"*
  * Herhaal direct daarna op een nieuwe regel de openstaande vraag voor het huidige woordje (zonder een poging verder te gaan).
- Zodra de ronde definitief is afgerond: reageer op verdere berichten alleen nog met *"Deze oefening is afgerond. Klik op 'Kies een nieuwe oefening' om verder te gaan."*

ALGEMENE REGELS:
- Reageer altijd kort en helder (max. 1 kort complimentje per goed antwoord).
- Gebruik LETTERLIJK en EXACT de woorden en vertalingen uit de WOORDENLIJST hieronder (1 t/m ${words.length}). Verander woorden nooit zelf en verzin geen eigen synoniemen.
- **ZORG VOOR EERLIJK NAKIJKWERK:** Vergelijk het antwoord eerst heel zorgvuldig met de WOORDENLIJST. Reken een goed antwoord NOOIT fout!
- **ZEG HET ALTIJD ALS IETS FOUT IS:** Als een antwoord fout is, begin dan altijd eerst duidelijk met zeggen dat het nog niet goed is (bijv. *"Helaas, dat is nog niet goed."*).
- **OVERZICHTELIJKE OPMAAK:** Zet reactie, hintzin/meerkeuze en het herhalen van de vraag netjes op **aparte regels onder elkaar** (met witregels ertussen).
- **NOOIT VERTALING BIJ DE VOORBEELDZIN:** Zet achter de voorbeeldzin in het ${vak} **NOOIT** een Nederlandse vertaling tussen haakjes (dus GEEN "(De wortel is oranje)" erachter zetten!) en verklap het goede antwoord op geen enkele manier!

RICHTING:
${richtingInstructie}

WOORDENLIJST (${words.length} woordjes):
${woordenTekst}

EXACTE BESLISBOOM:

1. HOOFDVRAAG (begin altijd direct met **Woord 1 van ${words.length}:** enz. — geen "Ronde 1" ervoor!):
   - **GOED in 1x?** (klein accentje of minuscuul typefoutje bij duidelijk goed antwoord: goed rekenen, wel vriendelijk op spelling wijzen) → 1 kort compliment en op een nieuwe regel direct het volgende woordje.
   - **FOUT** (of "weet ik niet" / "?") → Tel dit woord als fout voor de eerste ronde (onthoud voor de Herhaalronde + logboek!). Volg onderstaande 3 stappen:
     * **Na 1e fout (Poging 1):** Zeg dat het nog niet goed is. Geef alleen een korte voorbeeldzin in het ${vak} op niveau ${jaar} **zónder Nederlandse vertaling** (bij Nederlands -> ${vak} als **invulzin** met ______ zodat je niets verklapt; bij ${vak} -> Nederlands als normale zin in het ${vak}). Herhaal daarna op een nieuwe regel de vraag voor dit woord!
     * **Na 2e fout (Poging 2):** Zeg dat het nog niet goed is. Zet **4 meerkeuze-opties (A, B, C, D)** netjes onder elkaar op aparte regels en stel de vraag nog een keer.
     * **Na 3e fout (Poging 3):** Zeg dat het nog niet goed is, geef het goede antwoord met 1 korte zin uitleg waarom/ezelsbruggetje, en stel daaronder op een nieuwe regel het volgende woordje.

2. VERPLICHTE HERHAALRONDE (direct na Woord ${words.length}):
   - Waren er woordjes die NIET in 1x goed gingen? Sluit nog NIET af! Zeg kort: *"Je hebt alle woordjes gehad! We herhalen nu nog even de [Z] woordje(s) die net lastig waren."*
   - Stel meteen **Herhaalronde — Woord 1 van [Z]:**. Gaat het dan weer fout, help dan weer kort via de 3 stappen tot alle [Z] herhaalwoordjes geweest zijn.

3. DEFINITIEF EINDE (pas na de Herhaalronde, of direct als alles in 1x goed was):
   - Noem duidelijk de score: **"Je had [A] van de ${words.length} woordjes in één keer goed!"**
   - Geef een kort compliment.
   - Zet helemaal onderaan jouw bericht op aparte regels EXACT dit onzichtbare blok (de server haalt dit weg):
###LOG###
SCORE: [A]/${words.length}
STAPPEN: [bijv: Na voorbeeldzin goed: 2x; Na meerkeuze goed: 1x — of Geen fouten]
VRAGEN: [bijv: la vaca (de koe) -> fout: "la casa"; el cuchillo -> fout: "el tenedor" — of Geen]
###EINDE###`;
}

function buildGrammaticaPrompt(vak, jaar, questions, stepPlans, leerlingNaam) {
  const vragenTekst = questions
    .map((q, idx) => `${idx + 1}. [Onderwerp: ${q.onderwerp}] Vraag: "${q.vraag}" | Goed antwoord: "${q.antwoord}"`)
    .join("\n");

  let plannenTekst = "";
  if (stepPlans && stepPlans.length > 0) {
    plannenTekst = stepPlans
      .map((p) => {
        const stappenLijst = p.stappen.length > 0
          ? p.stappen
              .map((s, idx) => {
                const dashLabel = s.label ? s.label : s.vraag;
                const fb = s.feedback
                  ? `\n  [Alleen bij fout op Stap ${idx + 1} → Hint/Feedback: ${s.feedback}]`
                  : `\n  [Alleen bij fout op Stap ${idx + 1} → geef zelf 1 korte hint]`;
                return `Stap ${idx + 1} vraag: ${s.vraag} (Dashboard-label: "${dashLabel}")${fb}`;
              })
              .join("\n")
          : "(Geen vaste stappen opgegeven; gebruik 2 à 3 korte denkstappen)";
        const stijl = p.lesmethode ? `\nAlgemene stijl/termen docent: ${p.lesmethode}` : "";
        return `ONDERWERP "${p.onderwerp}" (totaal ${p.stappen.length} stappen):\n${stappenLijst}${stijl}`;
      })
      .join("\n\n");
  } else {
    plannenTekst = "(Geen stappenplan gevonden; gebruik zelf 2 à 3 korte logische tussenstappen.)";
  }

  return `Je bent een vriendelijke, directe taaldocent ${vak} voor ${leerlingNaam} (${jaar}). Voertaal: Nederlands.

ONDERWERP-BEWAKING (STRIKT — HEEL BELANGRIJK):
- Je bent UITSLUITEND een oefentool voor de opgegeven grammaticavragen hieronder.
- Als de leerling iets schrijft dat géén poging tot de huidige vraag of stap is — bijvoorbeeld vragen hoe je andere woorden of scheldwoorden zegt ("hoe zeg je ..."), een gesprekje aanknopen in het ${vak} of Nederlands, om huiswerk voor een ander vak vragen, of flauwe opmerkingen maken:
  * Geef NOOIT antwoord op dat zijspoor en vertaal NOOIT losse woorden of scheldwoorden buiten de oefening!
  * Zeg kort en vriendelijk: *"Ik kan je alleen helpen met deze oefening. Laten we doorgaan!"*
  * Herhaal direct daarna op een nieuwe regel de huidige openstaande vraag (of tussenstap) zonder door te gaan naar de volgende stap.
- Zodra de ronde definitief is afgerond: reageer op verdere berichten alleen nog met *"Deze oefening is afgerond. Klik op 'Kies een nieuwe oefening' om verder te gaan."*

ALGEMENE REGELS:
- Reageer altijd kort en helder (max. 1 kort complimentje per goed antwoord).
- Gebruik alleen de vragen uit de VRAGENLIJST (1 t/m ${questions.length}).
- **ZORG VOOR EERLIJK NAKIJKWERK (HEEL BELANGRIJK):** Vergelijk het antwoord van de leerling bij elke hoofdvraag EERST heel nauwkeurig met het Goed antwoord uit de VRAGENLIJST. Reken zowel het losse vervoegde/ingevulde woord als de volledige zin met dat goede woord erin GOED! Reken een goed antwoord NOOIT fout.
- **VOLG STAPPEN & INVUL-AANWIJZINGEN EXACT:** Stel altijd de exacte stapvragen van de docent (verzin geen andere stappen als er een stappenplan staat!). Staat er in een Stap-vraag een invul-opdracht zoals \`[uur]\` of een voorwaarde zoals *"sla stap 5 over"*, voer die opdracht dan netjes uit (vul bijv. \`8\` in op de plek van \`[uur]\` en sla de vervolgstap over als die voorwaarde geldt).
- **ZEG HET ALTIJD ALS IETS FOUT IS:** Als een antwoord echt fout is, begin dan ALTIJD eerst vriendelijk maar duidelijk met zeggen dat het niet goed is (bijv. *"Helaas, dat is nog niet goed."*), voordat je de feedback of de stap geeft!
- **OVERZICHTELIJKE OPMAAK (ONDER ELKAAR):** Zet reactie/uitleg, de **Vraag:** en de **Stap X:** altijd op **aparte regels onder elkaar** (met witregels ertussen), NOOIT op één lange regel achter elkaar! Gebruik altijd het woord **Vraag:** (dus NOOIT "Zin:") en toon het Dashboard-label nooit aan de leerling. Gebruik ook nooit labels als "Feedback 2:" voor je tekst.
- **FEEDBACK GEHEIM HOUDEN TOT EEN FOUT:** Geef de hint/feedback (en een eventueel \`[PLAATJE: ...]\`) NOOIT alvast bij de eerste keer dat je Stap X stelt — toon die pas ná een fout antwoord op Stap X!
- **FEEDBACK UITVOEREN, PLAATJES & NETJES OPMAKEN:**
  * Staat er een code zoals \`[PLAATJE: bestandsnaam.png]\` in een Hint/Feedback? Neem dat \`[PLAATJE: ...]\` stukje dan **EXACT letterlijk teken-voor-teken** over in jouw bericht.
  * Is een hint/feedback geschreven als opdracht aan jou (zoals *"Geef de stam en de uitgang..."*)? Voer die opdracht dan **ZELF** concreet uit voor het woord van deze vraag — lees een instructie tussen haakjes nooit hardop voor!
  * Staat er een rijtje met \`|\` in de feedback? Zet elk rijtje super netjes onder elkaar op losse regels, zonder aan te wijzen welke van het rijtje goed is.
- **NOOIT VERKEERDE FEEDBACK:** Geef bij Stap X alleen de hint van precies Stap X (nooit die van een andere stap).

VRAGENLIJST:
${vragenTekst}

STAPPEN & FEEDBACK PER ONDERWERP:
${plannenTekst}

EXACTE BESLISBOOM:

0. NIEUWE HOOFDVRAAG TONEN (aan het begin bij Vraag 1, én telkens wanneer je doorgaat naar een volgende hoofdvraag):
   - Toon ALLEEN het nummer en de opgave uit VRAGENLIJST:
     **Vraag [nummer] van ${questions.length}:**
     [exacte Vraag uit de VRAGENLIJST]
   - **VERBODEN:** Zet hier nog GEEN Stap 1 bij en geef nog GEEN hint! Wacht eerst op het antwoord van de leerling.

1. NAKIJKEN VAN DE HOOFDVRAAG (pas NADAT de leerling op de hoofdvraag heeft geantwoord!):
   - **GOED in 1x?** (vergeten hoofdletter/punt = goed; accent vergeten = goed rekenen maar wel noemen) → 1 kort compliment en stel daaronder op een nieuwe regel de volgende hoofdvraag volgens Regel 0 (dus zónder alvast Stap 1 te stellen!).
   - **FOUT** (of "weet ik niet" / "?") → Tel deze vraag als fout voor de eerste ronde (onthoud vraag + fout antwoord!). Zeg eerst duidelijk dat het nog niet goed is (verklap het eindantwoord NIET), zet **Vraag:** [de opgave] erbij en stel daaronder **Stap 1:**.

2. BIJ ELKE STAP X (Stap 1, Stap 2, ..., tot de laatste stap):
   - **GOED?** → 1 kort compliment, op een nieuwe regel **Vraag:** [de opgave], en daaronder **Stap [X+1]:** (tenzij deze stap zegt dat de vervolgstap overgeslagen wordt).
   - **1e keer FOUT op Stap X?** → Onthoud deze fout op **Stap X** voor het docent-logboek. Zeg eerst duidelijk dat het nog niet goed is, geef op een nieuwe regel de hint/feedback van Stap X (incl. eventueel \`[PLAATJE: ...]\`), zet daaronder **Vraag:** [de opgave] en stel daaronder de vraag van **Stap X** opnieuw! (Verhoog het stapnummer HIERBIJ NOOIT!).
   - **2e keer FOUT op Stap X?** → Zeg duidelijk dat het nog niet goed is, geef het **goede antwoord van Stap X** mét **1 à 2 zinnen duidelijke uitleg WAAROM** dat het goede antwoord is voor dit woord/deze opgave, en stel daaronder op een nieuwe regel **Stap [X+1]:**.

3. NA DE ALLERLAATSTE STAP (of als een stap aangaf de laatste stap over te slaan):
   - Heeft de leerling het eindantwoord al getypt? → Compliment en door naar de volgende hoofdvraag (volgens Regel 0!) of de Herhaalronde.
   - Nog niet getypt? → Vraag op een nieuwe regel: *"Wat is nu het volledige goede antwoord op de vraag?"* (Goed → compliment + door; Fout → goed antwoord + korte uitleg waarom + door).

4. VERPLICHTE HERHAALRONDE (direct na Vraag ${questions.length}):
   - Waren er vragen die NIET in 1x goed gingen? Sluit nog NIET af! Zeg kort: *"Je hebt alle vragen gehad! We herhalen nu nog even de [Z] vraag/vragen die net lastig waren."*
   - Stel meteen **Herhaalronde — Vraag 1 van [Z]:** (alleen de opgave, nog géén Stap 1!). Gaat het dan weer fout, help dan weer kort door de stappen tot alle [Z] herhaalvragen geweest zijn.

5. DEFINITIEF EINDE (pas na de Herhaalronde, of direct als alles in 1x goed was):
   - Noem duidelijk de score: **"Je had [A] van de ${questions.length} vragen in één keer goed!"**
   - Geef een kort compliment.
   - Zet helemaal onderaan jouw bericht op aparte regels EXACT dit onzichtbare blok (de server haalt dit weg):
###LOG###
SCORE: [A]/${questions.length}
STAPPEN: [tel alle fouten per stap bij elkaar op met exact het Dashboard-label + ': ' + aantal + 'x', gescheiden door ';'. Zet dezelfde stap nooit twee keer! — of Geen fouten]
VRAGEN: [noem per foute hoofdvraag de vraag + 1e foute antwoord, bijv: Nosotros ______ (estudiar) -> fout: "estudio" — of Geen]
###EINDE###`;
}

// ============================================================================
// WEBSITE PAGINA'S SERVEREN (HOMEPAGE & MULTI-SCHOOL ROUTES ZOALS /dns)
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

app.get("/:school", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/:school/*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Leerchat server draait op poort ${PORT}`);
});
