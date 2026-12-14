
import express from "express";
import { YemotRouter } from "yemot-router2";

const TOKEN = process.env.YEMOT_TOKEN;
const SONG_EXT = (process.env.SONG_EXT || "/2/50").replace(/\/$/, "");
const BACK_EXT = process.env.BACK_EXT || "/2";

const SONG_URL =
  "https://yt.yoredtube.duckdns.org/dl/7mmu6EzLZfM_mp3/yshy_rybv_hbvkr_yalh_Ishay_Ribo_Haboker_Yaal_7mmu.mp3";

const router = YemotRouter({ printLog: true });

let ready = false;
let preparing = null;

async function prepareSong() {
  if (ready) return;
  if (preparing) return preparing;

  preparing = (async () => {
    console.log("Downloading song...");
    const response = await fetch(SONG_URL);

    if (!response.ok) {
      throw new Error("MP3 download failed: " + response.status);
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length) {
      throw new Error("Empty MP3");
    }

    const form = new FormData();
    form.append("token", TOKEN);
    form.append("path", `ivr2:${SONG_EXT.replace(/^\//, "")}/test-song.wav`);
    form.append("convertAudio", "1");
    form.append(
      "file",
      new Blob([buffer], { type: "audio/mpeg" }),
      "test-song.mp3"
    );

    const upload = await fetch(
      "https://www.call2all.co.il/ym/api/UploadFile",
      { method: "POST", body: form }
    );

    const result = await upload.json();

    if (result.responseStatus !== "OK") {
      throw new Error("Yemot upload failed: " + JSON.stringify(result));
    }

    ready = true;
    console.log("Song uploaded successfully");
  })();

  try {
    await preparing;
  } finally {
    preparing = null;
  }
}

router.get("/", async (call) => {
  try {
    await call.read([
      { type: "text", data: "מכין את השיר להשמעה, נא להמתין" }
    ]);

    await prepareSong();

    await call.read([
      { type: "file", data: `${SONG_EXT}/test-song.wav` }
    ]);

    return call.go_to_folder(BACK_EXT);

  } catch (error) {
    console.error("SONG ERROR:", error);
    await call.read([
      { type: "text", data: "אירעה תקלה בהכנת השיר" }
    ]);
    return call.go_to_folder(BACK_EXT);
  }
});

const app = express();

app.get("/", (req, res) => {
  res.send("Song test server is running");
});

app.use("/songs", router);

app.listen(process.env.PORT || 3000, () => {
  console.log("Song server listening");
});
