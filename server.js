
import express from "express";
import { YemotRouter } from "yemot-router2";
import fs from "node:fs";
import crypto from "node:crypto";

// ---------- הגדרות ----------
const TOKEN = process.env.YEMOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const BLOG = (process.env.BLOG_URL || "https://newsmusic.blogspot.com").replace(/\/$/, "");
const MUSIC_SITE = "https://yt.yoredtube.duckdns.org";
const SONG_EXT = (process.env.SONG_EXT || "/2/50").replace(/\/$/, "");
const BACK_EXT = process.env.BACK_EXT || "/2";

const BLOCK = (process.env.BLOCK_WORDS || "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const MAX_OPTIONS = 5;
const CACHE_FILE = "/tmp/songs-cache.json";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const say = s =>
  String(s)
    .replace(/&amp;/g, " ")
    .replace(/\s&\s/g, " עם ")
    .replace(/[^\u0590-\u05FFa-zA-Z0-9 ,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// ---------- סינון שירים באנגלית ----------
function isHebrewSong(item) {
  const title = String(item.title || "").trim();

  // חייבת להופיע לפחות אות עברית אחת
  if (!/[\u0590-\u05FF]/.test(title)) return false;

  // לא מאפשרים כותרות שמכילות אותיות באנגלית
  if (/[a-zA-Z]/.test(title)) return false;

  return true;
}

let have = new Set();

try {
  have = new Set(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")));
} catch {}

const saveCache = () => {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify([...have]));
  } catch {}
};

// ---------- הקלטה מימות ----------
async function recordAudio(call) {
  const fileName =
    "stt" + Date.now() + crypto.randomBytes(3).toString("hex");

  const recordPath = await call.read(
    [{
      type: "text",
      data: "אמור את שם השיר או שם המבצע, ובסיום הקש סולמית"
    }],
    "record",
    {
      file_name: fileName,
      no_confirm_menu: false,
      min_length: 1,
      max_length: 8
    }
  );

  console.log("Recording path:", recordPath);

  if (!recordPath || String(recordPath).trim() === "") {
    throw new Error("לא התקבל נתיב הקלטה");
  }

  return String(recordPath).trim();
}

// ---------- הורדת ההקלטה מימות ----------
async function downloadRecording(recordPath) {
  let path = String(recordPath).trim();

  if (!path.startsWith("ivr2:")) {
    path = "ivr2:/" + path.replace(/^\/+/, "");
  }

  const params = new URLSearchParams({
    token: TOKEN,
    path
  });

  const url =
    "https://www.call2all.co.il/ym/api/DownloadFile?" + params;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error("שגיאה בהורדת הקלטה מימות: " + response.status);
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length) {
    throw new Error("ההקלטה ריקה");
  }

  return buffer;
}

// ---------- תמלול באמצעות Gemini ----------
async function transcribeWithGemini(audioBuffer) {
  if (!GEMINI_API_KEY) {
    throw new Error("חסר GEMINI_API_KEY ב-Render");
  }

  if (!audioBuffer || !audioBuffer.length) {
    throw new Error("קובץ ההקלטה ריק");
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [
          {
            text:
              "אתה מנוע תמלול מקצועי בעברית. " +
              "האדם מחפש שיר או מבצע. " +
              "כתוב את המילים שנאמרו, בלי לתרגם ובלי להמציא. " +
              "החזר רק את התמלול, ללא הסברים."
          },
          {
            inlineData: {
              mimeType: "audio/wav",
              data: audioBuffer.toString("base64")
            }
          }
        ]
      }]
    })
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      "שגיאת Gemini " + response.status + ": " +
      JSON.stringify(result).slice(0, 700)
    );
  }

  const transcript = (result.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "")
    .join(" ")
    .replace(/[\r\n]+/g, " ")
    .trim();

  if (!transcript) {
    throw new Error("Google לא החזירה תמלול");
  }

  console.log("Gemini transcript:", transcript);
  return transcript;
}

// ---------- הקלטה + הורדה + תמלול ----------
async function recordAndTranscribe(call) {
  const recordPath = await recordAudio(call);
  const audioBuffer = await downloadRecording(recordPath);
  return await transcribeWithGemini(audioBuffer);
}

// ---------- חיפוש בבלוג ----------
async function feed(q) {
  const url =
    `${BLOG}/feeds/posts/default?alt=json&max-results=30&q=${encodeURIComponent(q)}`;

  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0"
    }
  });

  if (!response.ok) {
    throw new Error("שגיאה בחיפוש בבלוג: " + response.status);
  }

  const json = await response.json();
  const out = [];

  for (const entry of (json.feed && json.feed.entry) || []) {
    const html = (entry.content && entry.content.$t) || "";

    const match = html.match(
      /https?:\/\/archive\.org\/download\/[^\s"'<>]+?\.mp3/i
    );

    if (!match) continue;

    const title = (entry.title && entry.title.$t) || "";
    const labels = (entry.category || []).map(c => c.term);
    const blob = title + " " + labels.join(" ");

    if (BLOCK.some(word => blob.includes(word))) continue;

    const item = {
      title,
      labels,
      mp3: match[0].replace(/&amp;/g, "&")
    };

    if (!isHebrewSong(item)) continue;

    out.push(item);
  }

  return out;
}

// ---------- חיפוש שירים ----------
async function searchBlog(said) {
  const words = said
    .replace(/[^\u0590-\u05FFa-zA-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(word => word.length > 1);

  if (!words.length) return [];

  let items = await feed(words.join(" "));

  if (!items.length && words.length > 1) {
    const map = new Map();

    for (const word of words) {
      for (const item of await feed(word)) {
        map.set(item.mp3, item);
      }
    }

    items = [...map.values()];
  }

  const score = item =>
    words.filter(word =>
      (item.title + " " + item.labels.join(" ")).includes(word)
    ).length;

  return items
    .filter(isHebrewSong)
    .sort((a, b) => score(b) - score(a))
    .slice(0, MAX_OPTIONS);
}

// ---------- שמירת שמות קבצים ----------
const nameOf = item =>
  "s" + crypto.createHash("md5")
    .update(item.mp3)
    .digest("hex")
    .slice(0, 10);

// ---------- העלאת שיר לימות ----------
async function upload(buffer, name) {
  const path = `ivr2:${SONG_EXT}/${name}.wav`;

  const form = new FormData();

  form.append("token", TOKEN);
  form.append("path", path);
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
      body: form
    }
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.responseStatus !== "OK") {
    throw new Error("שגיאה בהעלאת השיר: " + JSON.stringify(result));
  }
}

// ---------- ניהול הורדות ----------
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
        const response = await fetch(item.mp3, {
          headers: { "User-Agent": "Mozilla/5.0" }
        });

        if (!response.ok) {
          throw new Error("הורדת השיר נכשלה: " + response.status);
        }

        const buffer = Buffer.from(await response.arrayBuffer());

        if (!buffer.length) {
          throw new Error("קובץ השיר ריק");
        }

        await upload(buffer, name);

        have.add(name);
        saveCache();

        console.log("Song uploaded:", name);

      } catch (error) {
        console.error("Song failed:", name, error.message);
        failed.set(name, error.message);

      } finally {
        jobs.delete(name);
      }
    })();

    jobs.set(name, promise);
  }

  return { name, done: jobs.get(name) };
}

// ---------- הודעת שגיאה למתקשר ----------
async function sayError(call, message) {
  console.error(message);

  try {
    await call.read(
      [{
        type: "text",
        data: "אירעה תקלה זמנית, נא לנסות שוב מאוחר יותר"
      }],
      "tap",
      {
        max_digits: 1,
        min_digits: 1,
        sec_wait: 3
      }
    );
  } catch {}
}

// ---------- מערכת השירים ----------
const router = YemotRouter({
  printLog: true
});

router.get("/", async call => {
  if (!TOKEN) {
    console.error("Missing YEMOT_TOKEN");
    return call.go_to_folder(BACK_EXT);
  }

  for (let round = 0; round < 15; round++) {
    let said = "";

    for (let attempt = 0; attempt < 3 && !said; attempt++) {
      try {
        said = await recordAndTranscribe(call);
      } catch (error) {
        console.error("Transcription failed:", error.message);

        if (attempt < 2) {
          await call.read(
            [{ type: "text", data: "לא הצלחתי להבין, ננסה שוב" }],
            "tap",
            {
              max_digits: 1,
              min_digits: 1,
              sec_wait: 2
            }
          );
        }
      }
    }

    if (!said) {
      return call.go_to_folder(BACK_EXT);
    }

    let items = [];

    try {
      items = await searchBlog(said);
    } catch (error) {
      console.error("Search failed:", error.message);
    }

    if (!items.length) {
      const key = String(
        await call.read(
          [{
            type: "text",
            data: "לא מצאתי שיר מתאים בעברית, לחיפוש חדש הקש 1, ליציאה הקש 0"
          }],
          "tap",
          {
            max_digits: 1,
            min_digits: 1,
            sec_wait: 8
          }
        ) || ""
      );

      if (key === "1") continue;
      return call.go_to_folder(BACK_EXT);
    }

    const menu = items
      .map((item, index) => `לשיר ${index + 1}, ${say(item.title)}`)
      .join(", ");

    const pick = String(
      await call.read(
        [{
          type: "text",
          data:
            `שמעתי ${say(said)}, ${menu}, ` +
            "לחיפוש חדש הקש 9, ליציאה הקש 0"
        }],
        "tap",
        {
          max_digits: 1,
          min_digits: 1,
          sec_wait: 15
        }
      ) || ""
    );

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
        await call.read(
          [{
            type: "text",
            data: "השיר לא זמין כרגע, נסה שיר אחר"
          }],
          "tap",
          {
            max_digits: 1,
            min_digits: 1,
            sec_wait: 6
          }
        );

        giveUp = true;

      } else if (!ready) {
        const key = String(
          await call.read(
            [{
              type: "text",
              data: "השיר בהכנה, להמשך המתנה הקש 1, לחזרה הקש 0"
            }],
            "tap",
            {
              max_digits: 1,
              min_digits: 1,
              sec_wait: 4
            }
          ) || ""
        );

        if (key === "0") giveUp = true;
      }
    }

    if (!ready) continue;

    const next = String(
      await call.read(
        [
          {
            type: "file",
            data: `${SONG_EXT}/${name}`
          },
          {
            type: "text",
            data: "לשיר נוסף הקש 1, ליציאה הקש 0"
          }
        ],
        "tap",
        {
          max_digits: 1,
          min_digits: 1,
          sec_wait: 10
        }
      ) || ""
    );

    if (next !== "1") break;
  }

  return call.go_to_folder(BACK_EXT);
});

// ---------- שרת ----------
const app = express();

app.get("/", (req, res) => {
  res.send("song line ok");
});

// ---------- בדיקת אתר השירים החדש ----------
app.get("/check-music-site", async (req, res) => {
  try {
    const r = await fetch(MUSIC_SITE, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(20000)
    });

    const html = await r.text();

    const getAttr = (tag, name) => {
      const re = new RegExp(
        name + '=["\\x27]([^"\\x27]*)["\\x27]',
        "i"
      );
      const m = tag.match(re);
      return m ? m[1] : "";
    };

    const forms = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)]
      .map(m => {
        const form = m[0];
        const opening = form.match(/<form\b[^>]*>/i)?.[0] || "";

        const fields = [...form.matchAll(/<(input|button|select|textarea)\b[^>]*>/gi)]
          .map(x => ({
            tag: x[1],
            type: getAttr(x[0], "type"),
            name: getAttr(x[0], "name"),
            placeholder: getAttr(x[0], "placeholder"),
            value: getAttr(x[0], "value")
          }));

        return {
          action: getAttr(opening, "action"),
          method: getAttr(opening, "method"),
          fields
        };
      });

    const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
      .map(m => ({
        url: m[1],
        text: m[2].replace(/<[^>]*>/g, " ").trim()
      }))
      .filter(x => /mp3|download|הורד|להורדת|search|חיפוש/i.test(x.url + " " + x.text))
      .slice(0, 40);

    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map(m => m[1].slice(0, 5000))
      .filter(Boolean)
      .slice(0, 5);

    const snippets = [];

    for (const word of ["search", "download", "mp3", "חיפוש", "להורדת הקובץ"]) {
      const index = html.toLowerCase().indexOf(word.toLowerCase());

      if (index >= 0) {
        snippets.push({
          word,
          text: html.slice(Math.max(0, index - 250), index + 700)
        });
      }
    }

    res.json({
      success: r.ok,
      status: r.status,
      forms,
      links,
      inlineScripts,
      snippets
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});

app.use("/songs", router);

app.listen(process.env.PORT || 3000, () => {
  console.log("song line listening");
});
