import { getStore } from "@netlify/blobs";

function parseDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) {
    throw new Error("Invalid reference image format.");
  }
  const mimeType = match[1];
  const base64Data = match[2];
  const buffer = Buffer.from(base64Data, "base64");
  const ext = (mimeType.split("/")[1] || "png").replace("jpeg", "jpg");
  return { mimeType, buffer, ext };
}

function dataUrlToBlob(dataUrl) {
  const { mimeType, buffer, ext } = parseDataUrl(dataUrl);
  return {
    blob: new Blob([buffer], { type: mimeType }),
    filename: `ref.${ext}`
  };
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

  // 1. Fast Binary Media Endpoint
  if (req.method === "GET" && (url.pathname.includes("/media/") || url.searchParams.has("media_id"))) {
    try {
      let mediaId = url.searchParams.get("media_id");
      if (!mediaId && url.pathname.includes("/media/")) {
        const lastPart = url.pathname.split("/media/")[1] || "";
        mediaId = lastPart.replace(/\.[a-zA-Z0-9]+$/, "");
      }
      if (!mediaId) return new Response("Missing media ID", { status: 400 });

      const binRecord = await binaryStore.get(mediaId, { type: "json" });
      if (binRecord && binRecord.dataUrl) {
        const { mimeType, buffer } = parseDataUrl(binRecord.dataUrl);
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": mimeType,
            "Cache-Control": "public, max-age=31536000, immutable"
          }
        });
      }

      const legacyRecord = await store.get(mediaId, { type: "json" });
      if (legacyRecord && legacyRecord.url && legacyRecord.url.startsWith("data:")) {
        const { mimeType, buffer } = parseDataUrl(legacyRecord.url);
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": mimeType,
            "Cache-Control": "public, max-age=31536000, immutable"
          }
        });
      }

      const refRecord = await refStore.get(mediaId, { type: "json" });
      if (refRecord && refRecord.dataUrl) {
        const { mimeType, buffer } = parseDataUrl(refRecord.dataUrl);
        return new Response(buffer, {
          status: 200,
          headers: {
            "Content-Type": mimeType,
            "Cache-Control": "public, max-age=31536000, immutable"
          }
        });
      }

      return new Response("Media not found", { status: 404 });
    } catch (err) {
      return new Response("Error serving media: " + err.message, { status: 500 });
    }
  }

  // 2. Public HTTPS Image Bridge for Video APIs
  if (req.method === "GET" && (url.pathname.includes("/img/") || url.searchParams.has("img_id"))) {
    try {
      let imgId = url.searchParams.get("img_id");
      if (!imgId && url.pathname.includes("/img/")) {
        const lastPart = url.pathname.split("/img/")[1] || "";
        imgId = lastPart.replace(/\.[a-zA-Z0-9]+$/, "");
      }
      if (!imgId) return new Response("Missing image ID", { status: 400 });

      const record = await publicTempStore.get(imgId, { type: "json" });
      if (!record || !record.dataUrl) {
        return new Response("Image not found", { status: 404 });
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
      return new Response("Error serving image: " + err.message, { status: 500 });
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

  // GET Endpoints
  if (req.method === "GET") {
    const type = url.searchParams.get("type");

    // Poll Background OpenAI Image Job Status (Prevents HTTP 504 Timeout!)
    if (type === "image_job_status") {
      const jobId = url.searchParams.get("job_id");
      if (!jobId) return Response.json({ status: "failed", error: "Missing job_id" }, { status: 400 });

      const job = await imageJobsStore.get(jobId, { type: "json" });
      if (!job) {
        return Response.json({ status: "processing" });
      }
      if (job.status === "completed") {
        // Hydrate full dataUrls for immediate 0ms rendering on browser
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
      const binRecord = await binaryStore.get(mediaId, { type: "json" });
      if (binRecord && binRecord.dataUrl) {
        return Response.json({ dataUrl: binRecord.dataUrl });
      }
      const legacyRecord = await store.get(mediaId, { type: "json" });
      if (legacyRecord && legacyRecord.url) {
        return Response.json({ dataUrl: legacyRecord.url });
      }
      return Response.json({ dataUrl: null });
    }

    if (type === "item_refs") {
      const itemId = url.searchParams.get("id");
      if (!itemId) return Response.json({ referenceImages: [] });
      const record = await store.get(itemId, { type: "json" });
      if (!record) return Response.json({ referenceImages: [] });

      let resolvedRefs = [];
      if (Array.isArray(record.referenceIds) && record.referenceIds.length > 0) {
        const loaded = await Promise.all(
          record.referenceIds.map(async (rid) => {
            const r = await refStore.get(rid, { type: "json" });
            if (r?.dataUrl) return r.dataUrl;
            const b = await binaryStore.get(rid, { type: "json" });
            return b?.dataUrl || null;
          })
        );
        resolvedRefs = loaded.filter(Boolean);
      } else if (Array.isArray(record.referenceImages)) {
        resolvedRefs = record.referenceImages;
      }
      return Response.json({ referenceImages: resolvedRefs });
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

  // DELETE Endpoints
  if (req.method === "DELETE") {
    try {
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

      // 1. Poll Video Task Status
      if (body.action === "poll") {
        const provider = body.provider || (body.model === "seedance-1.5-pro" ? "wavespeed" : "wizzx");

        if (provider === "wavespeed") {
          const wsKey = process.env.WAVESPEED_API_KEY;
          if (!wsKey) {
            return Response.json(
              { error: "Netlify-তে WAVESPEED_API_KEY সেট করা নেই। Environment Variables-এ WAVESPEED_API_KEY যোগ করুন।" },
              { status: 400 }
            );
          }

          const pollRes = await fetch(`https://api.wavespeed.ai/api/v3/predictions/${encodeURIComponent(body.taskId)}/result`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${wsKey}`
            }
          });
          const pollData = await safeParseJson(pollRes, "WaveSpeed");
          const taskInfo = pollData.data || pollData;
          const status = (taskInfo.status || "").toLowerCase();

          if (status === "failed" || status === "error") {
            return Response.json(
              { status: "failed", error: taskInfo.error || pollData.message || "WaveSpeed generation failed." },
              { status: 400 }
            );
          }

          const outputs = Array.isArray(taskInfo.outputs) ? taskInfo.outputs : [];
          if (status === "completed" || outputs.length > 0) {
            const savedRecords = [];
            const usedRefIds = Array.isArray(body.referenceIds) ? body.referenceIds : [];
            for (const mediaUrl of outputs) {
              const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              const record = {
                id,
                type: "video",
                url: mediaUrl,
                prompt: body.prompt,
                model: body.model || "seedance-1.5-pro",
                meta: body.meta,
                referenceIds: usedRefIds,
                createdAt: Date.now()
              };
              await store.setJSON(id, record);
              savedRecords.push(record);
            }
            return Response.json({ status: "completed", records: savedRecords });
          }

          return Response.json({ status: status || "processing", raw: pollData });
        } else {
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
              { status: "failed", error: taskInfo.error || pollData.message || "Generation failed on server." },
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
            }
            return Response.json({ status: "completed", records: savedRecords });
          }

          return Response.json({ status: status || "PROCESSING", raw: pollData });
        }
      }

      // 2. Submit New Job
      const isVideo = body.mode === "video";
      const rawRefs = Array.isArray(body.referenceImages) ? body.referenceImages : [];
      const refIds = Array.isArray(body.referenceIds) ? body.referenceIds : [];

      async function resolveAllRefDataUrls(limit) {
        const resolved = [];
        for (let i = 0; i < Math.min(Math.max(rawRefs.length, refIds.length), limit); i++) {
          const item = rawRefs[i];
          if (item && (item.startsWith("data:") || item.startsWith("http"))) {
            resolved.push(item);
          } else if (refIds[i]) {
            const r = await refStore.get(refIds[i], { type: "json" });
            if (r?.dataUrl) {
              resolved.push(r.dataUrl);
              continue;
            }
            const b = await binaryStore.get(refIds[i], { type: "json" });
            if (b?.dataUrl) resolved.push(b.dataUrl);
          }
        }
        return resolved;
      }

      if (isVideo) {
        const videoModel = body.videoModel === "seedance-1.5-pro" ? "seedance-1.5-pro" : "seedance-2.0-mini";
        const resolution = body.resolution === "720p" ? "720p" : "480p";
        const singleRefList = await resolveAllRefDataUrls(1);
        const hasRef = singleRefList.length > 0;

        let publicImageUrls = [];
        if (hasRef) {
          const rawImg = singleRefList[0];
          if (rawImg.startsWith("http://") || rawImg.startsWith("https://")) {
            publicImageUrls = [rawImg];
          } else {
            const { ext } = parseDataUrl(rawImg);
            const tempId = `vidref_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            await publicTempStore.setJSON(tempId, { dataUrl: rawImg, createdAt: Date.now() });
            const publicUrl = `${url.origin}/.netlify/functions/studio/img/${tempId}.${ext}`;
            publicImageUrls = [publicUrl];
          }
        }

        if (videoModel === "seedance-1.5-pro") {
          const wsKey = process.env.WAVESPEED_API_KEY;
          if (!wsKey) {
            return Response.json(
              { error: "Netlify-তে WAVESPEED_API_KEY সেট করা নেই। Environment Variables-এ WAVESPEED_API_KEY যোগ করুন।" },
              { status: 400 }
            );
          }

          const duration = Math.min(Math.max(Number(body.duration) || 5, 4), 12);
          const endpoint = hasRef
            ? "https://api.wavespeed.ai/api/v3/bytedance/seedance-v1.5-pro/image-to-video"
            : "https://api.wavespeed.ai/api/v3/bytedance/seedance-v1.5-pro/text-to-video";

          const wsPayload = {
            prompt: body.prompt,
            duration,
            resolution,
            aspect_ratio: "9:16",
            generate_audio: body.audio !== false,
            ...(hasRef ? { image: publicImageUrls[0] } : {})
          };

          const wsRes = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${wsKey}`
            },
            body: JSON.stringify(wsPayload)
          });
          const wsData = await safeParseJson(wsRes, "WaveSpeed");

          if (!wsRes.ok || (wsData.code !== undefined && wsData.code !== 200 && wsData.code !== 0)) {
            return Response.json(
              { error: wsData.message || wsData.error || "WaveSpeed Seedance 1.5 Pro submission failed", raw: wsData },
              { status: wsRes.ok ? 400 : wsRes.status }
            );
          }

          const taskId = wsData.data?.id || wsData.id;
          if (taskId) {
            return Response.json({
              status: "processing",
              provider: "wavespeed",
              taskId,
              meta: `1.5 Pro • ${duration}s • ${resolution} • 9:16`
            });
          }
          return Response.json({ error: "WaveSpeed Task ID পাওয়া যায়নি", raw: wsData }, { status: 500 });
        } else {
          let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
          rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
          const wizzxKey = process.env.WIZZX_API_KEY;

          if (!wizzxKey) {
            return Response.json(
              { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
              { status: 400 }
            );
          }

          const duration = Math.min(Math.max(Number(body.duration) || 5, 4), 15);
          const payload = {
            prompt: body.prompt,
            type: hasRef ? "image-to-video" : "text-to-video",
            duration,
            resolution,
            aspect_ratio: "9:16",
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
              provider: "wizzx",
              taskId,
              meta: `2.0 Mini • ${duration}s • ${resolution} • 9:16`
            });
          }
          return Response.json({ error: "Task ID পাওয়া যায়নি", raw: data }, { status: 500 });
        }
      } else {
        // IMAGE STUDIO -> Official OpenAI API with Async Job ID tracking so HTTP 504 never breaks UI!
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
          const imageRefs = await resolveAllRefDataUrls(16);
          const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);
          const validModels = [
            "gpt-image-2.6-sunburst",
            "gpt-image-2.6-flare",
            "gpt-image-2.5-sunburst",
            "gpt-image-2.5-flare",
            "gpt-image-2"
          ];
          const resolvedModel = validModels.includes(body.imageModel)
            ? body.imageModel
            : "gpt-image-2.6-sunburst";

          let finalPrompt = body.prompt;
          if (body.strictPrompt !== false) {
            finalPrompt = `${body.prompt}

[Strict Visual Adherence: Follow every clothing type, collar, fabric, color, and pose detail literally as written. Keep collared button-up shirts strictly distinct from t-shirts/tees and preserve exact colors and character identity.]`;
          }

          let openaiData;
          if (imageRefs.length > 0) {
            const formData = new FormData();
            formData.append("model", resolvedModel);
            formData.append("prompt", finalPrompt);
            formData.append("n", String(batchCount));
            formData.append("size", "1024x1536");
            formData.append("quality", "high");

            imageRefs.forEach((dataUrl, idx) => {
              const { blob, filename } = dataUrlToBlob(dataUrl);
              formData.append("image[]", blob, `ref_${idx + 1}_${filename}`);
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
              const errMsg = openaiData.error?.message || `OpenAI ${resolvedModel} Edit failed`;
              await imageJobsStore.setJSON(jobId, { status: "failed", error: errMsg });
              return Response.json({ error: errMsg, raw: openaiData }, { status: oaiRes.status });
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
                size: "1024x1536",
                quality: "high"
              })
            });
            openaiData = await safeParseJson(oaiRes, "OpenAI Image Generation");

            if (!oaiRes.ok) {
              const errMsg = openaiData.error?.message || `OpenAI ${resolvedModel} Generation failed`;
              await imageJobsStore.setJSON(jobId, { status: "failed", error: errMsg });
              return Response.json({ error: errMsg, raw: openaiData }, { status: oaiRes.status });
            }
          }

          const imagesList = Array.isArray(openaiData.data) ? openaiData.data : [];
          if (imagesList.length === 0) {
            const errMsg = "OpenAI থেকে কোনো ইমেজ পাওয়া যায়নি।";
            await imageJobsStore.setJSON(jobId, { status: "failed", error: errMsg });
            return Response.json({ error: errMsg }, { status: 500 });
          }

          const savedRecords = [];
          const lightweightRecords = [];
          for (const item of imagesList) {
            const rawDataUrl = item.url || (item.b64_json ? `data:image/png;base64,${item.b64_json}` : null);
            if (!rawDataUrl) continue;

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
              meta: `9:16 • ${resolvedModel}${imageRefs.length ? " • " + imageRefs.length + " Refs" : ""}`,
              referenceIds: refIds.slice(0, 16),
              createdAt: Date.now()
            };
            await store.setJSON(id, record);
            lightweightRecords.push(record);
            savedRecords.push({
              ...record,
              url: rawDataUrl
            });
          }

          // Mark job completed in store so even if Netlify gateway timed out at 26s, client polling retrieves it seamlessly!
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