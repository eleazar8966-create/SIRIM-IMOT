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
const MAX_SONG_SEC = Number(process.env.MAX_SONG_SEC || 900);
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 120000);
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
    .filter(item => !item.duration_sec || item.duration_sec <= MAX_SONG_SEC)
    .slice(0, MAX_OPTIONS)
    .map(item => ({
      id: String(item.id),
      title: item.title,
      channel: item.channel || "",
      duration: item.duration || "",
      durationSec: Number(item.duration_sec) || 0,
      mp3: item.download_url || item.mp3 || item.url || ""
    }));
}

// ---------- הכנת קובץ והורדה (לפי מנגנון האתר: /api/download ואז /api/job/...) ----------

const absUrl = u => new URL(u, MUSIC_SITE).href;

async function siteJson(path, options = {}) {
  const r = await fetch(MUSIC_SITE + path, {
    ...options,
    headers: { "User-Agent": "Mozilla/5.0", ...(options.headers || {}) },
    signal: AbortSignal.timeout(30000)
  });

  const data = await r.json().catch(() => ({}));

  return { ok: r.ok, status: r.status, data };
}

// מבקש מהאתר להכין MP3, ממתין עד שהוא מוכן, ומחזיר את כתובת ההורדה
async function requestMp3Url(item) {
  const start = await siteJson("/api/download", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      video_id: item.id,
      fmt: "mp3",
      title: item.title || item.id,
      channel: item.channel || "",
      duration_sec: item.durationSec || 0
    })
  });

  console.log(
    "DOWNLOAD JOB START:", start.status,
    JSON.stringify(start.data).slice(0, 600)
  );

  if (!start.ok || !start.data.job) {
    throw new Error(
      `/api/download failed: ${start.status} ` +
      JSON.stringify(start.data).slice(0, 300)
    );
  }

  let job = start.data.job;
  const deadline = Date.now() + JOB_TIMEOUT_MS;

  while (true) {
    if (job.status === "ready" && job.download_url) {
      return absUrl(job.download_url);
    }

    if (job.status === "error") {
      throw new Error("site job error: " + (job.error || "unknown"));
    }

    if (Date.now() > deadline) {
      throw new Error("site job timeout, last status: " + job.status);
    }

    if (!job.job_key) {
      throw new Error("no job_key: " + JSON.stringify(job).slice(0, 300));
    }

    await sleep(1500);

    const poll = await siteJson(
      `/api/job/${encodeURIComponent(job.job_key)}`
    );

    if (poll.ok && poll.data.job) {
      job = poll.data.job;
      console.log("JOB:", job.status, job.progress ?? "");
    }
  }
}

async function fetchMp3(item) {
  const url = await requestMp3Url(item);

  console.log("MP3 URL:", url);

  const r = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(120000)
  });

  const type = r.headers.get("content-type") || "";

  if (!r.ok) {
    throw new Error(`MP3 download HTTP ${r.status} ${url}`);
  }

  if (type.includes("text/html") || type.includes("json")) {
    throw new Error(`Not an MP3 (${type}): ${url}`);
  }

  const buf = Buffer.from(await r.arrayBuffer());

  if (buf.length < 10000) {
    throw new Error(`MP3 too small (${buf.length} bytes): ${url}`);
  }

  console.log("MP3 ok:", buf.length, "bytes");
  return buf;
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

// בדיקת הורדה: מכין את השיר הראשון בחיפוש ובודק את הקישור (בלי להעלות לימות)
app.get("/test-dl", async (req, res) => {
  try {
    const items = await searchSongs(String(req.query.q || "ישי ריבו"));
    const item = items[0];

    if (!item) return res.json({ error: "no results" });

    const url = await requestMp3Url(item);

    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(60000)
    });

    const out = {
      title: item.title,
      id: item.id,
      url,
      status: r.status,
      type: r.headers.get("content-type"),
      length: r.headers.get("content-length")
    };

    await r.body?.cancel();

    res.json(out);

  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.use("/songs", router);

app.listen(process.env.PORT || 3000, () => {
  console.log("Song line listening");
});
