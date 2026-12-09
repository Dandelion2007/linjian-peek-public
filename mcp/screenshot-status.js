// A command acknowledgement is not proof that its screenshot was uploaded.
export function screenshotWaitStatus(id, command, waitSeconds) {
  const status = command?.status || "unknown";
  let stage = "unknown";
  let message = "暂时无法确认命令阶段。";
  if (status === "failed") {
    stage = "failed";
    message = "手机报告截图命令执行失败。";
  } else if (status === "pending") {
    stage = "waiting_for_phone";
    message = "命令已排队，手机尚未领取；延迟发生在领取命令之前。";
  } else if (status === "completed") {
    stage = "waiting_for_image";
    message = "手机已确认执行截图请求，但服务器还没收到新图片；命令完成回执不等于图片已上传。";
  } else if (status === "dispatched" || command?.dispatched_at) {
    stage = "dispatched";
    message = "手机已领取命令，尚未确认执行或上传新图片。";
  }
  return {
    ok: false,
    error: "screenshot_wait_timeout",
    command_id: id || null,
    stage,
    wait_seconds: waitSeconds,
    command: command ? {
      status,
      created_at: command.created_at || null,
      dispatched_at: command.dispatched_at || null,
      completed_at: command.completed_at || null,
      result: command.result || null
    } : null,
    message: `等待 ${waitSeconds} 秒后还没有收到新截图。${message}`,
    next_step: stage === "failed"
      ? "先查看手机返回的错误，处理后再决定是否重新截图。"
      : "不要因为本次等待超时就反复发送新截图命令。稍后用只读 latest_screen 检查新图片，并核对时间；陪看上传请用 latest_cowatch。"
  };
}
