// קו שירים - שרת Node ל-Render
// הדגשים: זיהוי דיבור של ימות, חיפוש בבלוג newsmusic, העלאה אוטומטית של השיר לימות והשמעה
//
// משתני סביבה ב-Render:
//   YEMOT_TOKEN  (חובה)  מספר מערכת וסיסמה, כמו שמוגדר בקו ה-AI
//   SONG_EXT     (אופציונלי) תיקיית השירים בימות, ברירת מחדל /2/50
//   BACK_EXT     (אופציונלי) לאן חוזרים בסוף, ברירת מחדל /2
//   BLOCK_WORDS  (אופציונלי) מילים להסרת שירים מהתוצאות, מופרדות בפסיקים
import express from "express";
import { YemotRouter } from "yemot-router2";
import fs from "node:fs";
import crypto from "node:crypto";

const TOKEN = process.env.YEMOT_TOKEN;
const BLOG = (process.env.BLOG_URL || "https://newsmusic.blogspot.com").replace(/\/$/, "");
const SONG_EXT = (process.env.SONG_EXT || "/2/50").replace(/\/$/, "");
const BACK_EXT = process.env.BACK_EXT || "/2";
const BLOCK = (process.env.BLOCK_WORDS || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_OPTIONS = 5;
const CACHE_FILE = "/tmp/songs-cache.json";

// ---------- כלים ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) =>
  String(s)
    .replace(/&amp;/g, " ")
    .replace(/\s&\s/g, " עם ")
    .replace(/[^\u0590-\u05FFa-zA-Z0-9 ,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

let have = new Set();
try { have = new Set(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"))); } catch (e) {}
const saveCache = () => { try { fs.writeFileSync(CACHE_FILE, JSON.stringify([...have])); } catch (e) {} };

// ---------- חיפוש בבלוג ----------
async function feed(q) {
  const url = `${BLOG}/feeds/posts/default?alt=json&max-results=12&q=${encodeURIComponent(q)}`;
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) return [];
  const j = await r.json();
  const out = [];
  for (const e of (j.feed && j.feed.entry) || []) {
    const html = (e.content && e.content.$t) || "";
    const m = html.match(/https?:\/\/archive\.org\/download\/[^\s"'<>]+?\.mp3/i);
    if (!m) continue;
    const title = (e.title && e.title.$t) || "";
    const labels = (e.category || []).map((c) => c.term);
    const blob = title + " " + labels.join(" ");
    if (BLOCK.some((w) => blob.includes(w))) continue;
    out.push({ title, labels, mp3: m[0].replace(/&amp;/g, "&") });
  }
  return out;
}

async function searchBlog(said) {
  const words = said.replace(/[^\u0590-\u05FFa-zA-Z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 1);
  if (!words.length) return [];
  let items = await feed(words.join(" "));
  if (!items.length && words.length > 1) {
    const map = new Map();
    for (const w of words) for (const it of await feed(w)) map.set(it.mp3, it);
    items = [...map.values()];
  }
  const score = (it) => words.filter((w) => (it.title + " " + it.labels.join(" ")).includes(w)).length;
  return items.sort((a, b) => score(b) - score(a)).slice(0, MAX_OPTIONS);
}

// ---------- הורדה והעלאה לימות ----------
const nameOf = (it) => "s" + crypto.createHash("md5").update(it.mp3).digest("hex").slice(0, 10);

async function upload(buf, name) {
  const path = `ivr2:${SONG_EXT.replace(/^\//, "")}/${name}.wav`;
  const form = new FormData();
  form.append("token", TOKEN);
  form.append("path", path);
  form.append("convertAudio", "1");
  form.append("file", new Blob([buf], { type: "audio/mpeg" }), name + ".mp3");
  const r = await fetch("https://www.call2all.co.il/ym/api/UploadFile", { method: "POST", body: form });
  const j = await r.json().catch(() => ({}));
  if (j.responseStatus !== "OK") throw new Error("upload failed " + JSON.stringify(j));
}

const jobs = new Map();
const failed = new Map();
function ensure(it) {
  const name = nameOf(it);
  if (have.has(name)) return { name, done: Promise.resolve() };
  if (!jobs.has(name)) {
    failed.delete(name);
    const p = (async () => {
      try {
        const r = await fetch(it.mp3, { headers: { "User-Agent": "Mozilla/5.0" } });
        if (!r.ok) throw new Error("download " + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        await upload(buf, name);
        have.add(name);
        saveCache();
      } catch (e) {
        console.error("song failed", name, e.message);
        failed.set(name, e.message);
      } finally {
        jobs.delete(name);
      }
    })();
    jobs.set(name, p);
  }
  return { name, done: jobs.get(name) };
}

// ---------- השיחה ----------
const router = YemotRouter({ printLog: true });

router.get("/", async (call) => {
  for (let round = 0; round < 15; round++) {
    // 1. זיהוי דיבור
    let said = "";
    for (let t = 0; t < 3 && !said; t++) {
      const prompt = t === 0 ? "אמור את שם השיר או שם הזמר" : "לא שמעתי, אמור שוב את שם השיר או הזמר";
      said = String((await call.read([{ type: "text", data: prompt }], "stt")) || "").trim();
    }
    if (!said) return call.go_to_folder(BACK_EXT);

    // 2. חיפוש
    let items = [];
    try { items = await searchBlog(said); } catch (e) { console.error("search failed", e.message); }
    if (!items.length) {
      const k = String((await call.read([{ type: "text", data: "לא מצאתי שיר מתאים, לחיפוש חדש הקש 1, ליציאה הקש 0" }], "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 })) || "");
      if (k === "1") continue;
      return call.go_to_folder(BACK_EXT);
    }

    // 3. בחירה מבין חמש האפשרויות
    const menu = items.map((it, i) => `לשיר ${i + 1}, ${say(it.title)}`).join(", ");
    const pick = String((await call.read([{ type: "text", data: `שמעתי ${say(said)}, ${menu}, לחיפוש חדש הקש 9, ליציאה הקש 0` }], "tap", { max_digits: 1, min_digits: 1, sec_wait: 15 })) || "");
    if (pick === "0") return call.go_to_folder(BACK_EXT);
    if (pick === "9") continue;
    const sel = items[Number(pick) - 1];
    if (!sel) continue;

    // 4. הכנת השיר אם עדיין לא נמצא בימות
    const { name, done } = ensure(sel);
    let ready = have.has(name);
    let giveUp = false;
    while (!ready && !giveUp) {
      ready = await Promise.race([done.then(() => have.has(name)), sleep(8000).then(() => false)]);
      if (failed.has(name)) {
        await call.read([{ type: "text", data: "השיר לא זמין כרגע, נסה שיר אחר, להמשך הקש 1" }], "tap", { max_digits: 1, min_digits: 1, sec_wait: 6 });
        giveUp = true;
      } else if (!ready) {
        const k = String((await call.read([{ type: "text", data: "השיר בהכנה, להמשך המתנה הקש 1, לחזרה הקש 0" }], "tap", { max_digits: 1, min_digits: 1, sec_wait: 4 })) || "");
        if (k === "0") giveUp = true;
      }
    }
    if (!ready) continue;

    // 5. השמעה, ואחריה שאלה אם להמשיך
    const next = String((await call.read([
{ type: "file", data: `${SONG_EXT}/${name}.wav` },
      { type: "text", data: "לשיר נוסף הקש 1, ליציאה הקש 0" },
    ], "tap", { max_digits: 1, min_digits: 1, sec_wait: 10 })) || "");
    if (next !== "1") break;
  }
  return call.go_to_folder(BACK_EXT);
});

const app = express();
app.get("/", (req, res) => res.send("song line ok"));
app.use("/songs", router);
app.listen(process.env.PORT || 3000, () => console.log("listening"));
