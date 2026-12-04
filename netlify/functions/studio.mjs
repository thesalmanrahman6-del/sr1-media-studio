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
      const baseUrl = (process.env.WIZZX_BASE_URL || "https://api.wizzx.ai/v1").replace(/\/$/, "");
      const apiKey = process.env.WIZZX_API_KEY;

      if (!apiKey) {
        return Response.json(
          { error: "Netlify-তে WIZZX_API_KEY সেট করা নেই।" },
          { status: 400 }
        );
      }

      if (body.action === "poll") {
        const pollRes = await fetch(`${baseUrl}/tasks/${body.taskId}`, {
          headers: { Authorization: `Bearer ${apiKey}` }
        });
        const pollData = await pollRes.json();
        const mediaUrl =
          pollData.url ||
          pollData.video_url ||
          pollData.data?.[0]?.url ||
          pollData.output?.url;

        if (mediaUrl) {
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
          return Response.json({ status: "completed", record });
        }
        return Response.json({ status: pollData.status || "processing", raw: pollData });
      }

      const isVideo = body.mode === "video";
      const refs = Array.isArray(body.referenceImages) ? body.referenceImages : [];

      const endpoint = isVideo
        ? `${baseUrl}/videos/generations`
        : `${baseUrl}/images/generations`;

      const payload = isVideo
        ? {
            model: "seedance-2.0-mini",
            prompt: body.prompt,
            aspect_ratio: "9:16",
            duration: Math.min(15, Math.max(4, Number(body.duration) || 10)),
            resolution: body.resolution || "480p",
            audio: Boolean(body.audio),
            ...(refs[0] ? { image: refs[0], image_url: refs[0] } : {})
          }
        : {
            model: "gpt-image-2.5-sunburst",
            prompt: body.prompt,
            aspect_ratio: "9:16",
            size: "1024x1792",
            n: Number(body.count) || 1,
            ...(refs.length > 0
              ? {
                  image: refs[0],
                  image_url: refs[0],
                  images: refs,
                  reference_images: refs
                }
              : {})
          };

      const apiRes = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload)
      });

      const data = await apiRes.json();

      if (!apiRes.ok) {
        return Response.json(
          { error: data.error?.message || data.message || "API Request Failed", raw: data },
          { status: apiRes.status }
        );
      }

      const directUrls = [];
      if (Array.isArray(data.data)) {
        data.data.forEach((d) => {
          if (d.url) directUrls.push(d.url);
          else if (d.b64_json) directUrls.push(`data:image/png;base64,${d.b64_json}`);
        });
      } else if (data.url || data.video_url) {
        directUrls.push(data.url || data.video_url);
      }

      if (directUrls.length > 0) {
        const savedRecords = [];
        for (const url of directUrls) {
          const id = `media_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const record = {
            id,
            type: body.mode,
            url,
            prompt: body.prompt,
            model: payload.model,
            meta: isVideo
              ? `${payload.duration}s • ${payload.resolution} • 9:16`
              : `9:16 • ${refs.length ? refs.length + " Refs" : "Sunburst"}`,
            createdAt: Date.now()
          };
          await store.setJSON(id, record);
          savedRecords.push(record);
        }
        return Response.json({ status: "completed", records: savedRecords });
      }

      const taskId = data.id || data.task_id || data.prediction_id;
      if (taskId) {
        return Response.json({ status: "processing", taskId });
      }

      return Response.json({ error: "অজানা রেসপন্স ফরম্যাট", raw: data }, { status: 500 });
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 });
    }
  }
};