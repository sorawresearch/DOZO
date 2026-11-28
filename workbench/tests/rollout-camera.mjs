import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { choose } from "./controls.mjs";

export async function checkRolloutCamera(page, { origin, runs, simulation }) {
  // Exercise the same polled run through waiting, missing frame, native RGB, and
  // terminal replay. Distinct decoded pixels catch a browser reusing the old image.
  const originalRun = runs[simulation];
  const nativeRun = structuredClone(originalRun);
  runs[simulation] = nativeRun;
  const task = nativeRun.benchmark.tasks[0];
  const files = new Map();
  const fixtureFrames = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    const ctx = canvas.getContext("2d");
    const rgb = color => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 8, 8);
      return canvas.toDataURL("image/png").split(",")[1];
    };
    return [rgb("#ff0000"), rgb("#00ff00")];
  });
  const videoBytes = await readFile(new URL("./fixtures/rollout-replay.mp4", import.meta.url));
  const livePath = "/api/training/vla/runs/" + simulation + "/live-frame/" + task.id + "/49/";
  await page.route("**/live-frame/**", route => {
    const bytes = files.get(new URL(route.request().url()).pathname);
    if (bytes === 503) return route.fulfill({status:503});
    return route.fulfill(bytes ? {body:bytes, contentType:"image/png"} : {status:404});
  });
  let replayReads = 0;
  await page.route("**/files/replays/*.mp4", route => {
    replayReads++;
    // The native file endpoint supports ranges. Chrome requires that contract to seek a cold MP4.
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || "");
    if (!range) return route.fulfill({body:videoBytes,contentType:"video/mp4",headers:{"Accept-Ranges":"bytes"}});
    const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), videoBytes.length-1) : videoBytes.length-1;
    if (start > end) return route.fulfill({status:416, headers:{"Content-Range":"bytes */" + videoBytes.length}});
    return route.fulfill({status:206,body:videoBytes.subarray(start,end+1),contentType:"video/mp4",
      headers:{"Accept-Ranges":"bytes", "Content-Range":`bytes ${start}-${end}/${videoBytes.length}`}});
  });
  const reported = nativeRun.benchmark;
  nativeRun.state = "running";
  reported.active_episode = { task_id:task.id, label:task.label, initial_state:49, step:0, max_steps:15, latest_inference_ms:null };
  await page.goto(origin + "/workbench/?view=runs&job=" + simulation + "#training");
  const camera = page.getByRole("figure", {name:"Rollout camera"});
  await camera.getByText("Waiting for a simulator observation.").waitFor();
  const episode = reported.active_episode;
  const publishFrame = (step, body) => {
    const hash = createHash("sha256").update(body).digest("hex");
    Object.assign(episode, {step, frame_url:livePath + step + "/" + hash + ".png", frame_sha256:hash});
  };
  publishFrame(0,Buffer.from("superseded"));
  await camera.getByText(/Camera frame unavailable/).waitFor();
  for (const [i, png] of fixtureFrames.entries()) {
    const bytes = Buffer.from(png,"base64");
    publishFrame(5*(i+1),bytes);
    files.set(episode.frame_url,bytes);
    await page.waitForFunction(({src, channel}) => {
      const img = document.querySelector('canvas[aria-label="Live simulator observation"]');
      if (!img || img.width !== 8 || img.dataset.frameSource !== src) return false;
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, 1, 1).data[channel] === 255;
    }, {src:episode.frame_url, channel:i});
    if (i === 0) {
      const previous = episode.frame_url;
      publishFrame(6,Buffer.from("temporarily unavailable"));
      files.set(episode.frame_url,503);
      await camera.getByText("Last simulator observation. Waiting for the next frame.").waitFor();
      assert.equal(await camera.getByRole("img").getAttribute("data-frame-source"),previous);
    }
  }
  // A camera URL left over from the previous episode must never appear under a new initial state.
  episode.initial_state = 50;
  episode.step = 0;
  await camera.getByText("Waiting for a simulator observation.").waitFor();
  assert.equal(await camera.getByRole("img").count(), 0);
  const otherReplay = "replays/task-0-init-50.mp4";
  const replayPrefix = "/api/training/vla/runs/" + simulation + "/files/";
  reported.tasks[0].trials.push({...task.trials[0],initial_state:50,replay:otherReplay});
  nativeRun.artifact_links[otherReplay] = replayPrefix + otherReplay;
  reported.active_episode = null;
  nativeRun.state = "completed";
  const player = camera.locator('video[aria-label="Recorded simulator episode"]');
  await player.waitFor();
  assert.equal(await player.evaluate(v => v.readyState),0);
  assert.equal(replayReads,0,"Completing a training run must not download the selected replay");
  await camera.locator("media-play-button").click();
  await page.waitForFunction(() => document.querySelector('video[aria-label="Recorded simulator episode"]')?.videoWidth === 16);
  assert.ok(replayReads > 0);
  assert.equal(await player.getAttribute("src"),replayPrefix + otherReplay);
  await choose(camera.getByRole("combobox", {name:"Recorded episode"}),replayPrefix + task.trials[0].replay);
  assert.equal(await player.getAttribute("src"),replayPrefix + task.trials[0].replay);
  assert.equal(await camera.getByRole("img").count(),0);
  nativeRun.state = "failed";
  nativeRun.artifact_links = {};
  await page.reload();
  await camera.getByText("No episode replay was published for this run.").waitFor();
  assert.equal(await player.count(),0);
  runs[simulation] = originalRun;
}
