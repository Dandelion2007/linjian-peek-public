import { z } from "zod";

export const COWATCH_DESCRIPTION = "只读用户最近一次通过‘陪看 → 上传给老师’主动上传的内容，返回上传时间、记录/会话 ID、来源 App（未上报则明确未知）、时长、代表帧拼图和音频转写状态/文字。用户说‘看刚上传给老师的内容’‘刚录的陪看’‘看看刚才上传的视频’时用此工具。直接读取后端独立陪看记录，不向手机发命令、不截图、不录制，不依赖手机在线；peek_screen 不会覆盖此记录。返回的是抽帧拼图而非完整视频，原音频转写完成后已删除。没有记录时直接说明，不改用 peek_screen 或 latest_screen 代替。";

export function registerCowatchTool(server, linjianFetch, defaultDevice) {
  // registerTool bypasses the legacy server.tool activity-writing wrapper:
  // this entry point performs GET requests only.
  server.registerTool("latest_cowatch", {
    title: "最近主动上传的陪看",
    description: COWATCH_DESCRIPTION,
    inputSchema: { device_id: z.string().default(defaultDevice) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async ({ device_id = defaultDevice }) => {
    let record;
    try {
      const response = await linjianFetch(`/api/cowatch/latest?device_id=${encodeURIComponent(device_id)}`);
      record = await response.json();
    } catch (error) {
      if (String(error?.message).includes('"no_uploaded_clip"')) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({
          ok: false, error: "no_uploaded_clip", kind: "cowatch_upload",
          message: "当前没有保留的陪看上传。没有触发新截图或录制；请确认已主动上传，记录也可能已过期或随服务器重建清除。",
        }) }] };
      }
      throw error;
    }
    if (record.kind !== "cowatch_upload" || !/^[a-f0-9]{32}$/.test(record.job_id)) {
      throw new Error("Invalid co-watch upload metadata");
    }
    const content = [{ type: "text", text: JSON.stringify(record, null, 2) }];
    if (record.image?.available) {
      // Pin the image to this record, even if another upload arrives in between.
      const response = await linjianFetch(`/api/cowatch/image?job_id=${record.job_id}&device_id=${encodeURIComponent(device_id)}`);
      const mimeType = response.headers.get("content-type")?.split(";")[0];
      if (mimeType !== "image/jpeg") throw new Error("Invalid co-watch image content type");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("Co-watch image exceeds upload limit");
      content.push({ type: "image", data: bytes.toString("base64"), mimeType });
    }
    return { isError: false, content, structuredContent: record };
  });
}
