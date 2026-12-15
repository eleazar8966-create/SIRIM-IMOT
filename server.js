import express from "express";
import { YemotRouter } from "yemot-router2";
import fs from "node:fs";
import crypto from "node:crypto";

// ---------- הגדרות ----------

const TOKEN = process.env.YEMOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const MUSIC_SITE = "https://yt.yoredtube.duckdns.org";
const SONG_EXT = (process.env.SONG_EXT || "/2/50").replace(/\/$/, "");
const BACK_EXT = process.env.BACK_EXT || "/2";

const BLOCK = (process.env.BLOCK_WORDS || "")
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

const MAX_OPTIONS = 5;
const CACHE_FILE = "/tmp/songs-cache.json";

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- טיפול בשגיאות ----------

function errorText(error) {
  if (error instanceof Error) {
    return error.stack || `${error.name}: ${error.message}`;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

process.on("unhandledRejection", error => {
  console.error("UNHANDLED REJECTION:", errorText(error));
});

process.on("uncaughtException", error => {
  console.error("UNCAUGHT EXCEPTION:", errorText(error));
  process.exit(1);
});

// ---------- ניקוי טקסט להקראה ----------

const say = s => String(s || "")
  .replace(/&amp;/gi, " ")
  .replace(/\s&\s/g, " עם ")
  .replace(/[^\u0590-\u05FFa-zA-Z0-9 ]/g, " ")
  .replace(/\s+/g, " ")
  .trim();

// להקראה: רק החלק שלפני "|" (בדרך כלל העברי), ואם ריק - כל הכותרת
const sayTitle = title => say(String(title || "").split("|")[0]) || say(title);

let have = new Set();

try {
  have = new Set(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")));
} catch {}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify([...have]));
  } catch (error) {
    console.error("Cache save error:", errorText(error));
  }
}

// ---------- הקלטה ותמלול ----------

async function downloadRecording(recordPath) {
  let path = String(recordPath || "").trim();

  if (!path) {
    throw new Error("לא התקבל נתיב הקלטה");
  }

  if (!path.startsWith("ivr2:")) {
    path = "ivr2:/" + path.replace(/^\/+/, "");
  }

  const params = new URLSearchParams({ token: TOKEN, path });

  const response = await fetch(
    "https://www.call2all.co.il/ym/api/DownloadFile?" + params
  );

  if (!response.ok) {
    throw new Error("שגיאה בהורדת ההקלטה: " + response.status);
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length) {
    throw new Error("הקלטה ריקה");
  }

  return buffer;
}

async function transcribeWithGemini(audio) {
  if (!GEMINI_API_KEY) {
    throw new Error("חסר GEMINI_API_KEY");
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            {
              text:
                "אתה מומחה לתמלול בקשות חיפוש בעברית. " +
                "המתקשר אומר שם של זמר, שם של שיר או מילים מתוך שם שיר. " +
                "חשוב במיוחד לדייק בשמות פרטיים, שמות משפחה ושמות שירים. " +
                "אל תחליף שם שנשמע לא מוכר במילה עברית מוכרת יותר. " +
                "אל תתקן שמות לפי ניחוש. " +
                "שמור על המילים כפי שנשמעו, וכתוב אותן בעברית. " +
                "החזר רק את התמלול, בלי הסברים ובלי סימני פיסוק. " +
                "אם לא נשמע דיבור ברור, החזר ריק."
            },
            {
              inlineData: {
                mimeType: "audio/wav",
                data: audio.toString("base64")
              }
            }
          ]
        }],
        generationConfig: { temperature: 0 }
      })
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      "Gemini " + response.status + " " +
      JSON.stringify(result).slice(0, 500)
    );
  }

  return (result.candidates?.[0]?.content?.parts || [])
    .map(p => p.text || "")
    .join(" ")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

async function recordAndTranscribe(call) {
  const fileName = "stt" + Date.now() +
    crypto.randomBytes(3).toString("hex");

  const recordPath = await call.read(
    [{
      type: "text",
      data: "אמור את שם השיר או שם הזמר, ובסיום הקש סולמית"
    }],
    "record",
    {
      file_name: fileName,
      no_confirm_menu: false,
      min_length: 1,
      max_length: 8
    }
  );

  console.log("Recording:", recordPath);

  const audio = await downloadRecording(recordPath);
  console.log("Recording downloaded:", audio.length, "bytes");

  const transcript = await transcribeWithGemini(audio);

  console.log("Transcript:", transcript);

  return transcript;
}

// ---------- חיפוש באתר ----------

async function searchSongs(query) {
  const url = MUSIC_SITE + "/api/search?q=" +
    encodeURIComponent(query);

  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    throw new Error("שגיאת חיפוש: " + response.status);
  }

  const data = await response.json();

  // מציג ב-Render את התוצאה המקורית של השיר הראשון
  console.log(
    "RAW SONG SEARCH:",
    JSON.stringify(data.results?.[0] ?? data).slice(0, 5000)
  );

  if (!data.ok || !Array.isArray(data.results)) {
    return [];
  }

  return data.results
    .filter(item => item.id && item.title)
    .filter(item => !BLOCK.some(word =>
      (item.title + " " + (item.channel || "")).includes(word)
    ))
    .slice(0, MAX_OPTIONS)
    .map(item => ({
      id: String(item.id),
      title: item.title,
      channel: item.channel || "",
      duration: item.duration || "",
      mp3: item.download_url || item.mp3 || item.url || ""
    }));
}

// ---------- יצירת קישורי הורדה ----------

function hebrewSlug(text) {
  const map = {
    "א":"a","ב":"b","ג":"g","ד":"d","ה":"h","ו":"v","ז":"z",
    "ח":"ch","ט":"t","י":"y","כ":"k","ך":"k","ל":"l",
    "מ":"m","ם":"m","נ":"n","ן":"n","ס":"s","ע":"",
    "פ":"p","ף":"p","צ":"ts","ץ":"ts","ק":"k","ר":"r",
    "ש":"sh","ת":"t"
  };

  return String(text || "")
    .toLowerCase()
    .split("")
    .map(c => map[c] !== undefined ? map[c] : c)
    .join("")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// ניחוש (לא מאומת) של שם הקובץ, משמש רק כגיבוי
function makeDownloadUrl(item) {
  const parts = String(item.title).split("|");
  const hebrew = hebrewSlug(parts[0]);

  const english = parts.length > 1
    ? parts.slice(1).join(" ")
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
    : "";

  const slug = [hebrew, english].filter(Boolean).join("_");

  return `${MUSIC_SITE}/dl/${item.id}_mp3/${slug}_${item.id.slice(0, 4)}.mp3`;
}

// רשימת כתובות לנסות, לפי סדר: קישור מהאתר, ניחוש, ואז x.mp3
function downloadCandidates(item) {
  const list = [];

  if (item.mp3) {
    list.push(item.mp3.startsWith("http") ? item.mp3 : MUSIC_SITE + item.mp3);
  }

  list.push(makeDownloadUrl(item));
  list.push(`${MUSIC_SITE}/dl/${item.id}_mp3/x.mp3`);

  return [...new Set(list)];
}

async function fetchMp3(item) {
  let lastError;

  for (const url of downloadCandidates(item)) {
    try {
      console.log("Trying MP3 URL:", url);

      const r = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(120000)
      });

      const type = r.headers.get("content-type") || "";

      if (!r.ok) {
        lastError = new Error(`HTTP ${r.status} ${url}`);
        console.error("MP3 try failed:", lastError.message);
        continue;
      }

      if (type.includes("text/html")) {
        lastError = new Error("HTML instead of MP3: " + url);
        console.error("MP3 try failed:", lastError.message);
        continue;
      }

      const buf = Buffer.from(await r.arrayBuffer());

      if (buf.length < 10000) {
        lastError = new Error(`Too small (${buf.length} bytes): ${url}`);
        console.error("MP3 try failed:", lastError.message);
        continue;
      }

      console.log("MP3 ok:", url, buf.length, "bytes");
      return buf;

    } catch (e) {
      lastError = e;
      console.error("MP3 try error:", errorText(e));
    }
  }

  throw lastError || new Error("No download candidates");
}

// ---------- העלאה לימות ----------

const nameOf = item =>
  "s" + crypto.createHash("md5")
    .update(item.id)
    .digest("hex")
    .slice(0, 10);

async function upload(buffer, name) {
  const form = new FormData();

  form.append("token", TOKEN);
  form.append(
    "path",
    `ivr2:${SONG_EXT.replace(/^\//, "")}/${name}.wav`
  );
  form.append("convertAudio", "1");

  form.append(
    "file",
    new Blob([buffer], { type: "audio/mpeg" }),
    name + ".mp3"
  );

  const response = await fetch(
    "https://www.call2all.co.il/ym/api/UploadFile",
    {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120000)
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.responseStatus !== "OK") {
    throw new Error(
      "שגיאת העלאה לימות: " + JSON.stringify(result)
    );
  }

  console.log("Upload OK:", name, "duration:", result.duration);
}

const jobs = new Map();
const failed = new Map();

function ensure(item) {
  const name = nameOf(item);

  if (have.has(name)) {
    return { name, done: Promise.resolve() };
  }

  if (!jobs.has(name)) {
    failed.delete(name);

    const promise = (async () => {
      try {
        const buffer = await fetchMp3(item);

        await upload(buffer, name);

        have.add(name);
        saveCache();

        console.log("Song uploaded:", name);

      } catch (error) {
        console.error("Song error:", errorText(error));
        failed.set(name, errorText(error));

      } finally {
        jobs.delete(name);
      }
    })();

    jobs.set(name, promise);
  }

  return {
    name,
    done: jobs.get(name)
  };
}

// ---------- שיחת ימות ----------

const router = YemotRouter({ printLog: true });

router.get("/", async call => {
  try {
    for (let round = 0; round < 15; round++) {
      let said = "";

      for (let attempt = 0; attempt < 3 && !said; attempt++) {
        try {
          said = await recordAndTranscribe(call);
        } catch (error) {
          console.error("Transcription error:", errorText(error));
        }

        if (!said && attempt < 2) {
          await call.read(
            [{
              type: "text",
              data: "לא הצלחתי להבין ננסה שוב"
            }],
            "tap",
            {
              max_digits: 1,
              min_digits: 1,
              sec_wait: 2
            }
          );
        }
      }

      if (!said) {
        return call.go_to_folder(BACK_EXT);
      }

      let items = [];

      try {
        items = await searchSongs(said);
      } catch (error) {
        console.error("Search error:", errorText(error));
      }

      if (!items.length) {
        const key = String(await call.read(
          [{
            type: "text",
            data: "לא מצאתי שירים מתאימים לחיפוש חדש הקש 1 ליציאה הקש 0"
          }],
          "tap",
          {
            max_digits: 1,
            min_digits: 1,
            sec_wait: 8
          }
        ) || "");

        if (key === "1") continue;

        return call.go_to_folder(BACK_EXT);
      }

      const menu = items.map((item, i) =>
        `לשיר ${i + 1}, ${sayTitle(item.title)}`
      ).join(", ");

      const pick = String(await call.read(
        [{
          type: "text",
          data: say(
            `מצאתי תוצאות עבור ${said} ${menu} ` +
            "לחיפוש חדש הקש 9 ליציאה הקש 0"
          )
        }],
        "tap",
        {
          max_digits: 1,
          min_digits: 1,
          sec_wait: 15
        }
      ) || "");

      if (pick === "0") {
        return call.go_to_folder(BACK_EXT);
      }

      if (pick === "9") continue;

      const selected = items[Number(pick) - 1];

      if (!selected) continue;

      const { name, done } = ensure(selected);

      let ready = have.has(name);
      let giveUp = false;

      while (!ready && !giveUp) {
        ready = await Promise.race([
          done.then(() => have.has(name)),
          sleep(8000).then(() => false)
        ]);

        if (failed.has(name)) {
          console.error("Download failed:", failed.get(name));

          await call.read(
            [{
              type: "text",
              data: "לא הצלחתי להוריד את השיר הזה אפשר לבחור שיר אחר"
            }],
            "tap",
            {
              max_digits: 1,
              min_digits: 1,
              sec_wait: 5
            }
          );

          giveUp = true;

        } else if (!ready) {
          const key = String(await call.read(
            [{
              type: "text",
              data: "השיר עדיין בהכנה להמשיך להמתין הקש 1 לחזרה הקש 0"
            }],
            "tap",
            {
              max_digits: 1,
              min_digits: 1,
              sec_wait: 8
            }
          ) || "");

          if (key === "0") giveUp = true;
        }
      }

      if (!ready) continue;

      // קובץ שמע: נתיב בלי סיומת
      console.log("Playing:", `${SONG_EXT}/${name}`);

      const next = String(await call.read(
        [
          {
            type: "file",
            data: `${SONG_EXT}/${name}`
          },
          {
            type: "text",
            data: "לשיר נוסף הקש 1 ליציאה הקש 0"
          }
        ],
        "tap",
        {
          max_digits: 1,
          min_digits: 1,
          sec_wait: 10
        }
      ) || "");

      if (next !== "1") break;
    }

    return call.go_to_folder(BACK_EXT);

  } catch (error) {
    console.error("CALL HANDLER ERROR:", errorText(error));

    try {
      return call.go_to_folder(BACK_EXT);
    } catch (exitError) {
      console.error("RETURN TO FOLDER ERROR:", errorText(exitError));
    }
  }
});

// ---------- שרת ----------

const app = express();

app.get("/", (req, res) => {
  res.send("song line ok");
});

// בדיקת החיפוש דרך הדפדפן
app.get("/test-search", async (req, res) => {
  try {
    const q = String(req.query.q || "ישי ריבו");
    const url = `${MUSIC_SITE}/api/search?q=${encodeURIComponent(q)}`;

    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(25000)
    });

    const data = await response.json();

    res.json({
      ok: response.ok,
      status: response.status,
      query: q,
      raw: data
    });

  } catch (error) {
    console.error("Test search error:", errorText(error));

    res.status(500).json({
      ok: false,
      error: errorText(error)
    });
  }
});

// בדיקת כתובות ההורדה: מה האתר מחזיר לכל כתובת
app.get("/test-dl", async (req, res) => {
  try {
    const items = await searchSongs(String(req.query.q || "ישי ריבו"));
    const out = [];

    for (const item of items.slice(0, 2)) {
      for (const url of downloadCandidates(item)) {
        try {
          const r = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(30000)
          });

          out.push({
            title: item.title,
            url,
            status: r.status,
            type: r.headers.get("content-type"),
            length: r.headers.get("content-length")
          });

          await r.body?.cancel();

        } catch (e) {
          out.push({ title: item.title, url, error: e.message });
        }
      }
    }

    res.json(out);

  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// בדיקת כתובת אחת מתוך האתר: מה האתר מחזיר
app.get("/test-url", async (req, res) => {
  try {
    const u = String(req.query.u || "");
    if (!u.startsWith(MUSIC_SITE + "/")) {
      return res.status(400).json({ error: "bad url" });
    }
    const r = await fetch(u, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(30000)
    });
    const type = r.headers.get("content-type") || "";
    const body = type.includes("json") || type.includes("text")
      ? (await r.text()).slice(0, 500)
      : "(binary)";
    res.json({ status: r.status, type, length: r.headers.get("content-length"), body });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// סריקת האתר: מחפש בדפים ובקובצי ה-JavaScript שלו את בקשות ה-API וההורדה
app.get("/site-scan", async (req, res) => {
  try {
    const get = async u => {
      const r = await fetch(u, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(25000)
      });
      return { status: r.status, text: await r.text() };
    };

    const q = encodeURIComponent("ישי ריבו");
    const pages = [
      MUSIC_SITE + "/",
      MUSIC_SITE + "/nokia",
      MUSIC_SITE + "/nokia?q=" + q
    ];

    const sources = [];
    const scripts = [];

    for (const p of pages) {
      try {
        const { text } = await get(p);
        sources.push({ name: p, text });

        for (const m of text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
          const u = new URL(m[1], p).href;
          if (u.startsWith(MUSIC_SITE) && !scripts.includes(u)) {
            scripts.push(u);
            try {
              const s = await get(u);
              sources.push({ name: u, text: s.text });
            } catch {}
          }
        }
      } catch (e) {
        sources.push({ name: p, text: "" });
      }
    }

    const api = new Set();
    const dl = new Set();
    const links = new Set();

    for (const s of sources) {
      for (const m of s.text.matchAll(/[^\n]{0,120}\/api\/[\w\/\-.?=&]*[^\n]{0,160}/gi)) {
        api.add(m[0].trim().slice(0, 320));
      }
      for (const m of s.text.matchAll(/[^\n]{0,100}(?:\/dl\/|download|convert|prepare)[^\n]{0,140}/gi)) {
        dl.add(m[0].trim().slice(0, 260));
      }
      for (const m of s.text.matchAll(/href=["']([^"']+)["']/gi)) {
        if (/dl|mp3|download|convert|prepare/i.test(m[1])) links.add(m[1].slice(0, 300));
      }
    }

    res.json({
      pages: sources.filter(s => pages.includes(s.name)).map(s => ({ name: s.name, size: s.text.length })),
      scripts,
      api: [...api].slice(0, 40),
      download: [...dl].slice(0, 40),
      links: [...links].slice(0, 30)
    });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// מציג את קטעי הקוד של האתר שמתחילים הורדה ובודקים סטטוס עבודה
app.get("/site-code", async (req, res) => {
  try {
    const r = await fetch(MUSIC_SITE + "/", {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(25000)
    });
    const html = await r.text();

    const cut = (needle, before, after) => {
      const i = html.indexOf(needle);
      if (i < 0) return `(לא נמצא: ${needle})`;
      return html.slice(Math.max(0, i - before), i + after);
    };

    const out = [
      "===== startDownload =====",
      cut("async function startDownload", 0, 3500),
      "",
      "===== api/job =====",
      cut("/api/job/", 1200, 1800)
    ].join("\n");

    res.type("text/plain; charset=utf-8").send(out);
  } catch (e) {
    res.status(500).type("text/plain").send(String(e));
  }
});

app.use("/songs", router);

app.listen(process.env.PORT || 3000, () => {
  console.log("Song line listening");
});
