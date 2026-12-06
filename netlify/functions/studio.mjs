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

  // 2. Public HTTPS Image Bridge for Wizzx.ai (Serves up to 16 reference images via https:// URLs)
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

      // 1. Poll Wizzx.ai Task Status (Uses WIZZX_IMAGE_API_KEY for Image Studio, WIZZX_API_KEY for Video Studio)
      if (body.action === "poll") {
        let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
        rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
        const isImagePoll = body.mode === "image";
        const wizzxKey = isImagePoll
          ? (process.env.WIZZX_IMAGE_API_KEY || process.env.WIZZX_API_KEY)
          : process.env.WIZZX_API_KEY;

        if (!wizzxKey) {
          return Response.json(
            {
              error: isImagePoll
                ? "Netlify-তে WIZZX_IMAGE_API_KEY সেট করা নেই। Environment Variables-এ WIZZX_IMAGE_API_KEY যোগ করুন।"
                : "Netlify-তে WIZZX_API_KEY সেট করা নেই।"
            },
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
        const singleUrl = taskInfo.url || taskInfo.video_url || taskInfo.image_url || taskInfo.output?.url;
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

      // 2. Submit New Job (100% Wizzx.ai for both Image & Video)
      const isVideo = body.mode === "video";
      const rawRefs = Array.isArray(body.referenceImages) ? body.referenceImages : [];
      const refIds = Array.isArray(body.referenceIds) ? body.referenceIds : [];

      async function resolveAllRefPublicUrls(limit) {
        const publicUrls = [];
        const totalSlots = Math.min(Math.max(rawRefs.length, refIds.length), limit);
        for (let i = 0; i < totalSlots; i++) {
          let dataOrHttp = "";
          const item = rawRefs[i];
          if (item && (item.startsWith("data:") || item.startsWith("http"))) {
            dataOrHttp = item;
          } else if (refIds[i]) {
            const r = await refStore.get(refIds[i], { type: "json" });
            if (r?.dataUrl) {
              dataOrHttp = r.dataUrl;
            } else {
              const b = await binaryStore.get(refIds[i], { type: "json" });
              if (b?.dataUrl) dataOrHttp = b.dataUrl;
            }
          }
          if (!dataOrHttp) continue;

          if (dataOrHttp.startsWith("http://") || dataOrHttp.startsWith("https://")) {
            publicUrls.push(dataOrHttp);
          } else {
            const { ext } = parseDataUrl(dataOrHttp);
            const tempId = `pubref_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;
            await publicTempStore.setJSON(tempId, { dataUrl: dataOrHttp, createdAt: Date.now() });
            publicUrls.push(`${url.origin}/.netlify/functions/studio/img/${tempId}.${ext}`);
          }
        }
        return publicUrls;
      }

      let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
      rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");

      if (isVideo) {
        // VIDEO STUDIO -> Wizzx.ai Seedance 2.0 Mini (uses WIZZX_API_KEY)
        const wizzxKey = process.env.WIZZX_API_KEY;
        if (!wizzxKey) {
          return Response.json(
            { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
            { status: 400 }
          );
        }

        const publicImageUrls = await resolveAllRefPublicUrls(1);
        const hasRef = publicImageUrls.length > 0;
        const resolution = body.resolution === "720p" ? "720p" : "480p";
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
            taskId,
            meta: `2.0 Mini • ${duration}s • ${resolution} • 9:16`
          });
        }
        return Response.json({ error: "Task ID পাওয়া যায়নি", raw: data }, { status: 500 });
      } else {
        // IMAGE STUDIO -> Wizzx.ai GPT Image 2.6 Sunburst (uses dedicated WIZZX_IMAGE_API_KEY)
        const wizzxImageKey = process.env.WIZZX_IMAGE_API_KEY || process.env.WIZZX_API_KEY;
        if (!wizzxImageKey) {
          return Response.json(
            { error: "Netlify-তে WIZZX_IMAGE_API_KEY সেট করা নেই। Environment Variables-এ WIZZX_IMAGE_API_KEY যোগ করুন।" },
            { status: 400 }
          );
        }

        const publicImageUrls = await resolveAllRefPublicUrls(16);
        const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);

        let finalPrompt = body.prompt;
        if (body.strictPrompt !== false) {
          finalPrompt = `${body.prompt}\n\n[Strict Visual Adherence: Follow every clothing type, collar, fabric, color, and pose detail literally as written. Keep collared button-up shirts strictly distinct from t-shirts/tees and preserve exact colors and character identity.]`;
        }

        const submitPromises = Array.from({ length: batchCount }, async () => {
          const wizzxPayload = {
            prompt: finalPrompt,
            version: "sunburst",
            aspect_ratio: "9:16",
            resolution: "1K",
            quality: "medium",
            ...(publicImageUrls.length > 0 ? { image_urls: publicImageUrls } : {})
          };

          const apiRes = await fetch(`${rawBase}/api/v1/task/submit/gpt-image-2.6`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${wizzxImageKey}`
            },
            body: JSON.stringify(wizzxPayload)
          });
          const data = await safeParseJson(apiRes, "Wizzx Image API");

          if (!apiRes.ok || (data.code !== undefined && data.code !== 0)) {
            throw new Error(data.message || data.error?.message || "Wizzx Image submission failed");
          }

          const tid = data.data?.task_id || data.task_id;
          if (!tid) throw new Error("Wizzx Image Task ID পাওয়া যায়নি");
          return tid;
        });

        const taskIds = await Promise.all(submitPromises);

        return Response.json({
          status: "processing",
          taskIds,
          meta: `9:16 • 1K • Medium • gpt-image-2.6-sunburst${publicImageUrls.length ? " • " + publicImageUrls.length + " Refs" : ""}`
        });
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};