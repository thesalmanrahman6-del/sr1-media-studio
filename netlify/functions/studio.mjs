import { getStore } from "@netlify/blobs";

export default async (req) => {
  const adminPin = process.env.STUDIO_PIN || "1234";
  const providedPin = req.headers.get("x-studio-pin");

  if (!providedPin || providedPin !== adminPin) {
    return Response.json(
      { error: "Invalid Studio PIN! Access Denied." },
      { status: 401 }
    );
  }

  const store = getStore("sr1-media-studio-vault");
  const refStore = getStore("sr1-media-studio-refs");

  if (req.headers.get("x-verify-only") === "true") {
    return Response.json({ verified: true });
  }

  // GET: Fetch generated gallery items OR saved character/reference library
  if (req.method === "GET") {
    const url = new URL(req.url);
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

  // POST: Save reference asset, Poll task, or Submit generation
  if (req.method === "POST") {
    try {
      const body = await req.json();

      // Save a reusable Reference Image / Character to team cloud library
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

      let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
      rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
      const apiKey = process.env.WIZZX_API_KEY;

      if (!apiKey) {
        return Response.json(
          { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
          { status: 400 }
        );
      }

      // 1. Poll Wizzx Task Status
      if (body.action === "poll") {
        const pollRes = await fetch(`${rawBase}/api/v1/task/status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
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
          for (const mediaUrl of finalUrls) {
            const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const record = {
              id,
              type: body.mode,
              url: mediaUrl,
              prompt: body.prompt,
              model: body.model,
              meta: body.meta,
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
        const singleRef = refs.slice(0, 1); // Seedance 2.0 Mini max 1 ref
        const duration = Math.min(Math.max(Number(body.duration) || 5, 4), 15);
        const hasRef = singleRef.length > 0;
        const payload = {
          prompt: body.prompt,
          type: hasRef ? "image-to-video" : "text-to-video",
          duration,
          resolution: "720p",
          aspect_ratio: "9:16",
          generate_audio: body.audio !== false,
          ...(hasRef ? { image_urls: singleRef } : {})
        };

        const apiRes = await fetch(`${rawBase}/api/v1/task/submit/seedance-2.0-mini`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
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
        // GPT Image 2.5: flare (fast) or sunburst (fine editing), up to 16 refs
        const imageRefs = refs.slice(0, 16);
        const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);
        const version = body.version === "sunburst" ? "sunburst" : "flare";
        const taskIds = [];

        // Enhance prompt adherence when strict instruction mode is enabled
        let finalPrompt = body.prompt;
        if (body.strictPrompt !== false) {
          finalPrompt = `${body.prompt}

[Strict Visual Adherence: Follow every clothing type, collar, fabric, color, and pose detail literally as written. Do not substitute shirt types (e.g., keep collared button-up shirt distinct from t-shirt/tee) or alter requested colors.]`;
        }

        // Submit all batch tasks in parallel for faster response
        const requests = Array.from({ length: batchCount }, () => {
          const payload = {
            prompt: finalPrompt,
            version,
            aspect_ratio: "9:16",
            resolution: "1K",
            ...(imageRefs.length > 0 ? { image_urls: imageRefs } : {})
          };

          return fetch(`${rawBase}/api/v1/task/submit/gpt-image-2.5`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify(payload)
          }).then((r) => r.json().then((d) => ({ ok: r.ok, status: r.status, data: d })));
        });

        const results = await Promise.all(requests);
        for (const resItem of results) {
          if (!resItem.ok || (resItem.data.code !== undefined && resItem.data.code !== 0)) {
            return Response.json(
              { error: resItem.data.message || resItem.data.error?.message || "Image submission failed", raw: resItem.data },
              { status: resItem.ok ? 400 : resItem.status }
            );
          }
          const tid = resItem.data.data?.task_id || resItem.data.task_id;
          if (tid) taskIds.push(tid);
        }

        if (taskIds.length > 0) {
          const verLabel = version === "flare" ? "Flare Fast" : "Sunburst";
          return Response.json({
            status: "processing",
            taskIds,
            meta: `9:16 • ${verLabel}${imageRefs.length ? " • " + imageRefs.length + " Refs" : ""}`
          });
        }
        return Response.json({ error: "Task ID পাওয়া যায়নি" }, { status: 500 });
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};