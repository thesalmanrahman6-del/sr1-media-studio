import { getStore } from "@netlify/blobs";
import Jimp from "jimp";

function parseDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:([a-zA-Z0-9+.-]+\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("Invalid media data URL format.");
  }
  const mimeType = match[1];
  const base64Data = match[2];
  const buffer = Buffer.from(base64Data, "base64");
  let ext = (mimeType.split("/")[1] || "bin").replace("jpeg", "jpg").replace("mpeg", "mp3").replace("x-wav", "wav");
  return { mimeType, buffer, ext };
}

function dataUrlToBlob(dataUrl) {
  const { mimeType, buffer, ext } = parseDataUrl(dataUrl);
  return {
    blob: new Blob([buffer], { type: mimeType }),
    filename: `ref.${ext}`
  };
}

// Auto-crop any generated image (e.g. OpenAI 1024x1536 2:3) to exact 9:16 (864x1536) with zero black bars!
async function normalizeImageToExact9x16(rawDataUrl) {
  try {
    if (!rawDataUrl || !rawDataUrl.startsWith("data:")) return rawDataUrl;
    const { buffer } = parseDataUrl(rawDataUrl);
    const img = await Jimp.read(buffer);
    const w = img.bitmap.width;
    const h = img.bitmap.height;
    const targetRatio = 9 / 16;
    const currentRatio = w / h;

    if (Math.abs(currentRatio - targetRatio) < 0.005) {
      return rawDataUrl;
    }

    if (currentRatio > targetRatio) {
      const targetW = Math.round(h * targetRatio);
      const cropX = Math.max(0, Math.floor((w - targetW) / 2));
      img.crop(cropX, 0, targetW, h);
    } else {
      const targetH = Math.round(w / targetRatio);
      const cropY = Math.max(0, Math.floor((h - targetH) / 2));
      img.crop(0, cropY, w, targetH);
    }

    const outBuffer = await img.getBufferAsync(Jimp.MIME_PNG);
    return `data:image/png;base64,${outBuffer.toString("base64")}`;
  } catch (err) {
    console.warn("9:16 normalize fallback:", err.message);
    return rawDataUrl;
  }
}

async function fetchExternalUrlToDataUrl(imageUrl) {
  try {
    const res = await fetch(imageUrl);
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "image/png";
    const arrayBuffer = await res.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString("base64");
    return `data:${contentType};base64,${base64}`;
  } catch {
    return null;
  }
}

async function safeParseJson(res, providerName = "Server") {
  const rawText = await res.text();
  try {
    return JSON.parse(rawText);
  } catch {
    const cleanSnippet = rawText.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
    throw new Error(
      `${providerName} returned an HTML error page (HTTP ${res.status}). ${
        res.status === 502 || res.status === 504
          ? "Request timed out — please retry."
          : cleanSnippet || "Please try again."
      }`
    );
  }
}

export default async (req) => {
  const url = new URL(req.url);
  const store = getStore("sr1-media-studio-vault");
  const binaryStore = getStore("sr1-media-studio-binary");
  const refStore = getStore("sr1-media-studio-refs");
  const publicTempStore = getStore("sr1-media-studio-public-refs");
  const imageJobsStore = getStore("sr1-media-studio-img-jobs");
  const usageStore = getStore("sr1-media-studio-usage-log");

  // 1. Fast Binary Media Endpoint
  if (req.method === "GET" && (url.pathname.includes("/media/") || url.searchParams.has("media_id"))) {
    try {
      let mediaId = url.searchParams.get("media_id");
      if (!mediaId && url.pathname.includes("/media/")) {
        const lastPart = url.pathname.split("/media/")[1] || "";
        mediaId = lastPart.replace(/\.[a-zA-Z0-9]+$/, "");
      }
      if (!mediaId) return new Response("Missing media ID", { status: 400 });

      const isDownload = url.searchParams.get("dl") === "1";

      const binRecord = await binaryStore.get(mediaId, { type: "json" });
      if (binRecord && binRecord.dataUrl) {
        const { mimeType, buffer, ext } = parseDataUrl(binRecord.dataUrl);
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": mimeType,
            "Cache-Control": "public, max-age=31536000, immutable",
            ...(isDownload ? { "Content-Disposition": `attachment; filename="sr1_${mediaId}.${ext}"` } : {})
          }
        });
      }

      const legacyRecord = await store.get(mediaId, { type: "json" });
      if (legacyRecord && legacyRecord.url) {
        if (legacyRecord.url.startsWith("data:")) {
          const { mimeType, buffer, ext } = parseDataUrl(legacyRecord.url);
          return new Response(buffer, {
            status: 200,
            headers: {
              "Content-Type": mimeType,
              "Cache-Control": "public, max-age=31536000, immutable",
              ...(isDownload ? { "Content-Disposition": `attachment; filename="sr1_${mediaId}.${ext}"` } : {})
            }
          });
        } else if (legacyRecord.url.startsWith("http://") || legacyRecord.url.startsWith("https://")) {
          const upstream = await fetch(legacyRecord.url);
          if (upstream.ok) {
            const contentType = upstream.headers.get("content-type") || (legacyRecord.type === "video" ? "video/mp4" : "image/png");
            const ext = legacyRecord.type === "video" ? "mp4" : "png";
            const buf = Buffer.from(await upstream.arrayBuffer());
            return new Response(buf, {
              status: 200,
              headers: {
                "Content-Type": contentType,
                "Cache-Control": "public, max-age=86400",
                ...(isDownload ? { "Content-Disposition": `attachment; filename="sr1_${mediaId}.${ext}"` } : {})
              }
            });
          }
        }
      }

      const refRecord = await refStore.get(mediaId, { type: "json" });
      if (refRecord && refRecord.dataUrl) {
        const { mimeType, buffer, ext } = parseDataUrl(refRecord.dataUrl);
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": mimeType,
            "Cache-Control": "public, max-age=31536000, immutable",
            ...(isDownload ? { "Content-Disposition": `attachment; filename="sr1_${mediaId}.${ext}"` } : {})
          }
        });
      }

      return new Response("Media not found", { status: 404 });
    } catch (err) {
      return new Response("Error serving media: " + err.message, { status: 500 });
    }
  }

  // 2. Public HTTPS Media Bridge for Wizzx.ai Video API
  if (req.method === "GET" && (url.pathname.includes("/img/") || url.searchParams.has("img_id"))) {
    try {
      let imgId = url.searchParams.get("img_id");
      if (!imgId && url.pathname.includes("/img/")) {
        const lastPart = url.pathname.split("/img/")[1] || "";
        imgId = lastPart.replace(/\.[a-zA-Z0-9]+$/, "");
      }
      if (!imgId) return new Response("Missing media ID", { status: 400 });

      const record = await publicTempStore.get(imgId, { type: "json" });
      if (!record || !record.dataUrl) {
        return new Response("Media not found", { status: 404 });
      }
      const { mimeType, buffer } = parseDataUrl(record.dataUrl);
      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": mimeType,
          "Cache-Control": "public, max-age=86400"
        }
      });
    } catch (err) {
      return new Response("Error serving media: " + err.message, { status: 500 });
    }
  }

  // PIN Security Check
  const adminPin = process.env.STUDIO_PIN || "1234";
  const providedPin = req.headers.get("x-studio-pin");

  if (!providedPin || providedPin !== adminPin) {
    return Response.json(
      { error: "Invalid Studio PIN! Access Denied." },
      { status: 401 }
    );
  }

  if (req.headers.get("x-verify-only") === "true") {
    return Response.json({ verified: true });
  }

  async function resolveStoredIdToDataUrl(id) {
    if (!id) return null;
    const r = await refStore.get(id, { type: "json" });
    if (r?.dataUrl) return r.dataUrl;

    const b = await binaryStore.get(id, { type: "json" });
    if (b?.dataUrl) return b.dataUrl;

    const s = await store.get(id, { type: "json" });
    if (s?.url) {
      if (s.url.startsWith("data:")) return s.url;
      if (s.url.startsWith("http://") || s.url.startsWith("https://")) {
        const fetchedDataUrl = await fetchExternalUrlToDataUrl(s.url);
        if (fetchedDataUrl) {
          await binaryStore.setJSON(id, { dataUrl: fetchedDataUrl }).catch(() => {});
          return fetchedDataUrl;
        }
      }
    }
    return null;
  }

  async function stageMediaToPublicUrl(rawMedia, prefix = "vidref") {
    if (!rawMedia) return null;
    if (rawMedia.startsWith("http://") || rawMedia.startsWith("https://")) {
      return rawMedia;
    }
    if (rawMedia.startsWith("data:")) {
      const { ext } = parseDataUrl(rawMedia);
      const tempId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await publicTempStore.setJSON(tempId, { dataUrl: rawMedia, createdAt: Date.now() });
      return `${url.origin}/.netlify/functions/studio/img/${tempId}.${ext}`;
    }
    return null;
  }

  // GET Endpoints
  if (req.method === "GET") {
    const type = url.searchParams.get("type");

    if (type === "usage") {
      try {
        const { blobs } = await usageStore.list();
        const logs = await Promise.all(
          blobs.map(async (b) => await usageStore.get(b.key, { type: "json" }))
        );
        const valid = logs
          .filter(Boolean)
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return Response.json({ logs: valid });
      } catch (err) {
        return Response.json({ logs: [], error: err.message }, { status: 500 });
      }
    }

    if (type === "image_job_status") {
      const jobId = url.searchParams.get("job_id");
      if (!jobId) return Response.json({ status: "failed", error: "Missing job_id" }, { status: 400 });

      const job = await imageJobsStore.get(jobId, { type: "json" });
      if (!job) {
        return Response.json({ status: "processing" });
      }
      if (job.status === "completed") {
        const hydrated = await Promise.all(
          (job.records || []).map(async (rec) => {
            const bin = await binaryStore.get(rec.id, { type: "json" });
            return {
              ...rec,
              url: bin?.dataUrl || rec.url
            };
          })
        );
        return Response.json({ status: "completed", records: hydrated });
      }
      if (job.status === "failed") {
        return Response.json({ status: "failed", error: job.error || "Image generation failed" }, { status: 400 });
      }
      return Response.json({ status: "processing" });
    }

    if (type === "media_data") {
      const mediaId = url.searchParams.get("id");
      if (!mediaId) return Response.json({ error: "Missing id" }, { status: 400 });
      const resolvedDataUrl = await resolveStoredIdToDataUrl(mediaId);
      return Response.json({ dataUrl: resolvedDataUrl });
    }

    if (type === "item_refs") {
      const itemId = url.searchParams.get("id");
      if (!itemId) return Response.json({ refs: [], referenceImages: [] });
      const record = await store.get(itemId, { type: "json" });
      if (!record) return Response.json({ refs: [], referenceImages: [] });

      let resolvedEntries = [];
      if (Array.isArray(record.referenceIds) && record.referenceIds.length > 0) {
        const loaded = await Promise.all(
          record.referenceIds.map(async (rid, idx) => {
            if (!rid) return null;
            const r = await refStore.get(rid, { type: "json" });
            if (r?.dataUrl) {
              return { id: rid, name: r.name || `Reference #${idx + 1}`, dataUrl: r.dataUrl };
            }
            const fallbackDataUrl = await resolveStoredIdToDataUrl(rid);
            if (fallbackDataUrl) {
              return { id: rid, name: `Generated #${idx + 1}`, dataUrl: fallbackDataUrl };
            }
            return null;
          })
        );
        resolvedEntries = loaded.filter(Boolean);
      } else if (Array.isArray(record.referenceImages)) {
        resolvedEntries = record.referenceImages
          .filter(Boolean)
          .map((dataUrl, idx) => ({ id: `reused_${Date.now()}_${idx}`, name: `Reference #${idx + 1}`, dataUrl }));
      }
      return Response.json({
        refs: resolvedEntries,
        referenceImages: resolvedEntries.map((x) => x.dataUrl)
      });
    }

    if (type === "refs") {
      try {
        const { blobs } = await refStore.list();
        const refs = await Promise.all(
          blobs.map(async (b) => {
            const r = await refStore.get(b.key, { type: "json" });
            if (!r) return null;
            return {
              id: r.id,
              name: r.name,
              thumbUrl: `/.netlify/functions/studio/media/${r.id}.png`,
              createdAt: r.createdAt
            };
          })
        );
        const validRefs = refs
          .filter(Boolean)
          .sort((a, b) => b.createdAt - a.createdAt);
        return Response.json({ refs: validRefs });
      } catch (err) {
        return Response.json({ refs: [], error: err.message }, { status: 500 });
      }
    }

    if (type === "ref_data") {
      const refId = url.searchParams.get("id");
      if (!refId) return Response.json({ error: "Missing id" }, { status: 400 });
      const r = await refStore.get(refId, { type: "json" });
      return Response.json({ ref: r || null });
    }

    try {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 5), 100);
      const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
      const filterMode = url.searchParams.get("mode");

      const { blobs } = await store.list();
      const rawItems = await Promise.all(
        blobs.map(async (b) => {
          const item = await store.get(b.key, { type: "json" });
          if (!item) return null;

          let cleanUrl = item.url || "";
          if (cleanUrl.startsWith("data:")) {
            cleanUrl = `/.netlify/functions/studio/media/${item.id}.png`;
          }

          return {
            id: item.id,
            type: item.type,
            url: cleanUrl,
            prompt: item.prompt,
            model: item.model,
            meta: item.meta,
            hasRefs: Boolean(
              (Array.isArray(item.referenceIds) && item.referenceIds.length > 0) ||
              (Array.isArray(item.referenceImages) && item.referenceImages.length > 0)
            ),
            createdAt: item.createdAt
          };
        })
      );

      let validItems = rawItems
        .filter(Boolean)
        .sort((a, b) => b.createdAt - a.createdAt);

      if (filterMode === "image" || filterMode === "video") {
        validItems = validItems.filter((x) => (x.type || "").toLowerCase() === filterMode);
      }

      const total = validItems.length;
      const paged = validItems.slice(offset, offset + limit);

      return Response.json({
        items: paged,
        total,
        hasMore: offset + limit < total
      });
    } catch (err) {
      return Response.json({ items: [], total: 0, hasMore: false, error: err.message }, { status: 500 });
    }
  }

  // DELETE Endpoints (ALL deletes require DELETE_PIN!)
  if (req.method === "DELETE") {
    try {
      const deletePin = process.env.DELETE_PIN || adminPin;
      const providedDeletePin = req.headers.get("x-delete-pin");
      if (!providedDeletePin || providedDeletePin !== deletePin) {
        return Response.json(
          { error: "Invalid Delete PIN! ডিলিট করার অনুমতি নেই।" },
          { status: 403 }
        );
      }

      const body = await req.json();
      const { id, target, action, mode } = body;

      if (action === "delete_all_gallery") {
        const targetMode = mode ? String(mode).toLowerCase() : null;
        const { blobs } = await store.list();
        let deletedCount = 0;

        await Promise.all(
          blobs.map(async (b) => {
            const item = await store.get(b.key, { type: "json" });
            const itemType = (item?.type || "").toLowerCase();
            if (!targetMode || itemType === targetMode) {
              await store.delete(b.key);
              await binaryStore.delete(b.key).catch(() => {});
              deletedCount++;
            }
          })
        );

        if (!targetMode) {
          const { blobs: binBlobs } = await binaryStore.list();
          await Promise.all(binBlobs.map((b) => binaryStore.delete(b.key).catch(() => {})));
        }

        try {
          const { blobs: tempBlobs } = await publicTempStore.list();
          await Promise.all(tempBlobs.map((b) => publicTempStore.delete(b.key).catch(() => {})));
        } catch {}

        return Response.json({ deletedAll: true, deletedCount });
      }

      if (action === "delete_all_refs") {
        const { blobs } = await refStore.list();
        let deletedCount = 0;
        await Promise.all(
          blobs.map(async (b) => {
            await refStore.delete(b.key).catch(() => {});
            deletedCount++;
          })
        );
        return Response.json({ deletedAllRefs: true, deletedCount });
      }

      if (id) {
        if (target === "ref") {
          await refStore.delete(id);
        } else {
          await store.delete(id);
          await binaryStore.delete(id).catch(() => {});
        }
      }
      return Response.json({ deleted: true });
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }

  // POST Endpoints
  if (req.method === "POST") {
    try {
      const body = await req.json();

      if (body.action === "save_ref") {
        const id = `ref_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const record = {
          id,
          name: (body.name || "Character").trim(),
          dataUrl: body.dataUrl,
          createdAt: Date.now()
        };
        await refStore.setJSON(id, record);
        return Response.json({
          saved: true,
          ref: {
            id,
            name: record.name,
            thumbUrl: `/.netlify/functions/studio/media/${id}.png`,
            createdAt: record.createdAt
          }
        });
      }

      // 1. Poll Wizzx.ai Video Task Status
      if (body.action === "poll") {
        let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
        rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
        const wizzxKey = process.env.WIZZX_API_KEY;

        if (!wizzxKey) {
          return Response.json(
            { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
            { status: 400 }
          );
        }

        const pollRes = await fetch(`${rawBase}/api/v1/task/status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${wizzxKey}`
          },
          body: JSON.stringify({ task_id: body.taskId })
        });
        const pollData = await safeParseJson(pollRes, "Wizzx AI");
        const taskInfo = pollData.data || pollData;
        const status = (taskInfo.status || "").toUpperCase();

        if (status === "FAILED" || status === "ERROR") {
          return Response.json(
            { status: "failed", error: taskInfo.error || pollData.message || "Generation failed on Wizzx AI." },
            { status: 400 }
          );
        }

        const resultUrls = Array.isArray(taskInfo.result_urls) ? taskInfo.result_urls : [];
        const singleUrl = taskInfo.url || taskInfo.video_url || taskInfo.output?.url;
        const finalUrls = resultUrls.length > 0 ? resultUrls : singleUrl ? [singleUrl] : [];

        if (status === "SUCCEEDED" || finalUrls.length > 0) {
          const savedRecords = [];
          const usedRefIds = Array.isArray(body.referenceIds) ? body.referenceIds : [];
          for (const mediaUrl of finalUrls) {
            const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const record = {
              id,
              type: body.mode,
              url: mediaUrl,
              prompt: body.prompt,
              model: body.model,
              meta: body.meta,
              referenceIds: usedRefIds,
              createdAt: Date.now()
            };
            await store.setJSON(id, record);
            savedRecords.push(record);

            // Save permanent usage log (survives gallery delete)
            const durMatch = String(body.meta || "").match(/(\d+)s/);
            const durSec = durMatch ? Number(durMatch[1]) : 0;
            const logId = `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            await usageStore.setJSON(logId, {
              id: logId,
              date: new Date().toISOString().slice(0, 10),
              type: body.mode || "video",
              model: body.model || "minimax-h3",
              duration: durSec,
              resolution: body.model === "seedance-2.0-mini" ? "720p" : "768p",
              createdAt: Date.now()
            });
          }
          return Response.json({ status: "completed", records: savedRecords });
        }

        return Response.json({ status: status || "PROCESSING", raw: pollData });
      }

      // 2. Submit New Job
      const isVideo = body.mode === "video";
      const rawRefs = Array.isArray(body.referenceImages) ? body.referenceImages : [];
      const refIds = Array.isArray(body.referenceIds) ? body.referenceIds : [];
      const clientRefNames = Array.isArray(body.referenceNames) ? body.referenceNames : [];

      async function resolveAllRefEntries(limit) {
        const resolved = [];
        const total = Math.min(Math.max(rawRefs.length, refIds.length), limit);
        for (let i = 0; i < total; i++) {
          const item = rawRefs[i];
          const rid = refIds[i];
          const fallbackName = (clientRefNames[i] || `Character #${i + 1}`).trim();

          if (item && item.startsWith("data:")) {
            resolved.push({ dataUrl: item, name: fallbackName, index: i + 1, id: rid || "" });
            continue;
          }
          if (item && (item.startsWith("http://") || item.startsWith("https://"))) {
            const fetched = await fetchExternalUrlToDataUrl(item);
            if (fetched) {
              resolved.push({ dataUrl: fetched, name: fallbackName, index: i + 1, id: rid || "" });
              continue;
            }
          }
          if (rid) {
            const r = await refStore.get(rid, { type: "json" });
            if (r?.dataUrl) {
              resolved.push({
                dataUrl: r.dataUrl,
                name: (r.name || fallbackName).trim(),
                index: i + 1,
                id: rid
              });
              continue;
            }
            const resolvedFromStore = await resolveStoredIdToDataUrl(rid);
            if (resolvedFromStore) {
              resolved.push({
                dataUrl: resolvedFromStore,
                name: fallbackName,
                index: i + 1,
                id: rid
              });
            }
          }
        }
        return resolved;
      }

      if (isVideo) {
        // VIDEO STUDIO -> Wizzx.ai (Locked 9:16 | Default: minimax-h3 @ 768p up to 30s | Secondary: seedance-2.0-mini @ locked 720p)
        let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
        rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
        const wizzxKey = process.env.WIZZX_API_KEY;

        if (!wizzxKey) {
          return Response.json(
            { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
            { status: 400 }
          );
        }

        const videoModel = body.videoModel === "seedance-2.0-mini" ? "seedance-2.0-mini" : "minimax-h3";
        const resolvedAspectRatio = "9:16";

        if (videoModel === "minimax-h3") {
          let rawFirstFrame = body.firstFrameDataUrl || "";
          if (!rawFirstFrame && body.firstFrameId) {
            rawFirstFrame = await resolveStoredIdToDataUrl(body.firstFrameId);
          }

          const rawSubjImgs = Array.isArray(body.subjectImages) ? body.subjectImages.slice(0, 2) : [];
          if (rawSubjImgs.length === 0 && (body.subjectImageDataUrl || body.subjectImageId)) {
            rawSubjImgs.push({ id: body.subjectImageId || "", dataUrl: body.subjectImageDataUrl || "" });
          }

          const resolvedSubjDataUrls = [];
          for (const item of rawSubjImgs) {
            let d = item?.dataUrl || "";
            if (!d && item?.id) {
              d = await resolveStoredIdToDataUrl(item.id);
            }
            if (d) resolvedSubjDataUrls.push(d);
          }

          const rawRefAudio = body.audioDataUrl || "";

          const [firstFrameUrl, refImageUrls, refAudioUrl] = await Promise.all([
            stageMediaToPublicUrl(rawFirstFrame, "h3frame"),
            Promise.all(resolvedSubjDataUrls.map((d, idx) => stageMediaToPublicUrl(d, `h3refimg${idx + 1}`))),
            stageMediaToPublicUrl(rawRefAudio, "h3audio")
          ]);

          const validRefImageUrls = refImageUrls.filter(Boolean);
          const duration = Math.min(Math.max(Number(body.duration) || 6, 4), 30);
          const resolution = "768p";

          const h3Payload = {
            prompt: body.prompt,
            duration,
            resolution,
            aspect_ratio: resolvedAspectRatio,
            generate_audio: body.audio !== false,
            ...(firstFrameUrl ? { first_frame_image: firstFrameUrl, image_url: firstFrameUrl } : {}),
            ...(validRefImageUrls.length > 0
              ? {
                  reference_image: validRefImageUrls[0],
                  reference_images: validRefImageUrls,
                  subject_reference: validRefImageUrls[0],
                  subject_references: validRefImageUrls,
                  image_urls: validRefImageUrls
                }
              : {}),
            ...(refAudioUrl ? { reference_audio: refAudioUrl, audio_url: refAudioUrl } : {})
          };

          const apiRes = await fetch(`${rawBase}/api/v1/task/submit/minimax-h3`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${wizzxKey}`
            },
            body: JSON.stringify(h3Payload)
          });
          const data = await safeParseJson(apiRes, "Wizzx AI (MiniMax-H3)");

          if (!apiRes.ok || (data.code !== undefined && data.code !== 0)) {
            return Response.json(
              { error: data.message || data.error?.message || "MiniMax-H3 submission failed", raw: data },
              { status: apiRes.ok ? 400 : apiRes.status }
            );
          }

          const taskId = data.data?.task_id || data.task_id;
          if (taskId) {
            const refTags = [
              firstFrameUrl ? "1st Frame" : "",
              validRefImageUrls.length > 0 ? `${validRefImageUrls.length} Ref Img` : "",
              refAudioUrl ? "Ref Audio" : ""
            ].filter(Boolean);
            return Response.json({
              status: "processing",
              taskId,
              meta: `MiniMax-H3 • ${duration}s • ${resolution} • ${resolvedAspectRatio}${refTags.length ? " • " + refTags.join("+") : ""}`
            });
          }
          return Response.json({ error: "Task ID পাওয়া যায়নি", raw: data }, { status: 500 });
        } else {
          const singleRefList = await resolveAllRefEntries(1);
          const hasRef = singleRefList.length > 0;
          let publicImageUrls = [];
          if (hasRef) {
            const staged = await stageMediaToPublicUrl(singleRefList[0].dataUrl, "vidref");
            if (staged) publicImageUrls = [staged];
          }

          const resolution = "720p"; // Locked 720p for Seedance 2.0 Mini
          const duration = Math.min(Math.max(Number(body.duration) || 5, 4), 15);

          const payload = {
            prompt: body.prompt,
            type: hasRef ? "image-to-video" : "text-to-video",
            duration,
            resolution,
            aspect_ratio: resolvedAspectRatio,
            generate_audio: body.audio !== false,
            ...(hasRef ? { image_urls: publicImageUrls } : {})
          };

          const apiRes = await fetch(`${rawBase}/api/v1/task/submit/seedance-2.0-mini`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${wizzxKey}`
            },
            body: JSON.stringify(payload)
          });
          const data = await safeParseJson(apiRes, "Wizzx AI");

          if (!apiRes.ok || (data.code !== undefined && data.code !== 0)) {
            return Response.json(
              { error: data.message || data.error?.message || "Video submission failed", raw: data },
              { status: apiRes.ok ? 400 : apiRes.status }
            );
          }

          const taskId = data.data?.task_id || data.task_id;
          if (taskId) {
            return Response.json({
              status: "processing",
              taskId,
              meta: `2.0 Mini • ${duration}s • ${resolution} • ${resolvedAspectRatio}`
            });
          }
          return Response.json({ error: "Task ID পাওয়া যায়নি", raw: data }, { status: 500 });
        }
      } else {
        // IMAGE STUDIO -> Official OpenAI API + Auto-normalize output to exact 9:16 (864x1536) with zero black bars!
        const openaiKey = process.env.OPENAI_API_KEY;
        if (!openaiKey) {
          return Response.json(
            { error: "Netlify-তে OPENAI_API_KEY সেট করা নেই। Environment Variables-এ OPENAI_API_KEY যোগ করুন।" },
            { status: 400 }
          );
        }

        const jobId = body.clientJobId || `imgjob_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        await imageJobsStore.setJSON(jobId, { status: "processing", createdAt: Date.now() });

        try {
          const refEntries = await resolveAllRefEntries(16);
          const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);
          const resolvedModel = "gpt-image-2.5-sunburst";
          const resolvedAspectRatio = "9:16";
          const lockedSize = "1024x1536";
          const lockedQuality = "low";

          const ordLabel = (n) => {
            if (n === 1) return "1st";
            if (n === 2) return "2nd";
            if (n === 3) return "3rd";
            return `${n}th`;
          };

          let finalPrompt = `${body.prompt}\n\n[Full-Bleed 9:16 Vertical Framing: Compose the scene cleanly centered for a tall 9:16 vertical frame, filling edge-to-edge with no black bars, borders, or letterboxing.]`;
          if (refEntries.length > 0) {
            const mappingLines = refEntries
              .map(
                (entry) =>
                  `• ${ordLabel(entry.index)} image (Reference Image #${entry.index}) = "${entry.name}". Render the exact character, face, species, crown/accessories, and outfit from Reference Image #${entry.index} wherever the prompt says "${ordLabel(entry.index)} image character" or "${entry.name}".`
              )
              .join("\n");

            finalPrompt += `\n\n[MANDATORY CHARACTER REFERENCE ORDER — DO NOT SWAP]:\n${mappingLines}\nPlace EVERY numbered character in their exact described position and role, distinct from background extras.`;
          }

          if (body.strictPrompt !== false) {
            finalPrompt += `\n[Strict Visual Adherence: Follow every clothing type, collar, crown, fabric, color, and pose detail literally as written. Keep collared button-up shirts strictly distinct from t-shirts/tees and preserve exact colors and character identity from each numbered reference image.]`;
          }

          async function generateOneViaResponsesApi() {
            const contentBlocks = [];
            for (const entry of refEntries) {
              contentBlocks.push({
                type: "input_text",
                text: `Reference Image #${entry.index} (${ordLabel(entry.index)} image character — "${entry.name}"):`
              });
              contentBlocks.push({
                type: "input_image",
                image_url: entry.dataUrl,
                detail: "high"
              });
            }
            contentBlocks.push({
              type: "input_text",
              text: finalPrompt
            });

            const resp = await fetch("https://api.openai.com/v1/responses", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${openaiKey}`
              },
              body: JSON.stringify({
                model: "gpt-4.1-mini",
                input: [
                  {
                    role: "user",
                    content: contentBlocks
                  }
                ],
                tools: [
                  {
                    type: "image_generation",
                    model: resolvedModel,
                    size: lockedSize,
                    quality: lockedQuality
                  }
                ],
                tool_choice: { type: "image_generation" }
              })
            });

            const respData = await safeParseJson(resp, "OpenAI Responses API");
            if (!resp.ok) {
              throw new Error(respData.error?.message || `Responses API HTTP ${resp.status}`);
            }

            const outputs = Array.isArray(respData.output) ? respData.output : [];
            const imgCall = outputs.find((o) => o.type === "image_generation_call" && o.result);
            if (!imgCall || !imgCall.result) {
              throw new Error("No image_generation_call result in Responses API output");
            }
            return `data:image/png;base64,${imgCall.result}`;
          }

          async function generateBatchViaImagesApi() {
            let openaiData;
            if (refEntries.length > 0) {
              const formData = new FormData();
              formData.append("model", resolvedModel);
              formData.append("prompt", finalPrompt);
              formData.append("n", String(batchCount));
              formData.append("size", lockedSize);
              formData.append("quality", lockedQuality);

              refEntries.forEach((entry) => {
                const { blob, filename } = dataUrlToBlob(entry.dataUrl);
                const safeSlug = entry.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "char";
                formData.append("image[]", blob, `image_${entry.index}_${safeSlug}_${filename}`);
              });

              const oaiRes = await fetch("https://api.openai.com/v1/images/edits", {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${openaiKey}`
                },
                body: formData
              });
              openaiData = await safeParseJson(oaiRes, "OpenAI Image Edit");
              if (!oaiRes.ok) {
                throw new Error(openaiData.error?.message || `OpenAI ${resolvedModel} Edit failed`);
              }
            } else {
              const oaiRes = await fetch("https://api.openai.com/v1/images/generations", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${openaiKey}`
                },
                body: JSON.stringify({
                  model: resolvedModel,
                  prompt: finalPrompt,
                  n: batchCount,
                  size: lockedSize,
                  quality: lockedQuality
                })
              });
              openaiData = await safeParseJson(oaiRes, "OpenAI Image Generation");
              if (!oaiRes.ok) {
                throw new Error(openaiData.error?.message || `OpenAI ${resolvedModel} Generation failed`);
              }
            }

            const imagesList = Array.isArray(openaiData.data) ? openaiData.data : [];
            return imagesList
              .map((item) => item.url || (item.b64_json ? `data:image/png;base64,${item.b64_json}` : null))
              .filter(Boolean);
          }

          let generatedDataUrls = [];
          if (refEntries.length > 0) {
            try {
              generatedDataUrls = await Promise.all(
                Array.from({ length: batchCount }, () => generateOneViaResponsesApi())
              );
            } catch (respErr) {
              console.warn("Responses API fallback to Images API:", respErr.message);
              generatedDataUrls = await generateBatchViaImagesApi();
            }
          } else {
            generatedDataUrls = await generateBatchViaImagesApi();
          }

          if (generatedDataUrls.length === 0) {
            const errMsg = "OpenAI থেকে কোনো ইমেজ পাওয়া যায়নি।";
            await imageJobsStore.setJSON(jobId, { status: "failed", error: errMsg });
            return Response.json({ error: errMsg }, { status: 500 });
          }

          const normalizedDataUrls = await Promise.all(
            generatedDataUrls.map((d) => normalizeImageToExact9x16(d))
          );

          const persistedRefIds = [];
          for (const entry of refEntries) {
            if (entry.id && (entry.id.startsWith("ref_") || entry.id.startsWith("media_"))) {
              persistedRefIds.push(entry.id);
            } else {
              const newRefId = `ref_${Date.now()}_${entry.index}_${Math.random().toString(36).slice(2, 6)}`;
              await refStore.setJSON(newRefId, {
                id: newRefId,
                name: entry.name || `Reference #${entry.index}`,
                dataUrl: entry.dataUrl,
                createdAt: Date.now()
              });
              persistedRefIds.push(newRefId);
            }
          }

          const savedRecords = [];
          const lightweightRecords = [];
          for (const rawDataUrl of normalizedDataUrls) {
            const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const lightweightUrl = rawDataUrl.startsWith("data:")
              ? `/.netlify/functions/studio/media/${id}.png`
              : rawDataUrl;

            if (rawDataUrl.startsWith("data:")) {
              await binaryStore.setJSON(id, { dataUrl: rawDataUrl });
            }

            const record = {
              id,
              type: "image",
              url: lightweightUrl,
              prompt: body.prompt,
              model: resolvedModel,
              meta: `${resolvedAspectRatio} • 1K • Low • ${resolvedModel}${refEntries.length ? " • " + refEntries.length + " Refs" : ""}`,
              referenceIds: persistedRefIds.slice(0, 16),
              createdAt: Date.now()
            };
            await store.setJSON(id, record);
            lightweightRecords.push(record);
            savedRecords.push({
              ...record,
              url: rawDataUrl
            });
          }

          await imageJobsStore.setJSON(jobId, {
            status: "completed",
            records: lightweightRecords,
            completedAt: Date.now()
          });

          return Response.json({ status: "completed", jobId, records: savedRecords });
        } catch (innerErr) {
          await imageJobsStore.setJSON(jobId, { status: "failed", error: innerErr.message });
          throw innerErr;
        }
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};