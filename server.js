
import express from "express";
import { YemotRouter } from "yemot-router2";

// הגדרות
const TOKEN = process.env.YEMOT_TOKEN;

const SONG_EXT = (process.env.SONG_EXT || "/2/50")
  .replace(/^\/+|\/+$/g, "");

const SONG_URL =
  "https://yt.yoredtube.duckdns.org/dl/7mmu6EzLZfM_mp3/yshy_rybv_hbvkr_yalh_Ishay_Ribo_Haboker_Yaal_7mmu.mp3";

const FILE_NAME = "test_song";
const FILE_PATH = `${SONG_EXT}/${FILE_NAME}`;

const router = YemotRouter({ printLog: true });

let songReady = false;
let preparingSong = null;

// הכנת השיר והעלאתו לימות
async function prepareSong() {
  if (songReady) return;

  if (!TOKEN) {
    throw new Error("Missing YEMOT_TOKEN");
  }

  if (preparingSong) {
    return preparingSong;
  }

  preparingSong = (async () => {
    console.log("Downloading MP3:", SONG_URL);

    const response = await fetch(SONG_URL);

    if (!response.ok) {
      throw new Error(`MP3 download failed: HTTP ${response.status}`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length) {
      throw new Error("Downloaded MP3 is empty");
    }

    console.log("MP3 downloaded:", buffer.length, "bytes");

    const form = new FormData();

    form.append("token", TOKEN);
    form.append("path", `ivr2:${FILE_PATH}.wav`);
    form.append("convertAudio", "1");
    form.append(
      "file",
      new Blob([buffer], { type: "audio/mpeg" }),
      "song.mp3"
    );

    console.log("Uploading song to Yemot...");

    const upload = await fetch(
      "https://www.call2all.co.il/ym/api/UploadFile",
      {
        method: "POST",
        body: form
      }
    );

    const uploadText = await upload.text();

    console.log("Yemot upload response:", uploadText);

    if (!upload.ok) {
      throw new Error(`Upload HTTP error: ${upload.status}`);
    }

    let result;

    try {
      result = JSON.parse(uploadText);
    } catch {
      throw new Error("Invalid upload response");
    }

    if (result.responseStatus !== "OK") {
      throw new Error("Yemot upload failed: " + uploadText);
    }

    songReady = true;

    console.log("Song uploaded successfully:", FILE_PATH);
    console.log("Song duration:", result.duration);
  })();

  try {
    await preparingSong;
  } finally {
    preparingSong = null;
  }
}

// שלוחת השמעת השיר
router.get("/", async (call) => {
  console.log("New song playback request");

  try {
    await prepareSong();
  } catch (error) {
    console.error("SONG PREPARATION ERROR:", error);

    return call.id_list_message(
      [
        {
          type: "text",
          data: "אירעה תקלה בהכנת השיר נא לנסות שוב מאוחר יותר"
        }
      ],
      { removeInvalidChars: true }
    );
  }

  console.log("Starting playback:", FILE_PATH);

  // חשוב: נתיב מלא, ללא סיומת WAV
  return call.id_list_message(
    [
      {
        type: "text",
        data: "השיר מוכן האזנה נעימה"
      },
      {
        type: "file",
        data: `/${FILE_PATH}`
      }
    ],
    { removeInvalidChars: true }
  );
});

// שרת Express
const app = express();

app.get("/", (req, res) => {
  res.send("Song Line Server is running");
});

app.use("/songs", router);

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("Song server listening on port", PORT);
});
