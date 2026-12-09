import test from "node:test";
import assert from "node:assert/strict";
import { screenshotWaitStatus } from "../screenshot-status.js";

test("separate unclaimed command, dispatched request, acknowledgement and failed capture", () => {
  const pending = screenshotWaitStatus("request-1", {status:"pending",created_at:"test-time"}, 3);
  assert.equal(pending.stage,"waiting_for_phone");
  assert.equal(pending.command_id,"request-1");
  assert.equal(pending.command.created_at,"test-time");
  assert.match(pending.message,/尚未领取/);
  const sent = screenshotWaitStatus("request-1",{status:"dispatched",dispatched_at:"dispatch-time"},3);
  assert.equal(sent.stage,"dispatched");
  const ack = screenshotWaitStatus("request-1",{status:"completed",result:"screenshot requested"},3);
  assert.equal(ack.ok,false);
  assert.equal(ack.stage,"waiting_for_image");
  assert.match(ack.message,/不等于图片已上传/);
  const failed = screenshotWaitStatus("request-1",{status:"failed",result:"accessibility unavailable"},3);
  assert.equal(failed.stage,"failed");
  assert.equal(failed.command.result,"accessibility unavailable");
  const unknown = screenshotWaitStatus("request-1",null,3);
  assert.equal(unknown.stage,"unknown");
  assert.equal(unknown.command,null);
});
