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

// Auto-discover available OpenAI image models on the user's API key (2026 active models + fallbacks)
async function resolveAvailableOpenAIImageModel(openaiKey, preferredModel) {
  try {
    const res = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${openaiKey}` }
    });
    if (!res.ok) return { model: preferredModel, availableImageModels: [] };
    const data = await res.json();
    const ids = (data.data || []).map((m) => m.id);
    const imageModels = ids.filter((id) =>
      id.includes("gpt-image") || id.includes("dall-e") || id.includes("image")
    );

    if (ids.includes(preferredModel)) {
      return { model: preferredModel, availableImageModels: imageModels };
    }

    // Current December 2026 OpenAI Image API canonical model IDs in priority order
    const priorityList = [
      "gpt-image-2.6-sunburst",
      "gpt-image-2.5-sunburst",
      "gpt-image-2.5-flare",
      "gpt-image-2",
      "gpt-image-1.5",
      "gpt-image-1",
      "gpt-image-1-mini",
      "dall-e-3",
      "dall-e-2"
    ];
    for (const candidate of priorityList) {
      if (ids.includes(candidate)) {
        return { model: candidate, availableImageModels: imageModels };
      }
    }
    return { model: preferredModel, availableImageModels: imageModels };
  } catch {
    return { model: preferredModel, availableImageModels: [] };
  }
}

export default async (req) => {
  const url = new URL(req.url);
  const store = getStore("sr1-media-studio-vault");
  const refStore = getStore("sr1-media-studio-refs");
  const publicTempStore = getStore("sr1-media-studio-public-refs");

  // Public HTTPS Image Bridge for Wizzx.ai Video API
  if (req.method === "GET" && (url.pathname.includes("/img/") || url.searchParams.has("img_id"))) {
    try {
      let imgId = url.searchParams.get("img_id");
      if (!imgId && url.pathname.includes("/img/")) {
        const lastPart = url.pathname.split("/img/")[1] || "";
        imgId = lastPart.replace(/\.[a-zA-Z0-9]+$/, "");
      }
      if (!imgId) {
        return new Response("Missing image ID", { status: 400 });
      }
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

  // GET: Fetch generated gallery items OR saved character/reference library
  if (req.method === "GET") {
    const type = url.searchParams.get("type");

    if (type === "refs") {
      try {
        const { blobs } = await refStore.list();
        const refs = await Promise.all(
          blobs.map(async (b) => await refStore.get(b.key, { type: "json" }))
        );
        const validRefs = refs
          .filter(Boolean)
          .sort((a, b) => b.createdAt - a.createdAt);
        return Response.json({ refs: validRefs });
      } catch (err) {
        return Response.json({ refs: [], error: err.message }, { status: 500 });
      }
    }

    try {
      const { blobs } = await store.list();
      const items = await Promise.all(
        blobs.map(async (b) => await store.get(b.key, { type: "json" }))
      );
      const validItems = items
        .filter(Boolean)
        .sort((a, b) => b.createdAt - a.createdAt);
      return Response.json({ items: validItems });
    } catch (err) {
      return Response.json({ items: [], error: err.message }, { status: 500 });
    }
  }

  // DELETE: Delete generated media OR saved reference asset
  if (req.method === "DELETE") {
    const { id, target } = await req.json();
    if (id) {
      if (target === "ref") {
        await refStore.delete(id);
      } else {
        await store.delete(id);
      }
    }
    return Response.json({ deleted: true });
  }

  // POST: Save reference asset, Poll video task, or Submit generation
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
        return Response.json({ saved: true, ref: record });
      }

      // 1. Poll Wizzx Task Status (Video Studio)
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
        const pollData = await pollRes.json();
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
          const usedRefs = Array.isArray(body.referenceImages) ? body.referenceImages : [];
          for (const mediaUrl of finalUrls) {
            const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const record = {
              id,
              type: body.mode,
              url: mediaUrl,
              prompt: body.prompt,
              model: body.model,
              meta: body.meta,
              referenceImages: usedRefs,
              createdAt: Date.now()
            };
            await store.setJSON(id, record);
            savedRecords.push(record);
          }
          return Response.json({ status: "completed", records: savedRecords });
        }

        return Response.json({ status: status || "PROCESSING", raw: pollData });
      }

      // 2. Submit New Job
      const isVideo = body.mode === "video";
      const refs = Array.isArray(body.referenceImages) ? body.referenceImages : [];

      if (isVideo) {
        // VIDEO STUDIO -> Wizzx.ai (seedance-2.0-mini)
        let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
        rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
        const wizzxKey = process.env.WIZZX_API_KEY;

        if (!wizzxKey) {
          return Response.json(
            { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
            { status: 400 }
          );
        }

        const singleRef = refs.slice(0, 1);
        const duration = Math.min(Math.max(Number(body.duration) || 5, 4), 15);
        const hasRef = singleRef.length > 0;

        let publicImageUrls = [];
        if (hasRef) {
          const rawImg = singleRef[0];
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

        const payload = {
          prompt: body.prompt,
          type: hasRef ? "image-to-video" : "text-to-video",
          duration,
          resolution: "720p",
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
        const data = await apiRes.json();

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
            meta: `${duration}s • 720p • 9:16`
          });
        }
        return Response.json({ error: "Task ID পাওয়া যায়নি", raw: data }, { status: 500 });
      } else {
        // IMAGE STUDIO -> Official OpenAI API (December 2026 canonical models: gpt-image-2.6-sunburst, gpt-image-2.5-sunburst, gpt-image-2.5-flare)
        const openaiKey = process.env.OPENAI_API_KEY;
        if (!openaiKey) {
          return Response.json(
            { error: "Netlify-তে OPENAI_API_KEY সেট করা নেই। Environment Variables-এ OPENAI_API_KEY যোগ করুন।" },
            { status: 400 }
          );
        }

        const imageRefs = refs.slice(0, 16);
        const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);
        const validModels = [
          "gpt-image-2.6-sunburst",
          "gpt-image-2.5-sunburst",
          "gpt-image-2.5-flare"
        ];
        const preferred = validModels.includes(body.imageModel)
          ? body.imageModel
          : "gpt-image-2.6-sunburst";

        const { model: resolvedModel, availableImageModels } = await resolveAvailableOpenAIImageModel(
          openaiKey,
          preferred
        );

        let finalPrompt = body.prompt;
        if (body.strictPrompt !== false) {
          finalPrompt = `${body.prompt}\n\n[Strict Visual Adherence: Follow every clothing type, collar, fabric, color, and pose detail literally as written. Keep collared button-up shirts strictly distinct from t-shirts/tees and preserve exact colors and character identity.]`;
        }

        let openaiData;
        if (imageRefs.length > 0 && !resolvedModel.startsWith("dall-e")) {
          const formData = new FormData();
          formData.append("model", resolvedModel);
          formData.append("prompt", finalPrompt);
          formData.append("n", String(batchCount));
          formData.append("size", "1024x1536");
          formData.append("quality", "high");
          formData.append("input_fidelity", "high");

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
          openaiData = await oaiRes.json();

          if (!oaiRes.ok) {
            const availHint = availableImageModels.length
              ? ` | Available on your key: ${availableImageModels.join(", ")}`
              : " | Verify your OpenAI Organization at platform.openai.com/settings/organization/general to unlock GPT Image models";
            return Response.json(
              { error: (openaiData.error?.message || `OpenAI ${resolvedModel} Edit failed`) + availHint, raw: openaiData },
              { status: oaiRes.status }
            );
          }
        } else {
          const genPayload = resolvedModel.startsWith("dall-e")
            ? {
                model: "dall-e-3",
                prompt: finalPrompt,
                n: 1,
                size: "1024x1792",
                quality: "hd"
              }
            : {
                model: resolvedModel,
                prompt: finalPrompt,
                n: batchCount,
                size: "1024x1536",
                quality: "high"
              };

          const oaiRes = await fetch("https://api.openai.com/v1/images/generations", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${openaiKey}`
            },
            body: JSON.stringify(genPayload)
          });
          openaiData = await oaiRes.json();

          if (!oaiRes.ok) {
            const availHint = availableImageModels.length
              ? ` | Available on your key: ${availableImageModels.join(", ")}`
              : " | Verify your OpenAI Organization at platform.openai.com/settings/organization/general to unlock GPT Image models";
            return Response.json(
              { error: (openaiData.error?.message || `OpenAI ${resolvedModel} Generation failed`) + availHint, raw: openaiData },
              { status: oaiRes.status }
            );
          }
        }

        const imagesList = Array.isArray(openaiData.data) ? openaiData.data : [];
        if (imagesList.length === 0) {
          return Response.json({ error: "OpenAI থেকে কোনো ইমেজ পাওয়া যায়নি।" }, { status: 500 });
        }

        const savedRecords = [];
        for (const item of imagesList) {
          const mediaUrl = item.url || (item.b64_json ? `data:image/png;base64,${item.b64_json}` : null);
          if (!mediaUrl) continue;

          const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const record = {
            id,
            type: "image",
            url: mediaUrl,
            prompt: body.prompt,
            model: resolvedModel,
            meta: `9:16 • ${resolvedModel}${imageRefs.length ? " • " + imageRefs.length + " Refs" : ""}`,
            referenceImages: imageRefs,
            createdAt: Date.now()
          };
          await store.setJSON(id, record);
          savedRecords.push(record);
        }

        return Response.json({ status: "completed", records: savedRecords });
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};