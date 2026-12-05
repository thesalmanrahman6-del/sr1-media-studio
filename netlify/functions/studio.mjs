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

  if (req.headers.get("x-verify-only") === "true") {
    return Response.json({ verified: true });
  }

  if (req.method === "GET") {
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

  if (req.method === "DELETE") {
    const { id } = await req.json();
    if (id) await store.delete(id);
    return Response.json({ deleted: true });
  }

  if (req.method === "POST") {
    try {
      const body = await req.json();
      let rawBase = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai").replace(/\/$/, "");
      rawBase = rawBase.replace(/\/api\/v1$/, "").replace(/\/v1$/, "");
      const apiKey = process.env.WIZZX_API_KEY;

      if (!apiKey) {
        return Response.json(
          { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
          { status: 400 }
        );
      }

      // 1. Poll Wizzx Task Status: POST https://api.wizzx.ai/api/v1/task/status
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
      const singleRef = refs.slice(0, 1); // Max 1 reference image for both modes

      if (isVideo) {
        // Endpoint: POST https://api.wizzx.ai/api/v1/task/submit/seedance-2.0-mini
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
        // Endpoint: POST https://api.wizzx.ai/api/v1/task/submit/gpt-image-2.5
        const batchCount = Math.min(Math.max(Number(body.count) || 1, 1), 4);
        const taskIds = [];

        for (let i = 0; i < batchCount; i++) {
          const payload = {
            prompt: body.prompt,
            version: "sunburst",
            aspect_ratio: "9:16",
            resolution: "1K",
            ...(singleRef.length > 0 ? { image_urls: singleRef } : {})
          };

          const apiRes = await fetch(`${rawBase}/api/v1/task/submit/gpt-image-2.5`, {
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
              { error: data.message || data.error?.message || "Image submission failed", raw: data },
              { status: apiRes.ok ? 400 : apiRes.status }
            );
          }

          const tid = data.data?.task_id || data.task_id;
          if (tid) taskIds.push(tid);
        }

        if (taskIds.length > 0) {
          return Response.json({
            status: "processing",
            taskIds,
            meta: `9:16 • 1K${singleRef.length ? " • 1 Ref" : " • Sunburst"}`
          });
        }
        return Response.json({ error: "Task ID পাওয়া যায়নি" }, { status: 500 });
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};